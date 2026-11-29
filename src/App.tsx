import { useEffect, useRef, useState } from 'react'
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
import { runBack, useBackHandler } from './lib/back'
import { listen } from '@tauri-apps/api/event'
import { invoke } from '@tauri-apps/api/core'

type Stage = 'start' | 'accounts' | 'connect' | 'unlock' | 'share'

export default function App() {
  const [stage, setStage] = useState<Stage>('start')
  const [pending, setPending] = useState<{ storage: VaultStorage; label: string } | null>(null)
  const [session, setSession] = useState<VaultSession | null>(null)
  const [view, setView] = useState<View>('files')
  const [failure, setFailure] = useState('')

  // Read by the popstate listener, which is registered once.
  const stageRef = useRef<Stage>(stage)
  const sessionRef = useRef<VaultSession | null>(session)

  useEffect(() => {
    stageRef.current = stage
  }, [stage])

  useEffect(() => {
    sessionRef.current = session
  }, [session])

  // The browser build has no account list and no LAN client: it opens the
  // vault held by this site.
  const native = inTauri()

  // Back inside the app: leave a section before it leaves the app.
  useBackHandler(
    () => {
      if (view !== 'files') {
        setView('files')
        return true
      }
      return false
    },
    session !== null,
  )

  // Android closes the app on back unless something listens for Tauri's
  // `back-button` event. Registering a listener hands every press to us, so we
  // navigate first and only close when there is genuinely nowhere to go.
  useEffect(() => {
    if (!native) return
    let stop: (() => void) | undefined
    let cancelled = false

    void listen('back-button', () => {
      const atStart = !sessionRef.current && stageRef.current === 'start'
      if (atStart) {
        void invoke('close_app').catch(() => undefined)
        return
      }
      runBack()
    }).then((unlisten) => {
      if (cancelled) unlisten()
      else stop = unlisten
    })

    return () => {
      cancelled = true
      stop?.()
    }
  }, [native])

  useEffect(() => {
    let timer: number | undefined
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        timer = window.setTimeout(() => {
          void stopSharing().catch(() => undefined)
          setSession(null)
          setView('files')
          setPending(null)
          setStage('start')
        }, 30_000)
      } else if (timer !== undefined) {
        window.clearTimeout(timer)
        timer = undefined
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [])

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
