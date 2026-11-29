import { bytesToHex, concatBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { fromUtf8, toBase64 } from './bytes'
import {
  chunkLayout,
  decryptChunk,
  encryptBuffer,
  fileIdToHex,
  openFileKey,
  parseHeader,
  sealHeader,
  DEFAULT_CHUNK_SIZE,
  HEADER_BYTES,
} from './format'
import {
  deriveShareKey,
  newShareId,
  newShareSalt,
  newShareToken,
  openManifest,
  openRecord,
  sealManifest,
  sealRecord,
  shareManifestPath,
  shareRecordPath,
  shareAccessPath,
  SHARE_DIR,
  SHARE_FORMAT_VERSION,
  tokenHash,
  unwrapFileKey,
  unwrapShareKeyForOwner,
  wrapFileKey,
  wrapShareKeyForOwner,
  type ShareAccess,
  type ShareManifest,
  type SharePermissions,
  type ShareRecord,
  type SharedFile,
} from './share-link'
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
  type VaultFolder,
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
  // null or missing means the top level.
  folderId?: string | null
}

function newId(): string {
  return bytesToHex(randomBytes(8))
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

  static async create(
    storage: VaultStorage,
    password: string,
    accountName: string,
  ): Promise<VaultSession> {
    // Never write over a vault that is already there: that would destroy it.
    const occupied = await storage.read(VAULT_META_FILE).then(
      () => true,
      () => false,
    )
    if (occupied) {
      throw new Error('a vault already lives in that folder. Open it instead of creating a new one.')
    }
    const { meta, vaultKey } = await createVault(password, accountName)
    await storage.write(VAULT_META_FILE, utf8ToBytes(serializeMeta(meta)))
    const index: VaultIndex = { version: 2, entries: [], folders: [] }
    await storage.write(VAULT_INDEX_FILE, await encryptIndex(index, vaultKey))
    return new VaultSession(storage, meta, vaultKey, index)
  }

  // The account this vault belongs to. Empty only for a vault written before
  // accounts existed.
  accountName(): string {
    return this.meta.account?.name ?? ''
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

  // The files directly inside a folder. null means the top level.
  entriesIn(folderId: string | null): VaultEntry[] {
    return this.entries()
      .filter((entry) => (entry.folderId ?? null) === folderId)
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  // The folders directly inside a folder.
  foldersIn(parentId: string | null): VaultFolder[] {
    return this.index.folders
      .filter((folder) => folder.parentId === parentId)
      .map((folder) => ({ ...folder }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  allFolders(): VaultFolder[] {
    return this.index.folders.map((folder) => ({ ...folder }))
  }

  // The chain of folders from the top level down to this one, for a
  // breadcrumb.
  folderPath(folderId: string | null): VaultFolder[] {
    const path: VaultFolder[] = []
    let cursor = folderId ? this.index.folders.find((folder) => folder.id === folderId) : undefined
    while (cursor) {
      path.unshift({ ...cursor })
      const parent: string | null = cursor.parentId
      cursor = parent ? this.index.folders.find((folder) => folder.id === parent) : undefined
    }
    return path
  }

  async createFolder(name: string, parentId: string | null = null): Promise<VaultFolder> {
    const trimmed = name.trim()
    if (!trimmed) throw new Error('a folder needs a name')
    if (trimmed.includes('/')) throw new Error('a folder name cannot contain a slash')
    const clash = this.index.folders.some(
      (folder) => folder.parentId === parentId && folder.name.toLowerCase() === trimmed.toLowerCase(),
    )
    if (clash) throw new Error(`there is already a folder called ${trimmed} here`)
    if (parentId && !this.index.folders.some((folder) => folder.id === parentId)) {
      throw new Error('the parent folder does not exist')
    }

    const folder: VaultFolder = { id: newId(), name: trimmed, parentId }
    this.index.folders.push(folder)
    await this.saveIndex()
    return { ...folder }
  }

  // Finds or creates the folder with this name inside the parent. Used when
  // importing a folder tree.
  async ensureFolder(name: string, parentId: string | null): Promise<VaultFolder> {
    const existing = this.index.folders.find(
      (folder) => folder.parentId === parentId && folder.name.toLowerCase() === name.trim().toLowerCase(),
    )
    if (existing) return { ...existing }
    return this.createFolder(name, parentId)
  }

  async renameFolder(id: string, name: string): Promise<void> {
    const trimmed = name.trim()
    if (!trimmed) throw new Error('a folder needs a name')
    const folder = this.index.folders.find((candidate) => candidate.id === id)
    if (!folder) throw new Error(`no such folder: ${id}`)
    const clash = this.index.folders.some(
      (other) =>
        other.id !== id &&
        other.parentId === folder.parentId &&
        other.name.toLowerCase() === trimmed.toLowerCase(),
    )
    if (clash) throw new Error(`there is already a folder called ${trimmed} here`)
    folder.name = trimmed
    await this.saveIndex()
  }

  // Deleting a folder never takes files with it. It has to be empty first, so
  // a mis-click cannot destroy a library.
  async removeFolder(id: string): Promise<void> {
    if (!this.index.folders.some((folder) => folder.id === id)) {
      throw new Error(`no such folder: ${id}`)
    }
    if (this.index.folders.some((folder) => folder.parentId === id)) {
      throw new Error('this folder still has folders inside it')
    }
    if (this.entries().some((entry) => (entry.folderId ?? null) === id)) {
      throw new Error('this folder still has files in it')
    }
    this.index.folders = this.index.folders.filter((folder) => folder.id !== id)
    await this.saveIndex()
  }

  async moveFile(id: string, folderId: string | null): Promise<void> {
    const entry = this.index.entries.find((candidate) => candidate.id === id)
    if (!entry) throw new Error(`no such entry: ${id}`)
    if (folderId && !this.index.folders.some((folder) => folder.id === folderId)) {
      throw new Error('that folder does not exist')
    }
    entry.folderId = folderId
    await this.saveIndex()
  }

  // --- shares -------------------------------------------------------------

  // A folder in scope means its files and its subfolders' files, expanded
  // once. Later additions to the vault do not silently join an existing share.
  private scopeFiles(folderIds: string[], fileIds: string[]): VaultEntry[] {
    const wanted = new Set(fileIds)
    const queue = [...folderIds]
    const seen = new Set<string>()
    while (queue.length > 0) {
      const folderId = queue.pop()!
      if (seen.has(folderId)) continue
      seen.add(folderId)
      for (const entry of this.entriesIn(folderId)) wanted.add(entry.id)
      for (const child of this.foldersIn(folderId)) queue.push(child.id)
    }
    return this.entries().filter((entry) => wanted.has(entry.id))
  }

  // A shared folder carries its whole subtree, because a guest expects to walk
  // into it rather than see its files flattened.
  private scopeFolders(folderIds: string[]): VaultFolder[] {
    const found = new Map<string, VaultFolder>()
    const queue = [...folderIds]
    while (queue.length > 0) {
      const id = queue.pop()!
      if (found.has(id)) continue
      const folder = this.index.folders.find((candidate) => candidate.id === id)
      if (!folder) continue
      found.set(id, folder)
      for (const child of this.foldersIn(id)) queue.push(child.id)
    }
    return [...found.values()]
  }

  async createShare(input: {
    name: string
    password: string
    permissions: SharePermissions
    expiresAt: number | null
    folderIds?: string[]
    fileIds?: string[]
    params?: import('./crypto').ScryptParams
  }): Promise<ShareRecord> {
    const id = newShareId()
    const salt = newShareSalt()
    const shareKey = await deriveShareKey(input.password, salt, id, input.params)
    const folderIds = input.folderIds ?? []
    const fileIds = input.fileIds ?? []
    const entries = this.scopeFiles(folderIds, fileIds)
    if (entries.length === 0) throw new Error('a share needs at least one file')

    // The guest rebuilds the tree from these, so a folder whose parent is not
    // itself shared has to look like a root or it would be unreachable.
    //
    // A folder is included whenever it holds a shared file, not only when the
    // whole folder was picked: sharing two of three files from a folder is
    // still sharing that folder, and the guest should see them where they live
    // rather than loose at the share root.
    const included = new Map<string, VaultFolder>()
    for (const folder of this.scopeFolders(folderIds)) included.set(folder.id, folder)
    for (const entry of entries) {
      const walked = new Set<string>()
      let cursor = entry.folderId ?? null
      while (cursor && !walked.has(cursor)) {
        walked.add(cursor)
        const folder = this.index.folders.find((candidate) => candidate.id === cursor)
        if (!folder) break
        included.set(folder.id, folder)
        cursor = folder.parentId
      }
    }
    const folders = [...included.values()]
    const folderSet = new Set(folders.map((folder) => folder.id))

    // Each file's key is unwrapped with the vault key and re-wrapped under the
    // share key, so the guest can open exactly these files and no others.
    const files: SharedFile[] = []
    for (const entry of entries) {
      const fileKey = await this.fileKeyOf(entry.id)
      files.push({
        id: entry.id,
        name: entry.name,
        mime: entry.mime,
        size: entry.size,
        folderId: entry.folderId && folderSet.has(entry.folderId) ? entry.folderId : null,
        key: await wrapFileKey(shareKey, id, entry.id, fileKey),
      })
    }

    const manifest: ShareManifest = {
      version: SHARE_FORMAT_VERSION,
      shareId: id,
      name: input.name,
      permissions: input.permissions,
      folders: folders.map((folder) => ({
        id: folder.id,
        name: folder.name,
        parentId: folder.parentId && folderSet.has(folder.parentId) ? folder.parentId : null,
      })),
      files,
    }
    const token = newShareToken()
    const record: ShareRecord = {
      version: SHARE_FORMAT_VERSION,
      id,
      name: input.name,
      permissions: input.permissions,
      createdAt: Date.now(),
      expiresAt: input.expiresAt,
      scope: { folders: folderIds, files: fileIds },
      salt: toBase64(salt),
      token,
      password: input.password,
      keyEnvelope: await wrapShareKeyForOwner(shareKey, this.key, id),
    }
    // The server cannot decrypt anything, so it gets a descriptor with a
    // token hash rather than the token, and the file ids it may serve.
    const access: ShareAccess = {
      version: SHARE_FORMAT_VERSION,
      id,
      tokenHash: tokenHash(token),
      expiresAt: input.expiresAt,
      permissions: input.permissions,
      salt: toBase64(salt),
      files: files.map((entry) => entry.id),
    }

    await this.storage.write(shareManifestPath(id), await sealManifest(manifest, shareKey))
    await this.storage.write(shareRecordPath(id), await sealRecord(record, this.key))
    await this.storage.write(
      shareAccessPath(id),
      utf8ToBytes(JSON.stringify(access, null, 2)),
    )
    return record
  }

  async getShare(id: string): Promise<ShareRecord | null> {
    try {
      return await openRecord(await this.storage.read(shareRecordPath(id)), this.key, id)
    } catch {
      return null
    }
  }

  async listShares(): Promise<ShareRecord[]> {
    let names: string[]
    try {
      names = await this.storage.list(SHARE_DIR)
    } catch {
      return []
    }
    const records: ShareRecord[] = []
    for (const name of names) {
      if (!name.endsWith('.meta')) continue
      const record = await this.getShare(name.slice(0, -'.meta'.length))
      if (record) records.push(record)
    }
    return records.sort((a, b) => b.createdAt - a.createdAt)
  }

  // The encrypted manifest, exactly as the server hands it to a guest.
  async shareManifest(id: string): Promise<Uint8Array> {
    return this.storage.read(shareManifestPath(id))
  }

  async deleteShare(id: string): Promise<void> {
    await this.storage.delete(shareAccessPath(id)).catch(() => undefined)
    await this.storage.delete(shareManifestPath(id)).catch(() => undefined)
    await this.storage.delete(shareRecordPath(id)).catch(() => undefined)
  }

  // Regenerating makes a brand new share with the same scope, so every old
  // link stops existing rather than depending on a token check.
  async regenerateShare(id: string, password: string): Promise<ShareRecord> {
    const existing = await this.getShare(id)
    if (!existing) throw new Error(`no such share: ${id}`)
    await this.deleteShare(id)
    return this.createShare({
      name: existing.name,
      password,
      permissions: existing.permissions,
      expiresAt: existing.expiresAt,
      folderIds: existing.scope.folders,
      fileIds: existing.scope.files,
    })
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
      // An edit stays in the same place.
      folderId: original.folderId ?? null,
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
      folderId: input.folderId ?? null,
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
    return readSharedRange(this.storage, id, await this.fileKeyOf(id), offset, length)
  }

  // The file key of one blob, unwrapped with the vault key. A share hands the
  // same key to a guest, wrapped under that share's key instead.
  private async fileKeyOf(id: string): Promise<Uint8Array> {
    const header = parseHeader(await this.storage.readRange(blobPath(id), 0, HEADER_BYTES))
    return openFileKey(header, this.key)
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
    this.meta = await wrapVaultKey(this.key, newPassword, this.accountName())
    await this.storage.write(VAULT_META_FILE, utf8ToBytes(serializeMeta(this.meta)))
  }


  // --- incoming requests --------------------------------------------------

  private async shareKeyOf(shareId: string): Promise<Uint8Array> {
    const record = await this.getShare(shareId)
    if (!record) throw new Error(`no such share: ${shareId}`)
    return unwrapShareKeyForOwner(record.keyEnvelope, this.key, shareId)
  }

  private incomingDir(shareId: string): string {
    return `${SHARE_DIR}/${shareId}/incoming`
  }

  // Uploads from guests wait here, encrypted under the share key, until the
  // owner accepts or rejects them. They never touch the vault index by
  // themselves.
  async listIncoming(shareId: string): Promise<
    { requestId: string; createdAt: number; files: { id: string; name: string; mime: string; size: number }[] }[]
  > {
    const shareKey = await this.shareKeyOf(shareId)
    let requestIds: string[]
    try {
      requestIds = await this.storage.list(this.incomingDir(shareId))
    } catch {
      return []
    }
    const out = []
    for (const requestId of requestIds) {
      try {
        const bytes = await this.storage.read(`${this.incomingDir(shareId)}/${requestId}/manifest`)
        const manifest = (await openManifest(bytes, shareKey, shareId)) as unknown as {
          createdAt: number
          files: { id: string; name: string; mime: string; size: number }[]
        }
        out.push({ requestId, createdAt: manifest.createdAt, files: manifest.files })
      } catch {
        // A request that will not open is skipped.
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }

  // Accepting re-seals each upload's header under the vault key and registers
  // it, so the bytes never change but the vault can read them.
  async acceptIncoming(shareId: string, requestId: string): Promise<number> {
    const shareKey = await this.shareKeyOf(shareId)
    const dir = `${this.incomingDir(shareId)}/${requestId}`
    const manifest = (await openManifest(await this.storage.read(`${dir}/manifest`), shareKey, shareId)) as unknown as {
      files: { id: string; name: string; mime: string; size: number }[]
    }

    let accepted = 0
    for (const file of manifest.files) {
      const bytes = await this.storage.read(`${dir}/${file.id}.enc`)
      const header = parseHeader(bytes.slice(0, HEADER_BYTES))
      const fileKey = await openFileKey(header, shareKey)
      const newHeader = await sealHeader(header.prefix, fileKey, this.key)
      const out = new Uint8Array(newHeader.length + bytes.length - HEADER_BYTES)
      out.set(newHeader, 0)
      out.set(bytes.slice(HEADER_BYTES), newHeader.length)
      await this.storage.write(blobPath(file.id), out)

      this.index.entries.push({
        id: file.id,
        name: file.name,
        size: header.plaintextSize,
        mtime: Date.now(),
        mime: file.mime,
        chunkSize: header.chunkSize,
        chunkCount: header.chunkCount,
        folderId: null,
      })
      accepted++
    }
    await this.saveIndex()
    await this.rejectIncoming(shareId, requestId)
    return accepted
  }

  async rejectIncoming(shareId: string, requestId: string): Promise<void> {
    const dir = `${this.incomingDir(shareId)}/${requestId}`
    let names: string[] = []
    try {
      names = await this.storage.list(dir)
    } catch {
      return
    }
    for (const name of names) {
      await this.storage.delete(`${dir}/${name}`).catch(() => undefined)
    }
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
    this.index = { version: 2, entries: [], folders: [] }
  }

  private async saveIndex(): Promise<void> {
    await this.storage.write(VAULT_INDEX_FILE, await encryptIndex(this.index, this.key))
  }
}

// Random access into a blob's plaintext, given the file key. The owner gets
// that key by unwrapping it with the vault key; a share guest gets the same
// key wrapped under the share key instead. Both read through here, so there
// is one decryption path and the share reader cannot drift from the owner one.
export async function readSharedRange(
  storage: VaultStorage,
  fileId: string,
  fileKey: Uint8Array,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  if (!Number.isInteger(offset) || offset < 0) throw new Error('offset must be a positive integer')
  if (!Number.isInteger(length) || length < 0) throw new Error('length must be a positive integer')

  const path = blobPath(fileId)
  const header = parseHeader(await storage.readRange(path, 0, HEADER_BYTES))
  if (offset >= header.plaintextSize || length === 0) return new Uint8Array(0)

  const end = Math.min(offset + length, header.plaintextSize)
  const layout = chunkLayout(header)
  const out = new Uint8Array(end - offset)

  const first = Math.floor(offset / header.chunkSize)
  const last = Math.floor((end - 1) / header.chunkSize)
  for (let index = first; index <= last; index++) {
    const cipher = await storage.readRange(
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

// The guest side of a share: unwrap one file's key with the share key, then
// read through the same range reader the owner uses. Nothing here can reach a
// file that is not in the manifest.
export async function readSharedFile(
  storage: VaultStorage,
  manifest: ShareManifest,
  shareKey: Uint8Array,
  fileId: string,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  const file = manifest.files.find((candidate) => candidate.id === fileId)
  if (!file) throw new Error('that file is not part of this share')
  const fileKey = await unwrapFileKey(shareKey, manifest.shareId, fileId, file.key)
  return readSharedRange(storage, fileId, fileKey, offset, length)
}
