import { concatBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { equalBytes, fromBase64, fromUtf8, toBase64 } from './bytes'
import { aead, deriveKek, KEY_BYTES, NONCE_BYTES, SCRYPT_PARAMS, type ScryptParams } from './crypto'

export const VAULT_FORMAT_VERSION = 1
export const SALT_BYTES = 16

const VERIFIER_VALUE = utf8ToBytes('vault-verifier-v1')
const VERIFIER_AAD = utf8ToBytes('vault-verifier-aad-v1')
const VAULT_KEY_AAD = utf8ToBytes('vault-key-aad-v1')
const INDEX_AAD = utf8ToBytes('vault-index-aad-v1')

export class WrongPasswordError extends Error {
  constructor() {
    super('wrong master password, or the vault file is damaged')
    this.name = 'WrongPasswordError'
  }
}

export interface VaultMeta {
  formatVersion: number
  // Absent only in a vault written before accounts existed.
  account?: { name: string }
  kdf: { algo: 'scrypt'; N: number; r: number; p: number; salt: string }
  verifier: string
  vaultKey: string
}

export interface VaultEntry {
  id: string
  name: string
  size: number
  mtime: number
  mime: string
  chunkSize: number
  chunkCount: number
  // Which folder holds this file. null means the top level.
  folderId?: string | null
  // Set when this entry is an edit of another one. The original is never
  // modified or deleted, so an edit is always reversible.
  replaces?: string
}

export interface VaultFolder {
  id: string
  name: string
  parentId: string | null
}

export interface VaultIndex {
  version: number
  entries: VaultEntry[]
  folders: VaultFolder[]
}

export async function createVault(
  password: string,
  accountName: string,
  params: ScryptParams = SCRYPT_PARAMS,
): Promise<{ meta: VaultMeta; vaultKey: Uint8Array }> {
  const vaultKey = randomBytes(KEY_BYTES)
  return { meta: await wrapVaultKey(vaultKey, password, accountName, params), vaultKey }
}

// Produces the public metadata for a vault key under a given password. The
// key itself is never written down: only this wrapped copy is. The account
// name is part of the derivation, so the pair is the credential.
export async function wrapVaultKey(
  vaultKey: Uint8Array,
  password: string,
  accountName: string,
  params: ScryptParams = SCRYPT_PARAMS,
): Promise<VaultMeta> {
  const salt = randomBytes(SALT_BYTES)
  const kek = await deriveKek(password, salt, params, accountName)

  const verifierNonce = randomBytes(NONCE_BYTES)
  const verifier = await aead.encrypt(kek, verifierNonce, VERIFIER_VALUE, VERIFIER_AAD)

  const keyNonce = randomBytes(NONCE_BYTES)
  const wrappedKey = await aead.encrypt(kek, keyNonce, vaultKey, VAULT_KEY_AAD)

  return {
    formatVersion: VAULT_FORMAT_VERSION,
    account: { name: accountName },
    kdf: { algo: 'scrypt', ...params, salt: toBase64(salt) },
    verifier: toBase64(concatBytes(verifierNonce, verifier)),
    vaultKey: toBase64(concatBytes(keyNonce, wrappedKey)),
  }
}

export async function unlockVault(password: string, meta: VaultMeta): Promise<Uint8Array> {
  const salt = fromBase64(meta.kdf.salt)
  // No account block means a vault from before accounts existed.
  const kek = await deriveKek(password, salt, meta.kdf as ScryptParams, meta.account?.name)

  const verifier = fromBase64(meta.verifier)
  let plain: Uint8Array
  try {
    plain = await aead.decrypt(kek, verifier.slice(0, NONCE_BYTES), verifier.slice(NONCE_BYTES), VERIFIER_AAD)
  } catch {
    throw new WrongPasswordError()
  }
  if (!equalBytes(plain, VERIFIER_VALUE)) throw new WrongPasswordError()

  const wrapped = fromBase64(meta.vaultKey)
  return aead.decrypt(kek, wrapped.slice(0, NONCE_BYTES), wrapped.slice(NONCE_BYTES), VAULT_KEY_AAD)
}

// Changing the master password re-wraps the vault key. No file is
// re-encrypted, so it is instant no matter how large the vault is.
export async function changePassword(
  meta: VaultMeta,
  oldPassword: string,
  newPassword: string,
  params: ScryptParams = SCRYPT_PARAMS,
): Promise<VaultMeta> {
  const vaultKey = await unlockVault(oldPassword, meta)
  return wrapVaultKey(vaultKey, newPassword, meta.account?.name ?? '', params)
}

export async function encryptIndex(index: VaultIndex, vaultKey: Uint8Array): Promise<Uint8Array> {
  const nonce = randomBytes(NONCE_BYTES)
  const json = utf8ToBytes(JSON.stringify(index))
  const blob = await aead.encrypt(vaultKey, nonce, json, INDEX_AAD)
  return concatBytes(nonce, blob)
}

export async function decryptIndex(blob: Uint8Array, vaultKey: Uint8Array): Promise<VaultIndex> {
  const plain = await aead.decrypt(
    vaultKey,
    blob.slice(0, NONCE_BYTES),
    blob.slice(NONCE_BYTES),
    INDEX_AAD,
  )
  const parsed = JSON.parse(fromUtf8(plain)) as VaultIndex
  if (typeof parsed?.version !== 'number' || !Array.isArray(parsed.entries)) {
    throw new Error('vault index is malformed')
  }
  // Vaults written before folders existed have no folders array and no
  // folderId on their entries; both normalise to the top level.
  return {
    version: parsed.version,
    entries: parsed.entries.map((entry) => ({ ...entry, folderId: entry.folderId ?? null })),
    folders: Array.isArray(parsed.folders) ? parsed.folders : [],
  }
}

export function serializeMeta(meta: VaultMeta): string {
  return `${JSON.stringify(meta, null, 2)}\n`
}

export function parseMeta(text: string): VaultMeta {
  const parsed = JSON.parse(text) as VaultMeta
  if (parsed?.formatVersion !== VAULT_FORMAT_VERSION) {
    throw new Error(`unsupported vault format version ${parsed?.formatVersion}`)
  }
  if (parsed.kdf?.algo !== 'scrypt') throw new Error('unsupported key derivation function')
  if (typeof parsed.kdf?.salt !== 'string' || typeof parsed.verifier !== 'string') {
    throw new Error('vault metadata is malformed')
  }
  return parsed
}
