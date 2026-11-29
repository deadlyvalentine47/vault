import { useRef, useState, type DragEvent } from 'react'
import { AppShell, type View } from '../components/AppShell'
import { asBufferSource } from '../vault/bytes'
import type { VaultSession } from '../vault/session'
import type { VaultEntry, VaultFolder } from '../vault/vault'
import { ViewerScreen } from './ViewerScreen'

interface Props {
  session: VaultSession
  onNavigate: (view: View) => void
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

// webkitdirectory is not in the React attribute types, but it is the only way
// to get a whole folder from the file picker.
const FOLDER_INPUT = { webkitdirectory: '', directory: '' } as Record<string, string>

export function FilesScreen({ session, onNavigate, onLock }: Props) {
  const [folderId, setFolderId] = useState<string | null>(null)
  const [folders, setFolders] = useState<VaultFolder[]>(() => session.foldersIn(null))
  const [entries, setEntries] = useState<VaultEntry[]>(() => session.entriesIn(null))
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [dragging, setDragging] = useState(false)
  const [open, setOpen] = useState<VaultEntry | null>(null)
  const [creating, setCreating] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [renaming, setRenaming] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [moving, setMoving] = useState<string | null>(null)

  const filesInput = useRef<HTMLInputElement>(null)
  const folderInput = useRef<HTMLInputElement>(null)

  const breadcrumb = session.folderPath(folderId)
  const currentFolderName = breadcrumb.at(-1)?.name ?? 'Files'

  function refresh(id: string | null = folderId) {
    setFolders(session.foldersIn(id))
    setEntries(session.entriesIn(id))
  }

  function goTo(id: string | null) {
    setFolderId(id)
    setError('')
    setNotice('')
    setCreating(false)
    setRenaming(null)
    setMoving(null)
    refresh(id)
  }

  async function run(label: string, action: () => Promise<void>) {
    setBusy(label)
    setError('')
    setNotice('')
    try {
      await action()
    } catch (caught) {
      setError(String(caught))
    } finally {
      setBusy('')
      refresh()
    }
  }

  const importFile = (file: File, targetFolder: string | null) =>
    file.arrayBuffer().then((buffer) =>
      session.addFile({
        name: file.name,
        mime: file.type || 'application/octet-stream',
        data: new Uint8Array(buffer),
        mtime: file.lastModified,
        folderId: targetFolder,
      }),
    )

  function importFiles(files: File[]) {
    if (files.length === 0) return
    void run(`Encrypting ${files.length} file${files.length === 1 ? '' : 's'}…`, async () => {
      for (const file of files) await importFile(file, folderId)
      setNotice(`${files.length} file${files.length === 1 ? '' : 's'} added.`)
    })
  }

  // A folder picker gives every file with a relative path like
  // "Holiday/2024/beach.jpg". Each path segment becomes a folder, so the tree
  // survives the import.
  function importFolder(files: File[]) {
    if (files.length === 0) return
    void run(`Encrypting ${files.length} files…`, async () => {
      let added = 0
      for (const file of files) {
        const segments = (file.webkitRelativePath || file.name).split('/').filter(Boolean)
        const name = segments.pop()
        if (!name) continue
        let parent = folderId
        for (const segment of segments) {
          parent = (await session.ensureFolder(segment, parent)).id
        }
        await importFile(file, parent)
        added++
      }
      setNotice(`${added} file${added === 1 ? '' : 's'} added from a folder.`)
    })
  }

  async function exportFile(entry: VaultEntry) {
    try {
      const data = await session.readFile(entry.id)
      const url = URL.createObjectURL(new Blob([asBufferSource(data)], { type: entry.mime }))
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = entry.name
      anchor.click()
      URL.revokeObjectURL(url)
    } catch (caught) {
      setError(String(caught))
    }
  }

  function onDrop(event: DragEvent) {
    event.preventDefault()
    setDragging(false)
    importFiles(Array.from(event.dataTransfer.files))
  }

  const folderOptions = session
    .allFolders()
    .map((folder) => ({
      id: folder.id,
      label: session.folderPath(folder.id).map((part) => part.name).join(' / '),
    }))
    .sort((a, b) => a.label.localeCompare(b.label))

  if (open) {
    return (
      <AppShell active="files" onNavigate={onNavigate} onLock={onLock}>
        <ViewerScreen
          key={open.id}
          session={session}
          entry={open}
          onClose={() => {
            setOpen(null)
            refresh()
          }}
          onSaved={() => {
            setOpen(null)
            refresh()
          }}
        />
      </AppShell>
    )
  }

  return (
    <AppShell active="files" onNavigate={onNavigate} onLock={onLock}>
      <div className="page">
        <header className="page-head">
          <div className="titles">
            <nav className="crumb" aria-label="Breadcrumb">
              <button type="button" onClick={() => goTo(null)}>
                Vault
              </button>
              {breadcrumb.map((folder) => (
                <span key={folder.id}>
                  <span className="crumb-sep">/</span>
                  <button type="button" onClick={() => goTo(folder.id)}>
                    {folder.name}
                  </button>
                </span>
              ))}
            </nav>
            <h1>{currentFolderName}</h1>
          </div>

          <div className="toolbar">
            <button type="button" onClick={() => setCreating(true)} disabled={busy !== ''}>
              New folder
            </button>
            <button type="button" onClick={() => filesInput.current?.click()} disabled={busy !== ''}>
              Upload files
            </button>
            <button type="button" onClick={() => folderInput.current?.click()} disabled={busy !== ''}>
              Upload folder
            </button>
            <input
              ref={filesInput}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                importFiles(Array.from(event.target.files ?? []))
                event.target.value = ''
              }}
            />
            <input
              ref={folderInput}
              type="file"
              multiple
              hidden
              {...FOLDER_INPUT}
              onChange={(event) => {
                importFolder(Array.from(event.target.files ?? []))
                event.target.value = ''
              }}
            />
          </div>
        </header>

        {creating && (
          <form
            className="inline-form"
            onSubmit={(event) => {
              event.preventDefault()
              const name = newFolderName
              void run('Creating…', async () => {
                await session.createFolder(name, folderId)
                setCreating(false)
                setNewFolderName('')
              })
            }}
          >
            <input
              type="text"
              value={newFolderName}
              placeholder="Folder name"
              autoFocus
              onChange={(event) => setNewFolderName(event.target.value)}
            />
            <button type="submit" disabled={busy !== '' || newFolderName.trim() === ''}>
              Create
            </button>
            <button type="button" className="ghost" onClick={() => setCreating(false)}>
              Cancel
            </button>
          </form>
        )}

        {error && <p className="error">{error}</p>}
        {notice && <p className="notice">{notice}</p>}
        {busy && <p className="muted">{busy}</p>}

        <div
          className={`dropzone${dragging ? ' dragging' : ''}`}
          onDragOver={(event) => {
            event.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
        >
          <span>Drop files here, or use the buttons above.</span>
        </div>

        {folders.length === 0 && entries.length === 0 ? (
          <p className="muted empty">This folder is empty.</p>
        ) : (
          <ul className="listing">
            {folders.map((folder) => (
              <li key={folder.id} className="row folder-row">
                {renaming === folder.id ? (
                  <form
                    className="inline-form grow"
                    onSubmit={(event) => {
                      event.preventDefault()
                      const name = renameValue
                      void run('Renaming…', async () => {
                        await session.renameFolder(folder.id, name)
                        setRenaming(null)
                      })
                    }}
                  >
                    <input
                      type="text"
                      value={renameValue}
                      autoFocus
                      onChange={(event) => setRenameValue(event.target.value)}
                    />
                    <button type="submit" disabled={renameValue.trim() === ''}>
                      Save
                    </button>
                    <button type="button" className="ghost" onClick={() => setRenaming(null)}>
                      Cancel
                    </button>
                  </form>
                ) : (
                  <>
                    <button type="button" className="name folder" onClick={() => goTo(folder.id)}>
                      <span className="icon" aria-hidden="true">
                        📁
                      </span>
                      {folder.name}
                    </button>
                    <span className="meta">
                      {session.entriesIn(folder.id).length} file
                      {session.entriesIn(folder.id).length === 1 ? '' : 's'}
                    </span>
                    <span className="row-actions">
                      <button
                        type="button"
                        className="ghost"
                        onClick={() => {
                          setRenaming(folder.id)
                          setRenameValue(folder.name)
                        }}
                      >
                        Rename
                      </button>
                      <button
                        type="button"
                        className="ghost"
                        onClick={() =>
                          void run('Deleting…', async () => {
                            await session.removeFolder(folder.id)
                          })
                        }
                      >
                        Delete
                      </button>
                    </span>
                  </>
                )}
              </li>
            ))}

            {entries.map((entry) => (
              <li key={entry.id} className="row">
                <button type="button" className="name" onClick={() => setOpen(entry)}>
                  {entry.name}
                </button>
                <span className="meta">
                  {formatSize(entry.size)} · {new Date(entry.mtime).toLocaleDateString()}
                </span>
                <span className="row-actions">
                  {moving === entry.id ? (
                    <select
                      autoFocus
                      defaultValue=""
                      onChange={(event) => {
                        const target = event.target.value
                        setMoving(null)
                        if (target === '') return
                        void run('Moving…', async () => {
                          await session.moveFile(entry.id, target === 'root' ? null : target)
                        })
                      }}
                      onBlur={() => setMoving(null)}
                    >
                      <option value="">Move to…</option>
                      <option value="root">Vault (top level)</option>
                      {folderOptions.map((option) => (
                        <option key={option.id} value={option.id}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <button type="button" className="ghost" onClick={() => setMoving(entry.id)}>
                      Move
                    </button>
                  )}
                  <button type="button" className="ghost" onClick={() => void exportFile(entry)}>
                    Export
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() =>
                      void run('Deleting…', async () => {
                        await session.removeFile(entry.id)
                      })
                    }
                  >
                    Delete
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </AppShell>
  )
}
