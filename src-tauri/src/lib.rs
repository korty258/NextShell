mod commands;
mod state;

use state::AppState;
use tracing_subscriber::EnvFilter;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env().add_directive("nextshell=info".parse().unwrap()))
        .try_init();

    let app_state = AppState::init().expect("Failed to initialize NextShell state");

    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(app_state)
        .invoke_handler(tauri::generate_handler![
            commands::vault_status,
            commands::vault_unlock,
            commands::vault_lock,
            commands::vault_set_master_password,
            commands::get_preferences,
            commands::save_preferences,
            commands::list_groups,
            commands::upsert_group,
            commands::delete_group,
            commands::list_sessions,
            commands::upsert_session,
            commands::delete_session,
            commands::list_quick_commands,
            commands::upsert_quick_command,
            commands::delete_quick_command,
            commands::list_known_hosts,
            commands::trust_host_key,
            commands::remove_known_host,
            commands::detect_local_shells,
            commands::open_local_terminal,
            commands::open_ssh_terminal,
            commands::terminal_write,
            commands::terminal_resize,
            commands::terminal_close,
            commands::start_monitor,
            commands::stop_monitor,
            commands::sftp_list_dir,
            commands::sftp_read_text,
            commands::sftp_write_text,
            commands::sftp_create_dir,
            commands::sftp_create_file,
            commands::sftp_rename,
            commands::sftp_delete,
            commands::sftp_chmod,
            commands::sftp_upload,
            commands::sftp_download,
            commands::sftp_resolve_transfer_conflict,
            commands::sftp_cancel_transfer,
            commands::sftp_probe_cwd,
            commands::net_tcping,
            commands::net_ping,
            commands::net_scan_ports,
            commands::net_lookup_geo,
            commands::vault_export_backup,
            commands::vault_import_backup,
            commands::vault_import_openssh_config,
            commands::get_default_ssh_dir,
        ])
        .run(tauri::generate_context!())
        .expect("error while running NextShell");
}
