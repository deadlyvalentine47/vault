import { asBufferSource, fromBase64 } from './bytes'
import { chunkLayout, encryptBuffer, HEADER_BYTES, parseHeader } from './format'
import { isPrivateAddress } from './storage-remote'
import {
  deriveShareKey,
  newShareId,
  openManifest,
  sealManifest,
  type ShareManifest,
  type SharePermissions,
} from './share-link'
import type { FileStat, VaultStorage } from './storage'

// Requests go through Tauri's HTTP plugin, which makes them in Rust, so the
// webview never talks to a network and the CSP can stay connect-src 'none'.
async function http(url: string, init?: RequestInit): Promise<Response> {
  const { fetch } = await import('@tauri-apps/plugin-http')
  return fetch(url, init)
}

export interface ShareLinkParts {
  base: string
  id: string
  token: string
}

export function buildShareLink(base: string, id: string, token: string): string {
  return `${base.replace(/\/+$/, '')}/s/${id}?t=${encodeURIComponent(token)}`
}

export function parseShareLink(link: string): ShareLinkParts {
  let url: URL
  try {
    url = new URL(link.trim())
  } catch {
    throw new Error('that is not a link')
  }
  if (!isPrivateAddress(url.origin)) {
    throw new Error('that address is not on a private network')
  }
  const match = url.pathname.match(/\/s\/([0-9a-zA-Z_-]+)/)
  if (!match) throw new Error('that link does not point at a share')
  const token = url.searchParams.get('t') ?? url.searchParams.get('token') ?? ''
  if (!token) throw new Error('the link is missing its token')
  return { base: url.origin, id: match[1], token }
}

export interface ShareInfo {
  id: string
  permissions: SharePermissions
  expiresAt: number | null
  salt: string
}

function shareUrl(parts: ShareLinkParts, suffix: string): string {
  return `${parts.base}/s/${parts.id}/${suffix}?t=${encodeURIComponent(parts.token)}`
}

export async function fetchShareInfo(parts: ShareLinkParts): Promise<ShareInfo> {
  const response = await http(shareUrl(parts, 'info'))
  if (response.status === 410) throw new Error('this link has expired')
  if (response.status === 401) throw new Error('the link token is not valid')
  if (!response.ok) throw new Error(`could not reach the share (${response.status})`)
  return (await response.json()) as ShareInfo
}

export async function fetchShareManifest(
  parts: ShareLinkParts,
  info: ShareInfo,
  password: string,
): Promise<{ manifest: ShareManifest; shareKey: Uint8Array }> {
  const response = await http(shareUrl(parts, 'manifest'))
  if (response.status === 410) throw new Error('this link has expired')
  if (!response.ok) throw new Error(`could not load the share (${response.status})`)

  const bytes = new Uint8Array(await response.arrayBuffer())
  const shareKey = await deriveShareKey(password, fromBase64(info.salt), parts.id)
  const manifest = await openManifest(bytes, shareKey, parts.id)
  return { manifest, shareKey }
}

// A storage view over one share, so the guest reader reuses the same range
// path as the vault. Only blob reads are meaningful here.
export class ShareStorage implements VaultStorage {
  private readonly parts: ShareLinkParts

  constructor(parts: ShareLinkParts) {
    this.parts = parts
  }

  async readRange(path: string, offset: number, length: number): Promise<Uint8Array> {
    const name = path.split('/').pop() ?? ''
    const id = name.replace(/\.enc$/, '')
    if (!/^[0-9a-zA-Z]+$/.test(id)) throw new Error('invalid file id')
    const response = await http(shareUrl(this.parts, `f/${id}`), {
      headers: { Range: `bytes=${offset}-${offset + length - 1}` },
    })
    if (!response.ok) throw new Error(`could not read the file (${response.status})`)
    return new Uint8Array(await response.arrayBuffer())
  }

  async read(path: string): Promise<Uint8Array> {
    return this.readRange(path, 0, Number.MAX_SAFE_INTEGER)
  }

  async write(): Promise<void> {
    throw new Error('a share view is read only through this adapter')
  }

  async list(): Promise<string[]> {
    return []
  }

  async delete(): Promise<void> {
    throw new Error('a share view is read only through this adapter')
  }

  async stat(): Promise<FileStat> {
    return { size: 0, modified: 0 }
  }

  async freeSpace(): Promise<number> {
    return 0
  }
}

// Guest uploads become a request the owner reviews. Everything is encrypted
// under the share key, so the server stores ciphertext it cannot read.
export async function uploadToShare(
  parts: ShareLinkParts,
  shareKey: Uint8Array,
  input: { name: string; mime: string; data: Uint8Array },
): Promise<{ requestId: string; files: number }> {
  const requestId = newShareId()
  const { header, chunks } = await encryptBuffer(input.data, shareKey)
  const parsed = parseHeader(header)
  const fileId = Array.from(parsed.fileId, (byte) => byte.toString(16).padStart(2, '0')).join('')

  const blob = new Uint8Array(header.length + chunks.reduce((total, chunk) => total + chunk.length, 0))
  blob.set(header, 0)
  let offset = header.length
  for (const chunk of chunks) {
    blob.set(chunk, offset)
    offset += chunk.length
  }

  const put = async (name: string, body: Uint8Array) => {
    const response = await http(shareUrl(parts, `r/${requestId}/${name}`), {
      method: 'PUT',
      body: asBufferSource(body),
    })
    if (response.status === 403) throw new Error('this link does not allow uploads')
    if (!response.ok) throw new Error(`upload failed (${response.status})`)
  }

  await put(`${fileId}.enc`, blob)

  const manifest = {
    version: 1,
    shareId: parts.id,
    requestId,
    createdAt: Date.now(),
    files: [{ id: fileId, name: input.name, mime: input.mime, size: input.data.length }],
  }
  await put('manifest', await sealManifest(manifest as never, shareKey))
  return { requestId, files: 1 }
}

export { chunkLayout, HEADER_BYTES }
