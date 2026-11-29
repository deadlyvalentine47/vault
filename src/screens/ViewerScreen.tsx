import { useEffect, useState } from 'react'
import { asBufferSource } from '../vault/bytes'
import { MAX_PREVIEW_BYTES, previewKind } from '../vault/preview'
import type { VaultSession } from '../vault/session'
import type { VaultEntry } from '../vault/vault'

interface Props {
  session: VaultSession
  entry: VaultEntry
  onClose: () => void
  onSaved: () => void
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`
}

export function ViewerScreen({ session, entry, onClose, onSaved }: Props) {
  const kind = previewKind(entry.mime, entry.name)
  const tooLarge = entry.size > MAX_PREVIEW_BYTES
  const editable = (kind === 'text' || kind === 'image') && !tooLarge

  const [url, setUrl] = useState<string | null>(null)
  const [text, setText] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState(false)
  const [rotation, setRotation] = useState(0)
  const [saving, setSaving] = useState(false)

  const message =
    error ||
    (kind !== 'none' && tooLarge
      ? `This file is ${formatSize(entry.size)}, too large to preview. Export it to open it outside the vault.`
      : '')

  useEffect(() => {
    let cancelled = false
    if (kind === 'none' || tooLarge) return

    session
      .readFile(entry.id)
      .then((data) => {
        if (cancelled) return
        if (kind === 'text') {
          setText(new TextDecoder().decode(data))
        } else {
          setUrl(URL.createObjectURL(new Blob([asBufferSource(data)], { type: entry.mime })))
        }
      })
      .catch((caught) => {
        if (!cancelled) setError(String(caught))
      })

    return () => {
      cancelled = true
    }
  }, [session, entry.id, entry.mime, kind, tooLarge])

  useEffect(() => {
    if (!url) return
    return () => URL.revokeObjectURL(url)
  }, [url])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !editing) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, editing])

  async function saveText() {
    setSaving(true)
    setError('')
    try {
      await session.replaceFile(entry.id, { data: new TextEncoder().encode(draft) })
      onSaved()
    } catch (caught) {
      setError(String(caught))
      setSaving(false)
    }
  }

  async function saveImage() {
    if (!url) return
    setSaving(true)
    setError('')
    try {
      const image = new Image()
      image.src = url
      await image.decode()
      const turned = rotation % 180 !== 0
      const canvas = document.createElement('canvas')
      canvas.width = turned ? image.naturalHeight : image.naturalWidth
      canvas.height = turned ? image.naturalWidth : image.naturalHeight
      const context = canvas.getContext('2d')
      if (!context) throw new Error('could not open a drawing context')
      context.translate(canvas.width / 2, canvas.height / 2)
      context.rotate((rotation * Math.PI) / 180)
      context.drawImage(image, -image.naturalWidth / 2, -image.naturalHeight / 2)

      const mime = entry.mime === 'image/png' ? 'image/png' : 'image/jpeg'
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime, 0.92))
      if (!blob) throw new Error('could not encode the image')
      await session.replaceFile(entry.id, {
        data: new Uint8Array(await blob.arrayBuffer()),
        mime,
      })
      onSaved()
    } catch (caught) {
      setError(String(caught))
      setSaving(false)
    }
  }

  async function revert() {
    setSaving(true)
    setError('')
    try {
      await session.removeFile(entry.id)
      onSaved()
    } catch (caught) {
      setError(String(caught))
      setSaving(false)
    }
  }

  return (
    <div className="shell viewer">
      <header>
        <div>
          <h1>{entry.name}</h1>
          <p className="muted">
            {formatSize(entry.size)} · {new Date(entry.mtime).toLocaleString()}
            {entry.replaces && ' · edited'}
          </p>
        </div>
        <div className="actions">
          {editable && kind === 'text' && !editing && (
            <button
              type="button"
              onClick={() => {
                setDraft(text ?? '')
                setEditing(true)
              }}
            >
              Edit
            </button>
          )}
          {editable && kind === 'image' && (
            <>
              <button type="button" className="ghost" onClick={() => setRotation((r) => r - 90)}>
                Rotate left
              </button>
              <button type="button" className="ghost" onClick={() => setRotation((r) => r + 90)}>
                Rotate right
              </button>
              <button type="button" onClick={() => void saveImage()} disabled={saving || rotation === 0}>
                {saving ? 'Saving…' : 'Save'}
              </button>
            </>
          )}
          {entry.replaces && (
            <button type="button" className="ghost" onClick={() => void revert()} disabled={saving}>
              Revert
            </button>
          )}
          <button type="button" className="ghost" onClick={onClose}>
            Close
          </button>
        </div>
      </header>

      {message && <p className="error">{message}</p>}

      <div className="viewer-body">
        {kind === 'image' && url && (
          <img
            src={url}
            alt={entry.name}
            style={{ transform: `rotate(${rotation}deg)`, transition: 'transform 150ms' }}
          />
        )}
        {kind === 'video' && url && <video src={url} controls autoPlay playsInline />}
        {kind === 'audio' && url && <audio src={url} controls autoPlay />}
        {kind === 'pdf' && url && <iframe src={url} title={entry.name} />}
        {kind === 'text' && text !== null && !editing && <pre>{text}</pre>}
        {kind === 'text' && editing && (
          <textarea
            className="editor"
            value={draft}
            spellCheck={false}
            onChange={(event) => setDraft(event.target.value)}
            autoFocus
          />
        )}
        {kind === 'none' && !message && (
          <p className="muted">There is no preview for this kind of file. Export it to open it.</p>
        )}
        {kind !== 'none' && !message && !url && text === null && <p className="muted">Decrypting…</p>}
      </div>

      {editing && (
        <div className="actions">
          <button type="button" onClick={() => void saveText()} disabled={saving}>
            {saving ? 'Saving…' : 'Save as new version'}
          </button>
          <button type="button" className="ghost" onClick={() => setEditing(false)} disabled={saving}>
            Cancel
          </button>
          <span className="muted">The current version is kept and can be restored with Revert.</span>
        </div>
      )}
    </div>
  )
}
