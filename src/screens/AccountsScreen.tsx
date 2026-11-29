import { useEffect, useState, type FormEvent } from 'react'
import { Confirm } from '../components/Confirm'
import {
  addAccount,
  defaultAccountPath,
  defaultAccountRoot,
  listAccounts,
  removeAccount,
  type AccountEntry,
} from '../vault/accounts'
import { fromUtf8 } from '../vault/bytes'
import {
  pickFolder,
  platformKind,
  openStorageSettings,
  setVaultLocation,
  storageCheck,
  type PlatformKind,
  type StorageState,
} from '../vault/location'
import { VaultSession } from '../vault/session'
import { VAULT_META_FILE, type VaultStorage } from '../vault/storage'
import { createStorage } from '../vault/storage-factory'
import { parseMeta } from '../vault/vault'

interface Props {
  onOpen: (storage: VaultStorage, label: string) => void
  onSession: (session: VaultSession) => void
  onBack: () => void
}

type Mode = 'list' | 'create' | 'import'

// Mirrors the Rust slug: keep letters, digits, dash and underscore.
function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/^-+|-+$/g, '')
}

export function AccountsScreen({ onOpen, onSession, onBack }: Props) {
  const [accounts, setAccounts] = useState<AccountEntry[]>([])
  const [mode, setMode] = useState<Mode>('list')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [folder, setFolder] = useState('')
  const [importPath, setImportPath] = useState('')
  const [confirming, setConfirming] = useState<AccountEntry | null>(null)
  const [accountRoot, setAccountRoot] = useState('')
  const [platform, setPlatform] = useState<PlatformKind>('desktop')
  const [storage, setStorage] = useState<StorageState | null>(null)
  const [openedSettings, setOpenedSettings] = useState(false)

  useEffect(() => {
    listAccounts().then(setAccounts, () => setAccounts([]))
  }, [])

  useEffect(() => {
    defaultAccountRoot().then(setAccountRoot, () => setAccountRoot(''))
    platformKind().then(setPlatform, () => setPlatform('desktop'))
    storageCheck().then(setStorage, () => setStorage(null))
  }, [])

  // Coming back from Settings is the moment the grant can have happened.
  useEffect(() => {
    const recheck = () => {
      if (document.visibilityState !== 'visible') return
      void storageCheck().then(setStorage, () => setStorage(null))
    }
    document.addEventListener('visibilitychange', recheck)
    return () => document.removeEventListener('visibilitychange', recheck)
  }, [])

  // Derived while rendering: the folder is shown before it is created, so it
  // is a decision rather than a surprise.
  const suggested = accountRoot && name.trim() ? `${accountRoot}/${slugify(name)}` : ''

  async function open(entry: AccountEntry) {
    setError('')
    setBusy(true)
    try {
      await setVaultLocation(entry.path ?? '')
      onOpen(await createStorage(), entry.name)
    } catch (caught) {
      setError(String(caught))
      setBusy(false)
    }
  }

  async function create(event: FormEvent) {
    event.preventDefault()
    setError('')
    if (!name.trim()) {
      setError('Give the account a name.')
      return
    }
    if (password !== confirm) {
      setError('The passwords do not match.')
      return
    }
    if (!password) {
      setError('Choose a master password.')
      return
    }
    setBusy(true)
    try {
      const label = name.trim()
      if ((await listAccounts()).some((entry) => entry.name.toLowerCase() === label.toLowerCase())) {
        throw new Error(`an account called ${label} already exists on this device. Open it instead.`)
      }

      // The folder defaults to one derived from the name, but any absolute
      // path can be used, including a mounted drive.
      const path = folder.trim() || (await defaultAccountPath(label))
      await setVaultLocation(path)
      const storage = await createStorage()
      // Never create over an existing vault: that would destroy it.
      const occupied = await storage.read(VAULT_META_FILE).then(
        () => true,
        () => false,
      )
      if (occupied) {
        throw new Error(
          `a vault already lives in ${path}. Open it with Import folder, or choose another folder.`,
        )
      }
      const session = await VaultSession.create(storage, password, label)
      const next = await addAccount({ name: name.trim(), kind: 'local', path })
      setAccounts(next)
      onSession(session)
    } catch (caught) {
      setError(String(caught))
      setBusy(false)
    }
  }

  async function importExisting(event: FormEvent) {
    event.preventDefault()
    setError('')
    const path = importPath.trim()
    if (!path) {
      setError('Give the folder that holds the vault.')
      return
    }
    setBusy(true)
    try {
      await setVaultLocation(path)
      const storage = await createStorage()
      // The account name lives in the vault's own metadata, so an imported
      // folder is listed under the name it was created with.
      const meta = parseMeta(fromUtf8(await storage.read(VAULT_META_FILE)))
      const label = meta.account?.name || (path.split('/').filter(Boolean).at(-1) ?? path)
      const next = await addAccount({ name: label, kind: 'local', path })
      setAccounts(next)
      onOpen(storage, label)
    } catch (caught) {
      setError(
        `That folder does not look like a vault, or it cannot be read. ${String(caught)}`,
      )
      setBusy(false)
    }
  }

  return (
    <div className="gate">
      <div className="card wide">
        <div className="card-head">
          <h1>Accounts on this device</h1>
          <button type="button" className="ghost" onClick={onBack}>
            Back
          </button>
        </div>

        {error && <p className="error">{error}</p>}

        {mode === 'list' && (
          <>
            {accounts.length === 0 ? (
              <p className="muted">
                No accounts yet. Create one, or import a folder that already holds a vault.
              </p>
            ) : (
              <ul className="listing">
                {accounts.map((entry) => (
                  <li key={entry.id} className="row">
                    <button type="button" className="name" onClick={() => void open(entry)}>
                      {entry.name}
                    </button>
                    <span className="meta path">{entry.path}</span>
                    <span className="row-actions">
                      <button type="button" onClick={() => void open(entry)} disabled={busy}>
                        Open
                      </button>
                      <button
                        type="button"
                        className="ghost"
                        onClick={() => setConfirming(entry)}
                      >
                        Forget
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            )}

            <div className="toolbar">
              <button type="button" onClick={() => setMode('create')}>
                Create account
              </button>
              <button type="button" className="ghost" onClick={() => setMode('import')}>
                Import folder
              </button>
            </div>
            <p className="muted small">
              Forget only removes the entry from this list. The vault folder stays where it is.
            </p>
          </>
        )}

        {mode === 'create' && storage && !storage.ready && (
          <div className="notice-block">
            <h2>Storage access is needed</h2>
            <p>
              The vault is kept in <code>{storage.path}</code>, outside the app, so clearing app
              data or uninstalling cannot touch it. Writing there needs one permission that
              Android only grants from Settings.
            </p>
            <ol>
              <li>Open Settings → Apps → Vault → Special app access → All files access.</li>
              <li>Turn Vault on.</li>
              <li>Come back here and press Check again.</li>
            </ol>
            <p className="muted small">{storage.reason}</p>
            <div className="toolbar">
              <button
                type="button"
                onClick={() => {
                  setOpenedSettings(true)
                  void openStorageSettings().catch((caught) => setError(String(caught)))
                }}
              >
                Open settings
              </button>
              <button
                type="button"
                className="ghost"
                onClick={() => void storageCheck().then(setStorage, () => setStorage(null))}
              >
                Check again
              </button>
            </div>
            {openedSettings && (
              <p className="muted small">
                Turn Vault on in that list, then come back. This screen re-checks by itself.
              </p>
            )}
          </div>
        )}

        {mode === 'create' && (
          <form onSubmit={create}>
            <label>
              Account name
              <input
                type="text"
                value={name}
                autoFocus
                spellCheck={false}
                placeholder="alice"
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <label>
              Master password
              <input
                type="password"
                value={password}
                autoComplete="new-password"
                onChange={(event) => setPassword(event.target.value)}
              />
            </label>
            <label>
              Confirm master password
              <input
                type="password"
                value={confirm}
                autoComplete="new-password"
                onChange={(event) => setConfirm(event.target.value)}
              />
            </label>
            <div className="field">
              <span className="field-label">Folder</span>
              {platform === 'desktop' ? (
                <div className="picker-row">
                  <input
                    type="text"
                    value={folder}
                    spellCheck={false}
                    placeholder={suggested || 'Leave empty to use the default folder'}
                    onChange={(event) => setFolder(event.target.value)}
                  />
                  <button
                    type="button"
                    className="ghost"
                    onClick={() =>
                      void pickFolder().then(
                        (picked) => {
                          if (picked) setFolder(picked)
                        },
                        (caught) => setError(String(caught)),
                      )
                    }
                  >
                    Choose…
                  </button>
                </div>
              ) : (
                <input type="text" value={suggested || 'Resolving the default folder…'} readOnly />
              )}
            </div>
            <p className="muted small">
              {platform === 'desktop'
                ? folder.trim() === ''
                  ? `Leave empty to use ${suggested || 'the default folder'}.`
                  : `The vault will live in ${folder}.`
                : 'This is where the vault is stored on this device. It is fixed, so you always know where your data is.'}
            </p>
            <p className="muted small">
              On a computer the vault lives in <code>Documents/Vault</code>, a folder you can see and
              back up. On Android it lives in <code>/storage/emulated/0/Vault</code>, outside the
              app, so clearing app data or uninstalling does not touch it.
            </p>
            <p className="muted small">
              The account name is part of the key derivation: the same password under a different
              name will not open this vault.
            </p>
            <div className="toolbar">
              <button type="submit" disabled={busy}>
                {busy ? 'Creating…' : 'Create account'}
              </button>
              <button type="button" className="ghost" onClick={() => setMode('list')}>
                Cancel
              </button>
            </div>
          </form>
        )}

        {mode === 'import' && (
          <form onSubmit={importExisting}>
            <label>
              Folder holding the vault
              <input
                type="text"
                value={importPath}
                autoFocus
                spellCheck={false}
                placeholder="/mnt/storage/vault-alice"
                onChange={(event) => setImportPath(event.target.value)}
              />
            </label>
            <p className="muted small">
              Point at a folder you copied from another device. It holds the account file, the
              index and the encrypted blobs.
            </p>
            <div className="toolbar">
              <button type="submit" disabled={busy}>
                {busy ? 'Opening…' : 'Import and open'}
              </button>
              <button type="button" className="ghost" onClick={() => setMode('list')}>
                Cancel
              </button>
            </div>
          </form>
        )}
      </div>

      {confirming && (
        <Confirm
          title={`Forget ${confirming.name}?`}
          message="This only removes it from this device's list. The vault folder stays where it is and can be added again with Import folder. Nothing is deleted."
          confirmLabel="Forget"
          danger
          onConfirm={() => {
            void removeAccount(confirming.id).then(setAccounts, (caught) => setError(String(caught)))
            setConfirming(null)
          }}
          onCancel={() => setConfirming(null)}
        />
      )}
    </div>
  )
}
