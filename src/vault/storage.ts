export interface FileStat {
  size: number
  modified: number
}

// Every path is relative to the vault root and contains only characters this
// app generates (hex ids and fixed folder names). User-supplied file names
// live encrypted inside the index, never in a path.
export interface VaultStorage {
  read(path: string): Promise<Uint8Array>
  // A byte range. May come back short at the end of the file. This is what
  // lets a multi-gigabyte blob be scrubbed through without loading it.
  readRange(path: string, offset: number, length: number): Promise<Uint8Array>
  write(path: string, data: Uint8Array): Promise<void>
  list(path: string): Promise<string[]>
  delete(path: string): Promise<void>
  stat(path: string): Promise<FileStat>
  freeSpace(): Promise<number>
}

export const VAULT_META_FILE = 'vault.json'
export const VAULT_INDEX_FILE = 'index.enc'
export const VAULT_BLOB_DIR = 'blobs'

export function blobPath(fileId: string): string {
  return `${VAULT_BLOB_DIR}/${fileId.slice(0, 2)}/${fileId}.enc`
}
