import { useEffect, useState } from 'react'
import { Confirm } from '../components/Confirm'
import { FileBrowser } from '../components/FileBrowser'
import { exposeShare, unexposeShare, type ExposeInfo } from '../vault/expose'
import { newSharePassword, type ShareRecord } from '../vault/share-link'
import { buildShareLink } from '../vault/share-client'
import { copyText, sharingStatus, startSharing, stopSharing, type ServeInfo } from '../vault/share'
import type { VaultSession } from '../vault/session'

interface Props {
  session: VaultSession
}

const EXPIRY = [
  { label: 'Choose an expiry…', value: '' },
  { label: '1 hour', value: String(60 * 60 * 1000) },
  { label: '24 hours', value: String(24 * 60 * 60 * 1000) },
  { label: '7 days', value: String(7 * 24 * 60 * 60 * 1000) },
  { label: '30 days', value: String(30 * 24 * 60 * 60 * 1000) },
  { label: 'Never', value: 'never' },
]

function expiryLabel(expiresAt: number | null, now: number): string {
  if (expiresAt === null) return 'never expires'
  if (now >= expiresAt) return 'expired'
  return `expires ${new Date(expiresAt).toLocaleString()}`
}

export function SharingScreen({ session }: Props) {
  const [mode, setMode] = useState<'list' | 'create'>('list')
  const [server, setServer] = useState<ServeInfo | null>(null)
  const [exposure, setExposure] = useState<ExposeInfo | null>(null)
  const [exposeNote, setExposeNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const [shares, setShares] = useState<ShareRecord[]>([])
  const [now, setNow] = useState(0)
  const [pending, setPending] = useState<
    { shareId: string; requestId: string; createdAt: number; files: { id: string; name: string; size: number }[] }[]
  >([])

  const [pickerFolder, setPickerFolder] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [folderIds, setFolderIds] = useState<string[]>([])
  const [fileIds, setFileIds] = useState<string[]>([])
  const [canWrite, setCanWrite] = useState(false)
  const [expiry, setExpiry] = useState('')
  const [password, setPassword] = useState(() => newSharePassword())
  const [created, setCreated] = useState<{ record: ShareRecord; password: string } | null>(null)
  const [deleting, setDeleting] = useState<ShareRecord | null>(null)
  const [regenerating, setRegenerating] = useState<ShareRecord | null>(null)

  useEffect(() => {
    sharingStatus().then(setServer, () => setServer(null))
    void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function refresh() {
    const list = await session.listShares().catch(() => [])
    setShares(list)
    setNow(Date.now())
    const requests = []
    for (const share of list) {
      for (const request of await session.listIncoming(share.id).catch(() => [])) {
        requests.push({ shareId: share.id, ...request })
      }
    }
    setPending(requests)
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

  function resetForm() {
    setPickerFolder(null)
    setName('')
    setFolderIds([])
    setFileIds([])
    setCanWrite(false)
    setExpiry('')
    setPassword(newSharePassword())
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
      setCreated({ record, password })
      resetForm()
      setMode('list')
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
      setCreated({ record, password: fresh })
      await refresh()
    } catch (caught) {
      setError(String(caught))
    } finally {
      setBusy(false)
      setRegenerating(null)
    }
  }

  function linkFor(share: ShareRecord): string | null {
    if (!server) return null
    const base = exposure?.address ?? server.addresses[0]
    return base ? buildShareLink(base, share.id, share.token) : null
  }

  const selectedCount = folderIds.length + fileIds.length

  function toggle(list: string[], id: string, setter: (next: string[]) => void) {
    setter(list.includes(id) ? list.filter((item) => item !== id) : [...list, id])
  }

  return (
    <div className="page">
      <header className="page-head">
        <div className="titles">
          <h1>{mode === 'create' ? 'New share link' : 'Sharing'}</h1>
          <p className="muted">
            {mode === 'create'
              ? 'Pick exactly what goes in the link, then choose an expiry.'
              : 'A link opens only the files you pick, and only in the Vault app.'}
          </p>
        </div>
        <div className="toolbar">
          {mode === 'create' ? (
            <>
              <button type="button" onClick={() => void create()} disabled={busy || !expiry || selectedCount === 0}>
                {busy ? 'Creating…' : 'Create link'}
              </button>
              <button
                type="button"
                className="ghost"
                onClick={() => {
                  setMode('list')
                  resetForm()
                  setError('')
                }}
              >
                Cancel
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => {
                setMode('create')
                setCreated(null)
                setError('')
              }}
            >
              Create share link
            </button>
          )}
        </div>
      </header>

      {error && <p className="error">{error}</p>}

      {mode === 'list' && (
        <>
          <section className="card wide">
            <div className="card-head">
              <h2>Share server</h2>
              <button type="button" className="ghost" onClick={() => void toggleServer()} disabled={busy}>
                {server ? 'Stop' : 'Start'}
              </button>
            </div>
            {server ? (
              <>
                <dl className="facts">
                  <dt>Address</dt>
                  <dd className="path">
                    <code>{exposure?.address ?? server.addresses[0]}</code>
                  </dd>
                </dl>
                {exposure ? (
                  <p className="notice">Reachable from another network. Links use this address.</p>
                ) : (
                  <p className="muted">Same network only. {exposeNote}</p>
                )}
              </>
            ) : (
              <p className="muted">Start the server before sharing a link.</p>
            )}
          </section>

          {created && (
            <section className="card wide">
              <h2>Link ready</h2>
              <p className="muted">Send the link and the password separately.</p>
              {linkFor(created.record) ? (
                <dl className="facts">
                  <dt>Link</dt>
                  <dd className="path">
                    <code>{linkFor(created.record)}</code>{' '}
                    <button type="button" className="ghost" onClick={() => void copyText(linkFor(created.record) ?? '')}>
                      Copy
                    </button>
                  </dd>
                  <dt>Password</dt>
                  <dd className="path">
                    <code>{created.password}</code>{' '}
                    <button type="button" className="ghost" onClick={() => void copyText(created.password)}>
                      Copy
                    </button>
                  </dd>
                </dl>
              ) : (
                <p className="notice">Start the share server above, then copy the link from the list.</p>
              )}
              <button type="button" className="ghost" onClick={() => setCreated(null)}>
                Done
              </button>
            </section>
          )}

          <h2>Links</h2>
          {shares.length === 0 ? (
            <p className="muted">No share links yet.</p>
          ) : (
            <ul className="listing">
              {shares.map((share) => {
                const expired = share.expiresAt !== null && now >= share.expiresAt
                return (
                  <li key={share.id} className="row">
                    <span className="name">
                      {share.name}
                      <span className="badge small">{share.permissions.write ? 'view + upload' : 'view only'}</span>
                    </span>
                    <span className={`meta${expired ? ' expired' : ''}`}>{expiryLabel(share.expiresAt, now)}</span>
                    <span className="row-actions">
                      <button
                        type="button"
                        className="ghost"
                        onClick={() => void copyText(linkFor(share) ?? '')}
                        disabled={!linkFor(share)}
                      >
                        Copy link
                      </button>
                      <button type="button" className="ghost" onClick={() => void copyText(share.password)}>
                        Copy password
                      </button>
                      <button type="button" className="ghost" onClick={() => setRegenerating(share)} disabled={busy}>
                        Regenerate
                      </button>
                      <button type="button" className="ghost" onClick={() => setDeleting(share)} disabled={busy}>
                        Delete
                      </button>
                    </span>
                  </li>
                )
              })}
            </ul>
          )}

          {pending.length > 0 && (
            <>
              <h2>Requests</h2>
              <p className="muted">Uploads from a guest. Nothing enters your vault until you accept it.</p>
              <ul className="listing">
                {pending.map((request) => (
                  <li key={`${request.shareId}-${request.requestId}`} className="row">
                    <span className="name">
                      {request.files.map((file) => file.name).join(', ')}
                    </span>
                    <span className="meta">{new Date(request.createdAt).toLocaleString()}</span>
                    <span className="row-actions">
                      <button
                        type="button"
                        onClick={() => void session.acceptIncoming(request.shareId, request.requestId).then(refresh)}
                      >
                        Accept
                      </button>
                      <button
                        type="button"
                        className="ghost"
                        onClick={() => void session.rejectIncoming(request.shareId, request.requestId).then(refresh)}
                      >
                        Reject
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}

      {mode === 'create' && (
        <div className="page-fill">
          <section className="card wide details-bar">
            <label>
              Name
              <input
                type="text"
                value={name}
                placeholder="Photos for Sam"
                onChange={(event) => setName(event.target.value)}
              />
            </label>

            <div className="field">
              <span className="field-label">Permissions</span>
              <div className="segmented">
                <button type="button" className={canWrite ? '' : 'active'} onClick={() => setCanWrite(false)}>
                  View only
                </button>
                <button type="button" className={canWrite ? 'active' : ''} onClick={() => setCanWrite(true)}>
                  View + upload
                </button>
              </div>
            </div>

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

            <label className="grow">
              Share password
              <input type="text" value={password} spellCheck={false} onChange={(event) => setPassword(event.target.value)} />
            </label>

            <div className="field">
              <span className="field-label">&nbsp;</span>
              <button type="button" className="ghost" onClick={() => setPassword(newSharePassword())}>
                New password
              </button>
            </div>
          </section>

          <FileBrowser
            session={session}
            folderId={pickerFolder}
            onNavigate={setPickerFolder}
            selectable
            selectedFolders={folderIds}
            selectedFiles={fileIds}
            onToggleFolder={(id) => toggle(folderIds, id, setFolderIds)}
            onToggleFile={(id) => toggle(fileIds, id, setFileIds)}
            onOpenFile={(entry) => toggle(fileIds, entry.id, setFileIds)}
            emptyLabel="Nothing here to share."
          />
        </div>
      )}

      {deleting && (
        <Confirm
          title={`Delete ${deleting.name}?`}
          message="The link stops working immediately. The files stay in your vault."
          confirmLabel="Delete link"
          danger
          onConfirm={() => {
            void session.deleteShare(deleting.id).then(refresh, (caught) => setError(String(caught)))
            setDeleting(null)
          }}
          onCancel={() => setDeleting(null)}
        />
      )}

      {regenerating && (
        <Confirm
          title={`Regenerate ${regenerating.name}?`}
          message="A new link and password are created. The old link stops working immediately."
          confirmLabel="Regenerate"
          danger
          onConfirm={() => void regenerate(regenerating)}
          onCancel={() => setRegenerating(null)}
        />
      )}
    </div>
  )
}
