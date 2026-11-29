import type { ReactNode } from 'react'

export type View = 'files' | 'sharing' | 'settings'

interface Props {
  active: View
  onNavigate: (view: View) => void
  onLock: () => void
  children: ReactNode
}

// The frame every screen sits in: navigation on one side, content on the
// other. It collapses to a top bar on a narrow screen.
export function AppShell({ active, onNavigate, onLock, children }: Props) {
  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">Vault</div>
        <nav className="nav">
          <button
            type="button"
            className={active === 'files' ? 'active' : ''}
            onClick={() => onNavigate('files')}
          >
            Files
          </button>
          <button
            type="button"
            className={active === 'sharing' ? 'active' : ''}
            onClick={() => onNavigate('sharing')}
          >
            Sharing
          </button>
          <button
            type="button"
            className={active === 'settings' ? 'active' : ''}
            onClick={() => onNavigate('settings')}
          >
            Settings
          </button>
        </nav>
        <div className="sidebar-foot">
          <button type="button" className="ghost" onClick={onLock}>
            Lock
          </button>
        </div>
      </aside>
      <main className="content">{children}</main>
    </div>
  )
}
