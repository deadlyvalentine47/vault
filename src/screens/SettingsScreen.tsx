import { useEffect, useState, type FormEvent } from 'react'
import { aeadBackendName } from '../vault/crypto'
import type { VaultSession } from '../vault/session'

interface Props {
  session: VaultSession
  onBack: () => void
  onLock: () => void
}

export function SettingsScreen({ session, onBack, onLock }: Props) {
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [used, setUsed] = useState<number | null>(null)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    session.usedBytes().then(setUsed, () => setUsed(null))
  }, [session])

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

  return (
    <div className="shell">
      <header>
        <h1>Settings</h1>
        <div className="actions">
          <button type="button" onClick={onBack}>
            Back
          </button>
          <button type="button" className="ghost" onClick={onLock}>
            Lock
          </button>
        </div>
      </header>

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

          {error && <p className="error">{error}</p>}
          {notice && <p className="notice">{notice}</p>}

          <button type="submit" disabled={busy}>
            {busy ? 'Working…' : 'Change password'}
          </button>
        </form>
      </section>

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
          <dt>Space used</dt>
          <dd>{used === null ? '—' : `${(used / 1024 / 1024).toFixed(2)} MB`}</dd>
        </dl>
        <p className="muted">
          The vault never contacts a network. There is no account and no server.
        </p>
      </section>
    </div>
  )
}
