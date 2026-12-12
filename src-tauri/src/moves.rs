//! Keep the original installation usable until a verified copy is ready.
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    env, fs,
    io::{self, Read, Write},
    os::windows::{fs::MetadataExt, process::CommandExt},
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
    time::SystemTime,
};

static MOVING: Mutex<()> = Mutex::new(());
type Result<T> = std::result::Result<T, String>;

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MoveRecord {
    name: String,
    source: PathBuf,
    target: PathBuf,
    size: u64,
    moved_at: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledApp {
    name: String,
    version: String,
    loc: PathBuf,
    #[serde(skip_deserializing)]
    junction: bool,
    #[serde(skip_deserializing)]
    target_name: String,
}

fn record_file() -> PathBuf {
    crate::data_dir().join("moves.json")
}

fn load(path: &Path) -> Result<Vec<MoveRecord>> {
    match fs::read_to_string(path) {
        Ok(json) => serde_json::from_str(json.trim_start_matches('\u{feff}'))
            .map_err(|e| format!("无法解析搬家记录，已保留原文件：{e}")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(vec![]),
        Err(e) => Err(format!("无法读取搬家记录：{e}")),
    }
}

fn save(path: &Path, records: &[MoveRecord]) -> io::Result<()> {
    let dir = path.parent().unwrap();
    fs::create_dir_all(dir)?;
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer_pretty(&mut temp, records)?;
    temp.flush()?;
    temp.as_file().sync_all()?;
    temp.persist(path)?;
    Ok(())
}

fn target_name(display_name: &str) -> String {
    display_name
        .replace(['\\', '/', ':', '*', '?', '"', '<', '>', '|'], "_")
        .trim()
        .trim_end_matches(['.', ' '])
        .to_owned()
}

fn valid_component(s: &str) -> bool {
    if s.is_empty()
        || s.ends_with([' ', '.'])
        || s.contains(['/', ':', '*', '?', '"', '<', '>', '|'])
        || s.chars().any(char::is_control)
    {
        return false;
    }
    let stem = s.split('.').next().unwrap().trim_end().to_ascii_uppercase();
    let device = matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || (stem.len() == 4
        && (stem.starts_with("COM") || stem.starts_with("LPT"))
        && stem.as_bytes()[3].is_ascii_digit());
    !device
}

fn key(path: &Path) -> PathBuf {
    PathBuf::from(
        path.to_string_lossy()
            .trim_start_matches(r"\\?\")
            .to_lowercase(),
    )
}

// Reject UNC/device paths, relative segments, alternate streams and protected trees.
fn safe_location(path: &Path) -> bool {
    let Some(s) = path.to_str() else { return false };
    if !s.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        || s.get(1..3) != Some(":\\")
        || !s[3..].split('\\').all(valid_component)
    {
        return false;
    }
    let p = key(path);
    let relative = PathBuf::from(s[3..].to_lowercase());
    if [
        "windows",
        "windows.old",
        "programdata",
        "system volume information",
        "$recycle.bin",
        "recovery",
        "boot",
        "efi",
        "perflogs",
        "documents and settings",
    ]
    .iter()
    .any(|root| relative.starts_with(root))
    {
        return false;
    }
    for root in ["program files", "program files (x86)"] {
        if let Ok(child) = relative.strip_prefix(root) {
            if child.as_os_str().is_empty()
                || child.starts_with("common files")
                || child.starts_with("windowsapps")
            {
                return false;
            }
        }
    }
    if relative.starts_with("users")
        && !["LOCALAPPDATA", "APPDATA"].iter().any(|var| {
            env::var_os(var).is_some_and(|root| {
                let root = key(Path::new(&root));
                p.starts_with(&root)
                    && p != root
                    && p != root.join("programs")
                    && !p.starts_with(root.join("microsoft"))
            })
        })
    {
        return false;
    }
    let data = key(&crate::data_dir());
    !data.starts_with(&p)
        && !p.starts_with(data)
        && !env::current_exe().is_ok_and(|exe| key(&exe).starts_with(&p))
}

fn reparse(meta: &fs::Metadata) -> bool {
    meta.file_attributes() & 0x400 != 0
}

fn links_to(link: &Path, target: &Path) -> bool {
    junction::get_target(link).is_ok_and(|p| key(&p) == key(target))
}

fn ordinary_dir(path: &Path) -> Result<()> {
    let real = fs::canonicalize(path).map_err(|e| format!("无法访问 {}：{e}", path.display()))?;
    if key(&real) != key(path)
        || !fs::symlink_metadata(path).is_ok_and(|m| m.is_dir() && !reparse(&m))
    {
        return Err(format!(
            "目录包含联接、别名或其他重解析点：{}",
            path.display()
        ));
    }
    Ok(())
}

fn check_new_path(path: &Path) -> Result<()> {
    if !safe_location(path) {
        return Err(
            "请选择其他磁盘上的普通本地目录，不能使用系统目录、相对路径或保留名称。".into(),
        );
    }
    if !matches!(fs::symlink_metadata(path), Err(e) if e.kind() == io::ErrorKind::NotFound) {
        return Err(format!("目录已存在或不可访问：{}", path.display()));
    }
    for ancestor in path.ancestors().skip(1) {
        if !matches!(fs::symlink_metadata(ancestor), Err(e) if e.kind() == io::ErrorKind::NotFound)
        {
            return ordinary_dir(ancestor);
        }
    }
    Err("找不到目标磁盘".into())
}

fn applications() -> Result<Vec<InstalledApp>> {
    // Registry strings are only used as data. Never run an application's uninstall command.
    let json = crate::powershell(
        r#"
$paths='HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*','HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
$apps = foreach($a in Get-ItemProperty -Path $paths -ErrorAction SilentlyContinue) {
    if (!$a.DisplayName -or $a.SystemComponent -eq 1) { continue }
    $loc = ([string]$a.InstallLocation).Trim().Trim('"')
    if (!$loc -and $a.DisplayIcon -match '^\s*"?([^"]+?\.exe)"?(?:,|$)') {
        $loc = Split-Path -Path $Matches[1] -Parent -ErrorAction SilentlyContinue
    }
    if (!$loc -and $a.UninstallString -match '^\s*(?:"([^"]+\.exe)"|(\S+\.exe))') {
        $loc = Split-Path -Path ($Matches[1]+$Matches[2]) -Parent -ErrorAction SilentlyContinue
    }
    if ($loc) { [pscustomobject]@{ name=([string]$a.DisplayName).Trim(); version=[string]$a.DisplayVersion; loc=$loc.TrimEnd('\','/') } }
}
ConvertTo-Json -InputObject @($apps) -Compress
"#,
    )?;
    let mut apps: Vec<InstalledApp> =
        serde_json::from_str(json.trim().trim_start_matches('\u{feff}'))
            .map_err(|e| format!("读取应用列表失败：{e}"))?;
    let mut seen = HashSet::new();
    apps.retain_mut(|app| {
        app.target_name = target_name(&app.name);
        if !valid_component(&app.target_name) || !safe_location(&app.loc) || !app.loc.is_dir() {
            return false;
        }
        app.junction = fs::symlink_metadata(&app.loc).is_ok_and(|m| reparse(&m));
        seen.insert(key(&app.loc))
    });
    Ok(apps)
}

#[tauri::command]
pub async fn installed_apps() -> Result<Vec<InstalledApp>> {
    #[cfg(debug_assertions)]
    if env::var_os("DISKMATE_UI_SMOKE").is_some() {
        return Ok(vec![]);
    }
    tauri::async_runtime::spawn_blocking(applications)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn move_records() -> Result<Vec<MoveRecord>> {
    load(&record_file())
}

#[tauri::command]
pub fn open_installed_apps() -> Result<()> {
    crate::powershell("Start-Process 'ms-settings:appsfeatures' -ErrorAction Stop").map(|_| ())
}

#[tauri::command]
pub fn forget_move(source: PathBuf, target: PathBuf) -> Result<()> {
    let _guard = MOVING.try_lock().map_err(|_| "另一个搬家任务正在进行")?;
    let mut records = move_records()?;
    let index = records
        .iter()
        .position(|r| r.source == source && r.target == target)
        .ok_or("记录已改变，请刷新")?;
    if !matches!(fs::symlink_metadata(target), Err(e) if e.kind() == io::ErrorKind::NotFound) {
        return Err("目标目录仍存在或暂时无法访问，未删除记录。".into());
    }
    records.remove(index);
    save(&record_file(), &records).map_err(|e| e.to_string())
}

#[derive(PartialEq)]
struct Entry {
    dir: bool,
    size: u64,
    modified: SystemTime,
}

type Tree = BTreeMap<PathBuf, Entry>;

fn inventory(root: &Path) -> Result<Tree> {
    ordinary_dir(root)?;
    let mut tree = Tree::new();
    let mut pending = vec![PathBuf::new()];
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(root.join(&dir)).map_err(|e| e.to_string())? {
            let item = entry.map_err(|e| e.to_string())?;
            let meta = item.metadata().map_err(|e| e.to_string())?;
            if reparse(&meta) || (!meta.is_dir() && !meta.is_file()) {
                return Err(format!(
                    "包含联接或特殊文件，无法安全搬家：{}",
                    item.path().display()
                ));
            }
            let relative = dir.join(item.file_name());
            if meta.is_dir() {
                pending.push(relative.clone());
            }
            tree.insert(
                relative,
                Entry {
                    dir: meta.is_dir(),
                    size: if meta.is_dir() { 0 } else { meta.len() },
                    modified: meta.modified().map_err(|e| e.to_string())?,
                },
            );
        }
    }
    Ok(tree)
}

fn verify_copy(from: &Path, to: &Path, original: &Tree) -> Result<Tree> {
    let copied = inventory(to)?;
    if original.keys().ne(copied.keys()) {
        return Err("副本文件清单不一致".into());
    }
    let mut left = vec![0; 256 * 1024];
    let mut right = vec![0; left.len()];
    for (name, entry) in original {
        if entry.dir != copied[name].dir || entry.size != copied[name].size {
            return Err(format!("文件类型或大小不一致：{}", name.display()));
        }
        if entry.dir {
            continue;
        }
        let mut a = fs::File::open(from.join(name)).map_err(|e| e.to_string())?;
        let mut b = fs::File::open(to.join(name)).map_err(|e| e.to_string())?;
        let mut remaining = entry.size;
        while remaining > 0 {
            let n = remaining.min(left.len() as u64) as usize;
            a.read_exact(&mut left[..n]).map_err(|e| e.to_string())?;
            b.read_exact(&mut right[..n]).map_err(|e| e.to_string())?;
            if left[..n] != right[..n] {
                return Err(format!("副本内容校验失败：{}", name.display()));
            }
            remaining -= n as u64;
        }
    }
    if &inventory(from)? != original {
        return Err("复制期间原文件发生变化，请完全退出软件后重试。".into());
    }
    Ok(copied)
}

fn copy_tree(from: &Path, to: &Path, original: &Tree) -> Result<Tree> {
    let parent = to.parent().ok_or("缺少目标目录")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    ordinary_dir(parent)?;
    fs::create_dir(to).map_err(|e| e.to_string())?;
    let robocopy = PathBuf::from(env::var_os("SystemRoot").ok_or("未找到系统目录")?)
        .join(r"System32\robocopy.exe");
    let status = Command::new(robocopy)
        .arg(from)
        .arg(to)
        .args([
            "/E",
            "/COPY:DATS",
            "/DCOPY:DAT",
            "/R:1",
            "/W:1",
            "/XJ",
            "/SL",
            "/NFL",
            "/NDL",
            "/NP",
        ])
        .creation_flags(0x08000000)
        .status()
        .map_err(|e| format!("无法启动 robocopy：{e}"))?;
    if !matches!(status.code(), Some(0..=7)) {
        return Err(format!("robocopy 复制失败：{status}"));
    }
    verify_copy(from, to, original)
}

// Both renames are on the source volume. Never touch the old data before
// committing the JSON. If the commit fails, put the old directory/link back.
fn swap(
    source: &Path,
    draft: &Path,
    backup: &Path,
    commit: impl FnOnce() -> io::Result<()>,
) -> Result<()> {
    fs::rename(source, backup).map_err(|e| format!("无法切换原目录，请先完全退出软件：{e}"))?;
    let rollback_error = |e| format!("回滚失败，请保留并检查备份 {}：{e}", backup.display());
    if let Err(e) = fs::rename(draft, source) {
        fs::rename(backup, source).map_err(rollback_error)?;
        return Err(format!("目录切换失败，已回滚：{e}"));
    }
    if let Err(e) = commit() {
        fs::rename(source, draft).map_err(rollback_error)?;
        fs::rename(backup, source).map_err(rollback_error)?;
        return Err(format!("保存搬家记录失败，已回滚：{e}"));
    }
    Ok(())
}

// Delete only entries that were copied and verified. New files and reparse
// points must not be swept up by a generic recursive delete.
fn retire(old: &Path, tree: &Tree) -> Result<()> {
    if &inventory(old)? != tree {
        return Err("原目录已变化".into());
    }
    for (relative, entry) in tree.iter().rev() {
        let file = old.join(relative);
        let meta = fs::symlink_metadata(&file).map_err(|e| e.to_string())?;
        if reparse(&meta) || entry.dir != meta.is_dir() {
            return Err("文件类型变化".into());
        }
        if entry.dir {
            fs::remove_dir(&file)
        } else if meta.modified().ok() == Some(entry.modified) && meta.len() == entry.size {
            fs::remove_file(&file)
        } else {
            return Err("文件已变化".into());
        }
        .map_err(|e| e.to_string())?;
    }
    fs::remove_dir(old).map_err(|e| e.to_string())
}

#[derive(Serialize)]
pub struct Transfer {
    size: u64,
    warning: Option<String>,
}

fn transfer(source: PathBuf, target: PathBuf, restore: bool) -> Result<Transfer> {
    let _guard = MOVING.try_lock().map_err(|_| "另一个搬家任务正在进行")?;
    if !safe_location(&source)
        || !safe_location(&target)
        || key(&source).components().next() == key(&target).components().next()
    {
        return Err("请选择不同磁盘上的本地应用目录。".into());
    }
    let mut records = move_records()?;
    let mut draft = source.as_os_str().to_owned();
    draft.push(".dm_new");
    let draft = PathBuf::from(draft);
    let mut backup = source.as_os_str().to_owned();
    backup.push(".dm_bak");
    let backup = PathBuf::from(backup);
    check_new_path(&draft)?;
    check_new_path(&backup)?;

    let apps = applications()?;
    let app = apps
        .iter()
        .find(|a| a.loc == source && a.junction == restore)
        .ok_or("当前安装信息或联接状态已变更，请刷新应用列表。")?;
    if apps
        .iter()
        .any(|a| a.loc != source && key(&a.loc).starts_with(key(&source)))
    {
        return Err("目录中还安装了其他应用，无法独立搬家。".into());
    }
    let (from, to) = if restore {
        let index = records
            .iter()
            .position(|r| r.source == source && r.target == target)
            .ok_or("搬家记录不存在或已改变。")?;
        let record = records.remove(index);
        if target.file_name() != Some(target_name(&record.name).as_ref())
            || !links_to(&source, &target)
        {
            return Err("原目录联接与搬家记录不一致，未修改任何文件。".into());
        }
        (&target, &draft)
    } else {
        if target.file_name() != Some(app.target_name.as_ref())
            || records
                .iter()
                .any(|r| key(&r.source) == key(&source) || key(&r.target) == key(&target))
        {
            return Err("应用名称或搬家记录已改变，请刷新。".into());
        }
        check_new_path(&target)?;
        (&source, &target)
    };
    let tree = inventory(from)?;
    let size = tree.values().map(|e| e.size).sum();
    if !restore {
        records.push(MoveRecord {
            name: app.name.clone(),
            source: source.clone(),
            target: target.clone(),
            size,
            moved_at: chrono::Local::now().format("%Y/%m/%d %H:%M").to_string(),
        });
    }
    let report = |e: String| format!("{e}\n请检查可能保留的副本：{}", to.display());
    let copied = copy_tree(from, to, &tree).map_err(report)?;
    if !restore {
        junction::create(&target, &draft).map_err(|e| report(format!("创建联接失败：{e}")))?;
    }
    if let Err(e) = swap(&source, &draft, &backup, || {
        let link = if restore { &backup } else { &source };
        if !links_to(link, &target) {
            return Err(io::Error::other("目录联接发生变化"));
        }
        save(&record_file(), &records)
    }) {
        if !restore && links_to(&draft, &target) {
            let _ = fs::remove_dir(&draft);
        }
        return Err(report(e));
    }
    let (active, old) = if restore {
        (&source, &target)
    } else {
        (&target, &backup)
    };
    let warning = if !inventory(active).is_ok_and(|now| now == copied) {
        Some(format!(
            "切换后文件已变化，保留原目录供检查：{}",
            old.display()
        ))
    } else if restore && fs::remove_dir(&backup).is_err() {
        Some(format!(
            "原联接和副本尚未清理：{}，{}",
            backup.display(),
            target.display()
        ))
    } else {
        retire(old, &tree)
            .err()
            .map(|e| format!("部分原文件保留在 {}：{e}", old.display()))
    };
    Ok(Transfer { size, warning })
}

#[tauri::command]
pub async fn move_app(source: PathBuf, target: PathBuf) -> Result<Transfer> {
    tauri::async_runtime::spawn_blocking(move || transfer(source, target, false))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn restore_app(source: PathBuf, target: PathBuf) -> Result<Transfer> {
    tauri::async_runtime::spawn_blocking(move || transfer(source, target, true))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_device_relative_and_protected_paths() {
        for value in [
            r"\\server\folder",
            r"\\?\D:\program",
            r"C:\",
            r"D:relative",
            r"E:\app\..\other",
            r"E:\app\\extra",
            r"E:\app. ",
            r"E:\app:stream",
            r"E:\Com1.txt",
            r"D:\windows\system32",
            r"C:\PROGRAM FILES",
            r"C:\Program Files (x86)\Common Files\app",
            r"C:\Users\Public",
        ] {
            assert!(!safe_location(Path::new(value)), "{value}");
        }
        assert!(safe_location(Path::new(r"Z:\DiskMate搬家\测试应用")));
        assert_eq!(target_name(" 客户端: A/B. "), "客户端_ A_B");
    }

    #[test]
    fn preserves_legacy_record_format_and_rejects_invalid_data() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("moves.json");
        let legacy = r#"[{"name":"工具","source":"C:\\工具","target":"D:\\应用\\工具","movedAt":"2026/8/3 11:15","size":10}]"#;
        fs::write(&path, legacy).unwrap();
        let records = load(&path).unwrap();
        assert_eq!(records[0].moved_at, "2026/8/3 11:15");
        save(&path, &records).unwrap();
        assert_eq!(load(&path).unwrap(), records);
        fs::write(&path, "[").unwrap();
        assert!(load(&path).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "[");
    }

    #[test]
    fn commit_failure_returns_original_installation() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        let draft = temp.path().join("draft");
        let backup = temp.path().join("backup");
        fs::create_dir(&source).unwrap();
        fs::create_dir(&draft).unwrap();
        fs::write(source.join("old"), b"keep").unwrap();
        fs::write(draft.join("new"), b"copy").unwrap();
        assert!(swap(&source, &draft, &backup, || Err(io::Error::other(
            "disk full"
        )))
        .is_err());
        assert_eq!(fs::read(source.join("old")).unwrap(), b"keep");
        assert_eq!(fs::read(draft.join("new")).unwrap(), b"copy");
        assert!(!backup.exists());
    }

    #[test]
    fn verification_rejects_same_size_corruption_and_late_writes() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        let draft = temp.path().join("draft");
        fs::create_dir(&source).unwrap();
        fs::create_dir(&draft).unwrap();
        fs::write(source.join("data"), b"keep").unwrap();
        fs::write(draft.join("data"), b"copy").unwrap();
        let tree = inventory(&source).unwrap();
        assert!(verify_copy(&source, &draft, &tree).is_err());
        fs::write(draft.join("data"), b"keep").unwrap();
        verify_copy(&source, &draft, &tree).unwrap();
        fs::write(source.join("late"), b"user").unwrap();
        assert!(retire(&source, &tree).is_err());
        assert_eq!(fs::read(source.join("late")).unwrap(), b"user");
        assert_eq!(fs::read(source.join("data")).unwrap(), b"keep");
    }
}
