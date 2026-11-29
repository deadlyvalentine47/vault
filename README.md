# Vault

An offline-first, end-to-end encrypted file vault. Everything is stored locally
in encrypted form; the master password is the only key. No account, no server,
no network.

One TypeScript codebase, shipped through Tauri 2 to Windows, macOS, Linux,
Android and iOS.

## Why this shape

The crypto lives in TypeScript, not Rust. WebCrypto's AES-256-GCM is
hardware-accelerated on every platform we ship to (AES-NI on x86, the ARM
crypto extensions on phones), so a bulk rewrite in Rust would hit the same
silicon for a lot more work. Measured on the dev machine:

| Operation | Time | Rate |
| --- | --- | --- |
| scrypt (N=2^17), once per unlock | 784 ms | — |
| AES-256-GCM encrypt, 4 MiB chunk | 11.7 ms | 341 MB/s |
| AES-256-GCM decrypt, 4 MiB chunk | 6.4 ms | 628 MB/s |

The one slow operation is the password KDF, and it runs once per unlock, not
per byte. Rust is therefore kept to a thin layer: reading and writing bytes,
and nothing else.

## Key hierarchy

```
master password  --scrypt(N=2^17, r=8, p=1)-->  KEK
KEK              --AES-256-GCM-->              vault key  (random, 32 bytes)
vault key        --AES-256-GCM-->              file key   (random, 32 bytes, per file)
file key         --HKDF-SHA256(nonceBase, i)--> chunk key  (per chunk)
```

Changing the master password re-wraps the vault key. No file is re-encrypted,
so it is instant regardless of vault size.

## Vault format

```
vault/
  vault.json      public: version, scrypt params + salt, wrapped vault key, verifier
  index.enc       AES-256-GCM(vault key): the file tree — names, sizes, mtimes
  blobs/ab/<id>.enc
```

Each blob starts with a 108-byte header:

```
  0   6  magic "VAULT1"
  6   1  format version
  7   1  flags (reserved, zero)
  8  16  file id
 24   4  chunk size
 28   8  plaintext size
 36   4  chunk count
 40   8  nonce base
 48  12  file key nonce
 60  32  file key ciphertext
 92  16  file key tag
108  ..  chunk data
```

The header prefix (bytes 0–48) is the additional authenticated data for the
file key, so changing the size, the chunk count or the nonce base breaks the
unwrap. Each chunk is sealed with its own key and nonce:

```
key_i    = HKDF-SHA256(file_key, salt = nonce_base, info = "vault-chunk-v1" || uint32be(i))
nonce_i  = nonce_base(8) || uint32be(i)
aad_i    = file_id || uint32be(i) || uint32be(chunk length) || uint64be(total size)
```

Chunks are 4 MiB, which bounds memory, allows chunks to be decrypted in
parallel, and makes a resumed download possible. Only the size of a file is
visible to anyone looking at the disk; the name, the type and the timestamps
are inside the encrypted index.

## No network

This is enforced, not promised.

- The web build ships a CSP with `connect-src 'none'`, injected into
  `index.html` at build time.
- The Tauri build sets the same CSP in `tauri.conf.json`, with
  `freezePrototype: true`.
- The capability file grants no plugin permissions beyond the default core set.
  There is no HTTP plugin and no shell plugin.
- On Android, drop `android.permission.INTERNET` from the manifest so the OS
  refuses sockets outright, and set `android:allowBackup="false"` plus
  `dataExtractionRules` so ciphertext never reaches Google backup.
- On iOS, app Documents are backed up to iCloud by default. The vault
  directory needs `NSURLIsExcludedFromBackupKey`.

Rust confines every path to the vault directory: the frontend's path is
rejected if it contains `..`, an existing path is canonicalised in full so a
symlink cannot point out of the vault, and a new path is checked through its
parent. Six Rust tests in `src-tauri/src/vault_fs.rs` cover the traversal,
absolute-path and symlink cases.

## Setup on Arch

```bash
sudo pacman -S --needed webkit2gtk-4.1 base-devel curl wget file openssl \
  appmenu-gtk-module libappindicator-gtk3 librsvg xdotool
```

Rust is installed through `rustup` with the minimal profile.

The Android SDK is deliberately not installed locally. CI builds the APK and
you install it with `adb install`, which keeps this machine at about 6 GB
instead of 12 GB. iOS needs a Mac, so the IPA is built on a `macos-latest`
runner.

The project's `.npmrc` pins `include=dev`. The shell has `NODE_ENV=production`
set, which makes npm default to `omit=dev` and silently drop typescript, vite
and vitest on any install or uninstall.

## Development

```bash
npm install --include=dev   # NODE_ENV=production is set in some shells, which
                            # makes npm skip devDependencies
npm run dev                 # browser: the real app, real crypto, OPFS storage
npm run tauri dev           # the same app with the native filesystem
npm test                    # crypto and format tests
npm run build               # typecheck + production build
npm run lint
```

`npm run dev` runs the actual vault — the encryption path is the same code the
desktop and mobile builds use. Only the storage backend differs (OPFS in the
browser, native filesystem in Tauri), and that difference is one interface
wide.

## Layout

```
src/vault/
  bytes.ts          byte helpers
  crypto.ts         AEAD backends, scrypt, HKDF
  format.ts         blob header, chunk sealing
  vault.ts          vault metadata, key wrapping, index
  session.ts        the unlocked vault: add, read, remove, rename, lock
  storage.ts        the storage interface
  storage-memory.ts in-memory backend (tests)
  storage-opfs.ts   browser / PWA backend
  storage-tauri.ts  desktop and mobile backend
src-tauri/src/
  vault_fs.rs       the six filesystem commands, path-confined
```

## Status

Done: the crypto core, the vault format, the session layer, the storage
interface with three backends, the Rust filesystem commands, and the app UI
(unlock, import, export, delete, settings, change password).

Not done: the CI pipelines, multi-device support, and the headless daemon for
the SSH workflow. See `~/.commandcode/plans/encrypted-vault.md`.

The Rust side compiles and the native app runs. Everything passes:

```
npm test        28 tests, all passing
npm run smoke   the real app in a browser, end to end
npm run build   typecheck + production build
npm run lint
cd src-tauri && cargo test    6 path-confinement tests
```

The vault lives in `~/.local/share/app.vault.encrypted/vault/` on Linux
(`app_data_dir()` plus `vault`), i.e. `vault.json`, `index.enc` and
`blobs/`. Delete that directory to start over.
