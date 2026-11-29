import { useEffect, useState } from 'react'
import { copyText, sharingStatus, startSharing, stopSharing, type ServeInfo } from '../vault/share'
import { exposeShare, unexposeShare, type ExposeInfo } from '../vault/expose'
import { buildShareLink } from '../vault/share-client'
import { newSharePassword, type ShareRecord } from '../vault/share-link'
import type { VaultSession } from '../vault/session'

interface Props {
  session: VaultSession
}

interface TreeNode {
  kind: 'folder' | 'file'
  id: string
  name: string
  depth: number
}

const EXPIRY = [
  { label: 'Choose an expiry…', value: '' },
  { label: '1 hour', value: String(60 * 60 * 1000) },
  { label: '24 hours', value: String(24 * 60 * 60 * 1000) },
  { label: '7 days', value: String(7 * 24 * 60 * 60 * 1000) },
  { label: '30 days', value: String(30 * 24 * 60 * 60 * 1000) },
  { label: 'Never', value: 'never' },
]

function flatten(session: VaultSession, parent: string | null, depth: number, out: TreeNode[]): TreeNode[] {
  for (const folder of session.foldersIn(parent)) {
    out.push({ kind: 'folder', id: folder.id, name: folder.name, depth })
    flatten(session, folder.id, depth + 1, out)
  }
  for (const entry of session.entriesIn(parent)) {
    out.push({ kind: 'file', id: entry.id, name: entry.name, depth })
  }
  return out
}

function expiryLabel(expiresAt: number | null, now: number): string {
  if (expiresAt === null) return 'never expires'
  if (now >= expiresAt) return 'expired'
  return `expires ${new Date(expiresAt).toLocaleString()}`
}

export function SharingPanel({ session }: Props) {
  const [server, setServer] = useState<ServeInfo | null>(null)
  const [exposure, setExposure] = useState<ExposeInfo | null>(null)
  const [exposeNote, setExposeNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const [shares, setShares] = useState<ShareRecord[]>([])
  // Captured when the list refreshes, so rendering does not read the clock.
  const [now, setNow] = useState(0)
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [folderIds, setFolderIds] = useState<string[]>([])
  const [fileIds, setFileIds] = useState<string[]>([])
  const [canWrite, setCanWrite] = useState(false)
  const [expiry, setExpiry] = useState('')
  const [password, setPassword] = useState(() => newSharePassword())
  const [result, setResult] = useState<{ record: ShareRecord; password: string } | null>(null)

  const [incoming, setIncoming] = useState<
    { shareId: string; requestId: string; createdAt: number; files: { id: string; name: string; size: number }[] }[]
  >([])

  const tree = creating ? flatten(session, null, 0, []) : []

  useEffect(() => {
    sharingStatus().then(setServer, () => setServer(null))
    void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function refresh() {
    const list = await session.listShares().catch(() => [])
    setShares(list)
    setNow(Date.now())
    const pending = []
    for (const share of list) {
      for (const request of await session.listIncoming(share.id).catch(() => [])) {
        pending.push({ shareId: share.id, ...request })
      }
    }
    setIncoming(pending)
  }

  async function toggleServer() {
    setBusy(true)
    setError('')
    try {
      if (server) {
        await unexposeShare(server.port).catch(() => undefined)
        await stopSharing()
        setServer(null)
        setExposure(null)
        setExposeNote('')
      } else {
        const info = await startSharing()
        setServer(info)
        setExposure(null)
        setExposeNote('')
        const host = info.addresses[0] ? new URL(info.addresses[0]).hostname : ''
        if (host) {
          try {
            setExposure(await exposeShare(info.port, host))
          } catch (caught) {
            // Same-network only; say why rather than handing over a dead link.
            setExposeNote(String(caught))
          }
        }
      }
    } catch (caught) {
      setError(String(caught))
    } finally {
      setBusy(false)
    }
  }

  async function create() {
    if (!expiry) {
      setError('Choose an expiry for the link.')
      return
    }
    setBusy(true)
    setError('')
    try {
      const record = await session.createShare({
        name: name.trim() || 'Shared files',
        password,
        permissions: { read: true, write: canWrite },
        expiresAt: expiry === 'never' ? null : Date.now() + Number(expiry),
        folderIds,
        fileIds,
      })
      setResult({ record, password })
      setCreating(false)
      setName('')
      setFolderIds([])
      setFileIds([])
      setCanWrite(false)
      setExpiry('')
      setPassword(newSharePassword())
      await refresh()
    } catch (caught) {
      setError(String(caught))
    } finally {
      setBusy(false)
    }
  }

  async function regenerate(share: ShareRecord) {
    setBusy(true)
    setError('')
    try {
      const fresh = newSharePassword()
      const record = await session.regenerateShare(share.id, fresh)
      setResult({ record, password: fresh })
      await refresh()
    } catch (caught) {
      setError(String(caught))
    } finally {
      setBusy(false)
    }
  }

  async function remove(share: ShareRecord) {
    setBusy(true)
    try {
      await session.deleteShare(share.id)
      await refresh()
    } catch (caught) {
      setError(String(caught))
    } finally {
      setBusy(false)
    }
  }

  function linkFor(share: ShareRecord): string | null {
    if (!server) return null
    // Prefer the public address, so the link works from another network.
    const base = exposure?.address ?? server.addresses[0]
    return base ? buildShareLink(base, share.id, share.token) : null
  }

  return (
    <section className="card wide">
      <h2>Share links</h2>
      <p className="muted">
        A link opens only the files you pick, and only in the Vault app. The carrying server never
        has a key, so it cannot read anything it serves.
      </p>

      <div className="toolbar">
        <button type="button" className="ghost" onClick={() => void toggleServer()} disabled={busy}>
          {server ? 'Stop the share server' : 'Start the share server'}
        </button>
        {server && <span className="badge">{exposure?.address ?? server.addresses[0]}</span>}
      </div>

      {exposure && (
        <p className="notice">
          Reachable from another network at {exposure.address}. The link below uses it.
        </p>
      )}
      {!exposure && exposeNote && (
        <p className="muted">
          Same network only: {exposeNote}
        </p>
      )}

      {error && <p className="error">{error}</p>}

      {result && (
        <div className="card inner">
          <h3>Link ready</h3>
          {linkFor(result.record) ? (
            <>
              <p className="muted">Send the link and the password separately.</p>
              <dl className="facts">
                <dt>Link</dt>
                <dd className="path">
                  <code>{linkFor(result.record)}</code>{' '}
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => void copyText(linkFor(result.record) ?? '')}
                  >
                    Copy
                  </button>
                </dd>
                <dt>Password</dt>
                <dd className="path">
                  <code>{result.password}</code>{' '}
                  <button type="button" className="ghost" onClick={() => void copyText(result.password)}>
                    Copy
                  </button>
                </dd>
              </dl>
            </>
          ) : (
            <p className="notice">
              The share exists, but a link needs the server running. Start the share server above,
              then copy the link from the list below.
            </p>
          )}
          <button type="button" className="ghost" onClick={() => setResult(null)}>
            Done
          </button>
        </div>
      )}

      {creating ? (
        <div className="card inner">
          <h3>New share</h3>
          <label>
            Name
            <input type="text" value={name} onChange={(event) => setName(event.target.value)} placeholder="Photos for Sam" />
          </label>

          <p className="muted">What is in the link</p>
          <ul className="tree">
            {tree.length === 0 && <li className="muted">The vault is empty.</li>}
            {tree.map((node) => {
              const selected = node.kind === 'folder' ? folderIds.includes(node.id) : fileIds.includes(node.id)
              return (
                <li key={node.id} style={{ paddingLeft: `${node.depth * 1.1}rem` }}>
                  <label className="tree-row">
                    <input
                      type="checkbox"
                      checked={selected}
                      onChange={(event) => {
                        const setter = node.kind === 'folder' ? setFolderIds : setFileIds
                        const current = node.kind === 'folder' ? folderIds : fileIds
                        setter(
                          event.target.checked
                            ? [...current, node.id]
                            : current.filter((id) => id !== node.id),
                        )
                      }}
                    />
                    <span>
                      {node.kind === 'folder' ? '📁 ' : ''}
                      {node.name}
                    </span>
                  </label>
                </li>
              )
            })}
          </ul>

          <label className="checkbox-row">
            <input type="checkbox" checked={canWrite} onChange={(event) => setCanWrite(event.target.checked)} />
            Allow uploads (they arrive as requests for you to accept)
          </label>

          <label>
            Expiry
            <select value={expiry} onChange={(event) => setExpiry(event.target.value)}>
              {EXPIRY.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>

          <label>
            Share password
            <input type="text" value={password} spellCheck={false} onChange={(event) => setPassword(event.target.value)} />
          </label>
          <div className="toolbar">
            <button type="button" className="ghost" onClick={() => setPassword(newSharePassword())}>
              New password
            </button>
          </div>

          <div className="toolbar">
            <button
              type="button"
              onClick={() => void create()}
              disabled={busy || !expiry || (folderIds.length === 0 && fileIds.length === 0)}
            >
              {busy ? 'Creating…' : 'Create link'}
            </button>
            <button type="button" className="ghost" onClick={() => setCreating(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="toolbar">
          <button type="button" onClick={() => setCreating(true)}>
            New share link
          </button>
        </div>
      )}

      {shares.length > 0 && (
        <ul className="listing">
          {shares.map((share) => {
            const link = linkFor(share)
            const expired = share.expiresAt !== null && now >= share.expiresAt
            return (
              <li key={share.id} className="row">
                <span className="name">
                  {share.name}
                  <span className="badge small">{share.permissions.write ? 'read + write' : 'read'}</span>
                </span>
                <span className={`meta${expired ? ' expired' : ''}`}>{expiryLabel(share.expiresAt, now)}</span>
                <span className="row-actions">
                  {link && (
                    <button type="button" className="ghost" onClick={() => void copyText(link)}>
                      Copy link
                    </button>
                  )}
                  <button type="button" className="ghost" onClick={() => void regenerate(share)} disabled={busy}>
                    Regenerate
                  </button>
                  <button type="button" className="ghost" onClick={() => void remove(share)} disabled={busy}>
                    Delete
                  </button>
                </span>
              </li>
            )
          })}
        </ul>
      )}

      {incoming.length > 0 && (
        <>
          <h3>Requests</h3>
          <p className="muted">Uploads from a guest. Nothing enters your vault until you accept it.</p>
          <ul className="listing">
            {incoming.map((request) => (
              <li key={`${request.shareId}-${request.requestId}`} className="row">
                <span className="name">
                  {request.files.length} file{request.files.length === 1 ? '' : 's'}
                  <span className="badge small">{request.files.map((file) => file.name).join(', ')}</span>
                </span>
                <span className="meta">{new Date(request.createdAt).toLocaleString()}</span>
                <span className="row-actions">
                  <button
                    type="button"
                    onClick={() =>
                      void session.acceptIncoming(request.shareId, request.requestId).then(refresh)
                    }
                  >
                    Accept
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() =>
                      void session.rejectIncoming(request.shareId, request.requestId).then(refresh)
                    }
                  >
                    Reject
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  )
}
