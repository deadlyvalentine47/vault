import { randomBytes } from '@noble/hashes/utils.js'
import { describe, expect, it } from 'vitest'
import { aeadBackends, DecryptionError, deriveChunkKey, type ScryptParams } from './crypto'
import { chunkCountFor, decryptBuffer, encryptBuffer, parseHeader } from './format'
import {
  changePassword,
  createVault,
  decryptIndex,
  encryptIndex,
  unlockVault,
  WrongPasswordError,
  type VaultIndex,
} from './vault'

// A deliberately cheap KDF: the real one (N = 2^17) is exercised by the
// same code path, only slower, and these tests run it dozens of times.
const TEST_PARAMS: ScryptParams = { N: 1 << 12, r: 8, p: 1 }

function bytes(length: number, seed = 0): Uint8Array {
  const out = new Uint8Array(length)
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed) & 0xff
  return out
}

describe('master password and vault key', () => {
  it('unlocks to the same vault key it was created with', async () => {
    const { meta, vaultKey } = await createVault('correct horse battery staple', 'alice', TEST_PARAMS)
    const unlocked = await unlockVault('correct horse battery staple', meta)
    expect(unlocked).toEqual(vaultKey)
  })

  it('rejects a wrong password', async () => {
    const { meta } = await createVault('correct horse battery staple', 'alice', TEST_PARAMS)
    await expect(unlockVault('correct horse battery stapl', meta)).rejects.toThrow(WrongPasswordError)
    await expect(unlockVault('', meta)).rejects.toThrow(WrongPasswordError)
  })

  it('records the salt and the work factors in the metadata', async () => {
    const { meta } = await createVault('pw', 'alice', TEST_PARAMS)
    expect(meta.kdf.algo).toBe('scrypt')
    expect(meta.kdf.N).toBe(TEST_PARAMS.N)
    expect(meta.kdf.r).toBe(TEST_PARAMS.r)
    expect(meta.kdf.p).toBe(TEST_PARAMS.p)
    expect(meta.kdf.salt.length).toBeGreaterThan(0)
    expect(meta.account).toEqual({ name: 'alice' })
  })

  it('binds the account name into the key, so the pair is the credential', async () => {
    const { meta } = await createVault('same password', 'alice', TEST_PARAMS)

    // The right password under the right name opens it.
    await expect(unlockVault('same password', meta)).resolves.toBeInstanceOf(Uint8Array)

    // The right password under a different name does not.
    const renamed = { ...meta, account: { name: 'bob' } }
    await expect(unlockVault('same password', renamed)).rejects.toThrow(WrongPasswordError)

    // And the name alone is not enough either.
    await expect(unlockVault('wrong password', meta)).rejects.toThrow(WrongPasswordError)
  })

  it('gives two accounts with the same password different keys', async () => {
    const alice = await createVault('same password', 'alice', TEST_PARAMS)
    const bob = await createVault('same password', 'bob', TEST_PARAMS)
    expect(alice.meta.kdf.salt).not.toBe(bob.meta.kdf.salt)
    expect(alice.meta.vaultKey).not.toBe(bob.meta.vaultKey)
    await expect(unlockVault('same password', alice.meta)).resolves.toEqual(alice.vaultKey)
    await expect(unlockVault('same password', bob.meta)).resolves.toEqual(bob.vaultKey)
  })

  it('uses a different salt for every vault', async () => {
    const first = await createVault('pw', 'alice', TEST_PARAMS)
    const second = await createVault('pw', 'alice', TEST_PARAMS)
    expect(first.meta.kdf.salt).not.toBe(second.meta.kdf.salt)
    expect(first.meta.vaultKey).not.toBe(second.meta.vaultKey)
  })

  it('changes the password without touching the vault key', async () => {
    const { meta, vaultKey } = await createVault('old password', 'alice', TEST_PARAMS)
    const updated = await changePassword(meta, 'old password', 'new password', TEST_PARAMS)

    await expect(unlockVault('old password', updated)).rejects.toThrow(WrongPasswordError)
    const unlocked = await unlockVault('new password', updated)
    expect(unlocked).toEqual(vaultKey)
  })
})

describe('blob format', () => {
  it('round-trips content of every size that matters', async () => {
    const { vaultKey } = await createVault('pw', 'alice', TEST_PARAMS)
    const chunkSize = 1024
    const sizes = [0, 1, 1023, 1024, 1025, 4096, 4097]

    for (const size of sizes) {
      const plaintext = bytes(size, size)
      const { header, chunks } = await encryptBuffer(plaintext, vaultKey, chunkSize)
      const restored = await decryptBuffer(header, chunks, vaultKey)
      expect(restored, `size ${size}`).toEqual(plaintext)
    }
  })

  it('counts chunks correctly', () => {
    expect(chunkCountFor(0, 1024)).toBe(0)
    expect(chunkCountFor(1, 1024)).toBe(1)
    expect(chunkCountFor(1024, 1024)).toBe(1)
    expect(chunkCountFor(1025, 1024)).toBe(2)
  })

  it('derives a different key and nonce for every chunk', () => {
    const fileKey = randomBytes(32)
    const nonceBase = randomBytes(8)
    const keyA = deriveChunkKey(fileKey, nonceBase, 0)
    const keyB = deriveChunkKey(fileKey, nonceBase, 1)
    expect(keyA).not.toEqual(keyB)
  })

  it('rejects a tampered ciphertext', async () => {
    const { vaultKey } = await createVault('pw', 'alice', TEST_PARAMS)
    const { header, chunks } = await encryptBuffer(bytes(2048), vaultKey, 1024)
    chunks[0][0] ^= 0xff
    await expect(decryptBuffer(header, chunks, vaultKey)).rejects.toThrow(DecryptionError)
  })

  it('rejects a tampered header', async () => {
    const { vaultKey } = await createVault('pw', 'alice', TEST_PARAMS)
    const { header, chunks } = await encryptBuffer(bytes(2048), vaultKey, 1024)
    header[30] ^= 0xff
    await expect(decryptBuffer(header, chunks, vaultKey)).rejects.toThrow(DecryptionError)
  })

  it('rejects a chunk swapped in from another file', async () => {
    const { vaultKey } = await createVault('pw', 'alice', TEST_PARAMS)
    const first = await encryptBuffer(bytes(2048, 1), vaultKey, 1024)
    const second = await encryptBuffer(bytes(2048, 2), vaultKey, 1024)
    first.chunks[0] = second.chunks[0]
    await expect(decryptBuffer(first.header, first.chunks, vaultKey)).rejects.toThrow(DecryptionError)
  })

  it('rejects a blob opened with the wrong vault key', async () => {
    const first = await createVault('pw', 'alice', TEST_PARAMS)
    const second = await createVault('pw', 'alice', TEST_PARAMS)
    const { header, chunks } = await encryptBuffer(bytes(512), first.vaultKey, 1024)
    await expect(decryptBuffer(header, chunks, second.vaultKey)).rejects.toThrow(DecryptionError)
  })

  it('parses the header it wrote', async () => {
    const { vaultKey } = await createVault('pw', 'alice', TEST_PARAMS)
    const plaintext = bytes(3000)
    const { header, chunks } = await encryptBuffer(plaintext, vaultKey, 1024)
    const parsed = parseHeader(header)
    expect(parsed.plaintextSize).toBe(3000)
    expect(parsed.chunkSize).toBe(1024)
    expect(parsed.chunkCount).toBe(3)
    expect(parsed.fileId).toHaveLength(16)
    expect(chunks).toHaveLength(3)
  })
})

describe('index', () => {
  it('round-trips the file tree', async () => {
    const { vaultKey } = await createVault('pw', 'alice', TEST_PARAMS)
    const index: VaultIndex = {
      version: 2,
      entries: [
        { id: 'a1', name: 'holiday.jpg', size: 1234, mtime: 1700000000000, mime: 'image/jpeg', chunkSize: 1024, chunkCount: 2, folderId: null },
        { id: 'b2', name: 'notes.txt', size: 12, mtime: 1700000001000, mime: 'text/plain', chunkSize: 1024, chunkCount: 1, folderId: 'f1' },
      ],
      folders: [{ id: 'f1', name: 'Photos', parentId: null }],
    }
    const blob = await encryptIndex(index, vaultKey)
    const restored = await decryptIndex(blob, vaultKey)
    expect(restored).toEqual(index)
  })

  it('rejects a tampered index', async () => {
    const { vaultKey } = await createVault('pw', 'alice', TEST_PARAMS)
    const blob = await encryptIndex({ version: 2, entries: [], folders: [] }, vaultKey)
    blob[20] ^= 0xff
    await expect(decryptIndex(blob, vaultKey)).rejects.toThrow(DecryptionError)
  })
})

describe('cipher backends', () => {
  it('produces identical bytes and decrypts each other', async () => {
    const key = randomBytes(32)
    const nonce = randomBytes(12)
    const plaintext = randomBytes(512)
    const aad = randomBytes(32)

    const fromWebCrypto = await aeadBackends.webcrypto.encrypt(key, nonce, plaintext, aad)
    const fromNoble = await aeadBackends.noble.encrypt(key, nonce, plaintext, aad)

    expect(fromWebCrypto).toEqual(fromNoble)
    expect(await aeadBackends.noble.decrypt(key, nonce, fromWebCrypto, aad)).toEqual(plaintext)
    expect(await aeadBackends.webcrypto.decrypt(key, nonce, fromNoble, aad)).toEqual(plaintext)
  })
})
