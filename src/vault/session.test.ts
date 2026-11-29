import { describe, expect, it, beforeAll } from 'vitest'
import { fromBase64, fromUtf8 } from './bytes'
import { VaultSession } from './session'
import { MemoryStorage } from './storage-memory'
import { VAULT_INDEX_FILE, VAULT_META_FILE, blobPath } from './storage'
import { encryptIndex, parseMeta, unlockVault, WrongPasswordError } from './vault'
import { openShareManifest } from './share-link'

const PASSWORD = 'correct horse battery staple'
const SECRET = 'SUPER_SECRET_CONTENT_MARKER'

describe('vault session', () => {
  let storage: MemoryStorage
  let session: VaultSession

  beforeAll(async () => {
    storage = new MemoryStorage()
    session = await VaultSession.create(storage, PASSWORD, 'tester')
  })

  it('writes the metadata and the index on disk', async () => {
    expect(await storage.list('')).toContain(VAULT_META_FILE)
    expect(await storage.list('')).toContain(VAULT_INDEX_FILE)
  })

  it('starts with no files', () => {
    expect(session.entries()).toEqual([])
  })

  it('unlocks with the master password', async () => {
    const unlocked = await VaultSession.unlock(storage, PASSWORD)
    expect(unlocked.entries()).toEqual([])
  })

  it('refuses a wrong master password', async () => {
    await expect(VaultSession.unlock(storage, 'not the password')).rejects.toThrow(WrongPasswordError)
  })

  it('stores a file and gives the content back unchanged', async () => {
    const data = new TextEncoder().encode(`${SECRET} and some more text`)
    const entry = await session.addFile({ name: 'notes.txt', mime: 'text/plain', data })

    expect(entry.name).toBe('notes.txt')
    expect(entry.size).toBe(data.length)
    expect(session.entries()).toHaveLength(1)

    const restored = await session.readFile(entry.id)
    expect(new TextDecoder().decode(restored)).toBe(`${SECRET} and some more text`)
  })

  it('never writes the plaintext to disk', async () => {
    const data = new TextEncoder().encode(SECRET)
    const entry = await session.addFile({ name: 'secret.txt', mime: 'text/plain', data })

    const blob = await storage.read(blobPath(entry.id))
    const asText = new TextDecoder().decode(blob)
    expect(asText).not.toContain(SECRET)

    const index = await storage.read(VAULT_INDEX_FILE)
    expect(new TextDecoder().decode(index)).not.toContain(SECRET)
    expect(new TextDecoder().decode(index)).not.toContain('secret.txt')
  })

  it('keeps the file name inside the encrypted index', async () => {
    const index = await storage.read(VAULT_INDEX_FILE)
    expect(new TextDecoder().decode(index)).not.toContain('notes.txt')
  })

  it('removes a file from the vault and from disk', async () => {
    const data = new TextEncoder().encode(SECRET)
    const entry = await session.addFile({ name: 'gone.txt', mime: 'text/plain', data })

    await session.removeFile(entry.id)
    expect(session.entries().some((candidate) => candidate.id === entry.id)).toBe(false)
    await expect(storage.read(blobPath(entry.id))).rejects.toThrow()
  })

  it('renames a file', async () => {
    const data = new TextEncoder().encode(SECRET)
    const entry = await session.addFile({ name: 'before.txt', mime: 'text/plain', data })
    await session.renameFile(entry.id, 'after.txt')
    expect(session.entries().find((candidate) => candidate.id === entry.id)?.name).toBe('after.txt')
  })

  it('reports the space the vault uses', async () => {
    const data = new TextEncoder().encode(SECRET)
    const entry = await session.addFile({ name: 'sized.txt', mime: 'text/plain', data })
    const used = await session.usedBytes()
    expect(used).toBeGreaterThan(entry.size)
  })

  it('changes the master password without touching the files', async () => {
    const local = new MemoryStorage()
    const localSession = await VaultSession.create(local, 'old password', 'tester')
    const data = new TextEncoder().encode(SECRET)
    const entry = await localSession.addFile({ name: 'kept.txt', mime: 'text/plain', data })

    await localSession.changePassword('new password')

    await expect(VaultSession.unlock(local, 'old password')).rejects.toThrow(WrongPasswordError)
    const reopened = await VaultSession.unlock(local, 'new password')
    expect(new TextDecoder().decode(await reopened.readFile(entry.id))).toBe(SECRET)
  })

  it('wipes the key when locked', async () => {
    const local = new MemoryStorage()
    const localSession = await VaultSession.create(local, PASSWORD, 'tester')
    const data = new TextEncoder().encode(SECRET)
    await localSession.addFile({ name: 'x.txt', mime: 'text/plain', data })
    localSession.lock()
    expect(localSession.entries()).toEqual([])
  })
})

describe('editing keeps every version', () => {
  it('stores an edit as a new entry and hides the one it replaced', async () => {
    const storage = new MemoryStorage()
    const session = await VaultSession.create(storage, PASSWORD, 'tester')
    const original = await session.addFile({
      name: 'notes.md',
      mime: 'text/markdown',
      data: new TextEncoder().encode('first'),
    })

    const edited = await session.replaceFile(original.id, {
      data: new TextEncoder().encode('second version'),
    })

    expect(edited.id).not.toBe(original.id)
    expect(edited.replaces).toBe(original.id)
    expect(edited.name).toBe('notes.md')
    expect(session.entries().map((entry) => entry.id)).toEqual([edited.id])
  })

  it('leaves the original readable on disk', async () => {
    const storage = new MemoryStorage()
    const session = await VaultSession.create(storage, PASSWORD, 'tester')
    const original = await session.addFile({
      name: 'notes.md',
      mime: 'text/markdown',
      data: new TextEncoder().encode('first'),
    })
    await session.replaceFile(original.id, { data: new TextEncoder().encode('second version') })

    expect(new TextDecoder().decode(await session.readFile(original.id))).toBe('first')
  })

  it('lists the whole history oldest first', async () => {
    const storage = new MemoryStorage()
    const session = await VaultSession.create(storage, PASSWORD, 'tester')
    const first = await session.addFile({
      name: 'a.txt',
      mime: 'text/plain',
      data: new TextEncoder().encode('one'),
    })
    const second = await session.replaceFile(first.id, { data: new TextEncoder().encode('two') })

    const chain = [first.id, second.id]
    expect(session.history(first.id).map((entry) => entry.id)).toEqual(chain)
    expect(session.history(second.id).map((entry) => entry.id)).toEqual(chain)
  })

  it('reverts by deleting the new version', async () => {
    const storage = new MemoryStorage()
    const session = await VaultSession.create(storage, PASSWORD, 'tester')
    const original = await session.addFile({
      name: 'notes.md',
      mime: 'text/markdown',
      data: new TextEncoder().encode('first'),
    })
    const edited = await session.replaceFile(original.id, {
      data: new TextEncoder().encode('second version'),
    })

    await session.removeFile(edited.id)
    expect(session.entries().map((entry) => entry.id)).toEqual([original.id])
    expect(new TextDecoder().decode(await session.readFile(original.id))).toBe('first')
  })

  it('survives a lock and unlock with the version chain intact', async () => {
    const storage = new MemoryStorage()
    const session = await VaultSession.create(storage, PASSWORD, 'tester')
    const original = await session.addFile({
      name: 'notes.md',
      mime: 'text/markdown',
      data: new TextEncoder().encode('first'),
    })
    const edited = await session.replaceFile(original.id, {
      data: new TextEncoder().encode('second version'),
    })

    const reopened = await VaultSession.unlock(storage, PASSWORD)
    expect(reopened.entries().map((entry) => entry.id)).toEqual([edited.id])
    expect(new TextDecoder().decode(await reopened.readFile(original.id))).toBe('first')
  })
})

describe('folders', () => {
  async function fresh() {
    const storage = new MemoryStorage()
    const session = await VaultSession.create(storage, PASSWORD, 'tester')
    return { storage, session }
  }

  const file = (name: string) => ({
    name,
    mime: 'text/plain',
    data: new TextEncoder().encode(name),
  })

  it('creates a folder at the top level', async () => {
    const { session } = await fresh()
    const folder = await session.createFolder('Photos')
    expect(session.foldersIn(null).map((f) => f.name)).toEqual(['Photos'])
    expect(folder.parentId).toBeNull()
  })

  it('nests folders and reports the path', async () => {
    const { session } = await fresh()
    const photos = await session.createFolder('Photos')
    const travels = await session.createFolder('Travel', photos.id)
    expect(session.foldersIn(photos.id).map((f) => f.name)).toEqual(['Travel'])
    expect(session.folderPath(travels.id).map((f) => f.name)).toEqual(['Photos', 'Travel'])
    expect(session.folderPath(null)).toEqual([])
  })

  it('rejects a duplicate name in the same folder, ignoring case', async () => {
    const { session } = await fresh()
    await session.createFolder('Photos')
    await expect(session.createFolder('photos')).rejects.toThrow(/already a folder/)
    await session.createFolder('photos', (await session.createFolder('Elsewhere')).id)
  })

  it('rejects an empty name and a name with a slash', async () => {
    const { session } = await fresh()
    await expect(session.createFolder('   ')).rejects.toThrow(/needs a name/)
    await expect(session.createFolder('a/b')).rejects.toThrow(/slash/)
  })

  it('finds or creates a folder by name', async () => {
    const { session } = await fresh()
    const first = await session.ensureFolder('Photos', null)
    const again = await session.ensureFolder('Photos', null)
    expect(again.id).toBe(first.id)
    expect(session.foldersIn(null)).toHaveLength(1)
  })

  it('puts files in a folder and lists them there', async () => {
    const { session } = await fresh()
    const folder = await session.createFolder('Photos')
    await session.addFile({ ...file('beach.jpg'), folderId: folder.id })
    await session.addFile(file('loose.txt'))

    expect(session.entriesIn(folder.id).map((e) => e.name)).toEqual(['beach.jpg'])
    expect(session.entriesIn(null).map((e) => e.name)).toEqual(['loose.txt'])
    expect(session.entries()).toHaveLength(2)
  })

  it('moves a file between folders', async () => {
    const { session } = await fresh()
    const folder = await session.createFolder('Photos')
    const entry = await session.addFile(file('beach.jpg'))

    await session.moveFile(entry.id, folder.id)
    expect(session.entriesIn(folder.id).map((e) => e.id)).toEqual([entry.id])

    await session.moveFile(entry.id, null)
    expect(session.entriesIn(null).map((e) => e.id)).toEqual([entry.id])
  })

  it('keeps the folder when a file is edited', async () => {
    const { session } = await fresh()
    const folder = await session.createFolder('Notes')
    const original = await session.addFile({ ...file('a.txt'), folderId: folder.id })

    const edited = await session.replaceFile(original.id, {
      data: new TextEncoder().encode('changed'),
    })
    expect(edited.folderId).toBe(folder.id)
    expect(session.entriesIn(folder.id).map((e) => e.id)).toEqual([edited.id])
  })

  it('refuses to delete a folder that still has files', async () => {
    const { session } = await fresh()
    const folder = await session.createFolder('Photos')
    await session.addFile({ ...file('beach.jpg'), folderId: folder.id })

    await expect(session.removeFolder(folder.id)).rejects.toThrow(/files in it/)
    expect(session.foldersIn(null)).toHaveLength(1)
  })

  it('refuses to delete a folder that still has folders', async () => {
    const { session } = await fresh()
    const parent = await session.createFolder('Photos')
    await session.createFolder('Travel', parent.id)
    await expect(session.removeFolder(parent.id)).rejects.toThrow(/folders inside/)
  })

  it('deletes an empty folder', async () => {
    const { session } = await fresh()
    const folder = await session.createFolder('Empty')
    await session.removeFolder(folder.id)
    expect(session.foldersIn(null)).toEqual([])
  })

  it('renames a folder', async () => {
    const { session } = await fresh()
    const folder = await session.createFolder('Old')
    await session.renameFolder(folder.id, 'New')
    expect(session.foldersIn(null).map((f) => f.name)).toEqual(['New'])
  })

  it('survives a lock and unlock with folders intact', async () => {
    const { storage, session } = await fresh()
    const folder = await session.createFolder('Photos')
    await session.addFile({ ...file('beach.jpg'), folderId: folder.id })
    session.lock()

    const reopened = await VaultSession.unlock(storage, PASSWORD)
    expect(reopened.foldersIn(null).map((f) => f.name)).toEqual(['Photos'])
    expect(reopened.entriesIn(folder.id).map((e) => e.name)).toEqual(['beach.jpg'])
  })

  it('opens a vault written before folders existed', async () => {
    const storage = new MemoryStorage()
    const session = await VaultSession.create(storage, PASSWORD, 'tester')
    const entry = await session.addFile(file('legacy.txt'))

    // Rewrite the index in the old shape: no folders array, no folderId.
    const { vaultKey } = await createVaultForTest(storage, session)
    const oldIndex = {
      version: 1,
      entries: [
        {
          id: entry.id,
          name: entry.name,
          size: entry.size,
          mtime: entry.mtime,
          mime: entry.mime,
          chunkSize: entry.chunkSize,
          chunkCount: entry.chunkCount,
        },
      ],
    }
    await storage.write(VAULT_INDEX_FILE, await encryptIndex(oldIndex as never, vaultKey))
    session.lock()

    const reopened = await VaultSession.unlock(storage, PASSWORD)
    expect(reopened.foldersIn(null)).toEqual([])
    expect(reopened.entriesIn(null).map((e) => e.name)).toEqual(['legacy.txt'])
    expect(reopened.entries()[0].folderId).toBeNull()
  })
})

// The legacy-index test needs the raw vault key, which the session keeps
// private. Re-deriving it from the metadata keeps the test honest.
async function createVaultForTest(storage: MemoryStorage, session: VaultSession) {
  const meta = parseMeta(fromUtf8(await storage.read(VAULT_META_FILE)))
  const vaultKey = await unlockVault(PASSWORD, meta)
  void session
  return { vaultKey, meta }
}

describe('range reads', () => {
  const CHUNK = 1024

  // A file that spans several chunks, so the range logic has to work across
  // chunk boundaries rather than inside one chunk.
  function makeFile(size: number) {
    const data = new Uint8Array(size)
    for (let i = 0; i < size; i++) data[i] = (i * 7 + 3) & 0xff
    return data
  }

  async function vaultWith(size: number) {
    const storage = new MemoryStorage()
    const session = await VaultSession.create(storage, PASSWORD, 'tester')
    const plaintext = makeFile(size)
    const entry = await session.addFile({
      name: 'range.bin',
      mime: 'application/octet-stream',
      data: plaintext,
      chunkSize: CHUNK,
    })
    return { session, entry, plaintext }
  }

  it('reads a range inside one chunk', async () => {
    const { session, entry, plaintext } = await vaultWith(4096)
    const slice = await session.readRange(entry.id, 100, 50)
    expect(slice).toEqual(plaintext.slice(100, 150))
  })

  it('reads a range that spans a chunk boundary', async () => {
    const { session, entry, plaintext } = await vaultWith(4096)
    const slice = await session.readRange(entry.id, CHUNK - 10, 20)
    expect(slice).toEqual(plaintext.slice(CHUNK - 10, CHUNK + 10))
  })

  it('reads a range that spans several chunks', async () => {
    const { session, entry, plaintext } = await vaultWith(4096)
    const slice = await session.readRange(entry.id, CHUNK - 5, CHUNK * 2 + 10)
    expect(slice).toEqual(plaintext.slice(CHUNK - 5, CHUNK * 3 + 5))
  })

  it('reads the exact chunk boundaries', async () => {
    const { session, entry, plaintext } = await vaultWith(4096)
    for (const offset of [0, CHUNK, CHUNK * 2, CHUNK * 3]) {
      expect(await session.readRange(entry.id, offset, CHUNK), `offset ${offset}`).toEqual(
        plaintext.slice(offset, offset + CHUNK),
      )
    }
  })

  it('clamps a range that runs past the end of the file', async () => {
    const { session, entry, plaintext } = await vaultWith(4096)
    const slice = await session.readRange(entry.id, 4000, 1000)
    expect(slice).toEqual(plaintext.slice(4000))
  })

  it('returns nothing for a range that starts past the end', async () => {
    const { session, entry } = await vaultWith(4096)
    expect(await session.readRange(entry.id, 4096, 10)).toEqual(new Uint8Array(0))
    expect(await session.readRange(entry.id, 99999, 10)).toEqual(new Uint8Array(0))
  })

  it('returns nothing for a zero length range', async () => {
    const { session, entry } = await vaultWith(4096)
    expect(await session.readRange(entry.id, 0, 0)).toEqual(new Uint8Array(0))
  })

  it('rejects a negative or fractional offset', async () => {
    const { session, entry } = await vaultWith(4096)
    await expect(session.readRange(entry.id, -1, 10)).rejects.toThrow(/offset/)
    await expect(session.readRange(entry.id, 1.5, 10)).rejects.toThrow(/offset/)
    await expect(session.readRange(entry.id, 0, -10)).rejects.toThrow(/length/)
  })

  it('matches the whole file when read in one go', async () => {
    const { session, entry, plaintext } = await vaultWith(4096)
    expect(await session.readFile(entry.id)).toEqual(plaintext)
    expect(await session.readRange(entry.id, 0, plaintext.length)).toEqual(plaintext)
  })

  it('handles an empty file', async () => {
    const { session, entry } = await vaultWith(0)
    expect(await session.readFile(entry.id)).toEqual(new Uint8Array(0))
    expect(await session.readRange(entry.id, 0, 10)).toEqual(new Uint8Array(0))
  })

  it('reads a file whose size is not a whole number of chunks', async () => {
    const { session, entry, plaintext } = await vaultWith(CHUNK * 2 + 37)
    const slice = await session.readRange(entry.id, CHUNK * 2, 100)
    expect(slice).toEqual(plaintext.slice(CHUNK * 2))
  })
})

describe('sharing a folder without every file in it', () => {
  const file = (name: string, folderId: string | null) => ({
    name,
    mime: 'text/plain',
    data: new TextEncoder().encode(name),
    folderId,
  })

  it('still shows the folder, with only the files that were picked', async () => {
    const storage = new MemoryStorage()
    const session = await VaultSession.create(storage, PASSWORD, 'tester')
    const folder = await session.createFolder('folder2')
    const one = await session.addFile(file('a.txt', folder.id))
    await session.addFile(file('b.txt', folder.id))
    await session.addFile(file('c.txt', folder.id))

    // Only one of the three files inside is shared.
    const record = await session.createShare({
      name: 'partial',
      password: 'pw',
      permissions: { read: true, write: false },
      expiresAt: null,
      fileIds: [one.id],
    })
    const manifest = await session.shareManifest(record.id)

    // The manifest is encrypted, so read it the way a guest would.
    const { manifest: opened } = await openShareManifest(
      manifest,
      'pw',
      fromBase64(record.salt),
      record.id,
    )
    expect(opened.folders?.map((entry) => entry.name)).toEqual(['folder2'])
    expect(opened.files.map((entry) => entry.name)).toEqual(['a.txt'])
    expect(opened.files[0].folderId).toBe(folder.id)
  })
})
