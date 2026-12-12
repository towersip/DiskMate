//! Junk scans stay in memory. The webview receives totals and one page at a time.
//! Cleanup accepts only selections from the most recent scan of a known category.
use super::{all, browser_profiles, directories, env_path, icon, plain, walk, Stats};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    os::windows::{ffi::OsStrExt, fs::MetadataExt},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU32, Ordering},
        LazyLock, Mutex,
    },
    time::{Duration, SystemTime},
};
use tauri::Manager;
use windows_sys::Win32::UI::Shell::{
    SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NORECURSION,
    FOF_NO_CONNECTED_ELEMENTS, FOF_WANTNUKEWARNING, FO_DELETE, SHFILEOPSTRUCTW,
};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Installers,
    AppUpdates,
    Updates,
    Maintenance,
    UserTemp,
    SystemTemp,
    Icons,
    Browser,
    Crash,
    Logs,
    Graphics,
    Package,
}

impl Kind {
    fn read_only(self) -> bool {
        matches!(self, Self::Updates | Self::Maintenance)
    }

    fn individual(self) -> bool {
        matches!(self, Self::Installers | Self::AppUpdates)
    }

    fn needs_age(self) -> bool {
        matches!(self, Self::UserTemp | Self::SystemTemp | Self::AppUpdates)
    }
}

struct Roots {
    local: PathBuf,
    windows: PathBuf,
    data: PathBuf,
    programs: PathBuf,
    personal: Vec<PathBuf>,
}

impl Roots {
    #[cfg(any(test, debug_assertions))]
    fn sample(base: &Path) -> Self {
        Self {
            local: base.join("Local"),
            windows: base.join("Windows"),
            data: base.join("ProgramData"),
            programs: base.join("Programs"),
            personal: vec![base.join("Downloads"), base.join("Desktop")],
        }
    }

    fn new(app: &tauri::AppHandle) -> Self {
        #[cfg(debug_assertions)]
        if std::env::var_os("DISKMATE_USER_DATA_DIR").is_some() {
            return Self::sample(&crate::data_dir().join("junk-fixture"));
        }
        Self {
            local: env_path("LOCALAPPDATA"),
            windows: env_path("SystemRoot"),
            data: env_path("ProgramData"),
            programs: env_path("ProgramFiles(x86)"),
            personal: [app.path().download_dir(), app.path().desktop_dir()]
                .into_iter()
                .flatten()
                .collect(),
        }
    }
}

// A file name is only a hint. In particular, never bulk-select an EXE.
fn installer(name: &str) -> bool {
    matches!(
        name.rsplit_once('.').map(|(_, ext)| ext),
        Some("msi" | "msp" | "msix" | "msixbundle" | "appx" | "appxbundle" | "msu" | "iso")
    ) || (name.ends_with(".exe")
        && ["setup", "install", "update", "安装", "升级", "更新"]
            .iter()
            .any(|hint| name.contains(hint))
        && !["uninst", "portable", "卸载", "便携", "免安装"]
            .iter()
            .any(|hint| name.contains(hint)))
}

fn update_payload(name: &str) -> bool {
    matches!(
        name.rsplit_once('.').map(|(_, ext)| ext),
        Some("exe" | "msi" | "msix" | "nupkg" | "cab" | "zip" | "7z" | "msp")
    )
}

pub(crate) fn requires_review(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let name = name.to_ascii_lowercase();
    if installer(&name) {
        return true;
    }
    if !update_payload(&name) {
        return false;
    }
    let location = path
        .to_string_lossy()
        .replace('/', r"\")
        .to_ascii_lowercase();
    [
        r"-updater\pending\",
        r"\squirreltemp\",
        r"\google\update\download\",
        r"\microsoft\edgeupdate\download\",
    ]
    .iter()
    .any(|part| location.contains(part))
}

fn scan(kind: Kind, roots: &Roots) -> (Vec<Item>, u64) {
    use Kind::*;
    let Roots {
        local,
        windows,
        data,
        programs,
        personal,
    } = roots;
    let now = SystemTime::now();
    let mut stats = Stats::default();
    let mut files = Vec::new();
    let mut add = |root: PathBuf, recursive, filter: fn(&str) -> bool| {
        walk(&root, recursive, false, &mut stats, |path, meta, stats| {
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                stats.failed += 1;
                return;
            };
            if meta.len() == 0 || !filter(&name.to_ascii_lowercase()) {
                return;
            }
            let old = meta
                .modified()
                .ok()
                .and_then(|t| now.duration_since(t).ok())
                .is_some_and(|age| age >= Duration::from_secs(7 * 86400));
            files.push(Item {
                path,
                size: meta.len(),
                written: meta.last_write_time(),
                created: meta.creation_time(),
                eligible: !kind.read_only() && (!kind.needs_age() || old),
            });
        });
    };
    match kind {
        Installers => {
            for (index, dir) in personal.iter().enumerate() {
                if !personal[..index]
                    .iter()
                    .any(|d| d.as_os_str().eq_ignore_ascii_case(dir.as_os_str()))
                    && !protected(dir)
                {
                    add(dir.clone(), false, installer);
                }
            }
        }
        AppUpdates => {
            for dir in directories(local) {
                if dir
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .to_ascii_lowercase()
                    .ends_with("-updater")
                {
                    add(dir.join("pending"), false, update_payload);
                    add(dir, false, |n| n == "installer.exe");
                }
            }
            add(local.join("SquirrelTemp"), false, update_payload);
            // Keep recognizable setup payloads out of permanent Temp cleanup.
            for root in [local, windows] {
                add(root.join("Temp"), true, installer);
            }
            for root in [local, programs, data] {
                for sub in [r"Google\Update\Download", r"Microsoft\EdgeUpdate\Download"] {
                    add(root.join(sub), true, update_payload);
                }
            }
        }
        Updates => add(windows.join(r"SoftwareDistribution\Download"), true, all),
        Maintenance => {
            add(windows.join("Installer"), true, all);
            add(data.join("Package Cache"), true, all);
        }
        UserTemp | SystemTemp => {
            let base = if kind == UserTemp { local } else { windows };
            add(base.join("Temp"), true, |n| !installer(n));
        }
        Icons => add(local.join(r"Microsoft\Windows\Explorer"), false, icon),
        Browser => {
            for profile in browser_profiles(local, "browser") {
                for sub in ["Cache", "Code Cache", "GPUCache"] {
                    add(profile.join(sub), true, all);
                }
            }
        }
        Logs => {
            for name in ["Logs", "Panther"] {
                add(windows.join(name), true, all);
            }
        }
        Graphics => {
            for name in [
                "D3DSCache",
                r"NVIDIA\DXCache",
                r"NVIDIA\GLCache",
                r"AMD\DxCache",
            ] {
                add(local.join(name), true, all);
            }
        }
        Package => {
            for name in ["npm-cache", r"pip\cache", r"Yarn\Cache"] {
                add(local.join(name), true, all);
            }
        }
        Crash => {
            for root in [
                local.join("CrashDumps"),
                windows.join("Minidump"),
                local.join(r"Microsoft\Windows\WER"),
                data.join(r"Microsoft\Windows\WER"),
            ] {
                add(root, true, all);
            }
            add(windows.clone(), false, |n| n == "memory.dmp");
        }
    }
    files.sort_unstable_by_key(|f| std::cmp::Reverse(f.size));
    (files, stats.failed)
}

pub fn protected(path: &Path) -> bool {
    let windows = env_path("SystemRoot");
    let data = env_path("ProgramData");
    [
        windows.join("Installer"),
        windows.join(r"SoftwareDistribution\Download"),
        data.join("Package Cache"),
    ]
    .iter()
    .any(|root| {
        path.ancestors()
            .any(|p| p.as_os_str().eq_ignore_ascii_case(root.as_os_str()))
    })
}

struct Item {
    path: PathBuf,
    size: u64,
    written: u64,
    created: u64,
    eligible: bool,
}

impl Item {
    fn unchanged(&self) -> bool {
        plain(&self.path)
            && self.path.symlink_metadata().is_ok_and(|m| {
                m.is_file()
                    && m.len() == self.size
                    && m.last_write_time() == self.written
                    && m.creation_time() == self.created
                    && m.file_attributes() & 0x400 == 0
            })
    }
}

struct Snapshot {
    id: u32,
    files: Vec<Item>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    id: u32,
    size: u64,
    count: usize,
    eligible_size: u64,
    eligible_count: usize,
    failed: u64,
}

#[derive(Serialize)]
pub struct Detail {
    index: usize,
    path: PathBuf,
    size: u64,
    mtime: u64,
    eligible: bool,
}

static SCANS: LazyLock<Mutex<HashMap<Kind, Snapshot>>> = LazyLock::new(Default::default);
static NEXT_ID: AtomicU32 = AtomicU32::new(1);
const EXPIRED: &str = "文件列表已失效，请重新扫描";

fn measure(key: Kind, roots: &Roots) -> Summary {
    let (files, failed) = scan(key, roots);
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let result = Summary {
        id,
        size: files.iter().map(|f| f.size).sum(),
        count: files.len(),
        eligible_size: files.iter().filter(|f| f.eligible).map(|f| f.size).sum(),
        eligible_count: files.iter().filter(|f| f.eligible).count(),
        failed,
    };
    SCANS.lock().unwrap().insert(key, Snapshot { id, files });
    result
}

#[tauri::command]
pub async fn scan_junk(app: tauri::AppHandle, key: Kind) -> Result<Summary, String> {
    tauri::async_runtime::spawn_blocking(move || measure(key, &Roots::new(&app)))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn junk_page(key: Kind, id: u32, offset: usize) -> Result<Vec<Detail>, String> {
    let scans = SCANS.lock().unwrap();
    let snapshot = scans.get(&key).filter(|s| s.id == id).ok_or(EXPIRED)?;
    Ok(snapshot
        .files
        .iter()
        .enumerate()
        .skip(offset)
        .take(30)
        .map(|(index, f)| Detail {
            index,
            path: f.path.clone(),
            size: f.size,
            eligible: f.eligible,
            // FILETIME counts 100 ns intervals since 1601.
            mtime: (f.written / 10_000).saturating_sub(11_644_473_600_000),
        })
        .collect())
}

// Ask Windows to recycle one reviewed local file. Keep the shell warning if
// recycling is unavailable. Never retry a failed operation as a permanent delete.
fn recycle_one(path: &Path) -> bool {
    let mut from: Vec<_> = path.as_os_str().encode_wide().collect();
    if from.len() >= 260 || from.get(1) != Some(&(b':' as u16)) {
        return false;
    }
    from.extend([0, 0]);
    let mut op = SHFILEOPSTRUCTW {
        wFunc: FO_DELETE,
        pFrom: from.as_ptr(),
        fFlags: (FOF_ALLOWUNDO
            | FOF_NOCONFIRMATION
            | FOF_WANTNUKEWARNING
            | FOF_NO_CONNECTED_ELEMENTS
            | FOF_NORECURSION) as u16,
        ..Default::default()
    };
    // The double-NUL-terminated absolute path remains alive for the synchronous call.
    let result = unsafe { SHFileOperationW(&mut op) };
    result == 0 && op.fAnyOperationsAborted == 0 && matches!(path.try_exists(), Ok(false))
}

fn clean(key: Kind, id: u32, select_all: bool, indices: HashSet<usize>) -> Result<Stats, String> {
    if key.read_only() || (key.individual() && select_all) {
        return Err("此类别不支持整类清理".into());
    }
    let snapshot = {
        let mut scans = SCANS.lock().unwrap();
        let s = scans.get(&key).filter(|s| s.id == id).ok_or(EXPIRED)?;
        if indices
            .iter()
            .any(|&i| !s.files.get(i).is_some_and(|f| f.eligible))
        {
            return Err("所选文件无效或受保护".into());
        }
        scans.remove(&key).unwrap()
    };
    let mut stats = Stats::default();
    for (index, file) in snapshot.files.into_iter().enumerate() {
        // In all-selected mode the indices identify user exclusions.
        if !file.eligible || select_all == indices.contains(&index) {
            continue;
        }
        let removed = file.unchanged()
            && if key.individual() {
                !protected(&file.path) && recycle_one(&file.path)
            } else {
                fs::remove_file(&file.path).is_ok()
            };
        if removed {
            stats.size += file.size;
            stats.count += 1;
        } else {
            stats.failed += 1;
        }
    }
    Ok(stats)
}

#[tauri::command]
pub async fn clean_junk(
    key: Kind,
    id: u32,
    select_all: bool,
    indices: HashSet<usize>,
) -> Result<Stats, String> {
    tauri::async_runtime::spawn_blocking(move || clean(key, id, select_all, indices))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use Kind::*;

    fn sample(base: &Path, name: &str, size: usize, days: u64) -> PathBuf {
        let path = base.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, vec![42; size]).unwrap();
        let modified = SystemTime::now() - Duration::from_secs(days * 86400);
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        path
    }

    #[test]
    fn personal_installers_are_hints_not_bulk_deletes() {
        let dir = tempfile::tempdir().unwrap();
        let mut roots = Roots::sample(dir.path());
        roots.personal.push(roots.personal[0].clone());
        for n in [
            "app-Setup.EXE",
            "x.mSi",
            "镜像.ISO",
            "安装程序.exe",
            "app.msixbundle",
        ] {
            sample(&roots.personal[0], n, 1, 1);
        }
        for n in [
            "photo.exe",
            "portable-setup.exe",
            "uninstall.exe",
            "a.zip",
            "setup.exe.tmp",
            r"src\setup.exe",
        ] {
            sample(&roots.personal[0], n, 10, 30);
        }
        sample(&roots.personal[1], "desktop.appx", 100, 0);
        let result = measure(Installers, &roots);
        assert_eq!((result.count, result.size), (6, 105));
        let page = junk_page(Installers, result.id, 0).unwrap();
        assert_eq!(page[0].size, 100);
        assert!(clean(Installers, result.id, true, HashSet::new()).is_err());
        assert!(clean(Installers, result.id, false, [999].into()).is_err());
        assert!(page.iter().all(|f| f.path.is_file()));
    }

    #[test]
    fn old_update_payloads_only_and_no_double_counting_temp() {
        let dir = tempfile::tempdir().unwrap();
        let roots = Roots::sample(dir.path());
        sample(&roots.local, r"Demo-Updater\pending\app.exe", 200, 6);
        sample(&roots.local, r"Demo-Updater\pending\info.json", 13, 8);
        sample(&roots.local, r"Demo-Updater\installer.exe", 100, 8);
        sample(&roots.local, r"Demo-Updater\unrelated.exe", 2, 8);
        sample(&roots.local, r"SquirrelTemp\app.nupkg", 13, 9);
        sample(&roots.local, r"Temp\WinGet\demo\setup.exe", 32, 8);
        sample(&roots.local, r"Temp\current.bin", 8, 0);
        let pending = measure(AppUpdates, &roots);
        assert_eq!((pending.size, pending.eligible_size), (345, 145));
        assert!(clean(AppUpdates, pending.id, false, [0].into()).is_err());
        assert!(clean(AppUpdates, pending.id, true, HashSet::new()).is_err());
        let temp = measure(UserTemp, &roots);
        assert_eq!((temp.size, temp.eligible_size), (8, 0));
        assert_eq!(
            clean(UserTemp, temp.id, true, HashSet::new())
                .unwrap()
                .count,
            0
        );
    }

    #[test]
    fn system_maintenance_is_read_only_in_both_apis() {
        let dir = tempfile::tempdir().unwrap();
        let roots = Roots::sample(dir.path());
        sample(&roots.windows, r"Installer\original.msi", 100, 90);
        sample(&roots.data, r"Package Cache\{guid}\setup.exe", 50, 90);
        sample(
            &roots.windows,
            r"SoftwareDistribution\Download\patch.cab",
            200,
            90,
        );
        for (key, size) in [(Maintenance, 150), (Updates, 200)] {
            let s = measure(key, &roots);
            assert_eq!((s.size, s.eligible_count), (size, 0));
            assert!(clean(key, s.id, false, [0].into()).is_err());
            assert!(clean(key, s.id, true, HashSet::new()).is_err());
        }
        assert!(super::super::category("updates", true).is_err());
        assert!(protected(
            &env_path("ProgramData").join(r"PACKAGE CACHE\{guid}\x.exe")
        ));
        assert!(!protected(
            &env_path("ProgramData").join(r"Package Cache copy\x.exe")
        ));
    }

    #[test]
    fn selection_is_paged_single_use_and_skips_changed_or_new_files() {
        let dir = tempfile::tempdir().unwrap();
        let roots = Roots::sample(dir.path());
        let cache = roots.local.join("D3DSCache");
        for i in 1..=32 {
            sample(&cache, &i.to_string(), i, 1);
        }
        let old = measure(Graphics, &roots);
        let s = measure(Graphics, &roots);
        assert!(junk_page(Graphics, old.id, 0).is_err());
        assert!(clean(Graphics, old.id, true, HashSet::new()).is_err());
        let page = junk_page(Graphics, s.id, 30).unwrap();
        assert_eq!((page.len(), page[0].index, page[0].size), (2, 30, 2));
        fs::write(cache.join("32"), b"changed").unwrap();
        sample(&cache, "new", 99, 0);
        let result = clean(Graphics, s.id, true, [30].into()).unwrap();
        assert_eq!((result.count, result.failed, result.size), (30, 1, 494));
        assert!(clean(Graphics, s.id, true, HashSet::new()).is_err());
        for name in ["32", "2", "new"] {
            assert!(cache.join(name).is_file());
        }
        let s = measure(Graphics, &roots);
        let result = clean(Graphics, s.id, false, [2].into()).unwrap();
        assert_eq!((result.count, result.size), (1, 2));
    }

    #[test]
    fn replaced_parent_junction_is_rejected_at_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let roots = Roots::sample(dir.path());
        let cache = roots.local.join("npm-cache");
        sample(&cache, r"sub\a", 10, 1);
        let s = measure(Package, &roots);
        fs::rename(cache.join("sub"), cache.join("moved")).unwrap();
        junction::create(cache.join("moved"), cache.join("sub")).unwrap();
        let result = clean(Package, s.id, true, HashSet::new()).unwrap();
        assert_eq!((result.count, result.failed), (0, 1));
        assert!(cache.join(r"moved\a").is_file());
        junction::delete(cache.join("sub")).unwrap();
    }
}
