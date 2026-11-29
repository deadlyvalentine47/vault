import { useMemo, useState, type FormEvent } from 'react'
import { FileBrowser } from '../components/FileBrowser'
import { useBackHandler } from '../lib/back'
import { asBufferSource } from '../vault/bytes'
import { previewKind } from '../vault/preview'
import { readSharedFile } from '../vault/session'
import {
  fetchShareInfo,
  fetchShareManifest,
  parseShareLink,
  ShareStorage,
  uploadToShare,
  type ShareInfo,
  type ShareLinkParts,
} from '../vault/share-client'
import type { ShareManifest } from '../vault/share-link'
import { sharedTree } from '../vault/shared-source'

interface Props {
  onBack: () => void
}

export function ShareGuestScreen({ onBack }: Props) {
  const [link, setLink] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const [parts, setParts] = useState<ShareLinkParts | null>(null)
  const [info, setInfo] = useState<ShareInfo | null>(null)
  const [manifest, setManifest] = useState<ShareManifest | null>(null)
  const [shareKey, setShareKey] = useState<Uint8Array | null>(null)
  const [preview, setPreview] = useState<{ name: string; text?: string; url?: string } | null>(null)
  const [folderId, setFolderId] = useState<string | null>(null)

  const tree = useMemo(() => (manifest ? sharedTree(manifest) : null), [manifest])
  const breadcrumb = tree ? tree.folderPath(folderId) : []
  const parentId = breadcrumb.length > 1 ? breadcrumb[breadcrumb.length - 2].id : null

  // Back walks up the share before it leaves it, the same way the vault's
  // browser does. Leaving the share returns to the link form, not the start
  // screen.
  function goBack() {
    if (!manifest) {
      onBack()
      return
    }
    if (folderId !== null) {
      setFolderId(parentId)
      return
    }
    setManifest(null)
    setInfo(null)
    setShareKey(null)
    setParts(null)
    setPreview(null)
  }

  useBackHandler(() => {
    if (preview) {
      setPreview(null)
      return true
    }
    if (manifest || folderId !== null) {
      goBack()
      return true
    }
    return false
  })

  async function connect(event: FormEvent) {
    event.preventDefault()
    setError('')
    setBusy(true)
    setPreview(null)
    try {
      const parsed = parseShareLink(link)
      const fetched = await fetchShareInfo(parsed)
      if (fetched.expiresAt !== null && Date.now() >= fetched.expiresAt) {
        throw new Error(`this link expired on ${new Date(fetched.expiresAt).toLocaleString()}`)
      }
      const opened = await fetchShareManifest(parsed, fetched, password)
      setParts(parsed)
      setInfo(fetched)
      setManifest(opened.manifest)
      setShareKey(opened.shareKey)
      setFolderId(null)
    } catch (caught) {
      setError(String(caught))
    } finally {
      setBusy(false)
    }
  }

  async function open(fileId: string, name: string) {
    if (!parts || !manifest || !shareKey) return
    setError('')
    try {
      const storage = new ShareStorage(parts)
      const entry = manifest.files.find((candidate) => candidate.id === fileId)
      if (!entry) return
      const data = await readSharedFile(storage, manifest, shareKey, fileId, 0, entry.size)
      const kind = previewKind(entry.mime, name)
      if (kind === 'text') {
        setPreview({ name, text: new TextDecoder().decode(data) })
      } else if (kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'pdf') {
        setPreview({ name, url: URL.createObjectURL(new Blob([asBufferSource(data)], { type: entry.mime })) })
      } else {
        setPreview({ name, text: 'No preview for this kind of file.' })
      }
    } catch (caught) {
      setError(String(caught))
    }
  }

  async function upload(file: File) {
    if (!parts || !shareKey) return
    setBusy(true)
    setError('')
    try {
      await uploadToShare(parts, shareKey, {
        name: file.name,
        mime: file.type || 'application/octet-stream',
        data: new Uint8Array(await file.arrayBuffer()),
      })
      setPreview({ name: file.name, text: 'Uploaded. It is waiting for the owner to accept.' })
    } catch (caught) {
      setError(String(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="gate">
      <div className="card wide">
        <div className="card-head">
          <h1>{manifest ? 'Shared files' : 'Open a share link'}</h1>
          <button type="button" className="ghost" onClick={goBack}>
            Back
          </button>
        </div>

        {!manifest && (
          <form onSubmit={connect}>
            <p className="muted">
              Paste the link and the password you were sent. Only the files in the link can be
              opened, and everything is decrypted on this device.
            </p>
            <label>
              Link
              <input
                type="text"
                value={link}
                autoFocus
                spellCheck={false}
                placeholder="http://192.168.0.7:40651/s/abc123?t=…"
                onChange={(event) => setLink(event.target.value)}
              />
            </label>
            <label>
              Password
              <input
                type="text"
                value={password}
                spellCheck={false}
                onChange={(event) => setPassword(event.target.value)}
              />
            </label>
            {error && <p className="error">{error}</p>}
            <div className="toolbar">
              <button type="submit" disabled={busy || !link.trim() || !password}>
                {busy ? 'Opening…' : 'Open'}
              </button>
            </div>
          </form>
        )}

        {manifest && tree && (
          <>
            {error && <p className="error">{error}</p>}

            {preview ? (
              <div className="share-preview">
                <div className="card-head">
                  <h3>{preview.name}</h3>
                  <button type="button" className="ghost" onClick={() => setPreview(null)}>
                    Close
                  </button>
                </div>
                {preview.text !== undefined && <pre>{preview.text}</pre>}
                {preview.url && <img src={preview.url} alt={preview.name} />}
              </div>
            ) : (
              <FileBrowser
                session={tree}
                folderId={folderId}
                onNavigate={setFolderId}
                rootLabel={manifest.name}
                onOpenFile={(entry) => void open(entry.id, entry.name)}
                emptyLabel="Nothing shared in this folder."
                toolbar={
                  info?.permissions.write ? (
                    <label className="file-button">
                      Upload
                      <input
                        type="file"
                        hidden
                        onChange={(event) => {
                          const file = event.target.files?.[0]
                          if (file) void upload(file)
                          event.target.value = ''
                        }}
                      />
                    </label>
                  ) : undefined
                }
              />
            )}
          </>
        )}

      </div>
    </div>
  )
}
