fn main() {
  // The frontend is embedded into the binary at compile time. Without this,
  // rebuilding only the web assets and then running `cargo build` leaves the
  // old bundle embedded, which looks exactly like a broken app.
  println!("cargo:rerun-if-changed=../dist");
  println!("cargo:rerun-if-changed=../dist/index.html");
  tauri_build::build()
}
