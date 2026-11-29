import type { FileStat, VaultStorage } from './storage'

// In-memory backend. Used by the tests, and by the browser dev server before
// the user has picked a real vault location.
export class MemoryStorage implements VaultStorage {
  private files = new Map<string, { data: Uint8Array; modified: number }>()

  async read(path: string): Promise<Uint8Array> {
    const entry = this.files.get(path)
    if (!entry) throw new Error(`no such file: ${path}`)
    return entry.data
  }

  async readRange(path: string, offset: number, length: number): Promise<Uint8Array> {
    const entry = this.files.get(path)
    if (!entry) throw new Error(`no such file: ${path}`)
    return entry.data.slice(offset, offset + length)
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    this.files.set(path, { data, modified: Date.now() })
  }

  async list(path: string): Promise<string[]> {
    const prefix = path === '' ? '' : `${path}/`
    const names = new Set<string>()
    for (const key of this.files.keys()) {
      if (!key.startsWith(prefix)) continue
      names.add(key.slice(prefix.length).split('/')[0])
    }
    return [...names].sort()
  }

  async delete(path: string): Promise<void> {
    this.files.delete(path)
  }

  async stat(path: string): Promise<FileStat> {
    const entry = this.files.get(path)
    if (!entry) throw new Error(`no such file: ${path}`)
    return { size: entry.data.length, modified: entry.modified }
  }

  async freeSpace(): Promise<number> {
    let used = 0
    for (const entry of this.files.values()) used += entry.data.length
    return Number.MAX_SAFE_INTEGER - used
  }
}
