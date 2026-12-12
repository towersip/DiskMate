//! Only named operations reach PowerShell. Data is JSON in a separate environment
//! variable, never interpolated into executable script text.
use crate::desktop::{data_dir, env_path, picked};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use serde_json::{json, Value};
use std::{os::windows::process::CommandExt, path::Path, process::Command};

#[derive(Serialize)]
pub struct Output {
    code: i32,
    stdout: String,
    stderr: String,
    out: String,
}

fn run(script: &str, action: &str, params: &Value) -> Result<Output, String> {
    let prefix = r#"[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ProgressPreference = 'SilentlyContinue'
$action = $env:DM_ACTION
$request = ConvertFrom-Json -InputObject $env:DM_PARAMS
$data = $env:DM_DATA
"#;
    let bytes: Vec<u8> = format!("{prefix}{script}")
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
    let encoded = STANDARD.encode(bytes);
    if encoded.len() > 32000 {
        return Err("系统任务超出 Windows 命令行长度限制".into());
    }
    let output = Command::new(
        env_path("SystemRoot").join(r"System32\WindowsPowerShell\v1.0\powershell.exe"),
    )
    .args([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        &encoded,
    ])
    .env("DM_ACTION", action)
    .env("DM_PARAMS", params.to_string())
    .env("DM_DATA", data_dir())
    .creation_flags(0x08000000)
    .output()
    .map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&output.stdout)
        .trim_start_matches('\u{feff}')
        .to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    let out = format!("{stdout}{stderr}");
    Ok(Output {
        code: output.status.code().unwrap_or(1),
        stdout,
        stderr,
        out,
    })
}

pub fn powershell(script: &str) -> Result<String, String> {
    let result = run(script, "", &json!({}))?;
    if result.code == 0 {
        Ok(result.stdout)
    } else {
        Err(result.out)
    }
}

fn script_for(action: &str) -> Result<&'static str, String> {
    match action {
        "drives" | "windows" | "binSize" | "startupCount" | "tasks" | "processes"
        | "trimMemory" | "drivers" | "hardware" | "diskHealth" | "network" | "traffic"
        | "ports" | "registry" => Ok(include_str!("queries.ps1")),
        "startup" | "toggleStartup" | "contextMenu" | "toggleContext" | "cleanRegistry"
        | "history" | "readOptions" | "writeOption" => Ok(include_str!("registry.ps1")),
        "emptyBin" | "stopProcess" | "clipboard" | "wingetList" | "wingetUpgrade" | "sfc"
        | "dism" | "flushDns" | "winsock" | "rebuildIcons" | "restorePoint" | "restore"
        | "hosts" | "battery" | "dfrgui" | "cleanmgr" | "taskmgr" | "devmgmt" | "msconfig"
        | "services" | "diskmgmt" | "driverBackup" | "ping" | "shortcuts" | "scheduleStatus"
        | "schedule" => Ok(include_str!("tools.ps1")),
        _ => Err("未知系统任务".into()),
    }
}

#[tauri::command]
pub async fn system_task(action: String, params: Value) -> Result<Output, String> {
    let script = script_for(&action)?;
    if action == "driverBackup" {
        let target = Path::new(params["target"].as_str().unwrap_or_default());
        if !target.parent().is_some_and(picked)
            || !target
                .file_name()
                .is_some_and(|s| s.to_string_lossy().starts_with("DriverBackup_"))
        {
            return Err("请先选择驱动备份目录".into());
        }
    }
    if cfg!(debug_assertions)
        && std::env::var_os("DISKMATE_USER_DATA_DIR").is_some()
        && !matches!(action.as_str(), "drives" | "windows")
    {
        return Err("界面测试已隔离系统任务".into());
    }
    tauri::async_runtime::spawn_blocking(move || run(script, &action, &params))
        .await
        .map_err(|e| e.to_string())?
}

pub fn send_to_bin(paths: &[String]) -> Result<Vec<String>, String> {
    let result = run(
        r#"
Add-Type -AssemblyName Microsoft.VisualBasic
$removed = @()
foreach ($p in $request.paths) {
    try {
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p,'OnlyErrorDialogs','SendToRecycleBin','ThrowException')
        $removed += $p
    } catch {}
}
ConvertTo-Json -InputObject $removed -Compress
"#,
        "recycle",
        &json!({"paths":paths}),
    )?;
    serde_json::from_str(&result.stdout).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_known_actions() {
        assert!(script_for("powershell.exe").is_err());
        for key in ["registry", "startup", "schedule"] {
            assert!(script_for(key).unwrap().encode_utf16().count() < 11500);
        }
    }

    #[test]
    fn data_is_not_code() {
        let input = "中文 '$env:USERNAME' & \"$(Get-Date)\"";
        let output = run(
            "Write-Output $request.value",
            "test",
            &json!({"value":input}),
        )
        .unwrap();
        assert_eq!(output.stdout.trim(), input);
    }
}
