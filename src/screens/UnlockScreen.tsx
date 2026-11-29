import { useEffect, useState, type FormEvent } from 'react'
import { fromUtf8 } from '../vault/bytes'
import { VaultSession } from '../vault/session'
import { VAULT_META_FILE, type VaultStorage } from '../vault/storage'
import { parseMeta, WrongPasswordError } from '../vault/vault'

interface Props {
  storage: VaultStorage
  onUnlock: (session: VaultSession) => void
  /** Shown above the password field: the account name or the server address. */
  label?: string
  onBack?: () => void
}

export function UnlockScreen({ storage, onUnlock, label, onBack }: Props) {
  const [exists, setExists] = useState<boolean | null>(null)
  const [accountName, setAccountName] = useState(label ?? '')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    storage.read(VAULT_META_FILE).then(
      async (bytes) => {
        try {
          const meta = parseMeta(fromUtf8(bytes))
          if (meta.account?.name) setAccountName(meta.account.name)
        } catch {
          // A malformed vault is reported when unlocking.
        }
        setExists(true)
      },
      () => setExists(false),
    )
  }, [storage])

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError('')

    if (!password) {
      setError('Enter your master password.')
      return
    }
    if (!exists && password !== confirm) {
      setError('The passwords do not match.')
      return
    }
    if (!exists && !accountName.trim()) {
      setError('Give the account a name.')
      return
    }

    setBusy(true)
    try {
      const session = exists
        ? await VaultSession.unlock(storage, password)
        : await VaultSession.create(storage, password, accountName.trim())
      onUnlock(session)
    } catch (caught) {
      setError(caught instanceof WrongPasswordError ? caught.message : String(caught))
      setBusy(false)
    }
  }

  if (exists === null) return <div className="fatal">Looking for a vault…</div>

  return (
    <div className="gate">
      <form className="card" onSubmit={submit}>
        <div className="card-head">
          <h1>{exists ? 'Unlock' : 'Create a vault'}</h1>
          {onBack && (
            <button type="button" className="ghost" onClick={onBack}>
              Back
            </button>
          )}
        </div>

        {accountName && exists && <p className="badge">Account: {accountName}</p>}

        <p className="muted">
          {exists
            ? 'Everything in the vault is encrypted. The master password is the only key.'
            : 'Pick a master password. There is no recovery — if it is lost, the files are lost.'}
        </p>

        {!exists && (
          <label>
            Account name
            <input
              type="text"
              value={accountName}
              spellCheck={false}
              onChange={(event) => setAccountName(event.target.value)}
            />
          </label>
        )}

        <label>
          Master password
          <input
            type="password"
            value={password}
            autoFocus
            autoComplete="current-password"
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>

        {!exists && (
          <label>
            Confirm password
            <input
              type="password"
              value={confirm}
              autoComplete="new-password"
              onChange={(event) => setConfirm(event.target.value)}
            />
          </label>
        )}

        {error && <p className="error">{error}</p>}

        <button type="submit" disabled={busy}>
          {busy ? 'Working…' : exists ? 'Unlock' : 'Create vault'}
        </button>
      </form>
    </div>
  )
}
