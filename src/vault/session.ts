import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { fromUtf8 } from './bytes'
import {
  chunkLayout,
  decryptChunk,
  encryptBuffer,
  fileIdToHex,
  openFileKey,
  parseHeader,
  DEFAULT_CHUNK_SIZE,
  HEADER_BYTES,
} from './format'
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

export interface AddFileInput {
  name: string
  mime: string
  data: Uint8Array
  mtime?: number
  // The chunk size is recorded in the blob header, so it is part of the file,
  // not a setting. It defaults to 4 MiB.
  chunkSize?: number
  // Set by replaceFile: this entry is a new version of an existing one.
  replaces?: string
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

  // The current version of every file: an entry that has been superseded by
  // an edit is left out, but stays in the index and on disk.
  entries(): VaultEntry[] {
    const superseded = new Set(
      this.index.entries.map((entry) => entry.replaces).filter((id): id is string => Boolean(id)),
    )
    return this.index.entries
      .filter((entry) => !superseded.has(entry.id))
      .map((entry) => ({ ...entry }))
  }

  // Every version of the chain that contains this entry, oldest first.
  history(id: string): VaultEntry[] {
    const byId = new Map(this.index.entries.map((entry) => [entry.id, entry]))
    let root = byId.get(id)
    if (!root) return []
    while (root.replaces && byId.has(root.replaces)) root = byId.get(root.replaces)!

    const chain: VaultEntry[] = []
    let cursor: VaultEntry | undefined = root
    while (cursor) {
      chain.push({ ...cursor })
      const currentId: string = cursor.id
      cursor = this.index.entries.find((entry) => entry.replaces === currentId)
    }
    return chain
  }

  // An edit never overwrites: it stores a new encrypted entry that points at
  // the one it replaces. Reverting is deleting the new entry.
  async replaceFile(
    id: string,
    input: { data: Uint8Array; mime?: string; name?: string },
  ): Promise<VaultEntry> {
    const original = this.index.entries.find((candidate) => candidate.id === id)
    if (!original) throw new Error(`no such entry: ${id}`)
    return this.addFile({
      name: input.name ?? original.name,
      mime: input.mime ?? original.mime,
      data: input.data,
      mtime: Date.now(),
      replaces: id,
    })
  }

  async addFile(input: AddFileInput): Promise<VaultEntry> {
    const chunkSize = input.chunkSize ?? DEFAULT_CHUNK_SIZE
    const { header, chunks } = await encryptBuffer(input.data, this.key, chunkSize)
    const fileId = fileIdToHex(parseHeader(header).fileId)
    await this.storage.write(blobPath(fileId), concatBytes(header, ...chunks))

    const entry: VaultEntry = {
      id: fileId,
      name: input.name,
      size: input.data.length,
      mtime: input.mtime ?? Date.now(),
      mime: input.mime,
      chunkSize,
      chunkCount: chunks.length,
      ...(input.replaces ? { replaces: input.replaces } : {}),
    }
    this.index.entries.push(entry)
    await this.saveIndex()
    return entry
  }

  async readFile(id: string): Promise<Uint8Array> {
    const entry = this.index.entries.find((candidate) => candidate.id === id)
    if (!entry) throw new Error(`no such entry: ${id}`)
    return this.readRange(id, 0, entry.size)
  }

  // Random access into the plaintext. Only the chunks the range touches are
  // decrypted, so scrubbing through a large video costs a few megabytes of
  // work rather than the whole file.
  async readRange(id: string, offset: number, length: number): Promise<Uint8Array> {
    const entry = this.index.entries.find((candidate) => candidate.id === id)
    if (!entry) throw new Error(`no such entry: ${id}`)
    if (!Number.isInteger(offset) || offset < 0) throw new Error('offset must be a positive integer')
    if (!Number.isInteger(length) || length < 0) throw new Error('length must be a positive integer')

    const path = blobPath(id)
    const header = parseHeader(await this.storage.readRange(path, 0, HEADER_BYTES))
    if (offset >= header.plaintextSize || length === 0) return new Uint8Array(0)

    const end = Math.min(offset + length, header.plaintextSize)
    const fileKey = await openFileKey(header, this.key)
    const layout = chunkLayout(header)
    const out = new Uint8Array(end - offset)

    const first = Math.floor(offset / header.chunkSize)
    const last = Math.floor((end - 1) / header.chunkSize)
    for (let index = first; index <= last; index++) {
      const cipher = await this.storage.readRange(
        path,
        HEADER_BYTES + layout[index].start,
        layout[index].length,
      )
      const plain = await decryptChunk(
        {
          fileId: header.fileId,
          nonceBase: header.nonceBase,
          fileKey,
          index,
          totalSize: header.plaintextSize,
        },
        cipher,
      )
      const chunkStart = index * header.chunkSize
      const from = Math.max(offset, chunkStart) - chunkStart
      const to = Math.min(end, chunkStart + plain.length) - chunkStart
      out.set(plain.subarray(from, to), chunkStart + from - offset)
    }
    return out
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
