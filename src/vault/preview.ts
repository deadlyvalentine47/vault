export type PreviewKind = 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'none'

// Everything is previewed from a decrypted Blob, so the whole file has to fit
// in memory. Above this, the file can be exported but not previewed. This is
// the limit that range streaming will remove.
export const MAX_PREVIEW_BYTES = 256 * 1024 * 1024

const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'json', 'csv', 'tsv', 'log', 'yml', 'yaml', 'xml',
  'html', 'css', 'js', 'ts', 'tsx', 'jsx', 'py', 'rs', 'go', 'java', 'kt',
  'sh', 'toml', 'ini', 'conf', 'sql', 'env',
])

export function previewKind(mime: string, name: string): PreviewKind {
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('audio/')) return 'audio'
  if (mime === 'application/pdf') return 'pdf'
  if (mime.startsWith('text/')) return 'text'

  const extension = name.split('.').pop()?.toLowerCase() ?? ''
  if (extension === 'pdf') return 'pdf'
  if (TEXT_EXTENSIONS.has(extension)) return 'text'
  return 'none'
}
