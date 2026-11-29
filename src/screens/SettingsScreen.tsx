import { useEffect, useState, type FormEvent } from 'react'
import { AppShell, type View } from '../components/AppShell'
import { aeadBackendName } from '../vault/crypto'
import { getVaultLocation, setVaultLocation } from '../vault/location'
import type { VaultSession } from '../vault/session'
import { copyText, sharingStatus, startSharing, stopSharing, type ServeInfo } from '../vault/share'

interface Props {
  session: VaultSession
  onNavigate: (view: View) => void
  onLock: () => void
}

type Section = 'password' | 'location' | 'share' | 'about'

const SECTIONS: { id: Section; label: string }[] = [
  { id: 'password', label: 'Master password' },
  { id: 'location', label: 'Vault location' },
  { id: 'share', label: 'Sharing' },
  { id: 'about', label: 'About' },
]

export function SettingsScreen({ session, onNavigate, onLock }: Props) {
  const [section, setSection] = useState<Section>('password')

  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [used, setUsed] = useState<number | null>(null)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const [location, setLocation] = useState<string | null>(null)
  const [target, setTarget] = useState('')
  const [moving, setMoving] = useState(false)

  const [share, setShare] = useState<ServeInfo | null>(null)
  const [sharing, setSharing] = useState(false)
  const [shareError, setShareError] = useState('')

  useEffect(() => {
    session.usedBytes().then(setUsed, () => setUsed(null))
  }, [session])

  useEffect(() => {
    getVaultLocation().then(setLocation, () => setLocation(null))
    sharingStatus().then(setShare, () => setShare(null))
  }, [])

  async function changePassword(event: FormEvent) {
    event.preventDefault()
    setError('')
    setNotice('')
    if (!password) {
      setError('Enter a new master password.')
      return
    }
    if (password !== confirm) {
      setError('The passwords do not match.')
      return
    }
    setBusy(true)
    try {
      await session.changePassword(password)
      setPassword('')
      setConfirm('')
      setNotice('Master password changed. No file was re-encrypted.')
    } catch (caught) {
      setError(String(caught))
    } finally {
      setBusy(false)
    }
  }

  async function move(event: FormEvent) {
    event.preventDefault()
    setError('')
    setNotice('')
    setMoving(true)
    try {
      const moved = await setVaultLocation(target)
      setLocation(moved)
      setTarget('')
      setNotice(`Vault location changed to ${moved}. Reloading…`)
      setTimeout(() => window.location.reload(), 1200)
    } catch (caught) {
      setError(String(caught))
      setMoving(false)
    }
  }

  async function toggleSharing() {
    setShareError('')
    setNotice('')
    setSharing(true)
    try {
      if (share) {
        await stopSharing()
        setShare(null)
      } else {
        setShare(await startSharing())
      }
    } catch (caught) {
      setShareError(String(caught))
    } finally {
      setSharing(false)
    }
  }

  return (
    <AppShell active="settings" onNavigate={onNavigate} onLock={onLock}>
      <div className="page">
        <header className="page-head">
          <div className="titles">
            <h1>Settings</h1>
          </div>
        </header>

        <div className="split">
          <nav className="subnav" aria-label="Settings sections">
            {SECTIONS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={section === item.id ? 'active' : ''}
                onClick={() => {
                  setSection(item.id)
                  setError('')
                  setNotice('')
                }}
              >
                {item.label}
              </button>
            ))}
          </nav>

          <div className="panels">
            {error && <p className="error">{error}</p>}
            {notice && <p className="notice">{notice}</p>}

            {section === 'password' && (
              <section className="card">
                <h2>Master password</h2>
                <p className="muted">
                  Changing the password re-wraps the vault key. Nothing is re-encrypted, so it is
                  instant however large the vault is.
                </p>
                <form onSubmit={changePassword}>
                  <label>
                    New master password
                    <input
                      type="password"
                      value={password}
                      autoComplete="new-password"
                      onChange={(event) => setPassword(event.target.value)}
                    />
                  </label>
                  <label>
                    Confirm new password
                    <input
                      type="password"
                      value={confirm}
                      autoComplete="new-password"
                      onChange={(event) => setConfirm(event.target.value)}
                    />
                  </label>
                  <button type="submit" disabled={busy}>
                    {busy ? 'Working…' : 'Change password'}
                  </button>
                </form>
              </section>
            )}

            {section === 'location' && (
              <section className="card">
                <h2>Vault location</h2>
                <p className="muted">
                  The vault is a folder. Copy it to another device and point the app at it there —
                  that device then holds the vault. Nothing inside it is tied to this machine.
                </p>
                <dl className="facts">
                  <dt>Current location</dt>
                  <dd className="path">{location ?? 'This site’s storage (fixed)'}</dd>
                </dl>
                {location !== null ? (
                  <form onSubmit={move}>
                    <label>
                      Move to another folder (absolute path)
                      <input
                        type="text"
                        value={target}
                        spellCheck={false}
                        placeholder="/mnt/storage/vault"
                        onChange={(event) => setTarget(event.target.value)}
                      />
                    </label>
                    <button type="submit" disabled={moving || target.trim() === ''}>
                      {moving ? 'Moving…' : 'Use this folder'}
                    </button>
                  </form>
                ) : (
                  <p className="muted">
                    In the browser the vault lives in this site’s storage and cannot be moved. The
                    desktop and mobile builds use a folder.
                  </p>
                )}
              </section>
            )}

            {section === 'share' && (
              <section className="card">
                <h2>Share on the network</h2>
                <p className="muted">
                  Only the encrypted vault is served — never plaintext and never the key. Open the
                  Vault app on the other device, point it at the address below, and enter the master
                  password there. The share stops when you lock the vault.
                </p>
                <p className="muted">
                  These addresses only work on the same network. From another network, join both
                  devices to a Tailscale (or Headscale) network and use this device’s{' '}
                  <code>100.x</code> address instead — the app accepts it, and Tailscale encrypts the
                  transport.
                </p>
                {shareError && <p className="error">{shareError}</p>}
                {share ? (
                  <>
                    <ul className="addresses">
                      {share.addresses.map((address) => (
                        <li key={address}>
                          <a href={address} target="_blank" rel="noreferrer">
                            {address}
                          </a>
                        </li>
                      ))}
                    </ul>
                    <dl className="facts">
                      <dt>Token</dt>
                      <dd className="path">
                        <code>{share.token}</code>{' '}
                        <button
                          type="button"
                          className="ghost"
                          onClick={() => void copyText(share.token)}
                        >
                          Copy
                        </button>
                      </dd>
                    </dl>
                    <button
                      type="button"
                      className="ghost"
                      onClick={() => void toggleSharing()}
                      disabled={sharing}
                    >
                      {sharing ? 'Stopping…' : 'Stop sharing'}
                    </button>
                  </>
                ) : location !== null ? (
                  <button type="button" onClick={() => void toggleSharing()} disabled={sharing}>
                    {sharing ? 'Starting…' : 'Start sharing'}
                  </button>
                ) : (
                  <p className="muted">Sharing needs the desktop or mobile app.</p>
                )}
              </section>
            )}

            {section === 'about' && (
              <section className="card">
                <h2>This build</h2>
                <dl className="facts">
                  <dt>Cipher backend</dt>
                  <dd>
                    {aeadBackendName === 'webcrypto'
                      ? 'WebCrypto (hardware accelerated)'
                      : 'noble (pure JavaScript fallback)'}
                  </dd>
                  <dt>Files in the vault</dt>
                  <dd>{session.entries().length}</dd>
                  <dt>Folders</dt>
                  <dd>{session.allFolders().length}</dd>
                  <dt>Space used</dt>
                  <dd>{used === null ? '—' : `${(used / 1024 / 1024).toFixed(2)} MB`}</dd>
                </dl>
                <p className="muted">
                  The vault never contacts a network. There is no account and no server.
                </p>
              </section>
            )}
          </div>
        </div>
      </div>
    </AppShell>
  )
}
