import type { VaultStorage } from './storage'
import { OpfsStorage } from './storage-opfs'
import { TauriStorage } from './storage-tauri'

// Tauri v2 injects __TAURI_INTERNALS__ into every webview it creates. The
// api package's isTauri() checks globalThis.isTauri instead, which only
// exists when the app opts into withGlobalTauri — so it would report false
// here and quietly fall back to browser storage.
export function inTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

// Native filesystem in the desktop and mobile builds, the origin private file
// system in the browser. Everything above this line is identical.
export async function createStorage(): Promise<VaultStorage> {
  if (inTauri()) return new TauriStorage()
  const opfs = new OpfsStorage()
  await opfs.persist()
  return opfs
}
