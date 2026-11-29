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
