import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { fromUtf8 } from './bytes'
import { decryptBuffer, encryptBuffer, fileIdToHex, parseHeader, DEFAULT_CHUNK_SIZE, HEADER_BYTES } from './format'
import { blobPath, VAULT_INDEX_FILE, VAULT_META_FILE, type VaultStorage } from './storage'
import {
  createVault,
  decryptIndex,
  encryptIndex,
  parseMeta,
  serializeMeta,
  unlockVault,
  wrapVaultKey,
  type VaultEntry,
  type VaultIndex,
  type VaultMeta,
} from './vault'

const TAG_BYTES = 16

export interface AddFileInput {
  name: string
  mime: string
  data: Uint8Array
  mtime?: number
}

// An unlocked vault: the key lives in memory, everything on disk is
// ciphertext. Locking wipes the key buffer and forgets the index.
export class VaultSession {
  private readonly storage: VaultStorage
  private meta: VaultMeta
  private readonly key: Uint8Array
  private index: VaultIndex

  private constructor(storage: VaultStorage, meta: VaultMeta, key: Uint8Array, index: VaultIndex) {
    this.storage = storage
    this.meta = meta
    this.key = key
    this.index = index
  }

  static async create(storage: VaultStorage, password: string): Promise<VaultSession> {
    const { meta, vaultKey } = await createVault(password)
    await storage.write(VAULT_META_FILE, utf8ToBytes(serializeMeta(meta)))
    const index: VaultIndex = { version: 1, entries: [] }
    await storage.write(VAULT_INDEX_FILE, await encryptIndex(index, vaultKey))
    return new VaultSession(storage, meta, vaultKey, index)
  }

  static async unlock(storage: VaultStorage, password: string): Promise<VaultSession> {
    const meta = parseMeta(fromUtf8(await storage.read(VAULT_META_FILE)))
    const key = await unlockVault(password, meta)
    const index = await decryptIndex(await storage.read(VAULT_INDEX_FILE), key)
    return new VaultSession(storage, meta, key, index)
  }

  entries(): VaultEntry[] {
    return [...this.index.entries]
  }

  async addFile(input: AddFileInput): Promise<VaultEntry> {
    const { header, chunks } = await encryptBuffer(input.data, this.key, DEFAULT_CHUNK_SIZE)
    const fileId = fileIdToHex(parseHeader(header).fileId)
    await this.storage.write(blobPath(fileId), concatBytes(header, ...chunks))

    const entry: VaultEntry = {
      id: fileId,
      name: input.name,
      size: input.data.length,
      mtime: input.mtime ?? Date.now(),
      mime: input.mime,
      chunkSize: DEFAULT_CHUNK_SIZE,
      chunkCount: chunks.length,
    }
    this.index.entries.push(entry)
    await this.saveIndex()
    return entry
  }

  async readFile(id: string): Promise<Uint8Array> {
    const entry = this.index.entries.find((candidate) => candidate.id === id)
    if (!entry) throw new Error(`no such entry: ${id}`)
    const blob = await this.storage.read(blobPath(id))
    const header = parseHeader(blob.slice(0, HEADER_BYTES))
    const chunks = splitChunks(blob.slice(HEADER_BYTES), header)
    return decryptBuffer(blob.slice(0, HEADER_BYTES), chunks, this.key)
  }

  async removeFile(id: string): Promise<void> {
    const index = this.index.entries.findIndex((candidate) => candidate.id === id)
    if (index === -1) throw new Error(`no such entry: ${id}`)
    this.index.entries.splice(index, 1)
    await this.storage.delete(blobPath(id))
    await this.saveIndex()
  }

  async renameFile(id: string, name: string): Promise<void> {
    const entry = this.index.entries.find((candidate) => candidate.id === id)
    if (!entry) throw new Error(`no such entry: ${id}`)
    entry.name = name
    await this.saveIndex()
  }

  async changePassword(newPassword: string): Promise<void> {
    this.meta = await wrapVaultKey(this.key, newPassword)
    await this.storage.write(VAULT_META_FILE, utf8ToBytes(serializeMeta(this.meta)))
  }

  async usedBytes(): Promise<number> {
    let total = 0
    for (const entry of this.index.entries) {
      const stat = await this.storage.stat(blobPath(entry.id))
      total += stat.size
    }
    return total
  }

  lock(): void {
    this.key.fill(0)
    this.index = { version: 1, entries: [] }
  }

  private async saveIndex(): Promise<void> {
    await this.storage.write(VAULT_INDEX_FILE, await encryptIndex(this.index, this.key))
  }
}

// Chunk lengths are not stored: the header's plaintext size and chunk size
// determine them, because every chunk but the last is exactly one chunk long.
function splitChunks(data: Uint8Array, header: { chunkSize: number; plaintextSize: number; chunkCount: number }) {
  const chunks: Uint8Array[] = []
  let offset = 0
  for (let index = 0; index < header.chunkCount; index++) {
    const plainLength = Math.min(header.chunkSize, header.plaintextSize - index * header.chunkSize)
    const length = plainLength + TAG_BYTES
    chunks.push(data.slice(offset, offset + length))
    offset += length
  }
  return chunks
}
