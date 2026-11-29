import { invoke } from '@tauri-apps/api/core'
import type { FileStat, VaultStorage } from './storage'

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
    await invoke('write_blob', data, { headers: { 'x-vault-path': path } })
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
