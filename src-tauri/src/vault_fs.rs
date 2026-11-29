use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use tauri::{AppHandle, Manager};

static WRITE_COUNTER: AtomicU64 = AtomicU64::new(0);

// The vault is a folder, and which folder is a per-device choice stored next
// to the app's config. Copying the folder to another machine and pointing the
// app at it is the whole transfer story.
fn location_file(app: &AppHandle) -> Result<PathBuf, String> {
  let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
  std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
  Ok(dir.join("vault-path"))
}

// A missing or empty pointer file means the default location.
fn read_pointer(pointer: &Path, fallback: PathBuf) -> PathBuf {
  match std::fs::read_to_string(pointer) {
    Ok(text) if !text.trim().is_empty() => PathBuf::from(text.trim()),
    _ => fallback,
  }
}

fn configured_root(app: &AppHandle) -> Result<PathBuf, String> {
  let fallback = app
    .path()
    .app_data_dir()
    .map_err(|e| e.to_string())?
    .join("vault");
  Ok(read_pointer(&location_file(app)?, fallback))
}

fn vault_root(app: &AppHandle) -> Result<PathBuf, String> {
  let root = configured_root(app)?;
  std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
  Ok(root.canonicalize().map_err(|e| e.to_string())?)
}

#[tauri::command]
pub fn vault_location(app: AppHandle) -> Result<String, String> {
  Ok(vault_root(&app)?.to_string_lossy().to_string())
}

// Used by the LAN server, which lives in another module.
pub(crate) fn vault_root_for_serve(app: &AppHandle) -> Result<PathBuf, String> {
  vault_root(app)
}

pub(crate) fn resolve_for_write_for_serve(
  root: &Path,
  relative: &str,
) -> Result<PathBuf, String> {
  resolve_for_write(root, relative)
}

pub(crate) fn read_range_for_serve(
  file: &mut std::fs::File,
  offset: u64,
  length: u64,
) -> Result<Vec<u8>, String> {
  read_range(file, offset, length)
}

// Small named files next to the app's config, used for the per-device account
// list. Only a plain file name is allowed, so this cannot be pointed
// elsewhere.
fn config_path(dir: &Path, name: &str) -> Result<PathBuf, String> {
  if name.is_empty()
    || name.contains('/')
    || name.contains('\\')
    || name.contains("..")
    || name.starts_with('.')
  {
    return Err("invalid config name".into());
  }
  Ok(dir.join(name))
}

#[tauri::command]
pub fn config_read(app: AppHandle, name: String) -> Result<Option<String>, String> {
  let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
  let path = config_path(&dir, &name)?;
  match std::fs::read_to_string(&path) {
    Ok(text) => Ok(Some(text)),
    Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
    Err(error) => Err(error.to_string()),
  }
}

#[tauri::command]
pub fn config_write(app: AppHandle, name: String, value: String) -> Result<(), String> {
  let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
  std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
  let path = config_path(&dir, &name)?;
  let temp = path.with_extension("tmp");
  std::fs::write(&temp, value.as_bytes()).map_err(|e| e.to_string())?;
  std::fs::rename(&temp, &path).map_err(|e| e.to_string())
}

// Where a vault lives by default: a folder the user can see and that survives
// uninstalling the app. On desktop that is Documents/Vault. On Android it is
// /storage/emulated/0/Vault, which needs All files access. On iOS the app's
// Documents folder is the closest there is, and iOS still deletes it with the
// app unless it lives in iCloud Drive.
fn default_vault_root(app: &AppHandle) -> Result<PathBuf, String> {
  #[cfg(target_os = "android")]
  {
    let _ = app;
    return Ok(PathBuf::from("/storage/emulated/0/Vault"));
  }

  #[cfg(not(target_os = "android"))]
  {
    let documents = app
      .path()
      .document_dir()
      .or_else(|_| app.path().home_dir())
      .map_err(|e| e.to_string())?;
    Ok(documents.join("Vault"))
  }
}

#[tauri::command]
pub fn account_root(app: AppHandle) -> Result<String, String> {
  Ok(default_vault_root(&app)?.to_string_lossy().to_string())
}

// A stable folder for a new account, derived from its name.
#[tauri::command]
pub fn default_account_path(app: AppHandle, name: String) -> Result<String, String> {
  let slug: String = name
    .chars()
    .map(|c| {
      if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
        c.to_ascii_lowercase()
      } else {
        '-'
      }
    })
    .collect();
  let slug = slug.trim_matches('-').to_string();
  if slug.is_empty() {
    return Err("the account name needs at least one letter or number".into());
  }
  let dir = default_vault_root(&app)?.join(slug);
  Ok(dir.to_string_lossy().to_string())
}

// Deliberately takes an absolute path: the user is choosing a folder, the same
// way a file picker would. The folder is created if it does not exist.
fn prepare_root(path: &str) -> Result<PathBuf, String> {
  let candidate = PathBuf::from(path.trim());
  if !candidate.is_absolute() {
    return Err("give an absolute path".into());
  }
  std::fs::create_dir_all(&candidate)
    .map_err(|e| format!("could not create {}: {e}", candidate.display()))?;
  let canonical = candidate.canonicalize().map_err(|e| e.to_string())?;
  // Prove the folder really accepts writes, rather than finding out later
  // with a half-created vault.
  let probe = canonical.join(".vault-write-test");
  std::fs::write(&probe, b"ok")
    .map_err(|e| format!("{} is not writable: {e}", canonical.display()))?;
  let _ = std::fs::remove_file(&probe);
  Ok(canonical)
}

#[tauri::command]
pub fn set_vault_location(app: AppHandle, path: String) -> Result<String, String> {
  let canonical = prepare_root(&path)?;
  std::fs::write(location_file(&app)?, canonical.to_string_lossy().as_bytes())
    .map_err(|e| e.to_string())?;
  Ok(canonical.to_string_lossy().to_string())
}

// Lexical check: only plain names and directories are allowed, so "..",
// absolute paths and "." never get past this point.
fn lexical_join(root: &Path, relative: &str) -> Result<PathBuf, String> {
  let trimmed = relative.trim_start_matches('/');
  if trimmed.is_empty() {
    return Ok(root.to_path_buf());
  }
  for component in Path::new(trimmed).components() {
    match component {
      Component::Normal(_) => {}
      _ => return Err(format!("invalid path: {relative}")),
    }
  }
  Ok(root.join(trimmed))
}

// Every path the frontend sends is relative to the vault root. An existing
// path is canonicalised in full, so a symlink pointing out of the vault is
// caught. A path that does not exist yet is checked through its parent, so a
// symlinked directory cannot be used to escape either.
pub(crate) fn resolve(root: &Path, relative: &str) -> Result<PathBuf, String> {
  let full = lexical_join(root, relative)?;
  if full == root {
    return Ok(root.to_path_buf());
  }
  match full.symlink_metadata() {
    Ok(_) => {
      let real = full.canonicalize().map_err(|e| e.to_string())?;
      if !real.starts_with(root) {
        return Err("path escapes the vault".into());
      }
      Ok(real)
    }
    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
      let parent = full.parent().ok_or("invalid path")?;
      let real_parent = parent.canonicalize().map_err(|e| e.to_string())?;
      if !real_parent.starts_with(root) {
        return Err("path escapes the vault".into());
      }
      Ok(real_parent.join(full.file_name().ok_or("invalid path")?))
    }
    Err(error) => Err(error.to_string()),
  }
}

// The same check for a path that does not exist yet. The parent directory is
// created first, because the check needs it to exist, and only then is the
// result verified to be inside the vault.
fn resolve_for_write(root: &Path, relative: &str) -> Result<PathBuf, String> {
  let full = lexical_join(root, relative)?;
  if full == root {
    return Err("invalid path: ".into());
  }
  if let Some(parent) = full.parent() {
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
  }
  resolve(root, relative)
}

#[tauri::command]
pub fn read_blob(app: AppHandle, path: String) -> Result<tauri::ipc::Response, String> {
  let root = vault_root(&app)?;
  let full = resolve(&root, &path)?;
  let data = std::fs::read(&full).map_err(|e| e.to_string())?;
  Ok(tauri::ipc::Response::new(data))
}

// A byte range. The read stops at the end of the file and returns what it
// got, rather than failing, so the caller can treat a short read as the end.
fn read_range(file: &mut std::fs::File, offset: u64, length: u64) -> Result<Vec<u8>, String> {
  use std::io::{Read, Seek, SeekFrom};
  file.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
  let mut buffer = vec![0u8; length as usize];
  let mut filled = 0;
  while filled < buffer.len() {
    let read = file.read(&mut buffer[filled..]).map_err(|e| e.to_string())?;
    if read == 0 {
      break;
    }
    filled += read;
  }
  buffer.truncate(filled);
  Ok(buffer)
}

#[tauri::command]
pub fn read_blob_range(
  app: AppHandle,
  path: String,
  offset: u64,
  length: u64,
) -> Result<tauri::ipc::Response, String> {
  let root = vault_root(&app)?;
  let full = resolve(&root, &path)?;
  let mut file = std::fs::File::open(&full).map_err(|e| e.to_string())?;
  let buffer = read_range(&mut file, offset, length)?;
  Ok(tauri::ipc::Response::new(buffer))
}

#[tauri::command]
pub fn write_blob(app: AppHandle, request: tauri::ipc::Request) -> Result<(), String> {
  let path = request
    .headers()
    .get("x-vault-path")
    .ok_or("missing x-vault-path header")?
    .to_str()
    .map_err(|_| "invalid x-vault-path header")?
    .to_string();
  let root = vault_root(&app)?;
  let full = resolve_for_write(&root, &path)?;
  let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
    return Err("expected a raw request body".into());
  };

  // Write to a sibling temp file and rename it into place, so an interrupted
  // write never leaves a half-written blob behind.
  let file_name = full.file_name().ok_or("invalid path")?.to_string_lossy().to_string();
  let counter = WRITE_COUNTER.fetch_add(1, Ordering::Relaxed);
  let temp = full.with_file_name(format!(".{file_name}.{counter}.partial"));
  std::fs::write(&temp, &data).map_err(|e| e.to_string())?;
  std::fs::rename(&temp, &full).map_err(|e| e.to_string())?;
  Ok(())
}

#[tauri::command]
pub fn list_dir(app: AppHandle, path: String) -> Result<Vec<String>, String> {
  let root = vault_root(&app)?;
  let full = resolve(&root, &path)?;
  let mut names = Vec::new();
  for entry in std::fs::read_dir(&full).map_err(|e| e.to_string())? {
    let entry = entry.map_err(|e| e.to_string())?;
    names.push(entry.file_name().to_string_lossy().to_string());
  }
  names.sort();
  Ok(names)
}

#[tauri::command]
pub fn delete_blob(app: AppHandle, path: String) -> Result<(), String> {
  let root = vault_root(&app)?;
  let full = resolve(&root, &path)?;
  std::fs::remove_file(&full).map_err(|e| e.to_string())?;
  Ok(())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStat {
  size: u64,
  modified: u64,
}

#[tauri::command]
pub fn stat_blob(app: AppHandle, path: String) -> Result<FileStat, String> {
  let root = vault_root(&app)?;
  let full = resolve(&root, &path)?;
  let metadata = std::fs::metadata(&full).map_err(|e| e.to_string())?;
  let modified = metadata
    .modified()
    .ok()
    .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
    .map(|duration| duration.as_millis() as u64)
    .unwrap_or(0);
  Ok(FileStat {
    size: metadata.len(),
    modified,
  })
}

#[tauri::command]
pub fn free_space(app: AppHandle) -> Result<u64, String> {
  let root = vault_root(&app)?;
  fs2::available_space(&root).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
  use super::*;

  fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("vault-fs-test-{}-{name}", std::process::id()));
    std::fs::remove_dir_all(&dir).ok();
    std::fs::create_dir_all(&dir).unwrap();
    dir.canonicalize().unwrap()
  }

  #[test]
  fn writes_into_a_folder_that_does_not_exist_yet() {
    let root = scratch("new-folder");
    let path = resolve_for_write(&root, "blobs/ab/abc.enc").unwrap();
    assert!(path.starts_with(&root));
    assert!(path.parent().unwrap().is_dir());
    std::fs::remove_dir_all(&root).ok();
  }

  #[test]
  fn writes_into_the_vault_root() {
    let root = scratch("root");
    let path = resolve_for_write(&root, "index.enc").unwrap();
    assert_eq!(path, root.join("index.enc"));
    std::fs::remove_dir_all(&root).ok();
  }

  #[test]
  fn rejects_parent_traversal() {
    let root = scratch("traversal");
    assert!(resolve(&root, "../escape.txt").is_err());
    assert!(resolve(&root, "blobs/../../escape.txt").is_err());
    assert!(resolve_for_write(&root, "../escape.txt").is_err());
    std::fs::remove_dir_all(&root).ok();
  }

  #[test]
  fn rejects_absolute_paths() {
    let root = scratch("absolute");
    assert!(resolve(&root, "/etc/passwd").is_err());
    std::fs::remove_dir_all(&root).ok();
  }

  #[test]
  fn rejects_a_symlink_that_points_out_of_the_vault() {
    let root = scratch("symlink");
    let outside = std::env::temp_dir().join(format!("vault-outside-{}", std::process::id()));
    std::fs::write(&outside, b"secret").unwrap();
    std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
    assert!(resolve(&root, "link").is_err());
    assert!(resolve_for_write(&root, "link").is_err());
    std::fs::remove_dir_all(&root).ok();
    std::fs::remove_file(&outside).ok();
  }

  #[test]
  fn rejects_a_symlinked_directory_that_points_out_of_the_vault() {
    let root = scratch("symlink-dir");
    let outside = std::env::temp_dir().join(format!("vault-outside-dir-{}", std::process::id()));
    std::fs::create_dir_all(&outside).unwrap();
    std::os::unix::fs::symlink(&outside, root.join("escape")).unwrap();
    assert!(resolve(&root, "escape/file.txt").is_err());
    std::fs::remove_dir_all(&root).ok();
    std::fs::remove_dir_all(&outside).ok();
  }

  #[test]
  fn reads_a_byte_range() {
    let path = std::env::temp_dir().join(format!("vault-range-{}.bin", std::process::id()));
    std::fs::write(&path, (0u8..=255).collect::<Vec<u8>>()).unwrap();
    let mut file = std::fs::File::open(&path).unwrap();

    let middle = read_range(&mut file, 10, 5).unwrap();
    assert_eq!(middle, vec![10, 11, 12, 13, 14]);

    let tail = read_range(&mut file, 250, 100).unwrap();
    assert_eq!(tail.len(), 6, "a read past the end returns what is there");
    assert_eq!(tail, vec![250, 251, 252, 253, 254, 255]);

    let beyond = read_range(&mut file, 1000, 10).unwrap();
    assert!(beyond.is_empty());

    std::fs::remove_file(&path).ok();
  }

  #[test]
  fn a_missing_pointer_file_means_the_default_location() {
    let root = scratch("pointer-missing");
    let fallback = root.join("default");
    assert_eq!(read_pointer(&root.join("vault-path"), fallback.clone()), fallback);
    std::fs::remove_dir_all(&root).ok();
  }

  #[test]
  fn an_empty_pointer_file_means_the_default_location() {
    let root = scratch("pointer-empty");
    let pointer = root.join("vault-path");
    std::fs::write(&pointer, b"  \n").unwrap();
    let fallback = root.join("default");
    assert_eq!(read_pointer(&pointer, fallback.clone()), fallback);
    std::fs::remove_dir_all(&root).ok();
  }

  #[test]
  fn a_pointer_file_overrides_the_default_location() {
    let root = scratch("pointer-set");
    let pointer = root.join("vault-path");
    let chosen = root.join("elsewhere");
    std::fs::create_dir_all(&chosen).unwrap();
    std::fs::write(&pointer, chosen.to_string_lossy().as_bytes()).unwrap();
    assert_eq!(read_pointer(&pointer, root.join("default")), chosen);
    std::fs::remove_dir_all(&root).ok();
  }

  #[test]
  fn prepare_root_creates_the_folder_and_rejects_relative_paths() {
    let root = scratch("prepare");
    let target = root.join("some").join("vault");

    let prepared = prepare_root(target.to_str().unwrap()).unwrap();
    assert!(prepared.is_dir());
    assert_eq!(prepared, target.canonicalize().unwrap());

    assert!(prepare_root("relative/vault").is_err());
    assert!(prepare_root("").is_err());

    std::fs::remove_dir_all(&root).ok();
  }
}

// A native folder picker, so a location can be chosen instead of typed.
// Desktop only: rfd has no mobile backend, and the dependency is scoped to
// desktop targets so the mobile builds do not try to compile it.
#[tauri::command]
pub async fn pick_folder() -> Result<Option<String>, String> {
  #[cfg(any(target_os = "android", target_os = "ios"))]
  {
    Err("choosing a folder is not available on this platform yet".into())
  }
  #[cfg(not(any(target_os = "android", target_os = "ios")))]
  {
    let picked = rfd::AsyncFileDialog::new()
      .set_title("Choose a folder for the vault")
      .pick_folder()
      .await;
    Ok(picked.map(|handle| handle.path().to_string_lossy().to_string()))
  }
}

/// Which family this build is running on, so the UI can offer only what works.
#[tauri::command]
pub fn platform_kind() -> &'static str {
  if cfg!(target_os = "android") {
    "android"
  } else if cfg!(target_os = "ios") {
    "ios"
  } else {
    "desktop"
  }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageState {
  pub ready: bool,
  pub path: String,
  pub reason: String,
}

// Whether the vault could actually be created at the default location. On
// Android this is the check behind "All files access": the permission has no
// runtime dialog, so the only thing the app can do is notice the write fails
// and say so.
#[tauri::command]
pub fn storage_check(app: AppHandle) -> Result<StorageState, String> {
  let root = default_vault_root(&app)?;
  let path = root.to_string_lossy().to_string();

  if let Err(error) = std::fs::create_dir_all(&root) {
    return Ok(StorageState { ready: false, path, reason: error.to_string() });
  }
  let probe = root.join(".vault-write-test");
  let reason = match std::fs::write(&probe, b"ok") {
    Ok(()) => {
      let _ = std::fs::remove_file(&probe);
      String::new()
    }
    Err(error) => error.to_string(),
  };
  Ok(StorageState { ready: reason.is_empty(), path, reason })
}

// Android's webview bridge carries no request body, so a raw `write_blob` can
// never work there: Tauri's own ipc-protocol.js says so and routes every
// invoke through postMessage as JSON. Bytes therefore travel base64, in
// pieces, and land in a .partial file that is renamed into place at the end so
// an interrupted write still leaves nothing half-written.
#[tauri::command]
pub fn append_blob(app: AppHandle, path: String, data: String, offset: u64) -> Result<u64, String> {
  use base64::{engine::general_purpose::STANDARD, Engine as _};
  let root = vault_root(&app)?;
  let full = resolve_for_write(&root, &format!("{path}.partial"))?;

  let bytes = STANDARD.decode(data.as_bytes()).map_err(|e| e.to_string())?;
  let mut file = if offset == 0 {
    std::fs::File::create(&full).map_err(|e| e.to_string())?
  } else {
    std::fs::OpenOptions::new()
      .append(true)
      .open(&full)
      .map_err(|e| e.to_string())?
  };
  std::io::Write::write_all(&mut file, &bytes).map_err(|e| e.to_string())?;
  file.metadata().map(|m| m.len()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn commit_blob(app: AppHandle, path: String) -> Result<(), String> {
  let root = vault_root(&app)?;
  let partial = resolve_for_write(&root, &format!("{path}.partial"))?;
  let full = resolve_for_write(&root, &path)?;
  std::fs::rename(&partial, &full).map_err(|e| e.to_string())
}
