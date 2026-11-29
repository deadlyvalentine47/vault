import { describe, expect, it, beforeAll } from 'vitest'
import { VaultSession } from './session'
import { MemoryStorage } from './storage-memory'
import { VAULT_INDEX_FILE, VAULT_META_FILE, blobPath } from './storage'
import { WrongPasswordError } from './vault'

const PASSWORD = 'correct horse battery staple'
const SECRET = 'SUPER_SECRET_CONTENT_MARKER'

describe('vault session', () => {
  let storage: MemoryStorage
  let session: VaultSession

  beforeAll(async () => {
    storage = new MemoryStorage()
    session = await VaultSession.create(storage, PASSWORD)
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
    const localSession = await VaultSession.create(local, 'old password')
    const data = new TextEncoder().encode(SECRET)
    const entry = await localSession.addFile({ name: 'kept.txt', mime: 'text/plain', data })

    await localSession.changePassword('new password')

    await expect(VaultSession.unlock(local, 'old password')).rejects.toThrow(WrongPasswordError)
    const reopened = await VaultSession.unlock(local, 'new password')
    expect(new TextDecoder().decode(await reopened.readFile(entry.id))).toBe(SECRET)
  })

  it('wipes the key when locked', async () => {
    const local = new MemoryStorage()
    const localSession = await VaultSession.create(local, PASSWORD)
    const data = new TextEncoder().encode(SECRET)
    await localSession.addFile({ name: 'x.txt', mime: 'text/plain', data })
    localSession.lock()
    expect(localSession.entries()).toEqual([])
  })
})

describe('editing keeps every version', () => {
  it('stores an edit as a new entry and hides the one it replaced', async () => {
    const storage = new MemoryStorage()
    const session = await VaultSession.create(storage, PASSWORD)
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
    const session = await VaultSession.create(storage, PASSWORD)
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
    const session = await VaultSession.create(storage, PASSWORD)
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
    const session = await VaultSession.create(storage, PASSWORD)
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
    const session = await VaultSession.create(storage, PASSWORD)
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
    const session = await VaultSession.create(storage, PASSWORD)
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
