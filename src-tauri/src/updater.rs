use semver::Version;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::{Update, UpdaterExt};

const DOWNLOAD_ROOT: &str = "https://github.com/towersip/DiskMate/releases/download";

// The manifest is public JSON. Accept only the asset built by our x64 release job.
fn expected_installer(version: &str, url: &str) -> bool {
    let Ok(v) = Version::parse(version) else {
        return false;
    };
    v.pre.is_empty()
        && v.build.is_empty()
        && url == format!("{DOWNLOAD_ROOT}/v{v}/DiskMate_{v}_x64-setup.exe")
}

async fn find_update(app: &AppHandle) -> Result<Option<Update>, String> {
    let config = app.config();
    let key = config
        .plugins
        .0
        .get("updater")
        .and_then(|plugin| plugin["pubkey"].as_str())
        .unwrap_or_default();
    if key.trim().is_empty() {
        return Err("此构建未配置更新公钥".into());
    }
    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;
    let update = updater.check().await.map_err(|e| e.to_string())?;
    if let Some(next) = &update {
        if next.signature.trim().is_empty()
            || !expected_installer(&next.version, next.download_url.as_str())
        {
            return Err("更新清单中的签名、版本或安装包地址不符合发布规则".into());
        }
    }
    Ok(update)
}

#[tauri::command]
pub async fn check_update(app: AppHandle) -> Result<Option<String>, String> {
    Ok(find_update(&app).await?.map(|update| update.version))
}

#[tauri::command]
pub async fn install_update(app: AppHandle, version: String) -> Result<(), String> {
    // Never take an executable path, key or download URL from the webview.
    let mut update = find_update(&app)
        .await?
        .filter(|candidate| candidate.version == version)
        .ok_or("可用版本已变更，请重新检查更新")?;
    update.timeout = Some(Duration::from_secs(600));
    let mut downloaded = 0_u64;
    let mut last_report = Instant::now();
    // The plugin verifies the signature before starting NSIS, which restarts DiskMate.
    update
        .download_and_install(
            |count, total| {
                downloaded += count as u64;
                if last_report.elapsed() >= Duration::from_millis(100) || total == Some(downloaded)
                {
                    last_report = Instant::now();
                    let _ = app.emit("update-progress", (downloaded, total));
                }
            },
            || {
                let _ = app.emit("update-progress", ());
            },
        )
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_matching_stable_release_and_asset() {
        let url = format!("{DOWNLOAD_ROOT}/v4.0.1/DiskMate_4.0.1_x64-setup.exe");
        assert!(expected_installer("4.0.1", &url));
        assert!(!expected_installer("4.0.2", &url));
        assert!(!expected_installer(
            "4.0.1",
            &url.replace("github.com", "example.com")
        ));
        assert!(!expected_installer("4.0.1", &url.replace("x64", "arm64")));
        assert!(!expected_installer(
            "4.0.1-beta",
            &url.replace("4.0.1", "4.0.1-beta")
        ));
    }
}
