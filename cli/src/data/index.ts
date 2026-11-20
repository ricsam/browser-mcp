import { mkdir,open,rename,unlink,rmdir,lstat,copyFile } from 'node:fs/promises';
import { createReadStream,createWriteStream } from 'node:fs';
import { randomUUID,createHash } from 'node:crypto';
import { join,basename } from 'node:path';
import { Readable,Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { CommandScope,DownloadOwner,RuntimeAccess,RuntimePlugin } from '../runtime/plugins.js';
import { DOWNLOAD_DEADLINE_MS,type DownloadGuard,type UnattributedDownload } from '../browser/download-guard.js';
import { RuntimeFault } from '../runtime/failures.js';
import { uploadRefusal } from '../browser/upload-input.js';
import { LIMITS,sameScope,validateGrant,secureDataUrl,type Scope,type Grant } from './contracts.js';
import { SecretVault } from './vault.js';
import { captureDownload, captureEvidence, cleanupDownload, contentValidation, CaptureError, type CaptureHooks, type CaptureSource, type CaptureEvidence, type ContentValidation, type DownloadHandle } from './download-capture.js';
// shared: a download from a tab no session owned (or one Playwright never attributed
// to a tab). Like a user tab, it is available to every session of this runtime.
// kind profile: a file the runtime made itself (browser_profile), kept like a download of its session.
interface Resource {id:string;scope:Scope;shared?:boolean;purpose:'upload'|'download'|'secret-export';kind?:'profile';mimeType?:string;name:string;size:number;sourceBytes?:number;completedAt?:number;hash?:string;expectedHash?:string;state:'prepared'|'capturing'|'capture-failed'|'transferring'|'ready'|'attached'|'failed'|'cancelled';path?:string;bytes?:Buffer;tabId?:string;document?:string;vaultId?:string;abort:AbortController;task?:Promise<void>;expiresAt:number;authorized?:boolean;terminalCode?:string;capture?:CaptureEvidence;contentValidation?:ContentValidation;source?:CaptureSource;removal?:Promise<void>}
const safeName=(s:string)=>{const name=basename(s.replace(/\\/g,'/')).replace(/[\x00-\x1f\x7f]/g,'_').slice(0,200);return !name||name==='.'||name==='..'?'file':name;};
const USER_SCOPE:Scope={browserId:'',tokenId:'',sessionKey:'',instanceId:''};
const visible=(r:{scope:Scope;shared?:boolean},scope:Scope)=>!!r.shared||sameScope(r.scope,scope);
const OUTSIDE_SPOOL_RECOVERY='Chrome saved this download outside Browser MCP\'s private download folder (in its own download location on the browser host), so no bytes are available here and capture retry cannot recover them. Browser MCP never reads other folders and has re-pinned downloads to its private folder. Ask before repeating the website action.';
const NOT_FOUND_RECOVERY='Nothing was changed. Use the resourceId from the result that created the resource, or a downloadId from browser_list_downloads; file names are not IDs. Resources expire, and cancellation or session end removes them.';
/** Files the runtime makes itself (browser_profile recordings), kept like downloads of the session they belong to. */
export type RuntimeFiles={
  /**
   * Move `source` (a regular file the runtime wrote, on the data directory's file system) into the store as a
   * ready download of `scope`, kept until `retainUntil` unless cancelled, the session ends or the runtime
   * disconnects; returns its download metadata. Throws RuntimeFault file_quota_exceeded when it does not fit.
   */
  adoptFile(scope:CommandScope,source:string,file:{name:string;mimeType:string;retainUntil:number}):Promise<Record<string,unknown>>
};
/** New exclusively owned directory required. No scanning/recovery of arbitrary host directories. */
export async function createDataPlugin(access:RuntimeAccess,options:{directory:string;downloads?:DownloadGuard;downloadDirectory?:string;serverOrigin:string;allowInsecureLoopback?:boolean;onSourceCleanupFailure:()=>void}):Promise<RuntimePlugin&RuntimeFiles>{
  if(!secureDataUrl(new URL(options.serverOrigin),options.allowInsecureLoopback))throw new Error('HTTPS data server required');
  const guard=options.downloads,downloadDirectory=guard?.directory??options.downloadDirectory;
  if(!downloadDirectory)throw new Error('Download spool required');
  await mkdir(options.directory,{mode:0o700});
  const resources=new Map<string,Resource>(),owned=new Set<string>(),ownedDirs=new Set<string>(),vault=new SecretVault(access);let stopped=false;
  const terminal=new Map<string,{scope:Scope;shared?:boolean;meta:Record<string,unknown>;until:number}>();
  function remember(r:Resource){if(r.purpose!=='download')return;const outside=r.capture?.diagnostic?.reason==='outside-spool';terminal.set(r.id,{scope:r.scope,shared:r.shared,meta:{...meta(r),state:r.terminalCode?.startsWith('download_capture')||r.terminalCode==='download_quota_exceeded'?'failed':r.terminalCode==='download_expired'?'expired':'cancelled',size:r.hash?r.size:undefined,maxBytes:undefined,retrieval:undefined,retry:undefined,readiness:'unavailable',code:r.terminalCode??'download_revoked',recovery:outside?OUTSIDE_SPOOL_RECOVERY:'Retained bytes are unavailable. Do not automatically replay the source action; ask before recreating the download.'},until:Date.now()+LIMITS.ttl});while(terminal.size>128)terminal.delete(terminal.keys().next().value!);}
  // If exact cleanup cannot be established, stop admission and ask the owning
  // runtime to close Chrome/runPath. Do not accumulate unaccounted spool files.
  function failClosed(){stopped=true;options.onSourceCleanupFailure();}
  function status(scope:Scope,id:unknown){const t=terminal.get(String(id));if(t&&t.until>=Date.now()&&visible(t,scope))return t.meta;return meta(lookup(scope,id));}
  function meta(r:Resource){
    const failed=r.state==='capture-failed',outside=r.capture?.diagnostic?.reason==='outside-spool';
    return {resourceId:r.id,fileId:r.id,maxBytes:r.size,size:r.purpose==='download'&&!r.hash?undefined:r.size,name:r.name,state:r.state,sha256:r.hash,expiresAt:r.expiresAt,...(r.purpose==='download'?{
      downloadId:r.id,mimeType:r.mimeType??'application/octet-stream',sourceKind:r.kind??'download',owner:r.shared?'user':'this_session',
      readiness:r.state==='ready'?(r.size===0?'ready-with-warning':'ready'):failed?'unavailable':'pending',
      capture:r.capture,contentValidation:r.contentValidation,
      ...(r.state==='ready'?{retrieval:{tool:'browser_create_download',arguments:{downloadId:r.id}}}:{}),
      ...(failed?{code:r.terminalCode,...(outside?{}:{retry:{tool:'browser_retry_download_capture',arguments:{downloadId:r.id}}}),recovery:outside?OUTSIDE_SPOOL_RECOVERY:r.capture?.sourceAvailability==='unavailable'?'The completed browser source is unavailable at its original location. No bytes are ready. Capture-only retry cannot recreate missing bytes; never automatically repeat the website action.':'Only capture failed; any remaining completed browser source is held until expiresAt under the original reservation. Retry capture explicitly with this downloadId; it never repeats the website action. Source availability is not proof of readable bytes.'}:{}),
    }:{})};
  }
  function get(scope:Scope,id:unknown){const r=resources.get(String(id));if(!r||!visible(r,scope)||r.expiresAt<Date.now())throw new Error('Unknown resource');return r;}
  // For lookups that change nothing when the ID is unknown: a definite refusal, not an uncertain transfer failure.
  function lookup(scope:Scope,id:unknown){try{return get(scope,id);}catch{throw new RuntimeFault('resource_not_found',NOT_FOUND_RECOVERY,true);}}
  // Disk accounting. A pending download reserves nothing: Chrome's CDP download
  // guard bounds in-flight bytes. At completion its measured source reserves
  // itself plus a possible copy until verified source deletion leaves only the
  // copy. A failed source that could not be measured keeps the conservative
  // per-file reservation unless it is known to be absent. Cancelled resources
  // still being cleaned never release quota early.
  const reserved=(r:Resource)=>{
    if(r.purpose!=='download')return r.size;
    if(!r.source)return r.hash?r.size:0;
    if(r.sourceBytes!==undefined)return 2*r.sourceBytes;
    return r.state==='capture-failed'&&r.capture?.sourceAvailability!=='unavailable'?2*LIMITS.file:0;
  };
  // Logical per-session bytes: measured download bytes only. Shared downloads
  // count only toward the browser budget.
  const logical=(r:Resource)=>r.purpose!=='download'?r.size:r.hash?r.size:r.sourceBytes??0;
  const diskBytes=(except?:Resource)=>[...resources.values()].reduce((n,r)=>r===except?n:n+reserved(r),0);
  const sessionBytes=(scope:Scope,except?:Resource)=>[...resources.values()].reduce((n,r)=>r===except||r.shared||!sameScope(r.scope,scope)?n:n+logical(r),0);
  function reserve(scope:Scope,size:number,purpose:Resource['purpose'],shared=false){const cost=purpose==='download'?0:size;if(stopped||!Number.isSafeInteger(size)||size<0||size>LIMITS.file||resources.size>=LIMITS.count||diskBytes()+cost>LIMITS.browser||(!shared&&sessionBytes(scope)+cost>LIMITS.session))throw new Error('Local data quota exceeded');}
  /** Synchronously, at browser completion and before copying: reserve the measured source and its copy. */
  function reserveSource(r:Resource,size:number){
    if(size>LIMITS.file||diskBytes(r)+2*size>LIMITS.browser||(!r.shared&&sessionBytes(r.scope,r)+size>LIMITS.session))throw new CaptureError('download_quota_exceeded','quota-exceeded');
    r.sourceBytes=size;
  }
  function create(scope:Scope,purpose:Resource['purpose'],size:number,name:string,shared=false){reserve(scope,size,purpose,shared);const r:Resource={id:randomUUID(),scope:{...scope},shared:shared||undefined,purpose,size,name:safeName(name),state:'prepared',abort:new AbortController(),expiresAt:Date.now()+LIMITS.ttl};resources.set(r.id,r);return r;}
  async function discardCopy(r:Resource){if(r.path&&owned.has(r.path)){await unlink(r.path).catch(error=>{if(error.code!=='ENOENT')throw error;});owned.delete(r.path);r.path=undefined;}}
  async function remove(r:Resource){
    if(r.removal)return r.removal;
    r.terminalCode??='download_revoked';r.abort.abort();r.state='cancelled';
    r.removal=(async()=>{
      await r.task?.catch(()=>{});
      // Revocation overrides retention. A failed delete stays quota-accounted
      // and is retried by the sweep; the owned context/run also cleans at shutdown.
      const deleted=!r.source||await cleanupDownload(r.source,r.capture);
      if(deleted)r.source=undefined;
      else failClosed();
      remember(r);r.bytes?.fill(0);r.bytes=undefined;
      try{await discardCopy(r);}catch{failClosed();return;}
      const dir=join(options.directory,r.id);if(ownedDirs.has(dir)){await rmdir(dir).catch(()=>{});ownedDirs.delete(dir);}
      if(deleted)resources.delete(r.id);
    })();
    try{await r.removal;}finally{r.removal=undefined;}
  }
  // `invalidate` also refuses vault captures, exports and sign-ins in progress (see SecretVault.revoke).
  async function revoke(predicate:(r:Resource)=>boolean,invalidate=true){vault.revoke(predicate as Parameters<SecretVault['revoke']>[0],invalidate);await Promise.all([...resources.values()].filter(predicate).map(remove));}
  async function transfer(r:Resource,g:Grant){
    const timer=setTimeout(()=>r.abort.abort(),LIMITS.duration);timer.unref?.();r.state='transferring';
    try{
      if(r.purpose==='upload'){
        const response=await fetch(g.url,{method:'GET',headers:g.headers,redirect:'error',signal:r.abort.signal});if(!response.ok||!response.body)throw new Error('Transfer failed');
        const dir=join(options.directory,r.id);await mkdir(dir,{mode:0o700});ownedDirs.add(dir);const part=join(options.directory,`${r.id}.partial`),dest=join(dir,r.name);const h=await open(part,'wx',0o600);await h.close();owned.add(part);r.path=part;
        let size=0;const hash=createHash('sha256');const check=new Transform({transform(chunk,_enc,cb){size+=chunk.length;if(size>r.size)return cb(new Error('Size exceeded'));hash.update(chunk);cb(null,chunk);}});
        await pipeline(Readable.fromWeb(response.body as never),check,createWriteStream(part,{flags:'r+',mode:0o600}),{signal:r.abort.signal});const actual=hash.digest('hex');if(size!==r.size||(r.expectedHash&&actual!==r.expectedHash))throw new Error('Verification failed');await rename(part,dest);owned.delete(part);owned.add(dest);r.path=dest;r.hash=actual;r.state='ready';
      } else {
        let body:BodyInit;if(r.bytes){body=r.bytes as unknown as BodyInit;}else{if(!r.path)throw new Error('Missing file');const stat=await lstat(r.path);if(!stat.isFile()||stat.isSymbolicLink()||stat.size!==r.size)throw new Error('Changed file');body=Readable.toWeb(createReadStream(r.path)) as unknown as BodyInit;}
        const response=await fetch(g.url,{method:'PUT',headers:g.headers,body,duplex:'half',redirect:'error',signal:r.abort.signal} as RequestInit);if(!response.ok||r.abort.signal.aborted||(r.state as Resource['state'])==='cancelled')throw new Error('Transfer failed');r.state='ready';
      }
    }catch{if((r.state as Resource['state'])!=='cancelled')r.state='failed';if(r.path&&owned.has(r.path)&&r.purpose==='upload'){await unlink(r.path).catch(()=>{});owned.delete(r.path);}}finally{
      clearTimeout(timer);
      if(r.purpose==='secret-export'){r.bytes?.fill(0);r.bytes=undefined;}
      // A fresh grant may transfer the same retained download after expiry or an
      // uncertain GET. This never repeats the site's request; concurrent grants
      // remain refused until the previous producer has settled.
      if(r.purpose==='download'&&(r.state as Resource['state'])!=='cancelled'&&!stopped&&resources.get(r.id)===r){r.authorized=false;r.abort=new AbortController();r.state='ready';}
    }
  }
  // Expiry needs no refusal of vault work in progress: it checks expiry and the entry itself (!824).
  async function sweepExpired(){await revoke(r=>{if(r.state==='cancelled')return true;if(r.expiresAt<Date.now()&&r.state!=='attached'){r.terminalCode='download_expired';return true;}return false;},false);for(const [id,t] of terminal)if(t.until<Date.now())terminal.delete(id);}
  function startCapture(r:Resource){
    r.state='capturing';r.terminalCode=undefined;r.capture=captureEvidence();r.abort=new AbortController();
    const source=r.source!;
    const valid=()=>!r.abort.signal.aborted&&!stopped&&resources.get(r.id)===r&&r.expiresAt>Date.now();
    const cancel=()=>{if(r.capture?.browserCompletion!=='completed')void source.download.cancel().catch(()=>{});};
    r.abort.signal.addEventListener('abort',cancel,{once:true});
    let timeout:ReturnType<typeof setTimeout>|undefined;
    const arm=(ms:number)=>{clearTimeout(timeout);timeout=setTimeout(()=>{r.terminalCode??='download_capture_timeout';r.abort.abort();},Math.max(1,ms));timeout.unref?.();};
    // Until Chrome finishes the file, only the in-flight admission deadline
    // (expiresAt) bounds the wait. Completion starts the five-minute retention
    // once and the two-minute deadline for copying and verification. Retry does
    // not extend the original retention deadline.
    arm(r.completedAt===undefined?r.expiresAt-Date.now():Math.min(LIMITS.duration,r.expiresAt-Date.now()));
    source.hooks={...source.hooks,completed:()=>{
      if(r.completedAt===undefined){r.completedAt=Date.now();r.expiresAt=r.completedAt+LIMITS.ttl;}
      arm(Math.min(LIMITS.duration,r.expiresAt-Date.now()));
    }};
    const task=(async()=>{
      try{
        await discardCopy(r);
        const path=join(options.directory,r.id);r.path=path;owned.add(path);
        const verified=await captureDownload(source,path,r.abort.signal,r.capture!);
        if(!valid())throw new CaptureError('download_capture_cancelled','cancelled');
        r.size=verified.size;r.hash=verified.sha256;r.contentValidation=contentValidation(r.name,verified.size);
        if(await cleanupDownload(source,r.capture))r.source=undefined;
        if(!valid())throw new CaptureError('download_capture_cancelled','cancelled');
        r.state='ready';
      }catch(error){
        r.terminalCode??=error instanceof CaptureError?error.code:'download_capture_failed';
        r.hash=undefined;r.contentValidation=undefined;r.size=LIMITS.file;
        let discarded=true;try{await discardCopy(r);}catch{discarded=false;}
        // Only completed, bounded sources may be retained. Never retain unsafe,
        // oversized, cancelled or revoked downloads as a recovery shortcut.
        if(valid()&&discarded&&r.capture?.browserCompletion==='completed'&&r.capture.sourceAvailability!=='unsafe'&&r.terminalCode!=='download_quota_exceeded'){
          // A retained source measured only by lstat is accounted at its real size.
          if(r.capture.sourceAvailability==='present')r.sourceBytes??=source.size;
          r.capture.cleanup='retained';r.state='capture-failed';
        }else r.state='cancelled';
      }finally{clearTimeout(timeout);r.abort.signal.removeEventListener('abort',cancel);}
    })();
    r.task=task;
    // Outside task: remove waits for task and must never wait on itself.
    return task.then(async()=>{if(r.state==='cancelled')await remove(r);});
  }
  // Guard hooks for one Playwright download: exact-GUID claims, Chrome's reported
  // target path, and releasing a tentative match when the download fails. An isolated
  // browser session's Chrome has its own guard and spool (`spool`); the default's is `guard`.
  function spoolHooks(download:DownloadHandle&{url():string;suggestedFilename():string},spool=guard):CaptureHooks{
    if(!spool)return {};
    return {claim:guid=>spool.claim(guid,download),release:()=>spool.release(download),settlement:guid=>spool.settlement(guid),isSpoolPath:(path,guid)=>spool.isSpoolPath(path,guid)};
  }
  /** Admits one completed-or-pending browser download for a session, or shared when scope is undefined. */
  async function admit(download:DownloadHandle,name:string,scope:Scope|undefined,tabId:string|undefined,downloadId:string,hooks:CaptureHooks,directory=downloadDirectory!){
    const shared=!scope,owner=scope??USER_SCOPE;
    let r:Resource|undefined;
    try {
      r=create(owner,'download',LIMITS.file,name,shared);
      resources.delete(r.id);r.id=downloadId;resources.set(r.id,r);
      // A download still in progress lives as long as Chrome may take under the
      // guard's admission deadline; retention restarts when the file completes.
      r.expiresAt=Date.now()+DOWNLOAD_DEADLINE_MS;
      r.tabId=tabId;
      const resource=r;
      r.source={download,directory,hooks:{...hooks,reserve:size=>reserveSource(resource,size)}};
      await startCapture(r);
      if(r.state==='ready')return {...meta(r),state:'completed'};
      if(r.state==='capture-failed')return {...meta(r),state:'failed'};
      return status(owner,downloadId);
    } catch (error) {
      void download.cancel().catch(()=>{});
      if(r){r.terminalCode??=error instanceof CaptureError?error.code:'download_capture_failed';await remove(r);return status(owner,downloadId);}
      if(!await cleanupDownload({download,directory,hooks}))failClosed();
      // Admission can fail before a Resource exists. Keep the same event ID
      // diagnosable without retaining bytes or exposing implementation errors.
      const failed={downloadId,resourceId:downloadId,state:'failed',readiness:'unavailable',code:'download_capture_rejected',recovery:'Capture could not be admitted. Do not automatically repeat the website action.'};
      terminal.set(downloadId,{scope:{...owner},shared:shared||undefined,meta:failed,until:Date.now()+LIMITS.ttl});while(terminal.size>128)terminal.delete(terminal.keys().next().value!);
      return failed;
    }
  }
  /** A completed spool download no page event surfaced: capture it as a shared download. */
  async function adopt(entry:UnattributedDownload,spool:DownloadGuard){
    if(stopped)return;
    const file=spool.leaf(entry.guid);
    const settled=async()=>(await spool.settlement(entry.guid))?.state;
    const handle:DownloadHandle={
      failure:async()=>(await settled())==='completed'?null:'canceled',
      path:async()=>{if(await settled()!=='completed')throw new Error('Download canceled');return file;},
      cancel:async()=>{await spool.cancel(entry.guid);},
      delete:async()=>{await unlink(file).catch(()=>{});},
    };
    await admit(handle,entry.suggestedFilename,undefined,undefined,randomUUID(),{
      claim:()=>true,settlement:guid=>spool.settlement(guid),isSpoolPath:(path,guid)=>spool.isSpoolPath(path,guid),
    },spool.directory).catch(()=>{});
  }
  // While disconnected nothing can be admitted: refusing lets the guard remove
  // the file, as for any other download that arrives then.
  const follow=(spool:DownloadGuard)=>spool.onUnattributed(entry=>{if(stopped)return false;void adopt(entry,spool);return true;});
  if(guard)follow(guard);
  let sweep=setInterval(()=>{void sweepExpired();},10000);sweep.unref?.();
  async function adoptFile(scope:Scope,source:string,file:{name:string;mimeType:string;retainUntil:number}){
    if(stopped)throw new Error('Data runtime disconnected');
    const stat=await lstat(source);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)throw new Error('Invalid runtime file');
    if(stat.size>LIMITS.file||resources.size>=LIMITS.count||diskBytes()+stat.size>LIMITS.browser||sessionBytes(scope)+stat.size>LIMITS.session)
      throw new RuntimeFault('file_quota_exceeded','Fetch or cancel earlier files of this session (browser_cancel_transfer {resourceId: downloadId}), then try again.',false,undefined,true);
    const r:Resource={id:randomUUID(),scope:{...scope},purpose:'download',kind:'profile',mimeType:file.mimeType,size:stat.size,name:safeName(file.name),state:'capturing',abort:new AbortController(),expiresAt:file.retainUntil};
    resources.set(r.id,r);
    try{
      const path=join(options.directory,r.id);
      owned.add(path);r.path=path;
      await rename(source,path).catch(async error=>{if(error?.code!=='EXDEV')throw error;await copyFile(source,path);await unlink(source);});
      // The store's own copy is what it hashes and serves.
      const hash=createHash('sha256');let size=0;
      for await(const chunk of createReadStream(path)){hash.update(chunk as Buffer);size+=(chunk as Buffer).length;}
      if(size!==stat.size)throw new Error('Changed file');
      if(stopped||resources.get(r.id)!==r||r.abort.signal.aborted)throw new Error('Revoked file');
      r.hash=hash.digest('hex');r.state='ready';
      return meta(r);
    }catch(error){await remove(r);throw error;}
  }
  return {
    adoptFile,
    operations:['create_upload','create_download','retry_download_capture','transfer_status','cancel_transfer','upload_files','list_downloads','capture_secrets','list_secrets','delete_secrets','create_secret_export','authorize_data'],
    async execute(op,args,scope){
      if(stopped)throw new Error('Data runtime disconnected');
      if(op==='create_upload'){const r=create(scope,'upload',Number(args.size),String(args.name??'file'));if(args.sha256!==undefined){if(typeof args.sha256!=='string'||! /^[a-f0-9]{64}$/.test(args.sha256)){resources.delete(r.id);throw new Error('Invalid checksum');}r.expectedHash=args.sha256;}return meta(r);}
      if(op==='create_download'){
        const r=resources.get(String(args.downloadId??args.fileId??args.resourceId));
        // This synchronous preparation check precedes grant issuance and byte transfer.
        // Never distinguish absent/expired/revoked/out-of-scope or unready resources.
        // The command ran, but no transfer effect was dispatched. Other transfer
        // failures (especially after authorization) must keep their uncertain outcome.
        if(!r||!visible(r,scope)||r.expiresAt<Date.now()||r.purpose!=='download'||r.state!=='ready')
          throw new RuntimeFault('resource_unavailable','Use browser_list_downloads, or browser_profile {mode: "stop"} for a recording\'s file, to select an available retained downloadId in this session. If no retained bytes are available, ask before recreating them; never automatically replay the website action, export or script.',true);
        return meta(r);
      }
      if(op==='retry_download_capture'){
        const r=resources.get(String(args.downloadId));
        if(!r||!visible(r,scope)||r.expiresAt<=Date.now()||r.purpose!=='download'||r.state!=='capture-failed'||!r.source)
          throw new RuntimeFault('resource_unavailable','Use browser_list_downloads in this session to select a capture-failed source before its original expiry. Never replay the website action.',true);
        // Synchronously claim the attempt; duplicate calls cannot start another.
        void startCapture(r).catch(()=>{});
        return meta(r);
      }
      if(op==='transfer_status'){await sweepExpired();return status(scope,args.resourceId??args.transferId);}
      if(op==='cancel_transfer'){const r=lookup(scope,args.resourceId??args.transferId);if(r.state==='attached')throw new Error('Attached files retained until document ends');r.terminalCode='download_cancelled';await remove(r);return {cancelled:true};}
      if(op==='authorize_data'){const r=get(scope,args.resourceId);const grant=args.dataGrant as Grant;validateGrant(grant,options.serverOrigin,r.id,options.allowInsecureLoopback);if(r.authorized||(r.purpose==='download'&&(r.state!=='ready'||!r.hash))||grant.purpose!==r.purpose||grant.method!==(r.purpose==='upload'?'GET':'PUT')||grant.limits.maxBytes!==r.size)throw new Error('Invalid data authorization');r.authorized=true;r.task=transfer(r,grant);return {resourceId:r.id,state:'transferring'};}
      // Chrome's downloads only: a recording's file is reported by browser_profile, which made it.
      if(op==='list_downloads'){await sweepExpired();return {files:[...resources.values()].filter(r=>visible(r,scope)&&r.purpose==='download'&&!r.kind&&r.state!=='cancelled').map(meta),terminal:[...terminal.values()].filter(t=>visible(t,scope)&&t.meta.sourceKind!=='profile').map(t=>t.meta)};}
      if(op==='upload_files'){
        const ids=args.fileIds;if(!Array.isArray(ids)||!ids.length||ids.length>100||new Set(ids).size!==ids.length)throw new RuntimeFault('invalid_browser_input','Pass 1 to 100 distinct fileIds: the resourceId of each staged upload. Nothing was attached.',true,{problem:'upload_files requires 1-100 distinct staged file IDs.'},true);const files=ids.map(id=>lookup(scope,id));if(files.some(r=>r.purpose!=='upload'||r.state!=='ready'||!r.path))throw new RuntimeFault('upload_not_ready','Nothing was attached. Wait until browser_transfer_status reports state ready for every fileId (a staged upload whose bytes were sent), then attach again.',true);
        // Refusals until setInputFiles are definite and leave lastAction alone (!729, !586).
        const target=await access.resolveUploadTarget(String(args.tabId),args,scope);
        try{
          try{target.assertCurrent();}catch{throw uploadRefusal.changed();}
          for(const r of files){r.state='attached';r.tabId=target.tabId;r.document=target.document;}
          // Attaching fires input and change events, which can start an upload or submit a form:
          // record it as the tab's lastAction once dispatched, also when it then fails (!586).
          try{await target.element.setInputFiles(files.map(r=>r.path!));}finally{access.noteAction(target.tabId,'upload_files');}
          return {files:files.map(meta),attached:true};
        }finally{await target.release();}
      }
      if(op==='capture_secrets')return vault.capture(scope,String(args.tabId),String(args.code),args.frames as string[]|undefined);
      if(op==='list_secrets')return {vaults:vault.list(scope)};
      if(op==='delete_secrets'){if(!Array.isArray(args.vaultIds))throw new Error('vaultIds required');const ids=args.vaultIds as string[];await Promise.all([...resources.values()].filter(r=>sameScope(r.scope,scope)&&r.vaultId&&ids.includes(r.vaultId)).map(remove));return vault.delete(scope,ids);}
      if(op==='create_secret_export'){if(!Array.isArray(args.names)||!['json','dotenv'].includes(String(args.format??'json')))throw new Error('Invalid export');const snapshot=await vault.snapshot(scope,String(args.vaultId),args.names as string[],(args.format??'json') as 'json'|'dotenv');try{snapshot.assertCurrent();if(stopped)throw new Error('Data runtime disconnected');}catch{snapshot.bytes.fill(0);throw new Error('Secret export invalidated');}const r=create(scope,'secret-export',snapshot.bytes.length,'secrets');r.bytes=snapshot.bytes;r.vaultId=String(args.vaultId);r.tabId=snapshot.tabId;r.document=snapshot.document;return meta(r);}
      throw new Error('Unsupported data operation');
    },
    async onDownload(download,tabId,owner:DownloadOwner,downloadId=randomUUID(),spool){
      return admit(download,download.suggestedFilename(),owner.kind==='session'?owner.scope:undefined,tabId,downloadId,spoolHooks(download,spool??guard),spool?.directory??downloadDirectory);
    },
    observeDownload(download,spool){(spool??guard)?.observe(download);},
    // An HTTP sign-in's values (!799): read from this scope's vault for one CDP call in this runtime.
    async revealHttpAuth(scope,vaultId,names){if(stopped)throw new Error('Data runtime disconnected');return vault.reveal(scope,vaultId,names);},
    // A refused download is cancelled and its exact completed leaf, if any, removed.
    // Best effort: the run directory is removed with the owned browser regardless.
    async discardDownload(download,spool){
      void download.cancel().catch(()=>{});
      await cleanupDownload({download,directory:spool?.directory??downloadDirectory!,hooks:spoolHooks(download,spool??guard)});
    },
    // An isolated browser session's Chrome: its completed downloads that no page surfaced
    // are captured as shared downloads too, until it stops.
    onDownloadSpool(spool){return follow(spool);},
    // Download bytes belong to the originating session (or, for user tabs, to the
    // runtime) until expiry, cancellation, session end or disconnect: not to the
    // tab or document that happened to start them. Popups that close themselves
    // keep their downloads. Vault values, their exports and attached uploads end
    // with the document they came from or went to: the page, or the frame they were
    // captured in or attached in. Another frame's navigation leaves them (!824).
    // Vault values and exports also end with a same-document navigation of their
    // frame; attached uploads stay until a new document commits there (!832).
    async onNavigation(tabId){await revoke(r=>r.purpose!=='download'&&r.tabId===tabId&&(r.document===undefined||!access.documentCurrent(tabId,r.document)),false);},
    async onTabClose(tabId){await revoke(r=>r.purpose!=='download'&&r.tabId===tabId);},
    async onSessionEnd(scope){vault.revoke(r=>sameScope(r.scope,scope));await Promise.all([...resources.values()].filter(r=>!r.shared&&sameScope(r.scope,scope)&&r.state!=='attached').map(remove));},
    async onHandoff(tabId,scope){vault.revoke(r=>r.tabId===tabId&&sameScope(r.scope,scope));await Promise.all([...resources.values()].filter(r=>r.purpose!=='download'&&r.tabId===tabId&&sameScope(r.scope,scope)&&r.state!=='attached').map(remove));},
    async onDisconnect(){stopped=true;clearInterval(sweep);vault.revoke(()=>true);await Promise.all([...resources.values()].filter(r=>r.state!=='attached').map(remove));if(!resources.size)await rmdir(options.directory).catch(()=>{});},
    async onReconnect(){if(!stopped)return;if(!resources.size)await mkdir(options.directory,{mode:0o700});stopped=false;sweep=setInterval(()=>{void sweepExpired();},10000);sweep.unref?.();}
  };
}
