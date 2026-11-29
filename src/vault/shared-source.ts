import type { BrowserSource } from '../components/FileBrowser'
import type { ShareManifest, SharedFile } from './share-link'
import type { VaultEntry, VaultFolder } from './vault'

/**
 * A share presented to the same browser the vault uses. Same navigation,
 * breadcrumb, search and rows; the data just comes from the manifest instead of
 * the encrypted index.
 */
export interface SharedTree extends BrowserSource {
  file(id: string): SharedFile | undefined
  fileCount(): number
}

// Fields the browser never reads for a shared file. There is no chunk table on
// the guest side; the server hands over whole blobs.
const placeholder = { mtime: 0, chunkSize: 0, chunkCount: 0 }

export function sharedTree(manifest: ShareManifest): SharedTree {
  const folders: VaultFolder[] = (manifest.folders ?? []).map((folder) => ({
    id: folder.id,
    name: folder.name,
    parentId: folder.parentId,
  }))

  const entries: VaultEntry[] = manifest.files.map((file) => ({
    id: file.id,
    name: file.name,
    size: file.size,
    mime: file.mime,
    folderId: file.folderId ?? null,
    ...placeholder,
  }))

  const byId = new Map(manifest.files.map((file) => [file.id, file]))

  return {
    foldersIn(parentId: string | null): VaultFolder[] {
      return folders
        .filter((folder) => folder.parentId === parentId)
        .sort((a, b) => a.name.localeCompare(b.name))
    },

    entriesIn(folderId: string | null): VaultEntry[] {
      return entries
        .filter((entry) => (entry.folderId ?? null) === folderId)
        .sort((a, b) => a.name.localeCompare(b.name))
    },

    folderPath(folderId: string | null): VaultFolder[] {
      const path: VaultFolder[] = []
      let cursor = folderId ? folders.find((folder) => folder.id === folderId) : undefined
      while (cursor) {
        path.unshift(cursor)
        const parent: string | null = cursor.parentId
        cursor = parent ? folders.find((folder) => folder.id === parent) : undefined
      }
      return path
    },

    file(id: string): SharedFile | undefined {
      return byId.get(id)
    },

    fileCount(): number {
      return manifest.files.length
    },
  }
}
