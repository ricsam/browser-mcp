import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { DATA_LIMITS, sameDataScope, type DataCapability, type DataPurpose, type DataScope, type RuntimeDataGrant } from '../shared/native-data';
import { safeFilename } from './transfers';

type State = 'issued' | 'streaming' | 'completed' | 'failed' | 'cancelled';
interface Lease {
  scope: DataScope; purpose: DataPurpose; cap: DataCapability; runtime: RuntimeDataGrant;
  agentHash: Buffer; runtimeHash: Buffer; state: State; attempts: number; bytes: number;
  producer: boolean; consumer: boolean; abort: AbortController;
  /** Retained bytes served in order: one resource's bytes, or a bundle's headers and the shared bytes of its members. */
  inline?: Uint8Array[]; reason?: 'expired' | 'revoked' | 'failed';
  stream: TransformStream<Uint8Array, Uint8Array>; timer: ReturnType<typeof setTimeout>;
  /** When the lease settled, in the order leases settle in (stop): what cancelResource compares (!815). */
  settled?: number;
}
const digest = (value: string) => createHash('sha256').update(value).digest();
/**
 * End a response body that will not complete (!801). Bun then ends the response early: once bytes went
 * out, it resets the connection. The receiving side checks size and SHA-256 too, and the lease's state
 * (failed or cancelled, with its reason) records why. No reason is passed: Bun's server prints the reason
 * a response body ends with, stack and all, as if it were an uncaught error, although an expired,
 * cancelled or failed transfer is no fault of the server.
 */
const cutOff = (controller: ReadableStreamDefaultController<Uint8Array>) => controller.error();
/**
 * The first read of a streamed lease's bytes: the producer's first chunk, or the end of a zero-byte
 * transfer it completed. Undefined when the lease ends, or its stream fails, first (!814).
 */
function firstRead(reader: ReadableStreamDefaultReader<Uint8Array>, ended: AbortSignal): Promise<Awaited<ReturnType<typeof reader.read>> | undefined> {
  if (ended.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const end = () => resolve(undefined);
    ended.addEventListener('abort', end, { once: true });
    reader.read().then((result) => resolve(ended.aborted ? undefined : result), end).finally(() => ended.removeEventListener('abort', end));
  });
}
/** Which admission limit refused a grant. Stream limits count native upload, Chrome-download and
 * secret-export grants from issuance until they settle (retained export/artifact links only while
 * being fetched), plus capacity reserved for grants that are still being prepared. */
export type DataCapacityLimit = 'session_streams' | 'global_streams' | 'leases' | 'session_bytes' | 'browser_bytes' | 'global_bytes';
export class DataCapacityError extends Error { constructor(readonly limit: DataCapacityLimit) { super('Data quota exceeded'); } }
/** The issuing scope was revoked, or its authority could not be confirmed, while a grant was being issued. */
export class DataAuthorityError extends Error { constructor() { super('Data issuer revoked'); } }
/** No lease with this transferId belongs to the caller's scope (unknown, purged or another scope's). */
export class UnknownTransferError extends Error { constructor() { super('Unknown transfer'); } }
interface Reservation { scope: DataScope; maxBytes: number; timer: ReturnType<typeof setTimeout> }
/** Safety net only: callers release reservations when grant issuance finishes or fails. */
const RESERVATION_MS = 120_000;
const REVOCATION_LOG = 256;
const matchesScope = (match: Partial<DataScope>, scope: DataScope) => Object.entries(match).every(([key, value]) => scope[key as keyof DataScope] === value);
/** Single-replica streaming rendezvous and bounded retained-byte downloads. No disk/database payloads. */
export class NativeDataGateway {
  private leases = new Map<string, Lease>();
  private reservations = new Map<string, Reservation>();
  private checks = new Map<string,Promise<boolean>>();
  private sweep?:ReturnType<typeof setInterval>;
  private closed=false;
  /** Leases settled (stopped) so far, which orders their settling (!815). */
  private settledLeases=0;
  private revocationGeneration=0;
  /** Recent revocations, so a grant is refused only when a revocation that matches its own scope happened while it awaited authority. */
  private revocations: { generation: number; match: Partial<DataScope> }[] = [];
  private async authorized(scope:DataScope):Promise<boolean>{
    if(!this.options.authorizeScope)return true;
    const key=JSON.stringify(scope),pending=this.checks.get(key);if(pending)return pending;
    // Keep the singleflight slot until the underlying callback settles, even after
    // its caller-facing deadline. A hung authority must not amplify DB requests.
    if(this.closed||this.checks.size>=128)return false;
    let timer:ReturnType<typeof setTimeout>|undefined;
    const underlying=Promise.resolve().then(()=>this.options.authorizeScope!(scope)).catch(()=>false);
    const promise=Promise.race([underlying,new Promise<boolean>(resolve=>{timer=setTimeout(()=>resolve(false),900);timer.unref?.();})]);
    this.checks.set(key,promise);
    void underlying.finally(()=>{if(timer)clearTimeout(timer);if(this.checks.get(key)===promise)this.checks.delete(key);});
    return promise;
  }
  constructor(private readonly origin: string, private readonly options: {allowInsecureLoopback?:boolean;authorizeScope?:(scope:DataScope)=>Promise<boolean>} = {}) {
    const url = new URL(origin);
    if ((url.protocol !== 'https:' && !(options.allowInsecureLoopback && url.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))) || url.username || url.password || url.search || url.hash) throw new Error('HTTPS data origin required');
    if(options.authorizeScope){this.sweep=setInterval(()=>{for(const [id,l]of this.leases)if(['issued','streaming'].includes(l.state))void this.authorized(l.scope).then(ok=>{if(!ok)this.stop(id,'cancelled');});},1000);this.sweep.unref?.();}
  }
  /**
   * Synchronously reserve one streaming grant's capacity before the runtime prepares its
   * resource. Concurrent requests count each other's reservations, so a burst is refused
   * up front (DataCapacityError) instead of after preparation. maxBytes 0 means the size
   * is not known yet; issuance then checks the exact size. Release on every exit path.
   */
  reserve(scope: DataScope, maxBytes = 0): string {
    if (this.closed || !Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > DATA_LIMITS.fileBytes) throw new Error('Invalid data reservation');
    this.admit(scope, maxBytes, false);
    const id = randomUUID(), timer = setTimeout(() => this.reservations.delete(id), RESERVATION_MS);
    timer.unref?.(); this.reservations.set(id, { scope: { ...scope }, maxBytes, timer });
    return id;
  }
  release(id?: string) { const held = id ? this.reservations.get(id) : undefined; if (!held) return; clearTimeout(held.timer); this.reservations.delete(id!); }
  /** Throws DataCapacityError if one more lease of maxBytes would exceed a limit. Pending reservations count as issued streaming leases; `holder` is the caller's own reservation, whose stream slot it already owns. */
  private admit(scope: DataScope, maxBytes: number, inline: boolean, holder?: string) {
    const active = [...this.leases.values()].filter(l => l.state === 'issued' || l.state === 'streaming');
    const pending = [...this.reservations].filter(([id]) => id !== holder).map(([, held]) => held);
    // Retained export/artifact bytes already occupy bounded TransferStore memory.
    // Their links reserve bytes, but streams are admitted only on GET so a 32-file
    // artifact result does not exhaust the four concurrent streams per session.
    const streams = [...active.filter(l => !l.inline || l.consumer).map(l => l.scope), ...pending.map(held => held.scope)];
    const claims = [...active.map(l => ({ scope: l.scope, bytes: l.cap.limits.maxBytes })), ...pending.map(held => ({ scope: held.scope, bytes: held.maxBytes }))];
    const bytes = (counted: (owner: DataScope) => boolean) => claims.reduce((n, claim) => counted(claim.scope) ? n + claim.bytes : n, maxBytes);
    if (this.leases.size + pending.length >= DATA_LIMITS.leases) this.evictSettled(this.leases.size + pending.length + 1 - DATA_LIMITS.leases);
    if (this.leases.size + pending.length >= DATA_LIMITS.leases) throw new DataCapacityError('leases');
    if (!inline && !holder && streams.filter(owner => sameDataScope(owner, scope)).length >= DATA_LIMITS.sessionStreams) throw new DataCapacityError('session_streams');
    if (!inline && !holder && streams.length >= DATA_LIMITS.streams) throw new DataCapacityError('global_streams');
    if (bytes(owner => sameDataScope(owner, scope)) > DATA_LIMITS.sessionBytes) throw new DataCapacityError('session_bytes');
    if (bytes(owner => owner.browserId === scope.browserId) > DATA_LIMITS.browserBytes) throw new DataCapacityError('browser_bytes');
    if (bytes(() => true) > DATA_LIMITS.globalBytes) throw new DataCapacityError('global_bytes');
  }
  /**
   * Drop the oldest settled lease records (completed, failed, expired or cancelled) to make room. They
   * only keep a link's 410 reason and transfer status for a while; an evicted link answers 404 instead.
   */
  private evictSettled(count: number) {
    for (const [id, lease] of this.leases) {
      if (count <= 0) return;
      if (lease.state !== 'issued' && lease.state !== 'streaming') { this.leases.delete(id); count--; }
    }
  }
  /** True if this scope may have been revoked since `generation` was read (or the gateway closed). */
  private revokedSince(generation: number, scope: DataScope): boolean {
    if (this.closed) return true;
    if (generation === this.revocationGeneration) return false;
    // The log is bounded; if entries after `generation` were dropped, assume one matched.
    if ((this.revocations[0]?.generation ?? Infinity) > generation + 1) return true;
    return this.revocations.some(entry => entry.generation > generation && matchesScope(entry.match, scope));
  }
  async createAuthorized(scope:DataScope,purpose:DataPurpose,resourceId:string,maxBytes:number,scopeExpiresAt?:number,inline?:Uint8Array|readonly Uint8Array[],reservation?:string){const generation=this.revocationGeneration;const captured={...scope};if(!await this.authorized(captured)||this.revokedSince(generation,captured))throw new DataAuthorityError();return this.create(captured,purpose,resourceId,maxBytes,scopeExpiresAt,inline,reservation);}
  create(scope: DataScope, purpose: DataPurpose, resourceId: string, maxBytes: number, scopeExpiresAt?: number, inline?:Uint8Array|readonly Uint8Array[], reservation?:string): { capability: DataCapability; runtime: RuntimeDataGrant } {
    // Links to retained bytes hold no stream slot until fetched, so they may wait longer for the agent (!736).
    const ttl = inline ? DATA_LIMITS.retainedTtlMs : DATA_LIMITS.ttlMs, deadline = scopeExpiresAt ?? Date.now() + ttl;
    const chunks = inline === undefined ? undefined : inline instanceof Uint8Array ? [inline] : [...inline];
    if (!Number.isFinite(deadline)||deadline<=Date.now()||this.closed || !scope || !['browserId','tokenId','sessionKey','instanceId'].every(k => typeof scope[k as keyof DataScope] === 'string' && scope[k as keyof DataScope].length > 0 && scope[k as keyof DataScope].length <= 512) || !['upload','download','secret-export'].includes(purpose) || typeof resourceId!=='string' || !resourceId || resourceId.length>512 || !Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > (purpose === 'secret-export' ? DATA_LIMITS.secretBytes : DATA_LIMITS.fileBytes)) throw new Error('Invalid data lease');
    if (chunks && (purpose !== 'download' || !chunks.every(chunk => chunk instanceof Uint8Array) || chunks.reduce((n, chunk) => n + chunk.byteLength, 0) !== maxBytes)) throw new Error('Invalid retained bytes');
    // A reservation stands in for exactly this streaming lease; an expired one is simply absent.
    const held = reservation ? this.reservations.get(reservation) : undefined;
    if (held && (chunks || !sameDataScope(held.scope, scope))) throw new Error('Invalid data reservation');
    this.admit(scope, maxBytes, !!chunks, held ? reservation : undefined);
    this.release(reservation);
    const id = randomUUID(), agentToken = randomBytes(32).toString('base64url'), runtimeToken = randomBytes(32).toString('base64url');
    const baseUrl = `${this.origin.replace(/\/$/,'')}/api/native-data/${id}`;
    const capability: DataCapability = { transferId:id, resourceId, method:purpose === 'upload' ? 'PUT':'GET', url:purpose === 'download' ? `${baseUrl}/download/${agentToken}` : baseUrl, headers:purpose === 'download' ? {} : {Authorization:`Bearer ${agentToken}`}, expiresAt:Math.min(deadline,Date.now()+ttl), limits:{maxBytes,maxAttempts:1,resumable:false} };
    const runtime: RuntimeDataGrant = {...capability, purpose, method:purpose === 'upload'?'GET':'PUT', url:baseUrl+'/runtime', headers:{Authorization:`Bearer ${runtimeToken}`}};
    const lease: Lease = {scope:{...scope},purpose,cap:{...capability,url:baseUrl,headers:{}},runtime:{...runtime,headers:{Authorization:''}},agentHash:digest(purpose === 'download' ? agentToken : `Bearer ${agentToken}`),runtimeHash:digest(`Bearer ${runtimeToken}`),state:'issued',attempts:0,bytes:0,inline:chunks,producer:false,consumer:false,abort:new AbortController(),stream:new TransformStream<Uint8Array, Uint8Array>(undefined,new ByteLengthQueuingStrategy({highWaterMark:65536}),new ByteLengthQueuingStrategy({highWaterMark:65536})),timer:setTimeout(()=>this.stop(id,'failed','expired'),Math.max(1,capability.expiresAt-Date.now()))};
    lease.timer.unref?.(); this.leases.set(id,lease);
    // Retain only bounded metadata after expiry, not bearer credentials.
    const purge=setTimeout(()=>this.leases.delete(id),Math.max(0,capability.expiresAt-Date.now())+DATA_LIMITS.durationMs+60_000); purge.unref?.();
    return {capability,runtime};
  }
  /**
   * Serve bounded, already-authorized export bytes through the same one-use gateway: one resource's
   * bytes, or the chunks of a bundle, which share the retained bytes of its members.
   */
  async createResourceDownload(scope: DataScope, resourceId: string, bytes: Uint8Array | readonly Uint8Array[], expiresAt: number, metadata: Pick<DataCapability, 'name' | 'mimeType' | 'sha256' | 'sourceKind'>) {
    const chunks = bytes instanceof Uint8Array ? [bytes] : [...bytes], size = chunks.reduce((n, chunk) => n + chunk.byteLength, 0);
    const grant = await this.createAuthorized(scope, 'download', resourceId, size, expiresAt, chunks);
    this.describe(scope, grant.capability.transferId, { ...metadata, size });
    const { name, mimeType, sha256, sourceKind } = metadata;
    Object.assign(grant.capability, { name, mimeType, sha256, sourceKind, size });
    return grant.capability;
  }
  describe(scope: DataScope, id: string, { name, mimeType, sha256, sourceKind, size }: Pick<DataCapability, 'name' | 'mimeType' | 'sha256' | 'sourceKind' | 'size'>) { Object.assign(this.owned(scope, id).cap, { name, mimeType, sha256, sourceKind, size }); }
  status(scope: DataScope, id: string) { const l=this.owned(scope,id); return {transferId:id,resourceId:l.cap.resourceId,state:l.state,reason:l.reason,bytes:l.bytes,expiresAt:l.cap.expiresAt}; }
  cancel(scope: DataScope,id:string) { this.owned(scope,id); this.stop(id,'cancelled'); return this.status(scope,id); }
  /** Revoke this scope's unfinished grants for one browser-local resource after the runtime cancelled it. */
  cancelResource(scope: DataScope, resourceId: string, since?: number) {
    for (const [id,l] of this.leases) {
      if (!sameDataScope(l.scope,scope) || l.cap.resourceId!==resourceId) continue;
      // The runtime ends its side of a resource's transfers as it cancels the resource, which fails
      // their grants before its reply arrives (!815). With `since` (settleMark, read before the cancel
      // was sent), a grant that failed after that failed because of the cancel: it is recorded as
      // cancelled. Expiries, and failures from before, keep their reason.
      if (since!==undefined && l.state==='failed' && l.reason==='failed' && (l.settled ?? 0)>since) { l.state='cancelled'; l.reason='revoked'; }
      else this.stop(id,'cancelled');
    }
  }
  /** How many leases have settled so far: cancelResource's `since`, read before the runtime is asked to cancel. */
  settleMark() { return this.settledLeases; }
  revoke(match: Partial<DataScope>) {
    const generation=++this.revocationGeneration;this.revocations.push({generation,match:{...match}});if(this.revocations.length>REVOCATION_LOG)this.revocations.shift();
    for (const [id,held] of this.reservations) if (matchesScope(match,held.scope)) this.release(id);
    for (const [id,l] of this.leases) if (matchesScope(match,l.scope)) this.stop(id,'cancelled');
  }
  close() { this.closed=true;if(this.sweep)clearInterval(this.sweep);for(const id of [...this.reservations.keys()])this.release(id);for(const id of this.leases.keys()) this.stop(id,'cancelled'); this.leases.clear(); }
  private owned(scope:DataScope,id:string) { const l=this.leases.get(id); if(!l || !sameDataScope(l.scope,scope)) throw new UnknownTransferError(); return l; }
  private stop(id:string,state:'failed'|'cancelled',reason:Lease['reason']=state==='cancelled'?'revoked':'failed') { const l=this.leases.get(id); if(!l || ['completed','failed','cancelled'].includes(l.state))return; l.state=state;l.reason=reason;l.settled=++this.settledLeases;l.inline=undefined;clearTimeout(l.timer);l.abort.abort(); }
  async handle(request: Request): Promise<Response> {
    const requestUrl=new URL(request.url);
    // TLS terminates at the configured reverse proxy; compare actual authority,
    // not internal HTTP scheme or untrusted forwarded headers.
    if(requestUrl.host!==new URL(this.origin).host || requestUrl.search || requestUrl.hash || request.headers.has('origin') || request.headers.has('cookie')) return new Response('Transfer unavailable',{status:404});
    const path=requestUrl.pathname.match(/^\/api\/native-data\/([a-zA-Z0-9-]+)(?:\/(runtime)|\/download\/([A-Za-z0-9_-]{43}))?$/);
    const denied=()=>new Response('Transfer unavailable',{status:404,headers:{'Cache-Control':'no-store','Referrer-Policy':'no-referrer'}});
    if(!path)return denied(); const l=this.leases.get(path[1]!); if(!l)return denied();
    const runtime=!!path[2], link=!!path[3], cap=runtime?l.runtime:l.cap;
    if (link !== (!runtime && l.purpose === 'download') || (runtime && l.inline)) return denied();
    const hash=digest(link ? path[3]! : request.headers.get('authorization')??'');
    if(!timingSafeEqual(hash,runtime?l.runtimeHash:l.agentHash)) return denied();
    const error=(code:string,status=410)=>Response.json({code,transferId:cap.transferId,resourceId:cap.resourceId,recovery:'Request browser_create_download for the same retained resourceUri or downloadId in the originating session using a fresh idempotency key. Never replay the website action, export or script automatically.'},{status,headers:{'Cache-Control':'no-store','Referrer-Policy':'no-referrer'}});
    if(request.signal.aborted || request.method!==cap.method || request.headers.has('range')) return link ? error('unsupported_transfer_request',400) : denied();
    const unavailable=()=>{
      if(l.reason==='revoked')return 'link_revoked';
      if(l.reason==='expired'||Date.now()>=cap.expiresAt)return 'link_expired';
      if(l.state==='failed')return 'link_failed';
      if(l.consumer && request.method==='GET')return 'link_used';
      return undefined;
    };
    let reason=unavailable();
    if(reason || !['issued','streaming'].includes(l.state))return link?error(reason??'link_unavailable'):denied();
    if(!await this.authorized(l.scope)){this.stop(cap.transferId,'cancelled');return link?error('link_revoked'):denied();}
    reason=unavailable();
    if(this.closed||this.leases.get(cap.transferId)!==l||l.abort.signal.aborted||reason||!['issued','streaming'].includes(l.state))return link?error(reason??'link_revoked'):denied();
    const producing=request.method==='PUT';
    if(producing?l.producer:l.consumer)return link?error('link_used'):denied();
    if (l.inline) {
      // Reserved grants are streams being prepared; they count against stream capacity too.
      const active = [...[...this.leases.values()].filter(entry => entry.state === 'streaming' || (entry.state === 'issued' && !entry.inline)).map(entry => entry.scope), ...[...this.reservations.values()].map(held => held.scope)];
      if (active.length >= DATA_LIMITS.streams || active.filter(owner => sameDataScope(owner, l.scope)).length >= DATA_LIMITS.sessionStreams) return error('transfer_capacity',429);
    }
    if(producing)l.producer=true;else l.consumer=true;
    if(l.state!=='completed')l.state='streaming';
    if(l.producer && l.consumer){clearTimeout(l.timer);l.timer=setTimeout(()=>this.stop(cap.transferId,'failed','expired'),Math.max(1,Math.min(DATA_LIMITS.durationMs,cap.expiresAt-Date.now())));l.timer.unref?.();}
    request.signal.addEventListener('abort',()=>this.stop(cap.transferId,'failed'),{once:true});
    if(!producing) {
      const headers: Record<string,string> = {'Content-Type':l.cap.mimeType && /^[\w.+-]+\/[\w.+-]+(?:; charset=utf-8)?$/i.test(l.cap.mimeType) ? l.cap.mimeType : 'application/octet-stream','Cache-Control':'no-store','Content-Disposition':`attachment; filename*=UTF-8''${encodeURIComponent(safeFilename(l.cap.name ?? 'transfer.bin').toWellFormed()).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16))}`,'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'};
      if (l.cap.size !== undefined) headers['Content-Length'] = String(l.cap.size);
      if (l.inline) {
        const chunks=l.inline;
        let index=0,offset=0;
        const body=new ReadableStream<Uint8Array>({
          start(controller) { l.abort.signal.addEventListener('abort',()=>cutOff(controller),{once:true}); },
          pull(controller) {
            if(l.abort.signal.aborted)return;
            while(index<chunks.length&&offset===chunks[index]!.byteLength){index++;offset=0;}
            if(index===chunks.length){l.state='completed';l.inline=undefined;clearTimeout(l.timer);controller.close();return;}
            const chunk=chunks[index]!,next=Math.min(offset+65536,chunk.byteLength);controller.enqueue(chunk.slice(offset,next));l.bytes+=next-offset;offset=next;
          },
          cancel:()=>this.stop(cap.transferId,'cancelled'),
        });
        return new Response(body,{headers});
      }
      const reader=l.stream.readable.getReader();
      // The response starts with the producer's first bytes, or once it completed a zero-byte transfer,
      // never before (!814). A body that ends before its first bytes can reach the client as a complete,
      // empty one (Bun 1.4.0 sends it so), which for a zero-byte transfer looks like its real end, so a
      // grant that ends first is answered 410 instead.
      const first=await firstRead(reader,l.abort.signal);
      if(!first){void reader.cancel().catch(()=>{});return link?error(unavailable()??'link_failed'):new Response('Transfer failed',{status:410,headers:{'Cache-Control':'no-store'}});}
      if(first.done){l.state='completed';clearTimeout(l.timer);return new Response(new Uint8Array(0),{headers});}
      const body=new ReadableStream<Uint8Array>({start(controller){controller.enqueue(first.value);l.abort.signal.addEventListener('abort',()=>{cutOff(controller);void reader.cancel().catch(()=>{});},{once:true});},async pull(controller){try{const r=await reader.read();if(r.done){if(l.abort.signal.aborted)return;if(l.state==='streaming')l.state='completed';clearTimeout(l.timer);controller.close();}else controller.enqueue(r.value);}catch{cutOff(controller);}},cancel:()=>{this.stop(cap.transferId,'cancelled');return reader.cancel();}});
      return new Response(body,{headers});
    }
    if(!request.body&&cap.limits.maxBytes!==0){this.stop(cap.transferId,'failed');return denied();}
    // A verified empty file legitimately has no HTTP request body. It still
    // consumes one authorized producer and must close the rendezvous normally.
    const input=(request.body??new ReadableStream<Uint8Array>({start(controller){controller.close();}})).getReader(),output=l.stream.writable.getWriter();
    let rejectAbort:(reason:Error)=>void=()=>{};const cancelled=new Promise<never>((_resolve,reject)=>{rejectAbort=reject;});void cancelled.catch(()=>{});
    const abort=()=>{rejectAbort(new Error('Transfer cancelled'));void input.cancel().catch(()=>{});if(!l.consumer)void l.stream.readable.cancel().catch(()=>{});void output.abort(new Error('Transfer cancelled')).catch(()=>{});};
    l.abort.signal.addEventListener('abort',abort,{once:true});
    try {for(;;){if(l.abort.signal.aborted)throw new Error('Cancelled');const chunk=await input.read();if(chunk.done)break;l.bytes+=chunk.value.byteLength;if(l.bytes>cap.limits.maxBytes)throw new Error('Transfer size limit');for(let offset=0;offset<chunk.value.byteLength;offset+=65536){if(l.abort.signal.aborted)throw new Error('Cancelled');await Promise.race([output.write(chunk.value.slice(offset,offset+65536)),cancelled]);}}if(l.abort.signal.aborted)throw new Error('Cancelled');if(l.bytes!==cap.limits.maxBytes)throw new Error('Transfer size mismatch');await output.close();return new Response(null,{status:204,headers:{'Cache-Control':'no-store'}});} catch {this.stop(cap.transferId,'failed');abort();return new Response('Transfer failed',{status:410,headers:{'Cache-Control':'no-store'}});}finally{l.abort.signal.removeEventListener('abort',abort);}
  }
}
