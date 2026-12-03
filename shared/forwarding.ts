/** Forward v1: binary-only, bounded, non-resumable TCP streams. */
export interface ForwardScope { browserId: string; tokenId: string; sessionKey: string; instanceId: string }
export interface ForwardCapability {
  version: 1; id: string; url: string; headers: { Authorization: string };
  role: 'browser' | 'agent'; scope: ForwardScope; expiresAt: number;
  browserHost: '127.0.0.1' | '::1'; browserPort: number;
  targetHost: '127.0.0.1' | '::1'; targetPort: number;
}
export const FORWARD = { path: '/api/forward/v1', maxPayload: 16_384, window: 65_536, maxStreams: 32, maxBuffered: 2_097_152, maxLeases: 128, maxScopeLeases: 8, maxTtl: 900_000, heartbeatMs: 10_000, deadMs: 35_000 } as const;
export enum Frame { Open = 1, Data, Fin, Reset, Credit, Ready, Ping, Pong }
export function frame(type: Frame, id = 0, data: Uint8Array = new Uint8Array()): Uint8Array {
  const out = new Uint8Array(5 + data.length); out[0] = type; new DataView(out.buffer).setUint32(1, id); out.set(data, 5); return out;
}
export function decode(bytes: Uint8Array): { type: Frame; id: number; data: Uint8Array } {
  if (bytes.length < 5 || bytes.length > FORWARD.maxPayload + 5) throw new Error('invalid forwarding frame');
  const type = bytes[0]!; const id = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(1); const data = bytes.subarray(5);
  if (type < Frame.Open || type > Frame.Pong || (type === Frame.Data ? !id || !data.length : type === Frame.Credit ? !id || data.length !== 4 : data.length !== 0)) throw new Error('invalid forwarding frame');
  if ((type >= Frame.Ready) !== (id === 0)) throw new Error('invalid stream identity');
  return { type, id, data };
}
export function credit(id: number, n: number) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return frame(Frame.Credit, id, b); }
export function sameScope(a: ForwardScope, b: ForwardScope) { return a.browserId === b.browserId && a.tokenId === b.tokenId && a.sessionKey === b.sessionKey && a.instanceId === b.instanceId; }
export function loopback(value: unknown): '127.0.0.1' | '::1' { if (value !== '127.0.0.1' && value !== '::1') throw new Error('explicit loopback address required'); return value; }
export function port(value: unknown): number { if (!Number.isInteger(value) || Number(value) < 1 || Number(value) > 65535) throw new Error('invalid TCP port'); return Number(value); }
export function validateCapability(c: ForwardCapability) {
  if (!c || c.version !== 1 || typeof c.id !== 'string' || !/^[0-9a-f-]{36}$/.test(c.id) || !['browser', 'agent'].includes(c.role) || !c.headers || Object.keys(c.headers).length !== 1 || typeof c.headers.Authorization !== 'string' || !/^Bearer [A-Za-z0-9_-]{43}$/.test(c.headers.Authorization) || !c.scope || Object.keys(c.scope).length !== 4 || ['browserId','tokenId','sessionKey','instanceId'].some(k => typeof c.scope[k as keyof ForwardScope] !== 'string' || !c.scope[k as keyof ForwardScope] || c.scope[k as keyof ForwardScope].length > 512)) throw new Error('invalid forward capability');
  const u = new URL(c.url); if (u.protocol !== 'wss:' || u.username || u.password || u.search || u.hash || u.pathname !== FORWARD.path) throw new Error('forward requires credential-free WSS URL');
  if (!Number.isFinite(c.expiresAt) || c.expiresAt <= Date.now() || c.expiresAt > Date.now() + FORWARD.maxTtl) throw new Error('forward capability expired or too long');
  loopback(c.browserHost); loopback(c.targetHost); port(c.browserPort); port(c.targetPort);
}
