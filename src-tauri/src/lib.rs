mod vault_fs;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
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
      vault_fs::list_dir,
      vault_fs::delete_blob,
      vault_fs::stat_blob,
      vault_fs::free_space,
    ])
    .run(tauri::generate_context!())
    .expect("error while running tauri application");
}
