import { useRef, useState, type DragEvent } from 'react'
import { useBackHandler } from '../lib/back'
import { Confirm } from '../components/Confirm'
import { FileBrowser } from '../components/FileBrowser'
import { AppShell, type View } from '../components/AppShell'
import { asBufferSource } from '../vault/bytes'
import type { VaultSession } from '../vault/session'
import type { VaultEntry } from '../vault/vault'
import { ViewerScreen } from './ViewerScreen'

interface Props {
  session: VaultSession
  onNavigate: (view: View) => void
  onLock: () => void
}

const FOLDER_INPUT = { webkitdirectory: '', directory: '' } as Record<string, string>
type PendingDelete = { kind: 'file' | 'folder'; id: string; name: string } | null

export function FilesScreen({ session, onNavigate, onLock }: Props) {
  const [folderId, setFolderId] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [dragging, setDragging] = useState(false)
  const [open, setOpen] = useState<VaultEntry | null>(null)
  const [creating, setCreating] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [renamingFolder, setRenamingFolder] = useState<string | null>(null)
  const [renamingFile, setRenamingFile] = useState<string | null>(null)

  // Close the viewer first, then step out of the folder.
  useBackHandler(() => {
    if (open) {
      setOpen(null)
      return true
    }
    if (folderId !== null) {
      const trail = session.folderPath(folderId)
      setFolderId(trail.length > 1 ? trail[trail.length - 2].id : null)
      return true
    }
    return false
  })
  const [renameValue, setRenameValue] = useState('')
  const [moving, setMoving] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<PendingDelete>(null)

  const filesInput = useRef<HTMLInputElement>(null)
  const folderInput = useRef<HTMLInputElement>(null)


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
    }
  }

  const importFile = (file: File, target: string | null) =>
    file.arrayBuffer().then((buffer) =>
      session.addFile({
        name: file.name,
        mime: file.type || 'application/octet-stream',
        data: new Uint8Array(buffer),
        mtime: file.lastModified,
        folderId: target,
      }),
    )

  function importFiles(files: File[]) {
    if (files.length === 0) return
    void run(`Encrypting ${files.length} file${files.length === 1 ? '' : 's'}…`, async () => {
      for (const file of files) await importFile(file, folderId)
      setNotice(`${files.length} file${files.length === 1 ? '' : 's'} added.`)
    })
  }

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

  function confirmDelete() {
    const target = deleting
    if (!target) return
    setDeleting(null)
    void run('Deleting…', async () => {
      if (target.kind === 'file') await session.removeFile(target.id)
      else await session.removeFolder(target.id)
    })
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

  const toolbar = (
    <>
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
    </>
  )

  if (open) {
    return (
      <AppShell active="files" onNavigate={onNavigate} onLock={onLock}>
        <ViewerScreen
          key={open.id}
          session={session}
          entry={open}
          onClose={() => {
            setOpen(null)
          }}
          onSaved={() => {
            setOpen(null)
          }}
        />
      </AppShell>
    )
  }

  return (
    <AppShell active="files" onNavigate={onNavigate} onLock={onLock}>
      <div className="page">
        <FileBrowser
          session={session}
          folderId={folderId}
          onNavigate={(id) => {
            setFolderId(id)
            setError('')
            setNotice('')
            setCreating(false)
            setRenamingFolder(null)
            setRenamingFile(null)
            setMoving(null)
          }}
          onOpenFile={setOpen}
          toolbar={toolbar}
          renderActions={(row) => {
            if (row.kind === 'folder') {
              const folder = row.folder
              if (renamingFolder === folder.id) {
                return (
                  <form
                    className="inline-form grow"
                    onSubmit={(event) => {
                      event.preventDefault()
                      const value = renameValue
                      void run('Renaming…', async () => {
                        await session.renameFolder(folder.id, value)
                        setRenamingFolder(null)
                      })
                    }}
                  >
                    <input type="text" value={renameValue} autoFocus onChange={(e) => setRenameValue(e.target.value)} />
                    <button type="submit" disabled={renameValue.trim() === ''}>
                      Save
                    </button>
                    <button type="button" className="ghost" onClick={() => setRenamingFolder(null)}>
                      Cancel
                    </button>
                  </form>
                )
              }
              return (
                <>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => {
                      setRenamingFolder(folder.id)
                      setRenameValue(folder.name)
                    }}
                  >
                    Rename
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => setDeleting({ kind: 'folder', id: folder.id, name: folder.name })}
                  >
                    Delete
                  </button>
                </>
              )
            }

            const entry = row.entry
            if (renamingFile === entry.id) {
              return (
                <form
                  className="inline-form grow"
                  onSubmit={(event) => {
                    event.preventDefault()
                    const value = renameValue
                    void run('Renaming…', async () => {
                      await session.renameFile(entry.id, value)
                      setRenamingFile(null)
                    })
                  }}
                >
                  <input type="text" value={renameValue} autoFocus onChange={(e) => setRenameValue(e.target.value)} />
                  <button type="submit" disabled={renameValue.trim() === ''}>
                    Save
                  </button>
                  <button type="button" className="ghost" onClick={() => setRenamingFile(null)}>
                    Cancel
                  </button>
                </form>
              )
            }
            return (
              <>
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
                <button
                  type="button"
                  className="ghost"
                  onClick={() => {
                    setRenamingFile(entry.id)
                    setRenameValue(entry.name)
                  }}
                >
                  Rename
                </button>
                <button type="button" className="ghost" onClick={() => void exportFile(entry)}>
                  Export
                </button>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => setDeleting({ kind: 'file', id: entry.id, name: entry.name })}
                >
                  Delete
                </button>
              </>
            )
          }}
        >
          {creating && (
            <form
              className="inline-form"
              onSubmit={(event) => {
                event.preventDefault()
                const value = newFolderName
                void run('Creating…', async () => {
                  await session.createFolder(value, folderId)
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
        </FileBrowser>
      </div>

      {deleting && (
        <Confirm
          title={`Delete ${deleting.name}?`}
          message={
            deleting.kind === 'folder'
              ? 'Only an empty folder can be deleted. This cannot be undone.'
              : 'This removes the encrypted file from the vault. It cannot be undone.'
          }
          confirmLabel="Delete"
          danger
          onConfirm={confirmDelete}
          onCancel={() => setDeleting(null)}
        />
      )}
    </AppShell>
  )
}
