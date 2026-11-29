import { invoke } from '@tauri-apps/api/core'
import type { FileStat, VaultStorage } from './storage'

// Android's bridge carries no request body, so `write_blob` cannot receive
// bytes there: Tauri routes every invoke through postMessage as JSON. Bytes go
// base64 in pieces instead, into a .partial file that is renamed at the end.
const CHUNK = 3 * 1024 * 1024

let jsonBytes: Promise<boolean> | null = null

function needsJsonBytes(): Promise<boolean> {
  jsonBytes ??= invoke<string>('platform_kind').then(
    (kind) => kind === 'android',
    () => false,
  )
  return jsonBytes
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  const step = 0x8000
  for (let index = 0; index < bytes.length; index += step) {
    binary += String.fromCharCode(...bytes.subarray(index, index + step))
  }
  return btoa(binary)
}

// Native backend. Rust owns the filesystem and confines every path to the
// vault directory, so a compromised webview cannot read anything else.
export class TauriStorage implements VaultStorage {
  async read(path: string): Promise<Uint8Array> {
    const data = await invoke<ArrayBuffer>('read_blob', { path })
    return new Uint8Array(data)
  }

  async readRange(path: string, offset: number, length: number): Promise<Uint8Array> {
    const data = await invoke<ArrayBuffer>('read_blob_range', { path, offset, length })
    return new Uint8Array(data)
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    if (await needsJsonBytes()) {
      await this.writeInPieces(path, data)
      return
    }
    await invoke('write_blob', data, { headers: { 'x-vault-path': path } })
  }

  private async writeInPieces(path: string, data: Uint8Array): Promise<void> {
    // offset 0 creates the .partial file, so an empty write still produces one.
    await invoke('append_blob', { path, data: '', offset: 0 })
    for (let offset = 0; offset < data.length; offset += CHUNK) {
      await invoke('append_blob', {
        path,
        data: toBase64(data.subarray(offset, offset + CHUNK)),
        offset,
      })
    }
    await invoke('commit_blob', { path })
  }

  async list(path: string): Promise<string[]> {
    return invoke<string[]>('list_dir', { path })
  }

  async delete(path: string): Promise<void> {
    await invoke('delete_blob', { path })
  }

  async stat(path: string): Promise<FileStat> {
    return invoke<FileStat>('stat_blob', { path })
  }

  async freeSpace(): Promise<number> {
    return invoke<number>('free_space')
  }
}
