import { asBufferSource } from './bytes'
import type { FileStat, VaultStorage } from './storage'

async function dirAt(
  root: FileSystemDirectoryHandle,
  path: string,
  create: boolean,
): Promise<FileSystemDirectoryHandle> {
  let dir = root
  for (const part of path.split('/').filter(Boolean)) {
    dir = await dir.getDirectoryHandle(part, { create })
  }
  return dir
}

// Browser and PWA backend, backed by the origin private file system. The
// origin owns the data, so nothing is written anywhere the user did not ask
// for and nothing leaves the device.
export class OpfsStorage implements VaultStorage {
  private rootPromise: Promise<FileSystemDirectoryHandle> | null = null

  private root(): Promise<FileSystemDirectoryHandle> {
    this.rootPromise ??= navigator.storage.getDirectory()
    return this.rootPromise
  }

  // Ask the browser to keep the vault. Without this it may evict the origin's
  // data when the disk fills up.
  async persist(): Promise<boolean> {
    if (!navigator.storage?.persist) return false
    return navigator.storage.persist()
  }

  private async locate(path: string, create: boolean) {
    const parts = path.split('/').filter(Boolean)
    const name = parts.pop()
    if (!name) throw new Error(`invalid path: ${path}`)
    const dir = await dirAt(await this.root(), parts.join('/'), create)
    return { dir, name }
  }

  async read(path: string): Promise<Uint8Array> {
    const { dir, name } = await this.locate(path, false)
    const handle = await dir.getFileHandle(name)
    const file = await handle.getFile()
    return new Uint8Array(await file.arrayBuffer())
  }

  async readRange(path: string, offset: number, length: number): Promise<Uint8Array> {
    const { dir, name } = await this.locate(path, false)
    const handle = await dir.getFileHandle(name)
    const file = await handle.getFile()
    const slice = file.slice(offset, offset + length)
    return new Uint8Array(await slice.arrayBuffer())
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    const { dir, name } = await this.locate(path, true)
    const handle = await dir.getFileHandle(name, { create: true })
    const writable = await handle.createWritable()
    await writable.write(asBufferSource(data))
    await writable.close()
  }

  async list(path: string): Promise<string[]> {
    const dir = await dirAt(await this.root(), path, false)
    const names: string[] = []
    for await (const entry of (dir as unknown as AsyncIterable<[string, FileSystemHandle]>)) {
      names.push(entry[0])
    }
    return names.sort()
  }

  async delete(path: string): Promise<void> {
    const { dir, name } = await this.locate(path, false)
    await dir.removeEntry(name)
  }

  async stat(path: string): Promise<FileStat> {
    const { dir, name } = await this.locate(path, false)
    const handle = await dir.getFileHandle(name)
    const file = await handle.getFile()
    return { size: file.size, modified: file.lastModified }
  }

  async freeSpace(): Promise<number> {
    const estimate = await navigator.storage.estimate()
    return Math.max(0, (estimate.quota ?? 0) - (estimate.usage ?? 0))
  }
}
