import { useState, type FormEvent } from 'react'
import { VAULT_META_FILE, type VaultStorage } from '../vault/storage'
import { isPrivateAddress, RemoteStorage } from '../vault/storage-remote'

interface Props {
  onConnected: (storage: VaultStorage, label: string) => void
  onBack: () => void
}

export function ConnectScreen({ onConnected, onBack }: Props) {
  const [address, setAddress] = useState('')
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function connect(event: FormEvent) {
    event.preventDefault()
    setError('')

    const url = address.trim().replace(/\/+$/, '')
    if (!isPrivateAddress(url)) {
      setError('That is not a private address. Use the LAN or Tailscale address of the sharing device.')
      return
    }
    if (!token.trim()) {
      setError('Paste the token shown on the sharing device.')
      return
    }

    setBusy(true)
    try {
      const storage = new RemoteStorage(url, token.trim())
      // Prove the connection works before handing over, so a wrong token or a
      // device that is asleep fails here with a clear message.
      await storage.read(VAULT_META_FILE)
      onConnected(storage, url.replace(/^https?:\/\//, ''))
    } catch (caught) {
      setError(`Could not reach that vault. ${String(caught)}`)
      setBusy(false)
    }
  }

  return (
    <div className="gate">
      <div className="card">
        <div className="card-head">
          <h1>Connect to a server</h1>
          <button type="button" className="ghost" onClick={onBack}>
            Back
          </button>
        </div>
        <p className="muted">
          On the other device open Settings → Sharing and start sharing. Enter what it shows
          here. Only ciphertext crosses the connection; the master password is typed on this
          device and never sent.
        </p>
        <form onSubmit={connect}>
          <label>
            Address
            <input
              type="text"
              value={address}
              autoFocus
              spellCheck={false}
              placeholder="http://192.168.0.7:40651"
              onChange={(event) => setAddress(event.target.value)}
            />
          </label>
          <label>
            Token
            <input
              type="text"
              value={token}
              spellCheck={false}
              placeholder="the token shown on the sharing device"
              onChange={(event) => setToken(event.target.value)}
            />
          </label>
          {error && <p className="error">{error}</p>}
          <div className="toolbar">
            <button type="submit" disabled={busy}>
              {busy ? 'Connecting…' : 'Connect'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
