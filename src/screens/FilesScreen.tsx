import { useRef, useState, type DragEvent } from 'react'
import { asBufferSource } from '../vault/bytes'
import type { VaultSession } from '../vault/session'
import type { VaultEntry } from '../vault/vault'
import { ViewerScreen } from './ViewerScreen'

interface Props {
  session: VaultSession
  onSettings: () => void
  onLock: () => void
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

export function FilesScreen({ session, onSettings, onLock }: Props) {
  const [entries, setEntries] = useState<VaultEntry[]>(session.entries())
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [dragging, setDragging] = useState(false)
  const [open, setOpen] = useState<VaultEntry | null>(null)
  const picker = useRef<HTMLInputElement>(null)

  if (open) {
    return (
      <ViewerScreen
        key={open.id}
        session={session}
        entry={open}
        onClose={() => {
          setOpen(null)
          setEntries(session.entries())
        }}
        onSaved={() => {
          setOpen(null)
          setEntries(session.entries())
        }}
      />
    )
  }

  async function importFiles(files: File[]) {
    if (files.length === 0) return
    setBusy(true)
    setNotice('')
    try {
      for (const file of files) {
        const data = new Uint8Array(await file.arrayBuffer())
        await session.addFile({
          name: file.name,
          mime: file.type || 'application/octet-stream',
          data,
          mtime: file.lastModified,
        })
      }
      setEntries(session.entries())
    } catch (caught) {
      setNotice(String(caught))
    } finally {
      setBusy(false)
    }
  }

  async function exportFile(entry: VaultEntry) {
    setNotice('')
    try {
      const data = await session.readFile(entry.id)
      const url = URL.createObjectURL(new Blob([asBufferSource(data)], { type: entry.mime }))
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = entry.name
      anchor.click()
      URL.revokeObjectURL(url)
    } catch (caught) {
      setNotice(String(caught))
    }
  }

  async function removeFile(entry: VaultEntry) {
    setNotice('')
    try {
      await session.removeFile(entry.id)
      setEntries(session.entries())
    } catch (caught) {
      setNotice(String(caught))
    }
  }

  function onDrop(event: DragEvent) {
    event.preventDefault()
    setDragging(false)
    void importFiles(Array.from(event.dataTransfer.files))
  }

  return (
    <div className="shell">
      <header>
        <h1>Vault</h1>
        <div className="actions">
          <button type="button" onClick={onSettings}>
            Settings
          </button>
          <button type="button" className="ghost" onClick={onLock}>
            Lock
          </button>
        </div>
      </header>

      <div
        className={`dropzone${dragging ? ' dragging' : ''}`}
        onDragOver={(event) => {
          event.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
      >
        <p>Drop files here to encrypt them into the vault.</p>
        <button type="button" onClick={() => picker.current?.click()} disabled={busy}>
          {busy ? 'Encrypting…' : 'Choose files'}
        </button>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            void importFiles(Array.from(event.target.files ?? []))
            event.target.value = ''
          }}
        />
      </div>

      {notice && <p className="error">{notice}</p>}

      {entries.length === 0 ? (
        <p className="muted">The vault is empty.</p>
      ) : (
        <ul className="files">
          {entries.map((entry) => (
            <li key={entry.id}>
              <button type="button" className="name" onClick={() => setOpen(entry)}>
                {entry.name}
              </button>
              <span className="meta">
                {formatSize(entry.size)} · {new Date(entry.mtime).toLocaleDateString()}
              </span>
              <span className="actions">
                <button type="button" onClick={() => void exportFile(entry)}>
                  Export
                </button>
                <button type="button" className="ghost" onClick={() => void removeFile(entry)}>
                  Delete
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
