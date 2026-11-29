import { describe, expect, it } from 'vitest'
import { fromBase64, fromUtf8 } from './bytes'
import { VaultSession, readSharedFile } from './session'
import {
  isExpired,
  newSharePassword,
  openShareManifest,
  tokenHash,
  unwrapFileKey,
  unwrapShareKeyForOwner,
  type ShareRecord,
} from './share-link'
import { MemoryStorage } from './storage-memory'
import { VAULT_META_FILE } from './storage'
import { parseMeta, unlockVault } from './vault'

const PASSWORD = 'correct horse battery staple'
const SHARE_PASSWORD = 'share-password-for-tests'
// A cheap KDF so the suite stays fast; the production work factor runs the
// same code path.
const TEST_KDF = { N: 1 << 12, r: 8, p: 1 }

async function vault() {
  const storage = new MemoryStorage()
  const session = await VaultSession.create(storage, PASSWORD, 'tester')
  return { storage, session }
}

const bytes = (text: string) => new TextEncoder().encode(text)
const text = (data: Uint8Array) => new TextDecoder().decode(data)
const file = (name: string, content: string) => ({ name, mime: 'text/plain', data: bytes(content) })

async function seed(session: VaultSession) {
  const photos = await session.createFolder('Photos')
  const travel = await session.createFolder('Travel', photos.id)
  await session.addFile({ ...file('beach.txt', 'beach'), folderId: travel.id })
  await session.addFile({ ...file('cat.txt', 'cat'), folderId: photos.id })
  const notes = await session.addFile(file('notes.txt', 'notes'))
  const secret = await session.addFile(file('secret.txt', 'secret'))
  return { photos, travel, notes, secret }
}

async function openShared(storage: MemoryStorage, record: ShareRecord) {
  const manifestBytes = await storage.read(`shares/${record.id}.manifest`)
  return openShareManifest(manifestBytes, SHARE_PASSWORD, fromBase64(record.salt), record.id, TEST_KDF)
}

function create(session: VaultSession, overrides: Record<string, unknown>) {
  return session.createShare({
    name: 'share',
    password: SHARE_PASSWORD,
    permissions: { read: true, write: false },
    expiresAt: null,
    params: TEST_KDF,
    ...overrides,
  })
}

describe('shares', () => {
  it('shares a file and the guest can read it back', async () => {
    const { storage, session } = await vault()
    const { notes } = await seed(session)
    const record = await create(session, { fileIds: [notes.id] })

    const { manifest, shareKey } = await openShared(storage, record)
    expect(manifest.files.map((entry) => entry.name)).toEqual(['notes.txt'])
    expect(text(await readSharedFile(storage, manifest, shareKey, notes.id, 0, 100))).toBe('notes')
  })

  it('gives the guest nothing but the shared files', async () => {
    const { storage, session } = await vault()
    const { notes, secret } = await seed(session)
    const record = await create(session, { fileIds: [notes.id] })

    const { manifest, shareKey } = await openShared(storage, record)
    expect(manifest.files.some((entry) => entry.id === secret.id)).toBe(false)

    // Even knowing the id, a file outside the manifest cannot be reached.
    await expect(readSharedFile(storage, manifest, shareKey, secret.id, 0, 10)).rejects.toThrow(
      /not part of this share/,
    )
  })

  it('includes a folder and its subfolders when a folder is in scope', async () => {
    const { storage, session } = await vault()
    const { photos, notes } = await seed(session)
    const record = await create(session, { folderIds: [photos.id] })

    const { manifest } = await openShared(storage, record)
    expect(manifest.files.map((entry) => entry.name).sort()).toEqual(['beach.txt', 'cat.txt'])
    expect(manifest.files.some((entry) => entry.id === notes.id)).toBe(false)
  })

  it('refuses the wrong share password', async () => {
    const { storage, session } = await vault()
    const { notes } = await seed(session)
    const record = await create(session, { fileIds: [notes.id] })

    const manifestBytes = await storage.read(`shares/${record.id}.manifest`)
    await expect(
      openShareManifest(manifestBytes, 'wrong password', fromBase64(record.salt), record.id, TEST_KDF),
    ).rejects.toThrow()
  })

  it('detects a tampered manifest', async () => {
    const { storage, session } = await vault()
    const { notes } = await seed(session)
    const record = await create(session, { fileIds: [notes.id] })

    const manifestBytes = await storage.read(`shares/${record.id}.manifest`)
    manifestBytes[manifestBytes.length - 1] ^= 0xff
    await expect(
      openShareManifest(manifestBytes, SHARE_PASSWORD, fromBase64(record.salt), record.id, TEST_KDF),
    ).rejects.toThrow()
  })

  it('stores the record and the manifest under shares/', async () => {
    const { storage, session } = await vault()
    const { notes } = await seed(session)
    const record = await create(session, { fileIds: [notes.id] })
    expect(await storage.list('shares')).toEqual(
      expect.arrayContaining([`${record.id}.meta`, `${record.id}.manifest`]),
    )
  })

  it('lists, regenerates and deletes', async () => {
    const { session } = await vault()
    const { notes } = await seed(session)
    const record = await create(session, { fileIds: [notes.id] })

    expect((await session.listShares()).map((entry) => entry.id)).toEqual([record.id])

    const regenerated = await session.regenerateShare(record.id, 'a brand new password')
    expect(regenerated.id).not.toBe(record.id)
    expect(regenerated.token).not.toBe(record.token)
    expect(regenerated.scope).toEqual(record.scope)
    expect(await session.getShare(record.id)).toBeNull()

    await session.deleteShare(regenerated.id)
    expect(await session.listShares()).toEqual([])
  })

  it('knows when a share has expired', async () => {
    const { session } = await vault()
    const { notes } = await seed(session)
    const record = await create(session, { fileIds: [notes.id], expiresAt: Date.now() - 1000 })
    expect(isExpired(record)).toBe(true)
    expect(isExpired({ ...record, expiresAt: null })).toBe(false)
    expect(isExpired({ ...record, expiresAt: Date.now() + 60_000 })).toBe(false)
  })

  it('refuses to build a share with nothing in it', async () => {
    const { session } = await vault()
    await seed(session)
    await expect(create(session, {})).rejects.toThrow(/at least one file/)
  })

  it('generates a different random share password each time', () => {
    const first = newSharePassword()
    expect(first).not.toBe(newSharePassword())
    expect(first.length).toBeGreaterThanOrEqual(24)
  })
})

describe('shared key unwrapping', () => {
  it('requires the share key and binds the wrapped key to its file id', async () => {
    const { storage, session } = await vault()
    const { notes } = await seed(session)
    const record = await create(session, { fileIds: [notes.id] })

    const { manifest, shareKey } = await openShared(storage, record)
    const entry = manifest.files[0]

    await expect(unwrapFileKey(shareKey, record.id, entry.id, entry.key)).resolves.toBeInstanceOf(
      Uint8Array,
    )
    await expect(unwrapFileKey(new Uint8Array(32), record.id, entry.id, entry.key)).rejects.toThrow()
    // A wrapped key cannot be moved onto another file id.
    await expect(unwrapFileKey(shareKey, record.id, 'some-other-id', entry.key)).rejects.toThrow()
  })
})

describe('safety', () => {
  it('refuses to create a vault over an existing one', async () => {
    const { storage } = await vault()
    await expect(VaultSession.create(storage, PASSWORD, 'someone else')).rejects.toThrow(
      /already lives/,
    )
  })

  it('keeps the share password so the owner can copy it again', async () => {
    const { session } = await vault()
    const { notes } = await seed(session)
    const record = await create(session, { fileIds: [notes.id] })
    expect(record.password).toBe(SHARE_PASSWORD)

    // And it survives a reload of the record.
    const reloaded = await session.getShare(record.id)
    expect(reloaded?.password).toBe(SHARE_PASSWORD)
  })
})

describe('what the server is allowed to know', () => {
  it('holds a token hash and the file ids, never names or keys', async () => {
    const { storage, session } = await vault()
    const { notes, secret } = await seed(session)
    const record = await create(session, { fileIds: [notes.id] })

    const raw = fromUtf8(await storage.read(`shares/${record.id}.access`))
    const access = JSON.parse(raw)
    expect(access.tokenHash).toBe(tokenHash(record.token))
    expect(access.tokenHash).not.toBe(record.token)
    expect(access.files).toEqual([notes.id])
    expect(access.permissions).toEqual({ read: true, write: false })
    expect(raw).not.toContain('notes.txt')
    expect(raw).not.toContain(secret.id)
  })

  it('lets the owner recover the share key without the share password', async () => {
    const { storage, session } = await vault()
    const { notes } = await seed(session)
    const record = await create(session, { fileIds: [notes.id] })

    const meta = parseMeta(fromUtf8(await storage.read(VAULT_META_FILE)))
    const vaultKey = await unlockVault(PASSWORD, meta)
    const ownerKey = await unwrapShareKeyForOwner(record.keyEnvelope, vaultKey, record.id)
    const { shareKey } = await openShared(storage, record)
    expect(ownerKey).toEqual(shareKey)
  })

  it('removes the descriptor when the share is deleted', async () => {
    const { storage, session } = await vault()
    const { notes } = await seed(session)
    const record = await create(session, { fileIds: [notes.id] })
    await session.deleteShare(record.id)
    expect(await storage.list('shares')).toEqual([])
  })
})

describe('range reads through a share', () => {
  it('reads a mid-file range across chunk boundaries', async () => {
    const { storage, session } = await vault()
    const entry = await session.addFile({
      name: 'r.bin',
      mime: 'application/octet-stream',
      data: new Uint8Array(5000).map((_, index) => index & 0xff),
      chunkSize: 1024,
    })
    const record = await create(session, { fileIds: [entry.id] })
    const { manifest, shareKey } = await openShared(storage, record)

    const owner = await session.readFile(entry.id)
    expect(await readSharedFile(storage, manifest, shareKey, entry.id, 0, 5000)).toEqual(owner)
    expect(await readSharedFile(storage, manifest, shareKey, entry.id, 1000, 2500)).toEqual(
      owner.slice(1000, 3500),
    )
  })

  it('cannot decrypt with a wrong share key', async () => {
    const { storage, session } = await vault()
    const entry = await session.addFile({
      name: 'r.bin',
      mime: 'application/octet-stream',
      data: new Uint8Array(100),
    })
    const record = await create(session, { fileIds: [entry.id] })
    const { manifest } = await openShared(storage, record)

    await expect(
      readSharedFile(storage, manifest, new Uint8Array(32), entry.id, 0, 10),
    ).rejects.toThrow()
  })
})
