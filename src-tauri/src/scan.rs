//! 本地磁盘扫描。原生遍历、采样和比对均在阻塞线程池执行，WebView 只接收进度和结果。
use std::{
    cmp::Reverse,
    collections::{hash_map::Entry, BinaryHeap, HashMap},
    fs::{self, File, Metadata, ReadDir},
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock, Mutex,
    },
    time::{Duration, Instant, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{async_runtime::spawn_blocking, Emitter};

type Jobs = HashMap<String, Arc<AtomicBool>>;
static JOBS: LazyLock<Mutex<Jobs>> = LazyLock::new(Mutex::default);

#[derive(Copy, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ScanKind {
    Size,
    Empty,
    Tree,
    Large,
    Duplicates,
}

#[derive(Default, Serialize)]
pub struct Report {
    files: u64,
    bytes: u64,
    skipped: u64,
    cancelled: bool,
    dirs: Vec<Directory>,
    empty: Vec<PathBuf>,
    large: Vec<LargeFile>,
    groups: Vec<Group>,
    matched: usize,
    wasted: u64,
}

// 只存父目录下标和本级目录名，避免逐层克隆路径和递归序列化。
#[derive(Default, Serialize)]
struct Directory {
    parent: Option<usize>,
    name: String,
    size: u64,
    direct: u64,
    files: u64,
}

#[derive(Serialize, Eq, PartialEq, Ord, PartialOrd)]
struct LargeFile {
    size: u64,
    p: PathBuf,
    mtime: u64,
    protected: bool,
    installer: bool,
}

#[derive(Serialize)]
struct Group {
    size: u64,
    paths: Vec<PathBuf>,
}

impl Group {
    fn wasted(&self) -> u64 {
        self.size.saturating_mul((self.paths.len() - 1) as u64)
    }
}

#[derive(Clone, Serialize)]
struct Progress<'a> {
    id: &'a str,
    files: u64,
    matched: usize,
    checked: usize,
    total: usize,
}

#[tauri::command]
pub fn cancel_scan(id: String) {
    if let Some(cancel) = JOBS.lock().unwrap().get(&id) {
        cancel.store(true, Ordering::Relaxed);
    }
}

#[tauri::command]
pub async fn scan_disk(
    window: tauri::WebviewWindow,
    id: String,
    root: PathBuf,
    kind: ScanKind,
    min: u64,
) -> Result<Report, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    match JOBS.lock().unwrap().entry(id.clone()) {
        Entry::Occupied(_) => return Err("扫描任务 ID 重复".into()),
        Entry::Vacant(entry) => entry.insert(cancel.clone()),
    };
    let task_id = id.clone();
    let result = spawn_blocking(move || {
        let mut last = Instant::now();
        scan(&root, kind, min, &cancel, |report, checked, total| {
            if last.elapsed() >= Duration::from_millis(200) {
                last = Instant::now();
                let _ = window.emit(
                    "scan-progress",
                    Progress {
                        id: &task_id,
                        files: report.files,
                        matched: report.matched,
                        checked,
                        total,
                    },
                );
            }
        })
    })
    .await;
    JOBS.lock().unwrap().remove(&id);
    result.map_err(|e| e.to_string())?
}

fn is_link(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    meta.is_symlink()
}

fn system_path(path: &Path, windows: &Path) -> bool {
    let mut parts = path.components();
    windows.components().all(|part| {
        parts
            .next()
            .is_some_and(|p| p.as_os_str().eq_ignore_ascii_case(part.as_os_str()))
    })
}

struct Frame {
    path: PathBuf,
    entries: ReadDir,
    empty: bool,
    index: usize,
}

fn scan(
    root: &Path,
    kind: ScanKind,
    min: u64,
    cancel: &AtomicBool,
    mut progress: impl FnMut(&Report, usize, usize),
) -> Result<Report, String> {
    use ScanKind::*;
    if !root.is_absolute() {
        return Err("请选择绝对路径".into());
    }
    let meta = root.symlink_metadata().map_err(|e| e.to_string())?;
    if !meta.is_dir() || is_link(&meta) {
        return Err("请选择非链接目录".into());
    }
    let mut stack = vec![Frame {
        path: root.to_owned(),
        entries: fs::read_dir(root).map_err(|e| e.to_string())?,
        empty: true,
        index: 0,
    }];
    let mut result = Report::default();
    if kind == Tree {
        result.dirs.push(Directory::default());
    }
    let windows = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let mut largest = BinaryHeap::new();
    let mut by_size = HashMap::<u64, Vec<PathBuf>>::new();

    // 后序遍历。读不到的目录或重解析点不得被当成空目录，清理时先处理子目录。
    while let Some(frame) = stack.last_mut() {
        if cancel.load(Ordering::Relaxed) {
            result.cancelled = true;
            break;
        }
        progress(&result, 0, 0);
        let Some(entry) = frame.entries.next() else {
            let finished = stack.pop().unwrap();
            if let Some(parent) = stack.last_mut() {
                parent.empty &= finished.empty;
                if kind == Empty && finished.empty {
                    result.empty.push(finished.path);
                }
                if kind == Tree {
                    let size = result.dirs[finished.index].size;
                    let parent = &mut result.dirs[parent.index];
                    parent.size = parent.size.saturating_add(size);
                }
            }
            continue;
        };
        let entry = entry.and_then(|e| Ok((e.metadata()?, e)));
        let (meta, entry) = match entry {
            Ok((m, e)) if !is_link(&m) && e.file_name().to_str().is_some() => (m, e),
            _ => {
                frame.empty = false;
                result.skipped += 1;
                continue;
            }
        };
        if meta.is_dir() {
            let path = entry.path();
            if kind == Large && system_path(&path, &windows) {
                continue;
            }
            let Ok(entries) = fs::read_dir(&path) else {
                frame.empty = false;
                result.skipped += 1;
                continue;
            };
            let index = result.dirs.len();
            if kind == Tree {
                result.dirs.push(Directory {
                    name: entry.file_name().to_string_lossy().into_owned(),
                    parent: Some(frame.index),
                    ..Directory::default()
                });
            }
            stack.push(Frame {
                path,
                entries,
                empty: true,
                index,
            });
            continue;
        }
        frame.empty = false;
        if !meta.is_file() {
            continue;
        }
        let size = meta.len();
        result.files += 1;
        result.bytes = result.bytes.saturating_add(size);
        match kind {
            Tree => {
                let dir = &mut result.dirs[frame.index];
                dir.files += 1;
                dir.size = dir.size.saturating_add(size);
                dir.direct = dir.direct.saturating_add(size);
            }
            Large if size >= min && !system_path(&frame.path, &windows) => {
                result.matched += 1;
                largest.push(Reverse(LargeFile {
                    p: entry.path(),
                    size,
                    protected: false,
                    installer: false,
                    mtime: meta
                        .modified()
                        .ok()
                        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                        .map_or(0, |d| d.as_millis() as u64),
                }));
                if largest.len() > 500 {
                    largest.pop();
                }
            }
            Duplicates if size >= min => by_size.entry(size).or_default().push(entry.path()),
            _ => {}
        }
    }

    result.large = largest.into_sorted_vec().into_iter().map(|f| f.0).collect();
    for file in &mut result.large {
        file.protected = crate::cleanup::junk::protected(&file.p);
        file.installer = crate::cleanup::junk::requires_review(&file.p);
    }
    if kind == Duplicates && !result.cancelled {
        find_duplicates(by_size, &mut result, cancel, &mut progress);
    }
    Ok(result)
}

fn find_duplicates(
    by_size: HashMap<u64, Vec<PathBuf>>,
    report: &mut Report,
    cancel: &AtomicBool,
    progress: &mut impl FnMut(&Report, usize, usize),
) {
    let total = by_size.values().filter(|v| v.len() > 1).map(Vec::len).sum();
    let mut checked = 0;
    let mut buffer = vec![0; 256 * 1024];
    for (size, paths) in by_size.into_iter().filter(|(_, v)| v.len() > 1) {
        let mut hashes = HashMap::<[u8; 32], Vec<PathBuf>>::new();
        for path in paths {
            if cancel.load(Ordering::Relaxed) {
                report.cancelled = true;
                return;
            }
            progress(report, checked, total);
            match sample(&path, size, &mut buffer) {
                Ok(hash) => hashes.entry(hash).or_default().push(path),
                Err(_) => report.skipped += 1,
            }
            checked += 1;
        }
        for mut paths in hashes.into_values().filter(|v| v.len() > 1) {
            paths.sort_unstable();
            let group = Group { size, paths };
            report.wasted = report.wasted.saturating_add(group.wasted());
            report.groups.push(group);
        }
    }
    report
        .groups
        .sort_unstable_by_key(|group| Reverse(group.wasted()));
    report.matched = report.groups.len();
    report.groups.truncate(200);
}

// 查重阶段采样前 256 KiB 与末 64 KiB。只需分组候选，完整内容在回收前复核。
fn sample(path: &Path, size: u64, buffer: &mut [u8]) -> io::Result<[u8; 32]> {
    let mut file = open_regular(path, size)?;
    let head = size.min(buffer.len() as u64) as usize;
    file.read_exact(&mut buffer[..head])?;
    let mut hash = Sha256::new();
    hash.update(&buffer[..head]);
    let tail = (size - head as u64).min(64 * 1024) as usize;
    if tail > 0 {
        file.seek(SeekFrom::End(-(tail as i64)))?;
        file.read_exact(&mut buffer[..tail])?;
        hash.update(&buffer[..tail]);
    }
    Ok(hash.finalize().into())
}

fn open_regular(path: &Path, size: u64) -> io::Result<File> {
    let mut options = File::options();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
        };
        options
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(not(windows))]
    if path.symlink_metadata()?.is_symlink() {
        return Err(io::Error::other("跳过符号链接"));
    }
    let file = options.open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || is_link(&meta) || meta.len() != size {
        return Err(io::Error::other("文件类型或大小已改变"));
    }
    Ok(file)
}

fn identical(keep: &Path, candidate: &Path, size: u64) -> io::Result<bool> {
    if keep.as_os_str().eq_ignore_ascii_case(candidate.as_os_str()) {
        return Ok(false);
    }
    let mut a = open_regular(keep, size)?;
    let mut b = open_regular(candidate, size)?;
    let mut left = vec![0; 1024 * 1024];
    let mut right = vec![0; left.len()];
    let mut remaining = size;
    while remaining > 0 {
        let chunk = remaining.min(left.len() as u64) as usize;
        a.read_exact(&mut left[..chunk])?;
        b.read_exact(&mut right[..chunk])?;
        if left[..chunk] != right[..chunk] {
            return Ok(false);
        }
        remaining -= chunk as u64;
    }
    Ok(true)
}

#[tauri::command]
pub async fn verify_duplicates(
    pairs: Vec<(PathBuf, PathBuf, u64)>,
) -> Result<Vec<PathBuf>, String> {
    spawn_blocking(move || {
        pairs
            .into_iter()
            .filter_map(|(keep, candidate, size)| {
                identical(&keep, &candidate, size)
                    .unwrap_or(false)
                    .then_some(candidate)
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn run(root: &Path, kind: ScanKind, min: u64) -> Report {
        scan(root, kind, min, &AtomicBool::new(false), |_, _, _| {}).unwrap()
    }

    #[test]
    fn tree_and_size_agree_on_nested_files() {
        let temp = tempdir().unwrap();
        let root = temp.path();
        fs::create_dir(root.join("照片")).unwrap();
        fs::write(root.join("a"), b"12").unwrap();
        fs::write(root.join("照片/b"), b"345").unwrap();
        let tree = run(root, ScanKind::Tree, 0);
        assert_eq!(tree.files, 2);
        assert_eq!(tree.dirs.len(), 2);
        assert_eq!(tree.dirs[0].size, 5);
        assert_eq!(tree.dirs[0].direct, 2);
        assert_eq!(tree.dirs[1].parent, Some(0));
        assert_eq!(tree.dirs[1].size, 3);
        assert_eq!(tree.dirs[1].name, "照片");
        assert_eq!(run(root, ScanKind::Size, 0).bytes, 5);
    }

    #[test]
    fn empty_dirs_exclude_root_and_zero_byte_files_and_list_children_first() {
        let temp = tempdir().unwrap();
        let root = temp.path();
        fs::create_dir_all(root.join("foo/bar")).unwrap();
        let expected = vec![root.join("foo/bar"), root.join("foo")];
        assert_eq!(run(root, ScanKind::Empty, 0).empty, expected);
        fs::create_dir(root.join("baz")).unwrap();
        fs::write(root.join("baz/zero"), b"").unwrap();
        assert_eq!(run(root, ScanKind::Empty, 0).empty, expected);
    }

    #[cfg(windows)]
    #[test]
    fn junctions_are_not_followed_or_marked_empty() {
        let temp = tempdir().unwrap();
        let root = temp.path();
        let target = tempdir().unwrap();
        fs::write(target.path().join("hidden"), b"abc").unwrap();
        fs::create_dir(root.join("container")).unwrap();
        let link = root.join("container/link");
        junction::create(target.path(), &link).unwrap();
        let result = run(root, ScanKind::Empty, 0);
        assert!(result.empty.is_empty());
        assert_eq!(result.files, 0);
        assert_eq!(result.skipped, 1);
        assert!(scan(
            &link,
            ScanKind::Size,
            0,
            &AtomicBool::new(false),
            |_, _, _| {}
        )
        .is_err());
        junction::delete(link).unwrap();
    }

    #[test]
    fn large_files_use_threshold_and_descending_sizes() {
        let temp = tempdir().unwrap();
        for n in [3, 7, 2, 1] {
            fs::write(temp.path().join(n.to_string()), vec![0; n]).unwrap();
        }
        let found = run(temp.path(), ScanKind::Large, 3);
        assert_eq!(found.matched, 2);
        assert_eq!(found.large[0].size, 7);
        assert_eq!(found.large[1].size, 3);
    }

    #[test]
    fn partial_hash_matches_are_verified_by_full_content() {
        let temp = tempdir().unwrap();
        let a = temp.path().join("a");
        let b = temp.path().join("b");
        let c = temp.path().join("c");
        let size = 2 * 1024 * 1024;
        let mut data = vec![0; size];
        fs::write(&a, &data).unwrap();
        fs::write(&b, &data).unwrap();
        data[size / 2] = 1;
        fs::write(&c, &data).unwrap();
        let result = run(temp.path(), ScanKind::Duplicates, 1);
        assert_eq!(result.groups.len(), 1);
        assert_eq!(result.groups[0].paths.len(), 3);
        assert!(identical(&a, &b, size as u64).unwrap());
        assert!(!identical(&a, &c, size as u64).unwrap());
        assert!(!identical(&a, &a, size as u64).unwrap());
        fs::write(&b, b"changed").unwrap();
        assert!(identical(&a, &b, size as u64).is_err());
    }

    #[test]
    fn cancellation_is_observed_during_traversal_and_sampling() {
        let temp = tempdir().unwrap();
        fs::write(temp.path().join("a"), b"abc").unwrap();
        fs::write(temp.path().join("b"), b"abc").unwrap();
        for hashing in [false, true] {
            let stop = AtomicBool::new(false);
            let result = scan(
                temp.path(),
                ScanKind::Duplicates,
                1,
                &stop,
                |_, _, total| {
                    if !hashing || total > 0 {
                        stop.store(true, Ordering::Relaxed);
                    }
                },
            )
            .unwrap();
            assert!(result.cancelled);
            assert!(result.groups.is_empty());
        }
    }
}
