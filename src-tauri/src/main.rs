#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod cleanup;
mod desktop;
mod moves;
mod scan;
mod system;
mod updater;

use desktop::data_dir;
use system::powershell;
use tauri::Manager;

fn main() {
    let mut app = tauri::Builder::default();
    // The debug smoke test owns an isolated WebView2 profile and data directory.
    if !cfg!(debug_assertions) || std::env::var_os("DISKMATE_USER_DATA_DIR").is_none() {
        app = app.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }));
    }
    app.plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("local-navigation")
                .on_navigation(|_, url| {
                    url.host_str() == Some("tauri.localhost")
                        && matches!(url.scheme(), "http" | "https")
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            desktop::bootstrap,
            desktop::usage,
            desktop::save_config,
            desktop::toggle_devtools,
            desktop::pick_folder,
            desktop::pick_files,
            desktop::explore,
            desktop::open_external,
            desktop::allow_background,
            desktop::exists,
            desktop::list_names,
            desktop::save_report,
            system::system_task,
            cleanup::clean_category,
            cleanup::junk::scan_junk,
            cleanup::junk::junk_page,
            cleanup::junk::clean_junk,
            cleanup::chat_folders,
            cleanup::clean_chat,
            cleanup::recycle,
            cleanup::remove_empty,
            cleanup::pick_shred_files,
            cleanup::shred,
            scan::scan_disk,
            scan::cancel_scan,
            scan::verify_duplicates,
            moves::installed_apps,
            moves::move_records,
            moves::move_app,
            moves::restore_app,
            moves::forget_move,
            moves::open_installed_apps,
            updater::check_update,
            updater::install_update
        ])
        .run(tauri::generate_context!())
        .expect("无法启动 DiskMate");
}
