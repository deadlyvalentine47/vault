import { gcm } from '@noble/ciphers/aes.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { scryptAsync } from '@noble/hashes/scrypt.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { asBufferSource, u32be } from './bytes'

export const KEY_BYTES = 32
export const NONCE_BYTES = 12
export const TAG_BYTES = 16

export interface Aead {
  encrypt(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Promise<Uint8Array>
  decrypt(key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array, aad: Uint8Array): Promise<Uint8Array>
}

export class DecryptionError extends Error {
  constructor(message = 'decryption failed: data is corrupt or the key is wrong') {
    super(message)
    this.name = 'DecryptionError'
  }
}

// WebCrypto AES-GCM: hardware-accelerated on every platform we ship to.
// Only present in a secure context, so it cannot be the only implementation.
const webcryptoAead: Aead = {
  async encrypt(key, nonce, plaintext, aad) {
    const cryptoKey = await globalThis.crypto.subtle.importKey(
      'raw',
      asBufferSource(key),
      'AES-GCM',
      false,
      ['encrypt'],
    )
    const result = await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: asBufferSource(nonce), additionalData: asBufferSource(aad) },
      cryptoKey,
      asBufferSource(plaintext),
    )
    return new Uint8Array(result)
  },
  async decrypt(key, nonce, ciphertext, aad) {
    const cryptoKey = await globalThis.crypto.subtle.importKey(
      'raw',
      asBufferSource(key),
      'AES-GCM',
      false,
      ['decrypt'],
    )
    const result = await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: asBufferSource(nonce), additionalData: asBufferSource(aad) },
      cryptoKey,
      asBufferSource(ciphertext),
    )
    return new Uint8Array(result)
  },
}

// Pure-JS fallback. Same construction, same bytes on the wire — a vault
// encrypted by one backend opens in the other. Used when the WebView is not a
// secure context (custom schemes such as tauri:// on iOS), where
// crypto.subtle is simply absent.
const nobleAead: Aead = {
  async encrypt(key, nonce, plaintext, aad) {
    return gcm(key, nonce, aad).encrypt(plaintext)
  },
  async decrypt(key, nonce, ciphertext, aad) {
    return gcm(key, nonce, aad).decrypt(ciphertext)
  },
}

export const aeadBackends = { webcrypto: webcryptoAead, noble: nobleAead }

const hasWebCrypto = typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle !== undefined

export const aeadBackendName: 'webcrypto' | 'noble' = hasWebCrypto ? 'webcrypto' : 'noble'

export const aead: Aead = {
  encrypt: (key, nonce, plaintext, aad) => aeadBackends[aeadBackendName].encrypt(key, nonce, plaintext, aad),
  async decrypt(key, nonce, ciphertext, aad) {
    try {
      return await aeadBackends[aeadBackendName].decrypt(key, nonce, ciphertext, aad)
    } catch {
      throw new DecryptionError()
    }
  },
}

export interface ScryptParams {
  N: number
  r: number
  p: number
}

export const SCRYPT_PARAMS: ScryptParams = { N: 1 << 17, r: 8, p: 1 }

// The account name is bound into the key derivation, so unlocking needs the
// right pair: the right password under a different account name derives a
// different key and fails. It is mixed in *after* scrypt rather than used as
// the scrypt salt, because a salt the attacker already knows (the name) buys
// nothing against precomputation; the random salt stored beside it does.
// A vault written before accounts existed has no name, and skips this step.
export async function deriveKek(
  password: string,
  salt: Uint8Array,
  params: ScryptParams = SCRYPT_PARAMS,
  accountName?: string,
): Promise<Uint8Array> {
  const base = await scryptAsync(utf8ToBytes(password), salt, {
    N: params.N,
    r: params.r,
    p: params.p,
    dkLen: KEY_BYTES,
  })
  if (accountName === undefined) return base
  return hkdf(
    sha256,
    base,
    salt,
    concatBytes(utf8ToBytes('vault-kek-v2'), new Uint8Array([0]), utf8ToBytes(accountName)),
    KEY_BYTES,
  )
}

export function deriveChunkKey(
  fileKey: Uint8Array,
  nonceBase: Uint8Array,
  index: number,
): Uint8Array {
  return hkdf(
    sha256,
    fileKey,
    nonceBase,
    concatBytes(utf8ToBytes('vault-chunk-v1'), u32be(index)),
    KEY_BYTES,
  )
}

export { randomBytes }
