// The LAN server. It serves the *encrypted* vault and nothing else: no
// plaintext and no key ever crosses this boundary. A client fetches the
// ciphertext and decrypts it locally with the master password it was given,
// so the server stays a dumb file server with range support.
use std::collections::HashMap;
use std::net::{SocketAddr, UdpSocket};
use std::path::PathBuf;
use std::sync::Mutex;

use axum::body::Body;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use serde::Serialize;
use tokio::sync::oneshot;

use crate::vault_fs::resolve;

const INDEX_PAGE: &str = r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Vault share</title>
<style>
  body { font: 15px/1.55 system-ui, sans-serif; background: #0d0f13; color: #e7ebf0;
         display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 1.5rem; }
  main { max-width: 34rem; background: #161a21; border: 1px solid #2a313c;
         border-radius: 10px; padding: 1.6rem; }
  h1 { font-size: 1.3rem; margin: 0 0 0.6rem; }
  p { color: #8b95a5; }
  code { font-family: ui-monospace, monospace; color: #e7ebf0; background: #1e232c;
         padding: 0.15rem 0.4rem; border-radius: 4px; }
</style>
</head>
<body>
<main>
  <h1>Vault share</h1>
  <p>This device is sharing an encrypted vault on the local network.</p>
  <p>Only ciphertext is served. Open the Vault app on the other device and connect to
     <code id="url"></code> with the token shown there, then enter the master password
     on that device. The key never leaves it.</p>
</main>
<script>
  document.getElementById('url').textContent = location.origin;
</script>
</body>
</html>
"#;

#[derive(Clone)]
pub struct ServeState {
  pub root: PathBuf,
  pub token: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ServeInfo {
  pub port: u16,
  pub token: String,
  pub addresses: Vec<String>,
}

pub struct ServeHandle {
  pub info: ServeInfo,
  pub stop: oneshot::Sender<()>,
}

#[derive(Default)]
pub struct ServeManager(pub Mutex<Option<ServeHandle>>);

pub fn router(state: ServeState) -> Router {
  Router::new()
    .route("/", get(index_page))
    .route(
      "/v/{*path}",
      get(serve_file).put(write_file).delete(delete_file),
    )
    .route("/api/stat/{*path}", get(stat_file))
    .layer(axum::extract::DefaultBodyLimit::max(1024 * 1024 * 1024))
    .with_state(state)
}

async fn index_page() -> impl IntoResponse {
  (
    [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
    INDEX_PAGE.to_string(),
  )
}

fn authorised(state: &ServeState, query: &HashMap<String, String>, headers: &HeaderMap) -> bool {
  if let Some(token) = query.get("token") {
    return token == &state.token;
  }
  match headers.get("x-vault-token") {
    Some(value) => value.as_bytes() == state.token.as_bytes(),
    None => false,
  }
}

// "bytes=start-end", end inclusive. Anything unparseable is treated as no
// range, which is a valid 200 response.
fn parse_range(value: &str, size: u64) -> Option<(u64, u64)> {
  let spec = value.strip_prefix("bytes=")?;
  let (start, end) = spec.split_once('-')?;
  if start.is_empty() {
    let suffix: u64 = end.trim().parse().ok()?;
    if suffix == 0 {
      return None;
    }
    let start = size.saturating_sub(suffix);
    return Some((start, size.saturating_sub(1)));
  }
  let start: u64 = start.trim().parse().ok()?;
  let end: u64 = if end.trim().is_empty() {
    size.saturating_sub(1)
  } else {
    end.trim().parse().ok()?
  };
  if start > end || start >= size {
    return None;
  }
  Some((start, end.min(size.saturating_sub(1))))
}

async fn serve_file(
  State(state): State<ServeState>,
  AxumPath(path): AxumPath<String>,
  Query(query): Query<HashMap<String, String>>,
  headers: HeaderMap,
) -> Response {
  if !authorised(&state, &query, &headers) {
    return (StatusCode::UNAUTHORIZED, "unauthorised").into_response();
  }

  let full = match resolve(&state.root, &path) {
    Ok(path) => path,
    Err(error) => return (StatusCode::BAD_REQUEST, error).into_response(),
  };
  let metadata = match std::fs::metadata(&full) {
    Ok(metadata) if metadata.is_file() => metadata,
    Ok(_) => return (StatusCode::BAD_REQUEST, "not a file").into_response(),
    Err(_) => return (StatusCode::NOT_FOUND, "not found").into_response(),
  };
  let size = metadata.len();

  let range = headers
    .get(header::RANGE)
    .and_then(|value| value.to_str().ok())
    .and_then(|value| parse_range(value, size));

  let mut file = match std::fs::File::open(&full) {
    Ok(file) => file,
    Err(error) => return (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()).into_response(),
  };

  let (start, end, status) = match range {
    Some((start, end)) => (start, end, StatusCode::PARTIAL_CONTENT),
    None => (0, size.saturating_sub(1), StatusCode::OK),
  };
  let length = if size == 0 { 0 } else { end - start + 1 };
  let bytes = match crate::vault_fs::read_range_for_serve(&mut file, start, length) {
    Ok(bytes) => bytes,
    Err(error) => {
      return (StatusCode::INTERNAL_SERVER_ERROR, error).into_response();
    }
  };

  let mut response = Response::new(Body::from(bytes));
  *response.status_mut() = status;
  let headers = response.headers_mut();
  headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
  headers.insert(
    header::CONTENT_TYPE,
    HeaderValue::from_static("application/octet-stream"),
  );
  headers.insert(header::CONTENT_LENGTH, HeaderValue::from(length));
  if status == StatusCode::PARTIAL_CONTENT {
    if let Ok(value) = HeaderValue::from_str(&format!("bytes {start}-{end}/{size}")) {
      headers.insert(header::CONTENT_RANGE, value);
    }
  }
  response
}

// The server only ever handles ciphertext, so a client can push an encrypted
// blob here without the key ever leaving the client.
async fn write_file(
  State(state): State<ServeState>,
  AxumPath(path): AxumPath<String>,
  Query(query): Query<HashMap<String, String>>,
  headers: HeaderMap,
  body: axum::body::Bytes,
) -> Response {
  if !authorised(&state, &query, &headers) {
    return (StatusCode::UNAUTHORIZED, "unauthorised").into_response();
  }
  let full = match crate::vault_fs::resolve_for_write_for_serve(&state.root, &path) {
    Ok(full) => full,
    Err(error) => return (StatusCode::BAD_REQUEST, error).into_response(),
  };
  let name = match full.file_name() {
    Some(name) => name.to_string_lossy().to_string(),
    None => return (StatusCode::BAD_REQUEST, "invalid path").into_response(),
  };
  let temp = full.with_file_name(format!(".{name}.upload"));
  if let Err(error) = std::fs::write(&temp, &body) {
    return (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()).into_response();
  }
  match std::fs::rename(&temp, &full) {
    Ok(()) => StatusCode::NO_CONTENT.into_response(),
    Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()).into_response(),
  }
}

async fn delete_file(
  State(state): State<ServeState>,
  AxumPath(path): AxumPath<String>,
  Query(query): Query<HashMap<String, String>>,
  headers: HeaderMap,
) -> Response {
  if !authorised(&state, &query, &headers) {
    return (StatusCode::UNAUTHORIZED, "unauthorised").into_response();
  }
  let full = match resolve(&state.root, &path) {
    Ok(full) => full,
    Err(error) => return (StatusCode::BAD_REQUEST, error).into_response(),
  };
  match std::fs::remove_file(&full) {
    Ok(()) => StatusCode::NO_CONTENT.into_response(),
    Err(_) => (StatusCode::NOT_FOUND, "not found").into_response(),
  }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct StatResponse {
  size: u64,
  modified: u64,
}

async fn stat_file(
  State(state): State<ServeState>,
  AxumPath(path): AxumPath<String>,
  Query(query): Query<HashMap<String, String>>,
  headers: HeaderMap,
) -> Response {
  if !authorised(&state, &query, &headers) {
    return (StatusCode::UNAUTHORIZED, "unauthorised").into_response();
  }
  let full = match resolve(&state.root, &path) {
    Ok(full) => full,
    Err(error) => return (StatusCode::BAD_REQUEST, error).into_response(),
  };
  let metadata = match std::fs::metadata(&full) {
    Ok(metadata) => metadata,
    Err(_) => return (StatusCode::NOT_FOUND, "not found").into_response(),
  };
  let modified = metadata
    .modified()
    .ok()
    .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
    .map(|duration| duration.as_millis() as u64)
    .unwrap_or(0);
  (
    [(header::CONTENT_TYPE, "application/json")],
    axum::Json(StatResponse {
      size: metadata.len(),
      modified,
    }),
  )
    .into_response()
}

// The address other devices on the LAN should use. A UDP connect sends no
// packets; it only makes the OS pick the outbound interface.
pub fn lan_address(port: u16) -> Vec<String> {
  let mut addresses = Vec::new();
  if let Ok(socket) = UdpSocket::bind("0.0.0.0:0") {
    if socket.connect("192.0.2.1:9").is_ok() {
      if let Ok(local) = socket.local_addr() {
        if !local.ip().is_loopback() {
          addresses.push(format!("http://{}:{port}", local.ip()));
        }
      }
    }
  }
  addresses.push(format!("http://127.0.0.1:{port}"));
  addresses
}

#[tauri::command]
pub async fn serve_start(
  app: tauri::AppHandle,
  manager: tauri::State<'_, ServeManager>,
  token: String,
) -> Result<ServeInfo, String> {
  let root = crate::vault_fs::vault_root_for_serve(&app)?;
  let state = ServeState {
    root,
    token: token.clone(),
  };

  let listener = tokio::net::TcpListener::bind(SocketAddr::from(([0, 0, 0, 0], 0)))
    .await
    .map_err(|error| error.to_string())?;
  let port = listener.local_addr().map_err(|e| e.to_string())?.port();

  let (stop, stopped) = oneshot::channel::<()>();
  let server = router(state);
  tauri::async_runtime::spawn(async move {
    let _ = axum::serve(listener, server)
      .with_graceful_shutdown(async {
        let _ = stopped.await;
      })
      .await;
  });

  let info = ServeInfo {
    port,
    token,
    addresses: lan_address(port),
  };

  let mut slot = manager.0.lock().map_err(|_| "server state is poisoned")?;
  if let Some(previous) = slot.take() {
    let _ = previous.stop.send(());
  }
  *slot = Some(ServeHandle {
    info: info.clone(),
    stop,
  });
  Ok(info)
}

#[tauri::command]
pub fn serve_stop(manager: tauri::State<'_, ServeManager>) -> Result<(), String> {
  let mut slot = manager.0.lock().map_err(|_| "server state is poisoned")?;
  if let Some(handle) = slot.take() {
    let _ = handle.stop.send(());
  }
  Ok(())
}

#[tauri::command]
pub fn serve_status(manager: tauri::State<'_, ServeManager>) -> Option<ServeInfo> {
  manager
    .0
    .lock()
    .ok()
    .and_then(|slot| slot.as_ref().map(|handle| handle.info.clone()))
}

#[cfg(test)]
mod tests {
  use super::*;
  use axum::body::to_bytes;
  use axum::http::Request;
  use tower::ServiceExt;

  fn state(name: &str) -> (PathBuf, ServeState) {
    let root = std::env::temp_dir().join(format!("vault-serve-{}-{name}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("greeting.txt"), b"hello world").unwrap();
    let root = root.canonicalize().unwrap();
    let state = ServeState {
      root: root.clone(),
      token: "secret-token".into(),
    };
    (root, state)
  }

  async fn get(state: ServeState, uri: &str, range: Option<&str>) -> (StatusCode, Vec<u8>, HeaderMap) {
    let mut request = Request::builder().uri(uri);
    if let Some(range) = range {
      request = request.header(header::RANGE, range);
    }
    let response = router(state)
      .oneshot(request.body(Body::empty()).unwrap())
      .await
      .unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap().to_vec();
    (status, body, headers)
  }

  #[tokio::test]
  async fn serves_a_file_with_a_valid_token() {
    let (root, state) = state("valid");
    let (status, body, headers) = get(state, "/v/greeting.txt?token=secret-token", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, b"hello world");
    assert_eq!(headers.get(header::ACCEPT_RANGES).unwrap(), "bytes");
    std::fs::remove_dir_all(&root).ok();
  }

  #[tokio::test]
  async fn serves_a_range() {
    let (root, state) = state("range");
    let (status, body, headers) = get(state, "/v/greeting.txt?token=secret-token", Some("bytes=6-10")).await;
    assert_eq!(status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(body, b"world");
    assert_eq!(headers.get(header::CONTENT_RANGE).unwrap(), "bytes 6-10/11");
    std::fs::remove_dir_all(&root).ok();
  }

  #[tokio::test]
  async fn refuses_a_missing_or_wrong_token() {
    let (root, state) = state("token");
    let (status, _, _) = get(state.clone(), "/v/greeting.txt", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _, _) = get(state, "/v/greeting.txt?token=wrong", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    std::fs::remove_dir_all(&root).ok();
  }

  #[tokio::test]
  async fn refuses_to_escape_the_vault() {
    let (root, state) = state("escape");
    let (status, _, _) = get(state, "/v/../greeting.txt?token=secret-token", None).await;
    assert!(status == StatusCode::BAD_REQUEST || status == StatusCode::NOT_FOUND);
    std::fs::remove_dir_all(&root).ok();
  }

  #[tokio::test]
  async fn serves_the_index_page_without_a_token() {
    let (root, state) = state("page");
    let (status, body, _) = get(state, "/", None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(String::from_utf8_lossy(&body).contains("Vault share"));
    std::fs::remove_dir_all(&root).ok();
  }
}
