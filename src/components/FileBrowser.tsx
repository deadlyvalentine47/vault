import { useState, type ReactNode } from 'react'
import type { VaultEntry, VaultFolder } from '../vault/vault'

/** What the browser needs from whatever it is showing: a vault or a share. */
export interface BrowserSource {
  folderPath(folderId: string | null): VaultFolder[]
  foldersIn(parentId: string | null): VaultFolder[]
  entriesIn(folderId: string | null): VaultEntry[]
}

export type BrowserRow =
  | { kind: 'folder'; folder: VaultFolder }
  | { kind: 'file'; entry: VaultEntry }

interface Props {
  session: BrowserSource
  folderId: string | null
  onNavigate: (id: string | null) => void
  /** Checkboxes instead of action buttons. Opening a folder still navigates. */
  selectable?: boolean
  selectedFolders?: string[]
  selectedFiles?: string[]
  onToggleFolder?: (id: string) => void
  onToggleFile?: (id: string) => void
  onOpenFile?: (entry: VaultEntry) => void
  /** Buttons on the right of the header, e.g. New folder / Upload. */
  toolbar?: ReactNode
  /** Per-row actions, manage mode only. */
  renderActions?: (row: BrowserRow) => ReactNode
  /** Extra controls under the header, used for drag and drop in manage mode. */
  children?: ReactNode
  emptyLabel?: string
  /** Label for the top of the breadcrumb. A share is not the vault. */
  rootLabel?: string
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

// One file browser, used by the vault and by the share picker. The picker adds
// checkboxes and turns the action buttons off; everything else — navigation,
// breadcrumb, back arrow, search, the list itself — is the same component, so
// a future preview pane or list/box toggle lands in both at once.
export function FileBrowser({
  session,
  folderId,
  onNavigate,
  selectable = false,
  selectedFolders = [],
  selectedFiles = [],
  onToggleFolder,
  onToggleFile,
  onOpenFile,
  toolbar,
  renderActions,
  children,
  emptyLabel,
  rootLabel = 'Vault',
}: Props) {
  const [search, setSearch] = useState('')

  const breadcrumb = session.folderPath(folderId)
  const parentId = breadcrumb.length > 1 ? breadcrumb[breadcrumb.length - 2].id : null
  const title = breadcrumb.at(-1)?.name ?? 'Files'

  const folders = session.foldersIn(folderId)
  const entries = session.entriesIn(folderId)

  const query = search.trim().toLowerCase()
  const shownFolders = query
    ? folders.filter((folder) => folder.name.toLowerCase().includes(query))
    : folders
  const shownEntries = query
    ? entries.filter((entry) => entry.name.toLowerCase().includes(query))
    : entries
  const nothing = shownFolders.length === 0 && shownEntries.length === 0

  return (
    <div className="browser">
      <header className="browser-head">
        <div className="titles">
          <nav className="crumb" aria-label="Breadcrumb">
            <button type="button" onClick={() => onNavigate(null)}>
              {rootLabel}
            </button>
            {breadcrumb.map((folder) => (
              <span key={folder.id}>
                <span className="crumb-sep">/</span>
                <button type="button" onClick={() => onNavigate(folder.id)}>
                  {folder.name}
                </button>
              </span>
            ))}
          </nav>
          <h1>
            {folderId !== null && (
              <button type="button" className="back-button" onClick={() => onNavigate(parentId)} title="Back">
                ←
              </button>
            )}
            {title}
          </h1>
        </div>
        <div className="toolbar">
          <input
            type="search"
            className="search"
            value={search}
            placeholder="Search here"
            onChange={(event) => setSearch(event.target.value)}
          />
          {toolbar}
        </div>
      </header>

      {children}

      <ul className="listing browser-list">
        {nothing && (
          <li className="muted empty">
            {query ? 'Nothing matches that search.' : (emptyLabel ?? 'This folder is empty.')}
          </li>
        )}

        {shownFolders.map((folder) => (
          <li key={folder.id} className={`row folder-row${selectable ? ' selectable' : ''}`}>
            {selectable && (
              <input
                type="checkbox"
                className="pick"
                checked={selectedFolders.includes(folder.id)}
                onChange={() => onToggleFolder?.(folder.id)}
                aria-label={`Select ${folder.name}`}
              />
            )}
            <button type="button" className="name folder" onClick={() => onNavigate(folder.id)}>
              <span className="icon" aria-hidden="true">
                📁
              </span>
              {folder.name}
            </button>
            <span className="meta">
              {session.entriesIn(folder.id).length} file
              {session.entriesIn(folder.id).length === 1 ? '' : 's'}
            </span>
            {renderActions ? <span className="row-actions">{renderActions({ kind: 'folder', folder })}</span> : <span />}
          </li>
        ))}

        {shownEntries.map((entry) => (
          <li key={entry.id} className={`row${selectable ? ' selectable' : ''}`}>
            {selectable && (
              <input
                type="checkbox"
                className="pick"
                checked={selectedFiles.includes(entry.id)}
                onChange={() => onToggleFile?.(entry.id)}
                aria-label={`Select ${entry.name}`}
              />
            )}
            <button type="button" className="name" onClick={() => onOpenFile?.(entry)}>
              {entry.name}
            </button>
            <span className="meta">
              {formatSize(entry.size)} · {new Date(entry.mtime).toLocaleDateString()}
            </span>
            {renderActions ? <span className="row-actions">{renderActions({ kind: 'file', entry })}</span> : <span />}
          </li>
        ))}
      </ul>
    </div>
  )
}
