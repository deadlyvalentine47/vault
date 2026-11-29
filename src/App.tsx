import { useEffect, useState } from 'react'
import type { View } from './components/AppShell'
import { AccountsScreen } from './screens/AccountsScreen'
import { ConnectScreen } from './screens/ConnectScreen'
import { ShareGuestScreen } from './screens/ShareGuestScreen'
import { FilesScreen } from './screens/FilesScreen'
import { SettingsScreen } from './screens/SettingsScreen'
import { SharingScreen } from './screens/SharingScreen'
import { AppShell } from './components/AppShell'
import { StartScreen } from './screens/StartScreen'
import { UnlockScreen } from './screens/UnlockScreen'
import { VaultSession } from './vault/session'
import { stopSharing } from './vault/share'
import type { VaultStorage } from './vault/storage'
import { createStorage, inTauri } from './vault/storage-factory'

type Stage = 'start' | 'accounts' | 'connect' | 'unlock' | 'share'

export default function App() {
  const [stage, setStage] = useState<Stage>('start')
  const [pending, setPending] = useState<{ storage: VaultStorage; label: string } | null>(null)
  const [session, setSession] = useState<VaultSession | null>(null)
  const [view, setView] = useState<View>('files')
  const [failure, setFailure] = useState('')

  // The browser build has no account list and no LAN client: it opens the
  // vault held by this site.
  const native = inTauri()

  useEffect(() => {
    if (native) return
    createStorage()
      .then((storage) => setPending({ storage, label: 'This browser' }))
      .catch((error) => setFailure(String(error)))
  }, [native])

  function reset() {
    void stopSharing().catch(() => undefined)
    setSession(null)
    setView('files')
    setPending(null)
    setStage('start')
  }

  if (failure) return <div className="fatal">{failure}</div>

  if (session) {
    if (view === 'files') {
      return <FilesScreen session={session} onNavigate={setView} onLock={reset} />
    }
    if (view === 'sharing') {
      return (
        <AppShell active="sharing" onNavigate={setView} onLock={reset}>
          <SharingScreen session={session} />
        </AppShell>
      )
    }
    return <SettingsScreen session={session} onNavigate={setView} onLock={reset} />
  }

  if (stage === 'accounts') {
    return (
      <AccountsScreen
        onOpen={(storage, label) => {
          setPending({ storage, label })
          setStage('unlock')
        }}
        onSession={(created) => {
          setSession(created)
          setView('files')
        }}
        onBack={() => setStage('start')}
      />
    )
  }

  if (stage === 'share') {
    return <ShareGuestScreen onBack={() => setStage('start')} />
  }

  if (stage === 'connect') {
    return (
      <ConnectScreen
        onConnected={(storage, label) => {
          setPending({ storage, label })
          setStage('unlock')
        }}
        onBack={() => setStage('start')}
      />
    )
  }

  if (stage === 'unlock' && pending) {
    return (
      <UnlockScreen
        storage={pending.storage}
        label={pending.label}
        onUnlock={(unlocked) => {
          setSession(unlocked)
          setView('files')
        }}
        onBack={
          native
            ? () => {
                setPending(null)
                setStage('start')
              }
            : undefined
        }
      />
    )
  }

  return (
    <StartScreen
      onLocal={() => {
        if (native) {
          setStage('accounts')
          return
        }
        // The browser build opens the vault held by this site, so there is
        // nothing to pick; rebuild the storage after a lock.
        if (pending) {
          setStage('unlock')
          return
        }
        createStorage()
          .then((storage) => {
            setPending({ storage, label: 'This browser' })
            setStage('unlock')
          })
          .catch((error) => setFailure(String(error)))
      }}
      onRemote={() => setStage('connect')}
      onShare={() => setStage('share')}
      remoteEnabled={native}
    />
  )
}
