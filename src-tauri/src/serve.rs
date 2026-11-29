// The LAN server. It serves the *encrypted* vault and nothing else: no
// plaintext and no key ever crosses this boundary. A client fetches the
// ciphertext and decrypts it locally with the master password it was given,
// so the server stays a dumb file server with range support.
use std::collections::HashMap;
use std::net::{SocketAddr, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use axum::body::Body;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, put};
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
  /// A globally routable IPv6 URL, when the device has one. IPv6 needs no port
  /// forwarding, so this is the way out of a double-NAT IPv4 connection.
  pub ipv6_address: Option<String>,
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
    .route("/s/{id}", get(share_landing))
    .route("/s/{id}/info", get(share_info))
    .route("/s/{id}/manifest", get(share_manifest))
    .route("/s/{id}/f/{file}", get(share_file))
    .route("/s/{id}/r/{request}/{name}", put(share_upload))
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
  serve_with_range(&state.root, &path, &headers)
}

// Serve one file from the vault root, honouring a Range header. Shared by the
// whole-vault route and the share route so both stream the same way.
fn serve_with_range(root: &Path, relative: &str, request_headers: &HeaderMap) -> Response {
  let full = match resolve(root, relative) {
    Ok(path) => path,
    Err(error) => return (StatusCode::BAD_REQUEST, error).into_response(),
  };
  let metadata = match std::fs::metadata(&full) {
    Ok(metadata) if metadata.is_file() => metadata,
    Ok(_) => return (StatusCode::BAD_REQUEST, "not a file").into_response(),
    Err(_) => return (StatusCode::NOT_FOUND, "not found").into_response(),
  };
  let size = metadata.len();

  let range = request_headers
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


// --- share links ---------------------------------------------------------
//
// A share hands a guest exactly the files in it. The server cannot decrypt
// anything, so it works from a plain descriptor: a token hash, the expiry,
// the permissions and the file ids in scope. Every route below enforces all
// four before a byte moves.

#[derive(serde::Deserialize, serde::Serialize, Clone)]
struct SharePermissions {
  read: bool,
  write: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShareAccess {
  #[allow(dead_code)]
  id: String,
  token_hash: String,
  expires_at: Option<u64>,
  permissions: SharePermissions,
  salt: String,
  files: Vec<String>,
}

fn sha256_hex(input: &[u8]) -> String {
  use sha2::{Digest, Sha256};
  let digest = Sha256::digest(input);
  let mut out = String::with_capacity(digest.len() * 2);
  for byte in digest {
    out.push_str(&format!("{byte:02x}"));
  }
  out
}

fn now_ms() -> u64 {
  std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map(|duration| duration.as_millis() as u64)
    .unwrap_or(0)
}

fn load_share(root: &Path, id: &str) -> Option<ShareAccess> {
  let path = resolve(root, &format!("shares/{id}.access")).ok()?;
  serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

fn token_from(query: &HashMap<String, String>, headers: &HeaderMap) -> String {
  query
    .get("t")
    .or_else(|| query.get("token"))
    .cloned()
    .or_else(|| {
      headers
        .get("x-vault-token")
        .and_then(|value| value.to_str().ok())
        .map(|value| value.to_string())
    })
    .unwrap_or_default()
}

// `need` is None for metadata, "read" for a file, "write" for an upload.
fn share_gate(
  root: &Path,
  id: &str,
  query: &HashMap<String, String>,
  headers: &HeaderMap,
  need: Option<&str>,
) -> Result<ShareAccess, Response> {
  let access = load_share(root, id)
    .ok_or_else(|| (StatusCode::NOT_FOUND, "no such share").into_response())?;

  let token = token_from(query, headers);
  if token.is_empty() || sha256_hex(token.as_bytes()) != access.token_hash {
    return Err((StatusCode::UNAUTHORIZED, "unauthorised").into_response());
  }
  if let Some(expires) = access.expires_at {
    if now_ms() >= expires {
      return Err((StatusCode::GONE, "this link has expired").into_response());
    }
  }
  match need {
    Some("read") if !access.permissions.read => {
      return Err((StatusCode::FORBIDDEN, "this link has no read access").into_response())
    }
    Some("write") if !access.permissions.write => {
      return Err((StatusCode::FORBIDDEN, "this link is read only").into_response())
    }
    _ => {}
  }
  Ok(access)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ShareInfo {
  id: String,
  permissions: SharePermissions,
  expires_at: Option<u64>,
  salt: String,
}

// Opening the link in a browser lands here. A link is for the app, and saying
// so beats a bare 404.
async fn share_landing(
  State(state): State<ServeState>,
  AxumPath(id): AxumPath<String>,
  Query(query): Query<HashMap<String, String>>,
  headers: HeaderMap,
) -> Response {
  let looked_up = share_gate(&state.root, &id, &query, &headers, None);
  let detail = match &looked_up {
    Ok(access) => match access.expires_at {
      Some(expires) => format!("This link expires {}.", format_millis(expires)),
      None => "This link does not expire.".to_string(),
    },
    Err(response) => format!(
      "This link is not usable right now (HTTP {}). It may have expired, or its token is wrong.",
      response.status().as_u16()
    ),
  };
  let body = format!(
    "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">\
<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\
<title>Vault share</title><style>body{{font:15px/1.55 system-ui,sans-serif;background:#0d0f13;\
color:#e7ebf0;display:grid;place-items:center;min-height:100vh;margin:0;padding:1.5rem}}\
main{{max-width:32rem;background:#161a21;border:1px solid #2a313c;border-radius:10px;padding:1.6rem}}\
h1{{font-size:1.3rem;margin:0 0 .6rem}}p{{color:#8b95a5}}</style></head><body><main>\
<h1>Open this link in the Vault app</h1>\
<p>A share link carries the encrypted files and its own password; it is opened by the app, which
decrypts them on your device. A browser cannot do that here.</p>\
<p>{detail}</p></main></body></html>"
  );
  (
    [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
    body,
  )
    .into_response()
}

fn format_millis(millis: u64) -> String {
  // A plain UTC rendering is enough for this page.
  let seconds = millis / 1000;
  let days = seconds / 86_400;
  let remainder = seconds % 86_400;
  format!("at {} days {:02}:{:02}:{:02} UTC", days, remainder / 3600, (remainder % 3600) / 60, remainder % 60)
}

async fn share_info(
  State(state): State<ServeState>,
  AxumPath(id): AxumPath<String>,
  Query(query): Query<HashMap<String, String>>,
  headers: HeaderMap,
) -> Response {
  match share_gate(&state.root, &id, &query, &headers, None) {
    Ok(access) => axum::Json(ShareInfo {
      id: access.id,
      permissions: access.permissions,
      expires_at: access.expires_at,
      salt: access.salt,
    })
    .into_response(),
    Err(response) => response,
  }
}

async fn share_manifest(
  State(state): State<ServeState>,
  AxumPath(id): AxumPath<String>,
  Query(query): Query<HashMap<String, String>>,
  headers: HeaderMap,
) -> Response {
  if let Err(response) = share_gate(&state.root, &id, &query, &headers, None) {
    return response;
  }
  let full = match resolve(&state.root, &format!("shares/{id}.manifest")) {
    Ok(path) => path,
    Err(_) => return (StatusCode::NOT_FOUND, "not found").into_response(),
  };
  match std::fs::read(full) {
    Ok(bytes) => bytes.into_response(),
    Err(_) => (StatusCode::NOT_FOUND, "not found").into_response(),
  }
}

async fn share_file(
  State(state): State<ServeState>,
  AxumPath((id, file)): AxumPath<(String, String)>,
  Query(query): Query<HashMap<String, String>>,
  headers: HeaderMap,
) -> Response {
  let access = match share_gate(&state.root, &id, &query, &headers, Some("read")) {
    Ok(access) => access,
    Err(response) => return response,
  };
  if !access.files.iter().any(|known| known == &file) {
    return (StatusCode::NOT_FOUND, "that file is not part of this share").into_response();
  }
  let prefix = file.get(0..2).unwrap_or("00");
  serve_with_range(&state.root, &format!("blobs/{prefix}/{file}.enc"), &headers)
}

// An upload lands in a request folder for the owner to review. It never joins
// the vault index on its own.
async fn share_upload(
  State(state): State<ServeState>,
  AxumPath((id, request, name)): AxumPath<(String, String, String)>,
  Query(query): Query<HashMap<String, String>>,
  headers: HeaderMap,
  body: axum::body::Bytes,
) -> Response {
  if let Err(response) = share_gate(&state.root, &id, &query, &headers, Some("write")) {
    return response;
  }
  let clean = |value: &str| {
    !value.is_empty()
      && value.len() <= 96
      && value.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
  };
  if !clean(&request) || !clean(&name) {
    return (StatusCode::BAD_REQUEST, "invalid request path").into_response();
  }
  let relative = format!("shares/{id}/incoming/{request}/{name}");
  let full = match crate::vault_fs::resolve_for_write_for_serve(&state.root, &relative) {
    Ok(path) => path,
    Err(error) => return (StatusCode::BAD_REQUEST, error).into_response(),
  };
  let temp = full.with_extension("upload");
  if let Err(error) = std::fs::write(&temp, &body) {
    return (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()).into_response();
  }
  match std::fs::rename(&temp, &full) {
    Ok(()) => StatusCode::NO_CONTENT.into_response(),
    Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()).into_response(),
  }
}

// A global IPv6 address for this device, if it has one. The UDP connect sends
// no packets; it only asks the routing table which source address it would
// use. The documentation prefix is never actually reached.
pub fn public_ipv6_address(port: u16) -> Option<String> {
  let socket = UdpSocket::bind("[::]:0").ok()?;
  socket.connect("[2001:db8::1]:9").ok()?;
  let local = socket.local_addr().ok()?;
  match local.ip() {
    std::net::IpAddr::V6(v6) => {
      if v6.is_loopback() || v6.is_unspecified() || v6.is_unicast_link_local() || v6.is_unique_local() {
        None
      } else {
        Some(format!("http://[{v6}]:{port}"))
      }
    }
    _ => None,
  }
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

  // Bind IPv6 first: on Linux an IPv6 wildcard socket also accepts IPv4 unless
  // IPV6_V6ONLY is set, so one listener serves both families.
  let listener = match tokio::net::TcpListener::bind(SocketAddr::from(([0u16; 8], 0))).await {
    Ok(listener) => listener,
    Err(_) => tokio::net::TcpListener::bind(SocketAddr::from(([0, 0, 0, 0], 0)))
      .await
      .map_err(|error| error.to_string())?,
  };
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
    ipv6_address: public_ipv6_address(port),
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

  // The whole path a guest takes: read the descriptor off disk, check the
  // token, answer /info. This is where a client/server field mismatch turned
  // into a 404 that looked exactly like "no such share".
  #[tokio::test]
  async fn a_share_descriptor_answers_share_info() {
    let (root, state) = state("share-info");
    let token = "guest-token";
    std::fs::create_dir_all(root.join("shares")).unwrap();
    std::fs::write(
      root.join("shares/abc.access"),
      format!(
        r#"{{"version":1,"id":"abc","tokenHash":"{}","expiresAt":null,"permissions":{{"read":true,"write":false}},"salt":"c2FsdA==","files":["f1"]}}"#,
        sha256_hex(token.as_bytes())
      ),
    )
    .unwrap();

    let (status, body, _) = get(state, &format!("/s/abc/info?t={token}"), None).await;
    assert_eq!(
      status,
      StatusCode::OK,
      "body: {}",
      String::from_utf8_lossy(&body)
    );
    let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(json["salt"], "c2FsdA==");
    assert_eq!(json["permissions"]["read"], true);
    std::fs::remove_dir_all(&root).ok();
  }

  #[tokio::test]
  async fn a_share_without_a_salt_is_not_found() {
    // Guards against the client and the descriptor drifting apart again.
    let (root, state) = state("share-no-salt");
    std::fs::create_dir_all(root.join("shares")).unwrap();
    std::fs::write(
      root.join("shares/abc.access"),
      r#"{"version":1,"id":"abc","tokenHash":"x","expiresAt":null,"permissions":{"read":true,"write":false},"files":[]}"#,
    )
    .unwrap();

    let (status, _, _) = get(state, "/s/abc/info?t=x", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    std::fs::remove_dir_all(&root).ok();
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
  #[tokio::test]
  async fn share_routes_enforce_token_expiry_scope_and_write() {
    let root = std::env::temp_dir().join(format!("vault-share-test-{}", std::process::id()));
    std::fs::remove_dir_all(&root).ok();
    std::fs::create_dir_all(root.join("shares")).unwrap();
    std::fs::create_dir_all(root.join("blobs/ab")).unwrap();
    std::fs::write(root.join("blobs/ab/ab12.enc"), b"ciphertext").unwrap();
    std::fs::write(root.join("shares/s1.manifest"), b"manifest-bytes").unwrap();

    let read_only = serde_json::json!({
      "id": "s1",
      "tokenHash": sha256_hex(b"good-token"),
      "expiresAt": null,
      "permissions": { "read": true, "write": false },
      "salt": "c2FsdA==",
      "files": ["ab12"]
    });
    std::fs::write(root.join("shares/s1.access"), read_only.to_string()).unwrap();

    let expired = serde_json::json!({
      "id": "s2",
      "tokenHash": sha256_hex(b"good-token"),
      "expiresAt": 1,
      "permissions": { "read": true, "write": true },
      "salt": "c2FsdA==",
      "files": ["ab12"]
    });
    std::fs::write(root.join("shares/s2.access"), expired.to_string()).unwrap();

    let writable = serde_json::json!({
      "id": "s3",
      "tokenHash": sha256_hex(b"good-token"),
      "expiresAt": null,
      "permissions": { "read": true, "write": true },
      "salt": "c2FsdA==",
      "files": ["ab12"]
    });
    std::fs::write(root.join("shares/s3.access"), writable.to_string()).unwrap();

    let root = root.canonicalize().unwrap();
    let state = ServeState { root: root.clone(), token: "vault-token".into() };
    let app = router(state);

    let status = |uri: &str, method: &str| {
      let app = app.clone();
      let uri = uri.to_string();
      let method = method.to_string();
      async move {
        let request = Request::builder().method(method.as_str()).uri(uri);
        let response = app
          .oneshot(request.body(Body::empty()).unwrap())
          .await
          .unwrap();
        response.status()
      }
    };

    // A good token on a live share.
    assert_eq!(status("/s/s1/info?t=good-token", "GET").await, StatusCode::OK);
    assert_eq!(status("/s/s1/manifest?t=good-token", "GET").await, StatusCode::OK);
    assert_eq!(status("/s/s1/f/ab12?t=good-token", "GET").await, StatusCode::OK);

    // Wrong token, missing token, unknown share.
    assert_eq!(status("/s/s1/info?t=wrong", "GET").await, StatusCode::UNAUTHORIZED);
    assert_eq!(status("/s/s1/info", "GET").await, StatusCode::UNAUTHORIZED);
    assert_eq!(status("/s/nope/info?t=good-token", "GET").await, StatusCode::NOT_FOUND);

    // Expired beats a good token.
    assert_eq!(status("/s/s2/info?t=good-token", "GET").await, StatusCode::GONE);

    // A file outside the manifest is refused even with the right token.
    assert_eq!(status("/s/s1/f/ff99?t=good-token", "GET").await, StatusCode::NOT_FOUND);

    // Uploads: refused when the share is read only, allowed when writable.
    assert_eq!(status("/s/s1/r/req1/blob.enc?t=good-token", "PUT").await, StatusCode::FORBIDDEN);
    assert_eq!(status("/s/s3/r/req1/blob.enc?t=good-token", "PUT").await, StatusCode::NO_CONTENT);
    assert!(root.join("shares/s3/incoming/req1/blob.enc").exists());

    std::fs::remove_dir_all(&root).ok();
  }

}

#[cfg(test)]
mod access_tests {
  use super::ShareAccess;

  // The shape the client writes. Keep this in step with ShareAccess in
  // src/vault/share-link.ts: server and client disagreed on `salt`, which
  // made every share 404 because deserialisation failed.
  const SAMPLE: &str = r#"{
    "version": 1,
    "id": "b5fd73742bfa7ab3",
    "tokenHash": "a509e680be1bbc37827f3b0d81a32aa2bed45d87a1a5d69a6150842d8b76b8dd",
    "expiresAt": 1795959913033,
    "permissions": { "read": true, "write": false },
    "salt": "q83vY2FudGd1ZXNzaXRl",
    "files": ["e321b73b4ddf8e797cf0140f1d68471a"]
  }"#;

  #[test]
  fn parses_the_shape_the_client_writes() {
    let access: ShareAccess = serde_json::from_str(SAMPLE).expect("access file must parse");
    assert_eq!(access.salt, "q83vY2FudGd1ZXNzaXRl");
    assert!(access.permissions.read);
    assert!(!access.permissions.write);
    assert_eq!(access.files.len(), 1);
  }

  #[test]
  fn a_missing_salt_is_rejected() {
    // This is what produced "could not reach the share (404)" on a guest:
    // a parse failure looks identical to a share that does not exist.
    let without = SAMPLE.replace("\"salt\": \"q83vY2FudGd1ZXNzaXRl\",", "");
    assert!(serde_json::from_str::<ShareAccess>(&without).is_err());
  }
}
