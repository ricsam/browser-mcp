/** Control-plane metadata only. Never put file bytes or secret values in these types. */
export interface DataScope { browserId: string; tokenId: string; sessionKey: string; instanceId: string }
export type DataPurpose = 'upload' | 'download' | 'secret-export';
export interface DataCapability {
  transferId: string; resourceId: string; method: 'PUT' | 'GET'; url: string;
  /** Downloads are URL-bearer GETs with empty headers; uploads/secret exports use Authorization. */
  headers: Record<string, string>; expiresAt: number;
  limits: { maxBytes: number; maxAttempts: number; resumable: false };
  /** profile: a browser_profile recording's file, served from the browser host like a Chrome download. */
  size?: number; sha256?: string; mimeType?: string; name?: string; sourceKind?: 'export' | 'artifact' | 'screenshot' | 'download' | 'bundle' | 'profile';
}
export interface RuntimeDataGrant extends DataCapability { purpose: DataPurpose; headers: { Authorization: string } }
/**
 * ttlMs bounds runtime-backed grants (uploads, secret exports, Chrome downloads), which hold a stream
 * slot from issue. retainedTtlMs bounds links to retained export/artifact bytes the server already
 * holds, which take a stream slot only once fetched, so an agent has time to reach them (!736).
 */
export const DATA_LIMITS = Object.freeze({ fileBytes: 256 * 1024 * 1024, sessionBytes: 512 * 1024 * 1024,
  browserBytes: 1024 * 1024 * 1024, globalBytes: 4 * 1024 * 1024 * 1024,
  streams: 32, sessionStreams: 4, ttlMs: 60_000, retainedTtlMs: 300_000, durationMs: 120_000, leases: 4096,
  secretBytes: 1024 * 1024, secretValueBytes: 64 * 1024, secretCount: 128, vaultTtlMs: 300_000 });
export function sameDataScope(a: DataScope, b: DataScope): boolean {
  return a.browserId === b.browserId && a.tokenId === b.tokenId && a.sessionKey === b.sessionKey && a.instanceId === b.instanceId;
}
export function validVariableName(name: string): boolean { return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name); }
