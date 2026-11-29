//! A shortcut to Android's "All files access" page.
//!
//! `MANAGE_EXTERNAL_STORAGE` is not a runtime permission: there is no dialog to
//! show, only a toggle in Settings. A webview cannot open that page, so the
//! one thing this needs from native code is an Intent.
//!
//! The Kotlin half lives in src-tauri/android/StorageAccessPlugin.kt and is
//! copied into the generated Android project by the build workflow, because
//! `src-tauri/gen/` is generated rather than committed.

use tauri::plugin::{Builder, TauriPlugin};
use tauri::Runtime;
#[cfg(target_os = "android")]
use tauri::Manager;

#[cfg(target_os = "android")]
pub struct StorageAccess<R: Runtime>(pub tauri::plugin::PluginHandle<R>);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
  Builder::new("storage-access")
    .setup(|app, api| {
      #[cfg(target_os = "android")]
      {
        // The first argument is the Kotlin package, the second the class.
        let handle = api
          .register_android_plugin("app.vault.encrypted", "StorageAccessPlugin")
          .map_err(|error| error.to_string())?;
        app.manage(StorageAccess(handle));
      }
      #[cfg(not(target_os = "android"))]
      {
        let _ = (app, api);
      }
      Ok(())
    })
    .build()
}

#[tauri::command]
pub fn open_storage_settings<R: Runtime>(app: tauri::AppHandle<R>) -> Result<(), String> {
  #[cfg(target_os = "android")]
  {
    let handle = app.state::<StorageAccess<R>>();
    handle
      .0
      .run_mobile_plugin::<serde_json::Value>("openSettings", serde_json::Value::Null)
      .map(|_| ())
      .map_err(|error| error.to_string())
  }
  #[cfg(not(target_os = "android"))]
  {
    let _ = app;
    Err("only Android has this setting".to_string())
  }
}

// Back at the start screen there is nothing to navigate to, so the press should
// close the app the way it normally would. Once JS listens for `back-button`
// Tauri stops doing that by itself, so it has to be asked for.
#[tauri::command]
pub fn close_app<R: Runtime>(app: tauri::AppHandle<R>) -> Result<(), String> {
  #[cfg(target_os = "android")]
  {
    let handle = app.state::<StorageAccess<R>>();
    handle
      .0
      .run_mobile_plugin::<serde_json::Value>("closeApp", serde_json::Value::Null)
      .map(|_| ())
      .map_err(|error| error.to_string())
  }
  #[cfg(not(target_os = "android"))]
  {
    let _ = app;
    Err("only Android needs this".to_string())
  }
}
