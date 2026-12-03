import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { FORWARD, Frame, decode, frame, loopback, port, sameScope, type ForwardCapability, type ForwardScope } from '../shared/forwarding';

type Role = 'browser' | 'agent';
export interface ForwardSocketData { forward: true; leaseId: string; role: Role }
interface Socket { data: ForwardSocketData; send(data: Uint8Array): number; close(code?: number, reason?: string): void; readyState: number }
interface Stream { browser: number; agent: number; browserFin: boolean; agentFin: boolean }
interface Lease { id: string; scope: ForwardScope; expiresAt: number; browserHost: '127.0.0.1' | '::1'; browserPort: number; targetHost: '127.0.0.1' | '::1'; targetPort: number; hashes: Record<Role,string>; claimed: Record<Role,boolean>; sockets: Partial<Record<Role,Socket>>; lastSeen: Record<Role,number>; streams: Map<number,Stream>; lastStream: number; ready: boolean; bytes: number; error?: string }
export interface ForwardOptions { publicUrl: string; dispatch(scope: ForwardScope, method: string, params: Record<string, unknown>): Promise<unknown>; /** Required by production integration; omitted only by isolated fixtures. */ authorizeScope?(scope: ForwardScope): Promise<boolean> }
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
/** Process-local one-replica gateway; all control-plane termination paths MUST call revoke. */
export function createForwardingGateway(options: ForwardOptions) {
  const url = new URL(FORWARD.path, options.publicUrl); url.protocol = url.protocol === 'https:' ? 'wss:' : url.protocol;
  const localHttp = url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  if ((!localHttp && url.protocol !== 'wss:') || url.username || url.password) throw new Error('forward gateway requires HTTPS/WSS');
  const leases = new Map<string,Lease>(); const grants = new Map<string,{id:string;role:Role}>();
  let closed = false;let authorityQueries=0;
  const checks = new Map<string,Promise<boolean>>();
  const deadlines = new Map<string,ReturnType<typeof setTimeout>>();
  function authorized(l:Lease):Promise<boolean> {
    if(closed || leases.get(l.id)!==l || Date.now()>=l.expiresAt)return Promise.resolve(false);
    if(!options.authorizeScope)return Promise.resolve(true);
    const existing=checks.get(l.id);if(existing)return existing;
    if(authorityQueries>=FORWARD.maxLeases){remove(l,'authority query budget exhausted');return Promise.resolve(false);}
    authorityQueries++;
    let timer:ReturnType<typeof setTimeout>;
    const check=Promise.race([
      Promise.resolve().then(()=>options.authorizeScope!({...l.scope})).then(v=>v===true,()=>false).finally(()=>authorityQueries--),
      new Promise<boolean>(resolve=>{timer=setTimeout(()=>resolve(false),1000);timer.unref();}),
    ]).then(valid=>{
      clearTimeout(timer);
      if(!valid && leases.get(l.id)===l)remove(l,'issuer expired or revoked');
      return valid && !closed && leases.get(l.id)===l && Date.now()<l.expiresAt;
    }).finally(()=>checks.delete(l.id));
    checks.set(l.id,check);return check;
  }
  const status = (l: Lease) => ({ id:l.id, browserHost:l.browserHost, browserPort:l.browserPort, targetHost:l.targetHost, targetPort:l.targetPort, expiresAt:l.expiresAt, readiness:l.ready ? 'listener-ready' : 'waiting-for-connector', targetReachable:'unknown', activeConnections:l.streams.size, lastError:l.error ?? null });
  function remove(l: Lease, reason: string) {
    if (!leases.delete(l.id)) return;
    clearTimeout(deadlines.get(l.id));deadlines.delete(l.id);
    for (const role of ['browser','agent'] as const) { grants.delete(l.hashes[role]); l.sockets[role]?.close(1000,reason); }
    l.streams.clear();
    void options.dispatch(l.scope,'forward.stop',{id:l.id}).catch(() => {});
  }
  function send(l: Lease, role: Role, bytes: Uint8Array) {
    const s = l.sockets[role]; if (!s || s.readyState !== 1) throw new Error('peer disconnected');
    // Bun returns -1 when queued. Fail closed rather than grow an unbounded relay buffer.
    if (s.send(bytes) <= 0) throw new Error('relay backpressure limit');
  }
  const timer = setInterval(() => { const now = Date.now(); for (const l of leases.values()) {
    if (now >= l.expiresAt) { remove(l,'expired'); continue; }
    for (const role of ['browser','agent'] as const) if (l.sockets[role] && now-l.lastSeen[role] > FORWARD.deadMs) { remove(l,'heartbeat expired'); break; }
    if(leases.has(l.id))void authorized(l);
  } }, 1000); timer.unref();
  return {
    async create(scope: ForwardScope, input: {browserPort:number;targetPort:number;browserHost?:string;targetHost?:string;ttlMs?:number;scopeExpiresAt?:number}) {
      if (url.protocol !== 'wss:') throw new Error('forwarding requires HTTPS/WSS; local HTTP control server has forwarding disabled');
      if (!scope || ['browserId','tokenId','sessionKey','instanceId'].some(k => typeof scope[k as keyof ForwardScope] !== 'string' || !scope[k as keyof ForwardScope])) throw new Error('authenticated runtime scope required');
      if (leases.size >= FORWARD.maxLeases || [...leases.values()].filter(l=>sameScope(scope,l.scope)).length >= FORWARD.maxScopeLeases) throw new Error('forward lease quota exceeded');
      const ttl = input.ttlMs ?? 300_000; if (!Number.isInteger(ttl) || ttl < 1000 || ttl > FORWARD.maxTtl) throw new Error('invalid forward TTL');
      if(closed)throw new Error('forward gateway closed');
      if(input.scopeExpiresAt!==undefined&&(!Number.isFinite(input.scopeExpiresAt)||input.scopeExpiresAt<=Date.now()))throw new Error('issuer expired');
      const tokens = {browser:randomBytes(32).toString('base64url'),agent:randomBytes(32).toString('base64url')};
      const l: Lease = { id:randomUUID(), scope:{...scope}, expiresAt:Math.min(Date.now()+ttl,input.scopeExpiresAt??Infinity), browserHost:loopback(input.browserHost??'127.0.0.1'), targetHost:loopback(input.targetHost??'127.0.0.1'), browserPort:port(input.browserPort), targetPort:port(input.targetPort), hashes:{browser:hash(tokens.browser),agent:hash(tokens.agent)},claimed:{browser:false,agent:false},sockets:{},lastSeen:{browser:Date.now(),agent:Date.now()},streams:new Map(),lastStream:0,ready:false,bytes:0 };
      // Same machine+port ownership is delegated to the OS listener, never taken over.
      leases.set(l.id,l);
      const deadline=setTimeout(()=>remove(l,'expired'),Math.max(1,l.expiresAt-Date.now()));deadline.unref();deadlines.set(l.id,deadline);
      if(!await authorized(l))throw new Error('forward issuer unavailable');
      const cap = (role:Role):ForwardCapability => ({version:1,id:l.id,url:url.toString(),headers:{Authorization:`Bearer ${tokens[role]}`},role,scope:l.scope,expiresAt:l.expiresAt,browserHost:l.browserHost,browserPort:l.browserPort,targetHost:l.targetHost,targetPort:l.targetPort});
      for (const role of ['browser','agent'] as const) grants.set(l.hashes[role],{id:l.id,role});
      try { await options.dispatch(scope,'forward.start',{capability:cap('browser')}); } catch { remove(l,'runtime rejected'); throw new Error('browser rejected forward'); }
      if (!await authorized(l)) throw new Error('forward closed during setup');
      return {...status(l), capability:cap('agent')};
    },
    list(scope: ForwardScope) { return [...leases.values()].filter(l=>sameScope(l.scope,scope)).map(status); },
    stop(scope: ForwardScope,id:string) { const l=leases.get(id); if (!l || !sameScope(l.scope,scope)) throw new Error('forward not found'); remove(l,'stopped'); return {id,stopped:true}; },
    revoke(predicate:(scope:ForwardScope)=>boolean) { for(const l of leases.values()) if(predicate(l.scope)) remove(l,'revoked'); },
    close() { closed=true;clearInterval(timer); for(const l of leases.values()) remove(l,'gateway closed'); },
    upgrade(request:Request,server:{upgrade(req:Request,options:{data:ForwardSocketData}):boolean}):Response|undefined|Promise<Response|undefined> {
      const u=new URL(request.url); if(u.pathname!==FORWARD.path) return new Response('Not found',{status:404});
      if(request.headers.has('origin') || u.search || request.headers.get('upgrade')?.toLowerCase()!=='websocket') return new Response('Forbidden',{status:403});
      const auth=request.headers.get('authorization'); const g=auth?.startsWith('Bearer ') ? grants.get(hash(auth.slice(7))) : undefined; const l=g&&leases.get(g.id);
      if(!g || !l || l.expiresAt<=Date.now() || l.claimed[g.role]) return new Response('Forbidden',{status:403});
      const admit=()=>{
        if(closed||leases.get(l.id)!==l||l.expiresAt<=Date.now()||l.claimed[g.role]||request.signal.aborted)return new Response('Forbidden',{status:403});
        l.claimed[g.role]=true; grants.delete(l.hashes[g.role]);
        if(!server.upgrade(request,{data:{forward:true,leaseId:l.id,role:g.role}})) { remove(l,'upgrade failed'); return new Response('Upgrade failed',{status:400}); }
        return undefined;
      };
      return options.authorizeScope ? authorized(l).then(valid=>valid?admit():new Response('Forbidden',{status:403})) : admit();
    },
    websocket: {
      open(ws:Socket) { const l=leases.get(ws.data.leaseId); if(!l || l.expiresAt<=Date.now()) {ws.close(1008,'expired');return;} l.sockets[ws.data.role]=ws; l.lastSeen[ws.data.role]=Date.now(); if(l.sockets.browser&&l.sockets.agent) try {send(l,'browser',frame(Frame.Ready));send(l,'agent',frame(Frame.Ready));} catch {remove(l,'setup failed');} },
      message(ws:Socket,message:string|Uint8Array|ArrayBuffer) {
        const l=leases.get(ws.data.leaseId); if(!l)return; const role=ws.data.role;const other:Role=role==='browser'?'agent':'browser';
        try {
          if(typeof message==='string' || l.expiresAt<=Date.now()) throw new Error('invalid frame');
          const bytes=message instanceof ArrayBuffer?new Uint8Array(message):message; const f=decode(bytes);l.lastSeen[role]=Date.now();
          if(f.type===Frame.Ping) {send(l,role,frame(Frame.Pong));return;} if(f.type===Frame.Pong)return;
          if(f.type===Frame.Ready) {if(role!=='browser')throw new Error('invalid ready'); l.ready=true;return;}
          if(f.type===Frame.Open) {
            if(role!=='browser'||!l.ready||f.id<=l.lastStream||l.streams.size>=FORWARD.maxStreams)throw new Error('invalid open');
            l.lastStream=f.id;l.streams.set(f.id,{browser:0,agent:0,browserFin:false,agentFin:false});
          } else {
            const s=l.streams.get(f.id);if(!s) { if(f.type===Frame.Reset||f.type===Frame.Credit)return; throw new Error('unknown stream'); }
            if(f.type===Frame.Data) {if(s[`${role}Fin`]||f.data.length>s[role])throw new Error('flow budget exceeded');s[role]-=f.data.length;l.bytes+=f.data.length;if(l.bytes>1_073_741_824)throw new Error('lease byte budget exceeded');}
            if(f.type===Frame.Credit) {const n=new DataView(f.data.buffer,f.data.byteOffset,4).getUint32(0);if(!n||s[other]+n>FORWARD.window)throw new Error('invalid credit');s[other]+=n;}
            if(f.type===Frame.Fin) {if(s[`${role}Fin`])throw new Error('duplicate EOF');s[`${role}Fin`]=true;}
            if(f.type===Frame.Reset || s.browserFin&&s.agentFin) l.streams.delete(f.id);
          }
          send(l,other,bytes);
        } catch { l.error='forward protocol or transport failure';remove(l,'forward terminated'); }
      },
      close(ws:Socket) {const l=leases.get(ws.data.leaseId);if(l)remove(l,'endpoint disconnected');},
    },
  };
}
