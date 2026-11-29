import { asBufferSource } from './bytes'
import type { FileStat, VaultStorage } from './storage'

// Tauri's HTTP plugin performs the request in Rust, so the webview itself
// still makes no network calls and the CSP can stay connect-src 'none'.
async function request(
  url: string,
  init?: RequestInit,
): Promise<Response> {
  const { fetch } = await import('@tauri-apps/plugin-http')
  return fetch(url, init)
}

// A vault that lives on another device, reached through its share server.
// Every byte crossing the wire is ciphertext; the key stays in this app.
export class RemoteStorage implements VaultStorage {
  private readonly base: string
  private readonly token: string

  constructor(base: string, token: string) {
    this.base = base.replace(/\/+$/, '')
    this.token = token
  }

  private url(path: string): string {
    const encoded = path.split('/').map(encodeURIComponent).join('/')
    return `${this.base}/v/${encoded}?token=${encodeURIComponent(this.token)}`
  }

  async read(path: string): Promise<Uint8Array> {
    const response = await request(this.url(path))
    if (!response.ok) throw new Error(`could not read ${path}: ${response.status}`)
    return new Uint8Array(await response.arrayBuffer())
  }

  async readRange(path: string, offset: number, length: number): Promise<Uint8Array> {
    const response = await request(this.url(path), {
      headers: { Range: `bytes=${offset}-${offset + length - 1}` },
    })
    if (!response.ok) throw new Error(`could not read ${path}: ${response.status}`)
    return new Uint8Array(await response.arrayBuffer())
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    const response = await request(this.url(path), { method: 'PUT', body: asBufferSource(data) })
    if (!response.ok) throw new Error(`could not write ${path}: ${response.status}`)
  }

  async delete(path: string): Promise<void> {
    const response = await request(this.url(path), { method: 'DELETE' })
    if (!response.ok && response.status !== 404) {
      throw new Error(`could not delete ${path}: ${response.status}`)
    }
  }

  async stat(path: string): Promise<FileStat> {
    const encoded = path.split('/').map(encodeURIComponent).join('/')
    const response = await request(
      `${this.base}/api/stat/${encoded}?token=${encodeURIComponent(this.token)}`,
    )
    if (!response.ok) throw new Error(`could not stat ${path}: ${response.status}`)
    return (await response.json()) as FileStat
  }

  async list(): Promise<string[]> {
    throw new Error('listing a remote vault is not supported')
  }

  async freeSpace(): Promise<number> {
    return 0
  }
}

// The app only talks to private addresses: a LAN share, never the internet.
export function isPrivateAddress(raw: string): boolean {
  let host: string
  try {
    host = new URL(raw).hostname
  } catch {
    return false
  }
  if (host === 'localhost' || host.endsWith('.local')) return true
  const parts = host.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => Number.isNaN(part))) return false
  const [a, b] = parts
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
}
