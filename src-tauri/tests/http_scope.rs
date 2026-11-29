//! The http plugin resolves its permission scope with urlpattern, and a share
//! link is built from whatever address the server reports: a LAN IPv4, a
//! UPnP-mapped public IPv4, or an IPv6 literal, each on a random port.
//!
//! This reads the real capability file and checks that the URLs a link
//! produces pass it. `http://**` looked reasonable and matched nothing, so
//! every guest saw "url not allowed on the configured scope" before a single
//! request left the device.

use std::path::PathBuf;

use urlpattern::{UrlPattern, UrlPatternInit, UrlPatternMatchInput};

const SHARE_URLS: [&str; 6] = [
  "http://[2406:7400:63:acfa:cf04:be13:610a:88ec]:36585/s/b5fd73742bfa7ab3/info?t=d6b956e2",
  "http://[fe80::1]:36585/s/b5fd73742bfa7ab3/info?t=d6b956e2",
  "http://192.168.0.7:36585/s/b5fd73742bfa7ab3/info?t=d6b956e2",
  "http://192.168.0.7:36585/s/b5fd73742bfa7ab3/files/abc",
  "http://localhost:36585/s/b5fd73742bfa7ab3/info?t=abc",
  "http://127.0.0.1:36585/health",
];

/// Mirrors how the plugin builds a pattern from a scope entry.
fn scope_pattern(raw: &str) -> UrlPattern {
  let mut init = UrlPatternInit::parse_constructor_string::<regex::Regex>(raw, None).unwrap();
  if init.search.as_ref().map(|p| p.is_empty()).unwrap_or(true) {
    init.search.replace("*".to_string());
  }
  if init.hash.as_ref().map(|p| p.is_empty()).unwrap_or(true) {
    init.hash.replace("*".to_string());
  }
  if init.pathname.as_ref().map(|p| p.is_empty() || p == "/").unwrap_or(true) {
    init.pathname.replace("*".to_string());
  }
  UrlPattern::parse(init, Default::default()).unwrap()
}

fn allowed_entries() -> Vec<String> {
  let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
    .join("capabilities")
    .join("default.json");
  let raw = std::fs::read_to_string(&path).expect("capabilities/default.json");
  let parsed: serde_json::Value = serde_json::from_str(&raw).expect("valid JSON");

  let mut urls = Vec::new();
  for permission in parsed["permissions"].as_array().expect("permissions array") {
    if permission["identifier"] == "http:default" {
      for entry in permission["allow"].as_array().expect("allow array") {
        urls.push(entry["url"].as_str().expect("url string").to_string());
      }
    }
  }
  urls
}

#[test]
fn share_link_urls_are_allowed_by_the_http_scope() {
  let entries = allowed_entries();
  assert!(!entries.is_empty(), "http:default has no allow entries");

  let patterns: Vec<UrlPattern> = entries.iter().map(|entry| scope_pattern(entry)).collect();

  for url in SHARE_URLS {
    let parsed: url::Url = url.parse().unwrap_or_else(|e| panic!("{url}: {e}"));
    let matches = patterns
      .iter()
      .any(|pattern| pattern.test(UrlPatternMatchInput::Url(parsed.clone())).unwrap_or(false));
    assert!(
      matches,
      "{url} is rejected by the scope {entries:?}; a guest would see \
       \"url not allowed on the configured scope\""
    );
  }
}

#[test]
fn the_old_star_star_pattern_still_matches_nothing() {
  // Guards the reason this test exists: `**` is not a wildcard host.
  let parsed: url::Url = SHARE_URLS[0].parse().unwrap();
  assert!(
    !scope_pattern("http://**")
      .test(UrlPatternMatchInput::Url(parsed))
      .unwrap_or(false)
  );
}
