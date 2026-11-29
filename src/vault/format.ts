import { bytesToHex, concatBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { readU32BE, readU64BE, u32be, u64be } from './bytes'
import { aead, deriveChunkKey, KEY_BYTES, NONCE_BYTES, randomBytes } from './crypto'

export const MAGIC = utf8ToBytes('VAULT1')
export const FORMAT_VERSION = 1
export const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024
export const FILE_ID_BYTES = 16

// Header layout, all integers big-endian:
//
//   0   6  magic "VAULT1"
//   6   1  format version
//   7   1  flags (reserved, zero)
//   8  16  file id
//  24   4  chunk size
//  28   8  plaintext size
//  36   4  chunk count
//  40   8  nonce base
//  48  12  file key nonce
//  60  32  file key ciphertext
//  92  16  file key tag
// 108  ..  chunk data
export const PREFIX_BYTES = 48
export const HEADER_BYTES = 108

export interface BlobParams {
  fileId: Uint8Array
  chunkSize: number
  plaintextSize: number
  chunkCount: number
  nonceBase: Uint8Array
}

export interface BlobHeader extends BlobParams {
  version: number
  fileKeyNonce: Uint8Array
  fileKeyBlob: Uint8Array
  prefix: Uint8Array
}

export function newFileId(): Uint8Array {
  return randomBytes(FILE_ID_BYTES)
}

export function fileIdToHex(fileId: Uint8Array): string {
  return bytesToHex(fileId)
}

export function encodePrefix(params: BlobParams): Uint8Array {
  return concatBytes(
    MAGIC,
    new Uint8Array([FORMAT_VERSION, 0]),
    params.fileId,
    u32be(params.chunkSize),
    u64be(params.plaintextSize),
    u32be(params.chunkCount),
    params.nonceBase,
  )
}

export async function sealHeader(
  prefix: Uint8Array,
  fileKey: Uint8Array,
  vaultKey: Uint8Array,
): Promise<Uint8Array> {
  const nonce = randomBytes(NONCE_BYTES)
  const blob = await aead.encrypt(vaultKey, nonce, fileKey, prefix)
  return concatBytes(prefix, nonce, blob)
}

export function parseHeader(bytes: Uint8Array): BlobHeader {
  if (bytes.length < HEADER_BYTES) throw new Error('blob header is truncated')
  const prefix = bytes.slice(0, PREFIX_BYTES)
  if (prefix[0] !== MAGIC[0] || prefix[1] !== MAGIC[1] || prefix[2] !== MAGIC[2]) {
    throw new Error('not a vault blob')
  }
  const version = prefix[6]
  if (version !== FORMAT_VERSION) throw new Error(`unsupported blob version ${version}`)
  return {
    version,
    fileId: prefix.slice(8, 24),
    chunkSize: readU32BE(prefix, 24),
    plaintextSize: readU64BE(prefix, 28),
    chunkCount: readU32BE(prefix, 36),
    nonceBase: prefix.slice(40, 48),
    fileKeyNonce: bytes.slice(48, 60),
    fileKeyBlob: bytes.slice(60, HEADER_BYTES),
    prefix,
  }
}

export async function openFileKey(header: BlobHeader, vaultKey: Uint8Array): Promise<Uint8Array> {
  return aead.decrypt(vaultKey, header.fileKeyNonce, header.fileKeyBlob, header.prefix)
}

export function chunkNonce(nonceBase: Uint8Array, index: number): Uint8Array {
  return concatBytes(nonceBase, u32be(index))
}

export function chunkAad(
  fileId: Uint8Array,
  index: number,
  chunkLength: number,
  totalSize: number,
): Uint8Array {
  return concatBytes(fileId, u32be(index), u32be(chunkLength), u64be(totalSize))
}

export interface ChunkParams {
  fileId: Uint8Array
  nonceBase: Uint8Array
  fileKey: Uint8Array
  index: number
  totalSize: number
}

export async function encryptChunk(
  params: ChunkParams,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  const key = deriveChunkKey(params.fileKey, params.nonceBase, params.index)
  const nonce = chunkNonce(params.nonceBase, params.index)
  const aad = chunkAad(params.fileId, params.index, plaintext.length, params.totalSize)
  return aead.encrypt(key, nonce, plaintext, aad)
}

export async function decryptChunk(
  params: ChunkParams,
  ciphertext: Uint8Array,
): Promise<Uint8Array> {
  const key = deriveChunkKey(params.fileKey, params.nonceBase, params.index)
  const nonce = chunkNonce(params.nonceBase, params.index)
  const aad = chunkAad(params.fileId, params.index, ciphertext.length - 16, params.totalSize)
  return aead.decrypt(key, nonce, ciphertext, aad)
}

export function chunkCountFor(size: number, chunkSize: number): number {
  return size === 0 ? 0 : Math.ceil(size / chunkSize)
}

// Where each chunk lives inside the blob, relative to the end of the header.
// The ciphertext length is the plaintext length plus the 16-byte tag; the last
// chunk is shorter than the rest. Nothing about this is stored, it is all
// derived from the size and the chunk size in the header.
export interface ChunkLayout {
  start: number
  length: number
  plainLength: number
}

export function chunkLayout(header: {
  chunkSize: number
  plaintextSize: number
  chunkCount: number
}): ChunkLayout[] {
  const layout: ChunkLayout[] = []
  let offset = 0
  for (let index = 0; index < header.chunkCount; index++) {
    const plainLength = Math.min(header.chunkSize, header.plaintextSize - index * header.chunkSize)
    const length = plainLength + 16
    layout.push({ start: offset, length, plainLength })
    offset += length
  }
  return layout
}

export interface EncryptedFile {
  header: Uint8Array
  chunks: Uint8Array[]
}

export async function encryptBuffer(
  plaintext: Uint8Array,
  vaultKey: Uint8Array,
  chunkSize: number = DEFAULT_CHUNK_SIZE,
): Promise<EncryptedFile> {
  const fileId = newFileId()
  const nonceBase = randomBytes(8)
  const fileKey = randomBytes(KEY_BYTES)
  const chunkCount = chunkCountFor(plaintext.length, chunkSize)
  const prefix = encodePrefix({
    fileId,
    chunkSize,
    plaintextSize: plaintext.length,
    chunkCount,
    nonceBase,
  })
  const header = await sealHeader(prefix, fileKey, vaultKey)

  const chunks: Uint8Array[] = []
  for (let index = 0; index < chunkCount; index++) {
    const start = index * chunkSize
    const slice = plaintext.slice(start, Math.min(start + chunkSize, plaintext.length))
    chunks.push(
      await encryptChunk({ fileId, nonceBase, fileKey, index, totalSize: plaintext.length }, slice),
    )
  }
  return { header, chunks }
}

export async function decryptBuffer(
  headerBytes: Uint8Array,
  chunks: Uint8Array[],
  vaultKey: Uint8Array,
): Promise<Uint8Array> {
  const header = parseHeader(headerBytes)
  const fileKey = await openFileKey(header, vaultKey)
  const out = new Uint8Array(header.plaintextSize)
  let offset = 0
  for (let index = 0; index < header.chunkCount; index++) {
    const plain = await decryptChunk(
      { fileId: header.fileId, nonceBase: header.nonceBase, fileKey, index, totalSize: header.plaintextSize },
      chunks[index],
    )
    out.set(plain, offset)
    offset += plain.length
  }
  return out
}
