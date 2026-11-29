import { describe, expect, it } from 'vitest'
import { sharedTree } from './shared-source'
import type { ShareManifest } from './share-link'

// folder1/
//   a.jpg
//   folder2/
//     b.conf
// root.txt
const manifest: ShareManifest = {
  version: 1,
  shareId: 'abc',
  name: 'Holiday',
  permissions: { read: true, write: false },
  folders: [
    { id: 'f1', name: 'folder1', parentId: null },
    { id: 'f2', name: 'folder2', parentId: 'f1' },
  ],
  files: [
    { id: 'a', name: 'a.jpg', mime: 'image/jpeg', size: 10, folderId: 'f1', key: 'k' },
    { id: 'b', name: 'b.conf', mime: 'text/plain', size: 5, folderId: 'f2', key: 'k' },
    { id: 'c', name: 'root.txt', mime: 'text/plain', size: 1, folderId: null, key: 'k' },
  ],
}

describe('sharedTree', () => {
  it('shows shared folders at the root instead of flattening their files', () => {
    const tree = sharedTree(manifest)
    expect(tree.foldersIn(null).map((folder) => folder.name)).toEqual(['folder1'])
    expect(tree.entriesIn(null).map((entry) => entry.name)).toEqual(['root.txt'])
  })

  it('walks into a folder and lists only what is inside it', () => {
    const tree = sharedTree(manifest)
    expect(tree.entriesIn('f1').map((entry) => entry.name)).toEqual(['a.jpg'])
    expect(tree.foldersIn('f1').map((folder) => folder.name)).toEqual(['folder2'])
    expect(tree.entriesIn('f2').map((entry) => entry.name)).toEqual(['b.conf'])
  })

  it('builds the breadcrumb the browser renders', () => {
    const tree = sharedTree(manifest)
    expect(tree.folderPath('f2').map((folder) => folder.name)).toEqual(['folder1', 'folder2'])
    expect(tree.folderPath(null)).toEqual([])
  })

  it('tolerates manifests written before folders were included', () => {
    const old: ShareManifest = {
      version: 1,
      shareId: 'old',
      name: 'Old share',
      permissions: { read: true, write: false },
      files: [{ id: 'x', name: 'x.txt', mime: 'text/plain', size: 1, key: 'k' }],
    }
    const tree = sharedTree(old)
    expect(tree.foldersIn(null)).toEqual([])
    expect(tree.entriesIn(null).map((entry) => entry.name)).toEqual(['x.txt'])
  })
})
