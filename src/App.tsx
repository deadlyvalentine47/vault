import { useEffect, useState } from 'react'
import type { View } from './components/AppShell'
import { FilesScreen } from './screens/FilesScreen'
import { SettingsScreen } from './screens/SettingsScreen'
import { UnlockScreen } from './screens/UnlockScreen'
import { VaultSession } from './vault/session'
import { stopSharing } from './vault/share'
import type { VaultStorage } from './vault/storage'
import { createStorage } from './vault/storage-factory'

export default function App() {
  const [storage, setStorage] = useState<VaultStorage | null>(null)
  const [session, setSession] = useState<VaultSession | null>(null)
  const [view, setView] = useState<View>('files')
  const [failure, setFailure] = useState('')

  useEffect(() => {
    createStorage()
      .then(setStorage)
      .catch((error) => setFailure(String(error)))
  }, [])

  if (failure) return <div className="fatal">{failure}</div>
  if (!storage) return <div className="fatal">Opening the vault…</div>
  if (!session) return <UnlockScreen storage={storage} onUnlock={setSession} />

  const lock = () => {
    void stopSharing().catch(() => undefined)
    session.lock()
    setSession(null)
    setView('files')
  }

  return view === 'files' ? (
    <FilesScreen session={session} onNavigate={setView} onLock={lock} />
  ) : (
    <SettingsScreen session={session} onNavigate={setView} onLock={lock} />
  )
}
