import { inTauri } from './storage-factory'

export interface AccountEntry {
  id: string
  name: string
  kind: 'local' | 'remote'
  /** Absolute folder for a local account. */
  path?: string
  /** Share server address for a remote account. */
  url?: string
}

const FILE = 'accounts.json'

async function core() {
  return import('@tauri-apps/api/core')
}

function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

// The account list is per device, not part of any vault: it records where the
// vaults you have added live on this machine.
export async function listAccounts(): Promise<AccountEntry[]> {
  if (!inTauri()) return []
  const { invoke } = await core()
  const text = await invoke<string | null>('config_read', { name: FILE })
  if (!text) return []
  try {
    const parsed = JSON.parse(text) as AccountEntry[]
    return Array.isArray(parsed) ? parsed.filter((entry) => entry?.id && entry?.name) : []
  } catch {
    return []
  }
}

async function save(accounts: AccountEntry[]): Promise<void> {
  if (!inTauri()) return
  const { invoke } = await core()
  await invoke('config_write', {
    name: FILE,
    value: `${JSON.stringify(accounts, null, 2)}\n`,
  })
}

export async function addAccount(entry: Omit<AccountEntry, 'id'>): Promise<AccountEntry[]> {
  const accounts = await listAccounts()
  const existing = accounts.find(
    (candidate) =>
      (entry.kind === 'local' && candidate.kind === 'local' && candidate.path === entry.path) ||
      (entry.kind === 'remote' && candidate.kind === 'remote' && candidate.url === entry.url),
  )
  const next = existing
    ? accounts.map((candidate) =>
        candidate.id === existing.id ? { ...candidate, name: entry.name } : candidate,
      )
    : [...accounts, { ...entry, id: newId() }]
  await save(next)
  return next
}

export async function removeAccount(id: string): Promise<AccountEntry[]> {
  const next = (await listAccounts()).filter((entry) => entry.id !== id)
  await save(next)
  return next
}

/** The folder new accounts live under on this device. */
export async function defaultAccountRoot(): Promise<string> {
  if (!inTauri()) return ''
  const { invoke } = await core()
  return invoke<string>('account_root')
}

/** A stable folder for a new local account. */
export async function defaultAccountPath(name: string): Promise<string> {
  if (!inTauri()) throw new Error('accounts need the desktop or mobile app')
  const { invoke } = await core()
  return invoke<string>('default_account_path', { name })
}
