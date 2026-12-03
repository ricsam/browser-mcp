import { createHash } from 'node:crypto'
import { MAX_BLOB_BYTES } from '../shared/protocol'

/** Bounded export/script/screenshot-file storage. Ordinary Chrome downloads and secret exports never use this store. */
export const RESOURCE_TTL_MS = 30 * 60_000
export const RESOURCE_URI_PREFIX = 'browser-mcp://previews/'
export const sha256Hex = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
export type Owner = { browserId: string; tokenId: string; sessionKey: string }
/** What made a retained resource: a page export, a browser_run_js artifact or a screenshot delivered as a file. */
export type ResourceSourceKind = 'export' | 'artifact' | 'screenshot'
type Entry = { bytes: Uint8Array; expiresAt: number }
export type Resource = Entry & { owner: Owner; instanceId?: string; sourceKind: ResourceSourceKind; name: string; mimeType: string; size: number; sha256: string; createdAt: number }
export class TransferLimitError extends Error { readonly code = 'transfer_capacity' }
/** What a result says about a retained resource: its selector, file metadata and retention. */
export function resourceMetadata(uri: string, resource: Pick<Resource, 'name' | 'mimeType' | 'size' | 'sha256' | 'expiresAt' | 'sourceKind'>) {
  return { uri, name: resource.name, mimeType: resource.mimeType, size: resource.size, sha256: resource.sha256, expiresAt: new Date(resource.expiresAt).toISOString(), sourceKind: resource.sourceKind, readiness: 'ready', retrieval: { tool: 'browser_create_download', arguments: { resourceUri: uri }, resourceRead: true } }
}
export class TransferStore {
  private blobs = new Map<string, Entry & { browserId: string; instanceId: string; sha256: string }>()
  private resources = new Map<string, Resource>()
  private timer: ReturnType<typeof setInterval>
  constructor(private readonly maxTotalBytes = Number(process.env.TRANSFER_MEMORY_LIMIT_BYTES ?? 256 * 1024 * 1024), private readonly now = () => Date.now()) {
    this.timer = setInterval(() => this.prune(), 30_000)
    this.timer.unref?.()
  }
  close() { clearInterval(this.timer); this.blobs.clear(); this.resources.clear() }
  totalBytes() { let total = 0; for (const map of [this.blobs, this.resources]) for (const entry of map.values()) total += entry.bytes.byteLength; return total }
  private reserve(size: number) {
    this.prune()
    if (size > MAX_BLOB_BYTES || this.totalBytes() + size > this.maxTotalBytes) throw new TransferLimitError('Preview capacity exceeded')
  }
  prune() { for (const map of [this.blobs, this.resources]) for (const [key, entry] of map) if (entry.expiresAt <= this.now()) map.delete(key) }
  revoke(browserId: string, sessionKey?: string) {
    if (!sessionKey) for (const [key, entry] of this.blobs) if (entry.browserId === browserId) this.blobs.delete(key)
    for (const [key, entry] of this.resources) if (entry.owner.browserId === browserId && (!sessionKey || entry.owner.sessionKey === sessionKey)) this.resources.delete(key)
  }
  /** Resources of every session of one MCP token; runtime blobs belong to the connection and stay. */
  revokeToken(browserId: string, tokenId: string) {
    for (const [key, entry] of this.resources) if (entry.owner.browserId === browserId && entry.owner.tokenId === tokenId) this.resources.delete(key)
  }
  putRuntimeBlob(browserId: string, instanceId: string, blobId: string, bytes: Uint8Array, declaredSha256?: string | null) {
    const sha256 = sha256Hex(bytes)
    if (declaredSha256 && declaredSha256.toLowerCase() !== sha256) throw new Error('Blob hash mismatch')
    const key = `${browserId}:${instanceId}:${blobId}`
    if (this.blobs.has(key)) throw new Error('Blob already exists')
    this.reserve(bytes.byteLength)
    this.blobs.set(key, { browserId, instanceId, bytes, sha256, expiresAt: this.now() + 5 * 60_000 })
  }
  takeRuntimeBlob(browserId: string, instanceId: string, ref: { blobId: string; size: number; sha256: string }): Uint8Array {
    const key = `${browserId}:${instanceId}:${ref.blobId}`
    const entry = this.blobs.get(key)
    this.blobs.delete(key)
    if (!entry || entry.expiresAt <= this.now() || entry.bytes.byteLength !== ref.size || entry.sha256 !== ref.sha256) throw new Error('Preview is missing or does not match its reference')
    return entry.bytes
  }
  addResource(owner: Owner, bytes: Uint8Array, name: string, mimeType: string, sourceKind: ResourceSourceKind = 'export', instanceId?: string) {
    this.reserve(bytes.byteLength)
    const id = crypto.randomUUID(), expiresAt = this.now() + RESOURCE_TTL_MS
    const safeName = safeFilename(name), sha256 = sha256Hex(bytes)
    const resource: Resource = { owner, instanceId, sourceKind, bytes, name: safeName, mimeType, size: bytes.byteLength, sha256, expiresAt, createdAt: this.now() }
    this.resources.set(id, resource)
    return resourceMetadata(`${RESOURCE_URI_PREFIX}${id}`, resource)
  }
  readResource(owner: Owner, uri: string): Resource | undefined {
    if (!uri.startsWith(RESOURCE_URI_PREFIX)) return undefined
    const entry = this.resources.get(uri.slice(RESOURCE_URI_PREFIX.length))
    if (!entry || entry.expiresAt <= this.now() || entry.owner.browserId !== owner.browserId || entry.owner.tokenId !== owner.tokenId || entry.owner.sessionKey !== owner.sessionKey) return undefined
    return entry
  }
}
export function safeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop()?.replace(/[\u0000-\u001f\u007f]/g, '').trim() || 'file'
  let value = base === '.' || base === '..' ? 'file' : base
  while (Buffer.byteLength(value) > 200) value = value.slice(0, -1)
  return value
}
export function mimeTypeFor(name: string): string {
  const types: Record<string, string> = { txt: 'text/plain', csv: 'text/csv', json: 'application/json', pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', html: 'text/html', md: 'text/markdown' }
  return types[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream'
}
