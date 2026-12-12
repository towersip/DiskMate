use serde_json::{json, Value};
use std::{
    collections::HashSet,
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    process::Command,
    sync::{LazyLock, Mutex},
};
use tauri::Manager;
use windows_sys::Win32::{
    Foundation::FILETIME,
    System::{
        SystemInformation::{GetTickCount64, GlobalMemoryStatusEx, MEMORYSTATUSEX},
        Threading::GetSystemTimes,
    },
    UI::Shell::IsUserAnAdmin,
};

pub fn env_path(name: &str) -> PathBuf {
    PathBuf::from(env::var_os(name).unwrap_or_default())
}

pub fn data_dir() -> PathBuf {
    if cfg!(debug_assertions) {
        if let Some(dir) = env::var_os("DISKMATE_DATA_DIR") {
            return PathBuf::from(dir);
        }
    }
    env_path("ProgramData").join("DiskMate")
}

#[tauri::command]
pub fn usage() -> Value {
    let mut mem = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    let (mut idle, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    let ticks = |t: FILETIME| (u64::from(t.dwHighDateTime) << 32) + u64::from(t.dwLowDateTime);
    // All output buffers are initialized and valid for these synchronous Win32 calls.
    unsafe {
        GlobalMemoryStatusEx(&mut mem);
        GetSystemTimes(&mut idle, &mut kernel, &mut user);
    }
    json!({"total":mem.ullTotalPhys.max(1), "free":mem.ullAvailPhys, "idle":ticks(idle),
        "ticks":ticks(kernel)+ticks(user), "uptime":unsafe { GetTickCount64() } / 1000 })
}

#[tauri::command]
pub fn bootstrap() -> Value {
    let data = data_dir();
    let mut config = fs::read_to_string(data.join("config.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(s.trim_start_matches('\u{feff}')).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    if cfg!(debug_assertions) && env::var_os("DISKMATE_USER_DATA_DIR").is_some() {
        config["autoUpdate"] = json!(false);
    }
    let mut system = usage();
    system["admin"] = json!(unsafe { IsUserAnAdmin() != 0 });
    system["debug"] = json!(cfg!(debug_assertions));
    system["model"] = json!(env::var("PROCESSOR_IDENTIFIER").unwrap_or_default());
    system["threads"] = json!(std::thread::available_parallelism()
        .map(usize::from)
        .unwrap_or(1));
    json!({
        "config":config, "system":system, "PROGRAM_DATA":env_path("ProgramData"),
        "DM_DIR":data, "MOVES_FILE":data.join("moves.json"), "WIN_DIR":env_path("SystemRoot"),
        "SYS_DRIVE":format!("{}\\",env::var("SystemDrive").unwrap_or_else(|_| "C:".into())),
        "APPDATA":env_path("APPDATA"),
        "TEMP":env_path("LOCALAPPDATA").join("Temp")
    })
}

fn persist_config(data: &Path, config: &Value) -> std::io::Result<()> {
    if !config.is_object() {
        return Err(std::io::Error::other("配置格式错误"));
    }
    fs::create_dir_all(data)?;
    let mut tmp = tempfile::NamedTempFile::new_in(data)?;
    serde_json::to_writer_pretty(&mut tmp, config)?;
    tmp.as_file().sync_all()?;
    tmp.persist(data.join("config.json"))?;
    Ok(())
}

#[tauri::command]
pub fn save_config(config: Value) -> Result<(), String> {
    persist_config(&data_dir(), &config).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn toggle_devtools(window: tauri::WebviewWindow) {
    #[cfg(debug_assertions)]
    if window.is_devtools_open() {
        window.close_devtools();
    } else {
        window.open_devtools();
    }
    let _ = window;
}

static PICKED: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Default::default);
pub fn picked(path: &Path) -> bool {
    PICKED.lock().unwrap().contains(path)
}

#[tauri::command]
pub async fn pick_folder(title: String) -> Option<PathBuf> {
    let dir = rfd::AsyncFileDialog::new()
        .set_title(title)
        .pick_folder()
        .await?
        .path()
        .to_owned();
    PICKED.lock().unwrap().insert(dir.clone());
    Some(dir)
}

#[tauri::command]
pub async fn pick_files(title: String) -> Vec<PathBuf> {
    rfd::AsyncFileDialog::new()
        .set_title(title)
        .add_filter(
            "图片或视频",
            &[
                "jpg", "jpeg", "png", "gif", "webp", "bmp", "mp4", "webm", "mov", "avif",
            ],
        )
        .pick_file()
        .await
        .into_iter()
        .map(|file| file.path().to_owned())
        .collect()
}

#[tauri::command]
pub fn allow_background(app: tauri::AppHandle, path: PathBuf) -> Result<(), String> {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !path.is_absolute()
        || !matches!(
            ext.as_str(),
            "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "mp4" | "webm" | "mov" | "avif"
        )
        || !path.is_file()
    {
        return Err("背景路径无效".into());
    }
    app.asset_protocol_scope()
        .allow_file(path)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn exists(path: PathBuf) -> bool {
    path.is_absolute() && path.exists()
}

#[tauri::command]
pub fn list_names(dir: PathBuf) -> Vec<String> {
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .collect()
}

#[tauri::command]
pub fn save_report(dir: PathBuf, text: String) -> Result<(), String> {
    if !picked(&dir) {
        return Err("请重新选择目录".into());
    }
    let mut file = fs::File::create_new(dir.join("硬件配置清单.txt")).map_err(|e| e.to_string())?;
    file.write_all(text.as_bytes()).map_err(|e| e.to_string())
}

fn explorer() -> Command {
    Command::new(env_path("SystemRoot").join("explorer.exe"))
}

#[tauri::command]
pub fn explore(path: PathBuf, select: bool) -> Result<(), String> {
    if path == data_dir() {
        fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    }
    if !path.is_absolute() || !path.exists() {
        return Err("路径不存在".into());
    }
    let mut cmd = explorer();
    if select {
        cmd.arg("/select,");
    } else if !path.is_dir() && path != data_dir().join("battery-report.html") {
        return Err("只能打开文件夹或电池报告".into());
    }
    cmd.arg(path).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn open_external(url: String) -> Result<(), String> {
    if !matches!(
        url.as_str(),
        "https://github.com/towersip/DiskMate"
            | "https://github.com/towersip/DiskMate/releases/latest"
            | "https://github.com/towersip/DiskMate/releases"
    ) {
        return Err("不支持的链接".into());
    }
    explorer()
        .arg(url)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn config_replacement_preserves_other_data() {
        let dir = tempfile::tempdir().unwrap();
        let moves = dir.path().join("moves.json");
        fs::write(&moves, b"[]").unwrap();
        for dark in [false, true] {
            persist_config(dir.path(), &json!({"dark":dark})).unwrap();
        }
        assert!(persist_config(dir.path(), &Value::Null).is_err());
        let saved: Value =
            serde_json::from_slice(&fs::read(dir.path().join("config.json")).unwrap()).unwrap();
        assert_eq!(saved, json!({"dark":true}));
        assert_eq!(fs::read(moves).unwrap(), b"[]");
    }
}
