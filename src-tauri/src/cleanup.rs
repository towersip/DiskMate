use crate::desktop::{env_path, picked};
use serde::Serialize;
use std::{
    collections::HashSet,
    env, fs,
    io::Write,
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::{Component, Path, PathBuf},
    sync::{LazyLock, Mutex},
};
use tauri::Manager;

#[derive(Default, Serialize)]
pub struct Stats {
    size: u64,
    count: u64,
    failed: u64,
}

// Never traverse a junction, including one in a parent of the chosen folder.
fn plain(path: &Path) -> bool {
    path.is_absolute()
        && path.parent().is_some()
        && !path.components().any(|c| matches!(c, Component::ParentDir))
        && path
            .ancestors()
            .all(|p| fs::symlink_metadata(p).is_ok_and(|m| m.file_attributes() & 0x400 == 0))
}

fn directories(root: &Path) -> Vec<PathBuf> {
    if !plain(root) {
        return Vec::new();
    }
    fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let m = e.metadata().ok()?;
            (m.is_dir() && m.file_attributes() & 0x400 == 0).then(|| e.path())
        })
        .collect()
}

fn all(_: &str) -> bool {
    true
}
fn icon(name: &str) -> bool {
    (name.starts_with("thumbcache_") || name.starts_with("iconcache_")) && name.ends_with(".db")
}
fn history(name: &str) -> bool {
    matches!(
        name,
        "history" | "history-journal" | "visited links" | "top sites" | "top sites-journal"
    )
}

// Measure and clean through the same filter. Delete only files we counted and
// remove only directories which became empty. The chosen root always stays.
fn visit(root: &Path, recursive: bool, filter: fn(&str) -> bool, remove: bool, stats: &mut Stats) {
    if !root.exists() {
        return;
    }
    if !plain(root) {
        stats.failed += 1;
        return;
    }
    let mut stack = vec![(root.to_owned(), false)];
    while let Some((dir, post)) = stack.pop() {
        if post {
            let _ = fs::remove_dir(dir);
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            stats.failed += 1;
            continue;
        };
        if remove && dir != root {
            stack.push((dir, true));
        }
        for entry in entries {
            let Ok(entry) = entry else {
                stats.failed += 1;
                continue;
            };
            let Ok(meta) = entry.metadata() else {
                stats.failed += 1;
                continue;
            };
            if meta.file_attributes() & 0x400 != 0 {
                continue;
            }
            if meta.is_dir() && recursive {
                stack.push((entry.path(), false));
            } else if meta.is_file()
                && filter(&entry.file_name().to_string_lossy().to_ascii_lowercase())
            {
                if remove && fs::remove_file(entry.path()).is_err() {
                    stats.failed += 1;
                    continue;
                }
                stats.size += meta.len();
                stats.count += 1;
            }
        }
    }
}

fn category(key: &str, remove: bool) -> Result<Stats, String> {
    let local = env_path("LOCALAPPDATA");
    let windows = env_path("SystemRoot");
    let mut stats = Stats::default();
    let mut add = |root: PathBuf, recursive, filter: fn(&str) -> bool| {
        visit(&root, recursive, filter, remove, &mut stats)
    };
    match key {
        "userTemp" => {
            let tmp = env::temp_dir();
            if tmp.components().count() < 3
                || tmp == env_path("USERPROFILE")
                || tmp == local
                || tmp == windows
            {
                return Err("临时目录不安全".into());
            }
            add(tmp, true, all);
        }
        "systemTemp" => add(windows.join("Temp"), true, all),
        "updates" => add(windows.join(r"SoftwareDistribution\Download"), true, all),
        "icons" => add(local.join(r"Microsoft\Windows\Explorer"), false, icon),
        "logs" => {
            for name in ["Logs", "Panther"] {
                add(windows.join(name), true, all)
            }
        }
        "graphics" => {
            for name in [
                "D3DSCache",
                r"NVIDIA\DXCache",
                r"NVIDIA\GLCache",
                r"AMD\DxCache",
            ] {
                add(local.join(name), true, all)
            }
        }
        "package" => {
            for name in ["npm-cache", r"pip\cache", r"Yarn\Cache"] {
                add(local.join(name), true, all)
            }
        }
        "crash" => {
            for root in [
                local.join("CrashDumps"),
                windows.join("Minidump"),
                local.join(r"Microsoft\Windows\WER"),
                env_path("ProgramData").join(r"Microsoft\Windows\WER"),
            ] {
                add(root, true, all);
            }
            add(windows, false, |n| n == "memory.dmp");
        }
        "browser" | "chrome" | "edge" => {
            for (name, base) in [
                ("chrome", r"Google\Chrome\User Data"),
                ("edge", r"Microsoft\Edge\User Data"),
            ] {
                if key != "browser" && key != name {
                    continue;
                }
                for profile in directories(&local.join(base)) {
                    let name = profile.file_name().unwrap().to_string_lossy();
                    if name != "Default" && !name.starts_with("Profile ") {
                        continue;
                    }
                    if key == "browser" {
                        for sub in ["Cache", "Code Cache", "GPUCache"] {
                            add(profile.join(sub), true, all);
                        }
                    } else {
                        add(profile, false, history);
                    }
                }
            }
        }
        "recent" => {
            let recent = env_path("APPDATA").join(r"Microsoft\Windows\Recent");
            for dir in [
                recent.join("AutomaticDestinations"),
                recent.join("CustomDestinations"),
                recent,
            ] {
                add(dir, false, all);
            }
        }
        _ => return Err("未知清理类别".into()),
    }
    Ok(stats)
}

#[tauri::command]
pub async fn clean_category(key: String, remove: bool) -> Result<Stats, String> {
    tauri::async_runtime::spawn_blocking(move || category(&key, remove))
        .await
        .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct ChatFolder {
    app: &'static str,
    path: PathBuf,
}
static CHAT: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Default::default);

#[tauri::command]
pub async fn chat_folders(
    app: tauri::AppHandle,
    custom: Vec<PathBuf>,
) -> Result<Vec<ChatFolder>, String> {
    let docs = app.path().document_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut roots = vec![
            (docs.join("WeChat Files"), "微信"),
            (docs.join("xwechat_files"), "微信"),
            (docs.join("Tencent Files"), "QQ"),
        ];
        roots.extend(
            custom
                .into_iter()
                .filter(|d| picked(d))
                .map(|d| (d, "自定义")),
        );
        let mut rows = Vec::new();
        let mut allowed = HashSet::new();
        for (root, app) in roots {
            for account in directories(&root) {
                let mut dirs = Vec::new();
                let name = account
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .to_lowercase();
                if !matches!(
                    name.as_str(),
                    "applet" | "wmpf" | "all users" | "all_users" | "allusers"
                ) {
                    for sub in directories(&account) {
                        let name = sub.file_name().unwrap().to_string_lossy().to_lowercase();
                        if matches!(name.as_str(), "filestorage" | "msg" | "nt_qq") {
                            dirs.extend(directories(&sub));
                        } else {
                            dirs.push(sub);
                        }
                    }
                }
                if dirs.is_empty() {
                    dirs.push(account);
                }
                for path in dirs {
                    if allowed.insert(path.clone()) {
                        rows.push(ChatFolder { app, path });
                    }
                }
            }
        }
        *CHAT.lock().unwrap() = allowed;
        rows
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn clean_chat(dir: PathBuf) -> Result<Stats, String> {
    if !CHAT.lock().unwrap().remove(&dir) {
        return Err("请先扫描并选择目录".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut stats = Stats::default();
        visit(&dir, true, all, true, &mut stats);
        stats
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn remove_empty(paths: Vec<PathBuf>) -> Result<Vec<PathBuf>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        paths
            .into_iter()
            .filter(|p| plain(p) && fs::remove_dir(p).is_ok())
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn recycle(paths: Vec<String>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let valid: Vec<_> = paths
            .into_iter()
            .filter(|p| {
                let path = Path::new(p);
                plain(path) && path.is_file()
            })
            .collect();
        let mut removed = vec![];
        for chunk in valid.chunks(32) {
            if let Ok(mut files) = crate::system::send_to_bin(chunk) {
                removed.append(&mut files);
            }
        }
        removed
    })
    .await
    .map_err(|e| e.to_string())
}

static SHRED: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Default::default);

#[tauri::command]
pub async fn pick_shred_files() -> serde_json::Value {
    let mut total = 0;
    let mut files = HashSet::new();
    let chosen = rfd::AsyncFileDialog::new()
        .set_title("选择要粉碎的文件（不可恢复）")
        .pick_files()
        .await;
    for item in chosen.unwrap_or_default() {
        let path = item.path();
        if plain(path) && path.is_file() && files.insert(path.to_owned()) {
            total += path.metadata().map(|m| m.len()).unwrap_or(0);
        }
    }
    let response = serde_json::json!({"files":files,"total":total});
    *SHRED.lock().unwrap() = files;
    response
}

#[tauri::command]
pub async fn shred(path: PathBuf) -> Result<(), String> {
    if !SHRED.lock().unwrap().remove(&path) || !plain(&path) {
        return Err("请先选择普通文件".into());
    }
    tauri::async_runtime::spawn_blocking(move || -> std::io::Result<()> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .share_mode(0)
            .open(&path)?;
        let mut remaining = file.metadata()?.len();
        let zeros = vec![0; 1024 * 1024];
        while remaining > 0 {
            let n = remaining.min(zeros.len() as u64);
            file.write_all(&zeros[..n as usize])?;
            remaining -= n;
        }
        file.sync_all()?;
        drop(file);
        fs::remove_file(path)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn filtered_cleanup_stays_inside_root() {
        let root = tempfile::tempdir().unwrap();
        let sibling = tempfile::tempdir().unwrap();
        fs::write(sibling.path().join("iconcache_1.db"), b"safe").unwrap();
        junction::create(sibling.path(), root.path().join("link")).unwrap();
        fs::write(root.path().join("iconcache_2.db"), b"ab").unwrap();
        fs::write(root.path().join("keep.txt"), b"abc").unwrap();
        for remove in [false, true] {
            let mut stats = Stats::default();
            visit(root.path(), true, icon, remove, &mut stats);
            assert_eq!((stats.count, stats.size), (1, 2));
            assert_eq!(root.path().join("iconcache_2.db").exists(), !remove);
            assert!(sibling.path().join("iconcache_1.db").exists());
            assert!(root.path().join("keep.txt").exists());
        }
        junction::delete(root.path().join("link")).unwrap();
    }
    #[test]
    fn arbitrary_categories_rejected() {
        assert!(category(r"C:\", false).is_err());
    }
}
