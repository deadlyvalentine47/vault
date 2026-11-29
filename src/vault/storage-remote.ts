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

// The app only talks to addresses that cannot be the public internet. That
// includes the carrier-grade NAT range Tailscale and Headscale hand out
// (100.64.0.0/10), which is what makes a share reachable from another network
// without exposing anything to the internet.
export function isPrivateAddress(raw: string): boolean {
  let host: string
  try {
    host = new URL(raw).hostname.toLowerCase()
  } catch {
    return false
  }

  // IPv6 literals arrive wrapped in brackets. A global IPv6 address is a
  // direct route to the device with no NAT in the way, so it is allowed: that
  // is how a link works from another network on a double-NAT connection.
  if (host.startsWith('[') && host.endsWith(']')) {
    const inner = host.slice(1, -1)
    if (inner === '::') return false
    // Reject multicast, keep everything else.
    return !/^ff/i.test(inner)
  }

  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    // Tailscale MagicDNS names, e.g. phone.tailnet-abc.ts.net
    host.endsWith('.ts.net')
  ) {
    return true
  }

  const parts = host.split('.')
  if (parts.length !== 4) return false
  if (parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return false

  const [a, b] = parts.map(Number)
  if (a === 10 || a === 127) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}
