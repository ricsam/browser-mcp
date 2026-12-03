import net, { type Socket, type Server } from 'node:net';
import WebSocket from 'ws';
import { FORWARD, Frame, credit, decode, frame, validateCapability, type ForwardCapability } from '../../../shared/forwarding.js';

interface Stream { socket: Socket; credit: number; outstanding: number; localFin: boolean; remoteFin: boolean; }
export interface ForwardConnection { closed: Promise<void>; close(): void; status(): { ready: boolean; activeConnections: number; lastError: string | null } }
/** No reconnect: a new lease is required after any channel loss, never replay bytes. */
export async function connectForward(cap: ForwardCapability): Promise<ForwardConnection> {
  validateCapability(cap);
  const ws = new WebSocket(cap.url,{headers:cap.headers, maxPayload:FORWARD.maxPayload+5, perMessageDeflate:false, handshakeTimeout:10_000});
  const streams=new Map<number,Stream>(); let listener:Server|undefined; let ready=false;let ended=false;let lastError:string|null=null;let nextId=0;let lastSeen=Date.now();
  let resolveClosed!:()=>void;const closed=new Promise<void>(r=>resolveClosed=r);
  let resolveOpen!:()=>void;let rejectOpen!:(e:Error)=>void;const opened=new Promise<void>((r,j)=>{resolveOpen=r;rejectOpen=j;});
  function close(reason?:string) { if(ended)return;ended=true;ready=false;lastError=reason??null;clearInterval(heartbeat);clearTimeout(expiry);listener?.close();for(const s of streams.values())s.socket.destroy();streams.clear();ws.terminate();rejectOpen(new Error(reason??'forward closed'));resolveClosed(); }
  function send(bytes:Uint8Array) {if(ended||ws.readyState!==WebSocket.OPEN||ws.bufferedAmount+bytes.byteLength>FORWARD.maxBuffered){close('forward transport unavailable');return false;}ws.send(bytes,{binary:true},error=>{if(error)close('forward transport failed');});return true;}
  function reset(id:number,notify=true) { const s=streams.get(id);if(!s)return;streams.delete(id);s.socket.destroy();if(notify)send(frame(Frame.Reset,id)); }
  function pump(id:number) {
    const s=streams.get(id);if(!s)return;
    while(s.credit>0) { const n=Math.min(FORWARD.maxPayload,s.credit,s.socket.readableLength);const b=s.socket.read(n) as Buffer|null;if(!b)break;s.credit-=b.length;if(!send(frame(Frame.Data,id,b)))return; }
  }
  function attach(id:number,socket:Socket) {
    socket.setNoDelay(true);socket.setTimeout(120_000,()=>reset(id));
    const s:Stream={socket,credit:0,outstanding:FORWARD.window,localFin:false,remoteFin:false};streams.set(id,s);
    socket.on('readable',()=>pump(id));
    socket.on('end',()=>{if(!streams.has(id))return;s.localFin=true;send(frame(Frame.Fin,id));if(s.remoteFin)streams.delete(id);});
    socket.on('error',()=>reset(id));socket.on('close',()=>{if(streams.has(id))reset(id);});
    send(credit(id,FORWARD.window));
  }
  const heartbeat=setInterval(()=>{if(Date.now()-lastSeen>FORWARD.deadMs)close('heartbeat expired');else send(frame(Frame.Ping));},FORWARD.heartbeatMs);heartbeat.unref();
  const expiry=setTimeout(()=>close('forward expired'),Math.max(1,cap.expiresAt-Date.now()));expiry.unref();
  ws.on('open',()=>{
    if(cap.role==='agent'){resolveOpen();return;}
    // Bind before reporting admission. Do not accept TCP connections until both endpoints attach.
    listener=net.createServer({allowHalfOpen:true,pauseOnConnect:true},socket=>{
      if(!ready||streams.size>=FORWARD.maxStreams||nextId===0xffffffff){socket.destroy();return;}
      const id=++nextId;send(frame(Frame.Open,id));attach(id,socket);
    });
    listener.on('error',()=>close('browser loopback port unavailable'));
    listener.listen({host:cap.browserHost,port:cap.browserPort,exclusive:true},()=>resolveOpen());
  });
  ws.on('error',()=>close('forward connection failed'));ws.on('close',()=>close('forward disconnected'));
  ws.on('message',(raw,isBinary)=>{
    try {
      if(!isBinary)throw new Error('text frame forbidden');
      const bytes=raw instanceof ArrayBuffer?new Uint8Array(raw):Array.isArray(raw)?Buffer.concat(raw):raw;
      const f=decode(bytes);lastSeen=Date.now();
      if(f.type===Frame.Ping){send(frame(Frame.Pong));return;}if(f.type===Frame.Pong)return;
      if(f.type===Frame.Ready){ready=true;if(cap.role==='browser')send(frame(Frame.Ready));return;}
      if(f.type===Frame.Open){if(cap.role!=='agent'||streams.has(f.id)||streams.size>=FORWARD.maxStreams)throw new Error('invalid open');const socket=net.createConnection({host:cap.targetHost,port:cap.targetPort,allowHalfOpen:true});attach(f.id,socket);return;}
      const s=streams.get(f.id);if(!s){if(f.type===Frame.Reset||f.type===Frame.Credit)return;throw new Error('unknown stream');}
      if(f.type===Frame.Reset){reset(f.id,false);return;}
      if(f.type===Frame.Credit){const n=new DataView(f.data.buffer,f.data.byteOffset,4).getUint32(0);if(!n||s.credit+n>FORWARD.window)throw new Error('invalid credit');s.credit+=n;pump(f.id);return;}
      if(f.type===Frame.Data){if(s.remoteFin||f.data.length>s.outstanding)throw new Error('flow budget exceeded');s.outstanding-=f.data.length;const n=f.data.length;s.socket.write(f.data,error=>{if(error){reset(f.id);return;}if(streams.has(f.id)){s.outstanding+=n;send(credit(f.id,n));}});return;}
      if(f.type===Frame.Fin){if(s.remoteFin)throw new Error('duplicate EOF');s.remoteFin=true;s.socket.end();if(s.localFin)streams.delete(f.id);return;}
      throw new Error('invalid frame');
    } catch {close('forward protocol failure');}
  });
  await opened;
  return {closed,close:()=>close(),status:()=>({ready,activeConnections:streams.size,lastError})};
}
