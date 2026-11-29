import { inTauri } from './storage-factory'

export interface ServeInfo {
  port: number
  token: string
  addresses: string[]
  ipv6Address?: string | null
}

async function core() {
  return import('@tauri-apps/api/core')
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

// Only the encrypted vault is served. The token is generated here and never
// stored, so closing the app ends the share.
export async function startSharing(): Promise<ServeInfo> {
  if (!inTauri()) throw new Error('Sharing needs the desktop or mobile app.')
  const { invoke } = await core()
  return invoke<ServeInfo>('serve_start', { token: randomToken() })
}

export async function stopSharing(): Promise<void> {
  if (!inTauri()) return
  const { invoke } = await core()
  await invoke('serve_stop')
}

export async function sharingStatus(): Promise<ServeInfo | null> {
  if (!inTauri()) return null
  const { invoke } = await core()
  return invoke<ServeInfo | null>('serve_status')
}

export async function copyText(text: string): Promise<void> {
  await navigator.clipboard.writeText(text)
}
