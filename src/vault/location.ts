import { inTauri } from './storage-factory'

// Which folder the vault lives in is a per-device choice, stored by Rust next
// to the app's config. It is not part of the vault, so copying the folder to
// another machine and pointing the app at it moves everything.
export async function getVaultLocation(): Promise<string | null> {
  if (!inTauri()) return null
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<string>('vault_location')
}

export async function setVaultLocation(path: string): Promise<string> {
  if (!inTauri()) {
    throw new Error('In the browser the vault lives in this site’s storage and cannot be moved.')
  }
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<string>('set_vault_location', { path })
}

/** Opens the platform's folder picker. Desktop only; returns null if cancelled. */
export async function pickFolder(): Promise<string | null> {
  if (!inTauri()) return null
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<string | null>('pick_folder')
}

export type PlatformKind = 'desktop' | 'android' | 'ios'

export async function platformKind(): Promise<PlatformKind> {
  if (!inTauri()) return 'desktop'
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<PlatformKind>('platform_kind')
}

export interface StorageState {
  ready: boolean
  path: string
  reason: string
}

/** Whether the default vault folder can actually be written to. */
export async function storageCheck(): Promise<StorageState | null> {
  if (!inTauri()) return null
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<StorageState>('storage_check')
}

/** Opens Android's "All files access" page. No-op where it does not exist. */
export async function openStorageSettings(): Promise<void> {
  if (!inTauri()) return
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('open_storage_settings')
}
