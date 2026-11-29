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

## Using it

**Start.** Launching asks one thing: open a local account, or connect to a vault another device is
sharing.

**Accounts.** An account is a name plus a vault folder. Several can live on one device; the list of
them is per device (`~/.config/app.vault.encrypted/accounts.json`), not part of any vault, so it can
be cleared without touching your data. Create one, or import a folder copied from another machine —
the account name is read from the folder's own `vault.json`. *Forget* only removes the entry; the
folder stays put.

**The account name is bound into the key.** The same password under a different name derives a
different key and does not open the vault. It is mixed in after scrypt rather than used as the scrypt
salt, because a salt the attacker already knows buys nothing over a random one, which is what defeats
precomputation.

**Connect to a server.** On the other device, Settings → Sharing, then enter its address and token
here. The master password is typed on this device and never sent; only ciphertext crosses the
connection. The address must be on a private range, and requests go through Rust, so the webview
itself still makes no network calls and the CSP stays `connect-src 'none'`.

**View and play.** Click a file to open it. Images, video, audio, PDF and text all preview in
place, decrypted into memory and revoked when you close the viewer. There is no preview for other
kinds of file; export them instead. The preview limit is 256 MB, because the whole file has to fit
in memory.

**Edit.** Text files open in an editor. Images get rotate left and right. Saving never overwrites:
it writes a new encrypted entry that points at the one it replaces, so **Revert** always brings the
previous version back. Every version stays on disk.

**Move the vault.** The vault is a folder. Settings → *Where the vault lives* shows the current
folder and lets you point the app at another one; copying that folder to another device and pointing
the app at it there is the whole transfer story. The choice is stored per device, next to the app's
config, and is not part of the vault.

**Share on the network.** Settings → *Share on the network* starts a small HTTP server bound to
`0.0.0.0` on a random port. It serves **only the encrypted vault** — no plaintext and no key ever
crosses that boundary. Requests need a token generated for that session, and the server stops when
you lock the vault. Range requests work, so a client can stream a large file instead of downloading
it whole.

```
GET /                          a short explanation page
GET /v/vault.json?token=…      the public vault metadata
GET /v/<path>?token=…          any vault file, with Range support
```

## Status

Done: the crypto core, the vault format, the session layer, the storage
interface with three backends, the Rust filesystem commands, range reads,
the viewer and player, editing with a version chain, a movable vault location,
and the LAN share server.

Not done: the client that connects to a LAN share, the CI pipelines, mobile
packaging, and multi-device merge. See `~/.commandcode/plans/encrypted-vault.md`.

Everything passes:

```
npm test        44 tests
npm run smoke   the real app in a browser, end to end
npm run build   typecheck + production build
npm run lint
cd src-tauri && cargo test    16 tests
```

## Where the vault lives

New accounts default to a folder you can see and back up, not one buried in
app storage:

| Platform | Default |
| --- | --- |
| Linux, macOS, Windows | `~/Documents/Vault/<account>` |
| Android | `/storage/emulated/0/Vault/<account>` (needs All files access) |
| iOS | the app's `Documents/Vault/<account>` |

Any absolute path can be used instead; the choice is per device in
`~/.config/app.vault.encrypted/vault-path` (or the platform equivalent) and is
not part of the vault. Before a location is accepted the app creates it and
tests that it is writable, so a permission problem shows up at that moment
rather than mid-import.

**What survives uninstalling.** On desktop and Android, yes: the default lives
outside the app and stays. Android needs All files access for that, which the
APK declares; without the grant the folder is not writable and the app says so.
The account form shows that path as a fixed, read-only value on Android, so the
location is never a guess.

On **iOS the app's Documents folder is deleted with the app**. That is a known,
unresolved limitation: a vault on an iPhone does not survive uninstalling.

### Notes for the mobile builds

A listening socket needs the Android `INTERNET` permission, so the mobile
manifest cannot drop it the way the first plan assumed. Outbound requests are
still blocked by the CSP and there is no outbound code. `allowBackup` stays
false and the iOS vault folder needs `NSURLIsExcludedFromBackupKey`.
