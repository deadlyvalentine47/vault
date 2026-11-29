import { inTauri } from './storage-factory'

export interface ExposeInfo {
  address: string
  externalIp: string
}

// Ask the router to forward the share port, so a link works from another
// network. Nothing is installed and nothing is paid for.
export async function exposeShare(port: number, localIp: string): Promise<ExposeInfo> {
  if (!inTauri()) throw new Error('Exposing a share needs the desktop or mobile app.')
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<ExposeInfo>('share_expose', { port, localIp })
}

export async function unexposeShare(port: number): Promise<void> {
  if (!inTauri()) return
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('share_expose_stop', { port })
}
