import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { scryptAsync } from '@noble/hashes/scrypt.js'
import { bytesToHex, concatBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { fromBase64, fromUtf8, toBase64 } from './bytes'
import { aead, KEY_BYTES, NONCE_BYTES, SCRYPT_PARAMS, type ScryptParams } from './crypto'

// A share is a scoped, revocable grant. The server that carries it never
// holds the vault key: each shared file's key is re-wrapped under a key
// derived from the share's own password, so the guest can open exactly the
// files in the manifest and nothing else.

export const SHARE_FORMAT_VERSION = 1

/** Shares live in the vault, so they travel with it and survive a backup. */
export const SHARE_DIR = 'shares'
export function shareRecordPath(id: string): string {
  return `${SHARE_DIR}/${id}.meta`
}
export function shareManifestPath(id: string): string {
  return `${SHARE_DIR}/${id}.manifest`
}
export function shareAccessPath(id: string): string {
  return `${SHARE_DIR}/${id}.access`
}

/** Read covers viewing and downloading: if a client can display the bytes it has them. */
export interface SharePermissions {
  read: boolean
  write: boolean
}

export interface SharedFile {
  id: string
  name: string
  mime: string
  size: number
  /** Folder inside the share; null means the share's root. */
  folderId?: string | null
  /** base64 of the file key wrapped under the share key. */
  key: string
}

/** A folder inside a share. Its parent is null when the parent is not shared. */
export interface SharedFolder {
  id: string
  name: string
  parentId: string | null
}

export interface ShareManifest {
  version: number
  shareId: string
  name: string
  permissions: SharePermissions
  /** Absent on manifests written before folders travelled with a share. */
  folders?: SharedFolder[]
  files: SharedFile[]
}

// Owner-side metadata. Encrypted with the vault key and kept in the vault, so
// it travels with it and survives a backup.
export interface ShareRecord {
  version: number
  id: string
  name: string
  permissions: SharePermissions
  createdAt: number
  expiresAt: number | null
  scope: { folders: string[]; files: string[] }
  salt: string
  token: string
  /** Kept so the owner can copy it again; encrypted with the vault key, so it
   *  is no more exposed than the files themselves. */
  password: string
  /** The share key, wrapped under the vault key, so the owner can review a
   *  share's requests without retyping its password. */
  keyEnvelope: string
}

// What the carrying server is allowed to know. No names, no keys: a token
// hash, an expiry, the permissions and the list of file ids in scope. Without
// the file list a guest could ask for any blob by id, so the list has to be
// readable by the server even though the manifest is not.
export interface ShareAccess {
  version: number
  id: string
  tokenHash: string
  expiresAt: number | null
  permissions: SharePermissions
  /**
   * KDF salt for the share password. Not a secret: a guest needs it before it
   * can derive anything, so the server hands it over with the rest of the
   * descriptor. Without it the server cannot answer /info at all.
   */
  salt: string
  files: string[]
}

const KEY_AAD = utf8ToBytes('vault-share-key-v1')
const MANIFEST_AAD = utf8ToBytes('vault-share-manifest-v1')
const META_AAD = utf8ToBytes('vault-share-meta-v1')

export async function deriveShareKey(
  password: string,
  salt: Uint8Array,
  shareId: string,
  params: ScryptParams = SCRYPT_PARAMS,
): Promise<Uint8Array> {
  const base = await scryptAsync(utf8ToBytes(password), salt, {
    N: params.N,
    r: params.r,
    p: params.p,
    dkLen: KEY_BYTES,
  })
  return hkdf(
    sha256,
    base,
    salt,
    concatBytes(utf8ToBytes('vault-share-v1'), new Uint8Array([0]), utf8ToBytes(shareId)),
    KEY_BYTES,
  )
}

export async function wrapFileKey(
  shareKey: Uint8Array,
  shareId: string,
  fileId: string,
  fileKey: Uint8Array,
): Promise<string> {
  const nonce = randomBytes(NONCE_BYTES)
  const aad = concatBytes(KEY_AAD, utf8ToBytes(shareId), new Uint8Array([0]), utf8ToBytes(fileId))
  const wrapped = await aead.encrypt(shareKey, nonce, fileKey, aad)
  return toBase64(concatBytes(nonce, wrapped))
}

export async function unwrapFileKey(
  shareKey: Uint8Array,
  shareId: string,
  fileId: string,
  wrapped: string,
): Promise<Uint8Array> {
  const blob = fromBase64(wrapped)
  const aad = concatBytes(KEY_AAD, utf8ToBytes(shareId), new Uint8Array([0]), utf8ToBytes(fileId))
  return aead.decrypt(shareKey, blob.slice(0, NONCE_BYTES), blob.slice(NONCE_BYTES), aad)
}

export async function sealManifest(
  manifest: ShareManifest,
  shareKey: Uint8Array,
): Promise<Uint8Array> {
  const nonce = randomBytes(NONCE_BYTES)
  const aad = concatBytes(MANIFEST_AAD, utf8ToBytes(manifest.shareId))
  const body = await aead.encrypt(shareKey, nonce, utf8ToBytes(JSON.stringify(manifest)), aad)
  return concatBytes(nonce, body)
}

export async function openManifest(
  bytes: Uint8Array,
  shareKey: Uint8Array,
  shareId: string,
): Promise<ShareManifest> {
  const aad = concatBytes(MANIFEST_AAD, utf8ToBytes(shareId))
  const plain = await aead.decrypt(
    shareKey,
    bytes.slice(0, NONCE_BYTES),
    bytes.slice(NONCE_BYTES),
    aad,
  )
  const manifest = JSON.parse(fromUtf8(plain)) as ShareManifest
  if (typeof manifest?.version !== 'number' || !Array.isArray(manifest.files)) {
    throw new Error('the share manifest is malformed')
  }
  return manifest
}

export async function sealRecord(
  record: ShareRecord,
  vaultKey: Uint8Array,
): Promise<Uint8Array> {
  const nonce = randomBytes(NONCE_BYTES)
  const aad = concatBytes(META_AAD, utf8ToBytes(record.id))
  const body = await aead.encrypt(vaultKey, nonce, utf8ToBytes(JSON.stringify(record)), aad)
  return concatBytes(nonce, body)
}

export async function openRecord(
  bytes: Uint8Array,
  vaultKey: Uint8Array,
  shareId: string,
): Promise<ShareRecord> {
  const aad = concatBytes(META_AAD, utf8ToBytes(shareId))
  const plain = await aead.decrypt(
    vaultKey,
    bytes.slice(0, NONCE_BYTES),
    bytes.slice(NONCE_BYTES),
    aad,
  )
  const record = JSON.parse(fromUtf8(plain)) as ShareRecord
  if (typeof record?.version !== 'number' || !record.id) {
    throw new Error('the share record is malformed')
  }
  return record
}

export function isExpired(record: ShareRecord, now = Date.now()): boolean {
  return record.expiresAt !== null && now >= record.expiresAt
}

/** The guest side: turn the encrypted manifest into a file list. */
export async function openShareManifest(
  bytes: Uint8Array,
  password: string,
  salt: Uint8Array,
  shareId: string,
  params?: ScryptParams,
): Promise<{ manifest: ShareManifest; shareKey: Uint8Array }> {
  const shareKey = await deriveShareKey(password, salt, shareId, params)
  const manifest = await openManifest(bytes, shareKey, shareId)
  return { manifest, shareKey }
}

/** The server compares this, so the vault folder never holds a usable token. */
export function tokenHash(token: string): string {
  return bytesToHex(sha256(utf8ToBytes(token)))
}

/** The owner keeps the share key, wrapped under the vault key. */
export async function wrapShareKeyForOwner(
  shareKey: Uint8Array,
  vaultKey: Uint8Array,
  shareId: string,
): Promise<string> {
  const nonce = randomBytes(NONCE_BYTES)
  const aad = concatBytes(utf8ToBytes('vault-share-owner-key-v1'), new Uint8Array([0]), utf8ToBytes(shareId))
  return toBase64(concatBytes(nonce, await aead.encrypt(vaultKey, nonce, shareKey, aad)))
}

export async function unwrapShareKeyForOwner(
  envelope: string,
  vaultKey: Uint8Array,
  shareId: string,
): Promise<Uint8Array> {
  const blob = fromBase64(envelope)
  const aad = concatBytes(utf8ToBytes('vault-share-owner-key-v1'), new Uint8Array([0]), utf8ToBytes(shareId))
  return aead.decrypt(vaultKey, blob.slice(0, NONCE_BYTES), blob.slice(NONCE_BYTES), aad)
}

/** A link token: unguessable, and separate from the password being typed. */
export function newShareToken(): string {
  const bytes = randomBytes(24)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function newShareId(): string {
  const bytes = randomBytes(8)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** A long random passphrase for a share, since it will be pasted around. */
export function newSharePassword(): string {
  const alphabet = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = randomBytes(28)
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('')
}

export function newShareSalt(): Uint8Array {
  return randomBytes(16)
}
