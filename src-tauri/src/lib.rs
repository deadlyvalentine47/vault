mod expose;
mod serve;
mod storage_access;
mod vault_fs;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    .manage(serve::ServeManager::default())
    .plugin(tauri_plugin_http::init())
    .plugin(storage_access::init())
    .setup(|app| {
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      Ok(())
    })
    .invoke_handler(tauri::generate_handler![
      vault_fs::read_blob,
      vault_fs::read_blob_range,
      vault_fs::write_blob,
      vault_fs::append_blob,
      vault_fs::commit_blob,
      vault_fs::list_dir,
      vault_fs::delete_blob,
      vault_fs::stat_blob,
      vault_fs::free_space,
      vault_fs::vault_location,
      vault_fs::set_vault_location,
      vault_fs::config_read,
      vault_fs::config_write,
      vault_fs::default_account_path,
      vault_fs::account_root,
      vault_fs::pick_folder,
      vault_fs::platform_kind,
      vault_fs::storage_check,
      storage_access::open_storage_settings,
      storage_access::close_app,
      serve::serve_start,
      serve::serve_stop,
      serve::serve_status,
      expose::share_expose,
      expose::share_expose_stop,
    ])
    .run(tauri::generate_context!())
    .expect("error while running tauri application");
}
