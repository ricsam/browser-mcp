import WebSocket from 'ws'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { NativeRuntime } from './native'
import { NativeLiveProducer } from '../live/producer'
import { TakeoverInput } from '../live/takeover'
import { mediaURL } from '../live/wire'
import { isRuntimeTabId, sanitizeTakeoverViewport } from '../../../backend/live-wire'
import { BROWSER_OPERATIONS } from './native'
import type { CommandScope } from './plugins'
import type { WatchFrame } from '../../../shared/protocol'
import { faultMessage, failureFor, isObservation, RuntimeFault, USER_IN_CONTROL_MESSAGE, USER_IN_CONTROL_RECOVERY, type ScreenshotStage } from './failures'
import { BROWSER_SESSIONS_CAPABILITY } from '../../../shared/browser-sessions'
import { CLI_VERSION } from '../version'
import { CAPABILITIES } from '../../../shared/protocol'
const sameScope=(a:CommandScope,b:CommandScope)=>a.browserId===b.browserId&&a.tokenId===b.tokenId&&a.sessionKey===b.sessionKey&&a.instanceId===b.instanceId
type ActiveOperation={id:string;scope:CommandScope;socket:WebSocket;tabId?:string;op:string;startedAt:number;deadlineAt:number;timedOut:boolean;interrupted:boolean;settled:boolean;recovering:boolean;dispatched:boolean;screenshotStage?:ScreenshotStage;done:Promise<void>;interrupt():void;expire():void}
type WaitingOperation={message:any;socket:WebSocket;send:(value:unknown)=>void;guard:(checkDocument?:boolean)=>void;deadlineAt:number;waitUntil:number;timeoutMs:number;checking:boolean;authorized:boolean;timer?:ReturnType<typeof setTimeout>;finish:()=>void}
export const QUEUE_LIMITS=Object.freeze({maxWaiting:16,maxWaitingPerScope:8,maxWaitMs:5000})
/** Operations that drive the page's mouse or keyboard: a takeover's input waits until one already running in its tab settles. */
const INPUT_OPERATIONS=new Set(['mouse_click','move_mouse','hover','drag','scroll','keyboard','keyboard_type','form_input','select_text','edit_text','batch'])
const LIMIT = 2*1024*1024
export function wireResult(op: string, value: any): any {
  if (!value || typeof value !== 'object') return value
  // Page-controlled trees never become runtime authority. Keep their JSON lossless
  // as text rather than recursively interpreting reserved tab-id property names.
  // The server parses them back for display only after rewriting tab IDs (backend/results.ts).
  const output:any={...value}
  const opaque=['output','inputSchema','annotations','originalAction']
  if(op==='run_js')opaque.push('result')
  for(const key of opaque)if(output[key]!==undefined){output[`${key}Json`]=JSON.stringify(output[key]);delete output[key]}
  if(op==='webmcp_list'&&Array.isArray(output.tools))output.tools=output.tools.map((tool:any)=>wireResult('tool-description',tool))
  if(typeof output.tabId==='string'){output.runtimeTabId=output.tabId;delete output.tabId}
  if(Array.isArray(output.newTabIds)){output.newRuntimeTabIds=output.newTabIds;delete output.newTabIds}
  for(const key of ['tab','observation'])if(output[key])output[key]=wireResult('metadata',output[key])
  if(Array.isArray(output.tabs))output.tabs=output.tabs.map((tab:any)=>wireResult('metadata',tab))
  if(op==='batch'&&Array.isArray(output.results))output.results=output.results.map((step:any)=>({...step,result:wireResult(step.action,step.result)}))
  return output
}
export class Relay {
  private socket?: WebSocket
  private stopping = false
  private live?: NativeLiveProducer
  private seen = new Set<string>()
  private active?: ActiveOperation
  private waiting:WaitingOperation[]=[]
  private recent: {scope:CommandScope;result:Record<string,unknown>}[]=[]
  private blocker(active:ActiveOperation,scope?:CommandScope) {
    const quarantined=active.timedOut||active.interrupted
    // Never expose another scope's operation identity, target, or timing.
    const state={quarantined,executionState:active.settled?(active.interrupted?'settled_after_interruption':'settled_late'):quarantined?'unresolved':'in_progress'}
    if(scope&&!sameScope(active.scope,scope))return {...state,ownedByAnotherScope:true}
    return {...state,...(active.screenshotStage?{stage:active.screenshotStage}:{}),operationId:active.id,operation:active.op,startedAt:active.startedAt,deadlineAt:active.deadlineAt,callerDeadline:active.timedOut?'expired':active.interrupted?'interrupted':'pending',cancellationConfirmed:false,recoveryAvailable:quarantined&&!!active.tabId&&!active.recovering}
  }
  /** No browser calls: remains reachable when a renderer or mutation is stalled. */
  health(scope?:CommandScope) {
    const active=this.active
    const quarantined=!!active&&(active.timedOut||active.interrupted)
    return {state:this.state,paused:this.paused,queueDepth:this.waiting.filter(w=>!scope||sameScope(w.message.scope,scope)).length,queueDepthScope:scope?'this_scope':'runtime',queueLimits:QUEUE_LIMITS,admission:quarantined?'blocked':active||this.waiting.length?'queueing':'ready',quarantined,operation:active?this.blocker(active,scope):null,recent:this.recent.filter(r=>!scope||sameScope(r.scope,scope)).map(r=>r.result)}
  }
  private interrupt(code='queue_interrupted') {
    this.active?.interrupt()
    this.flushWaiting(code,'The runtime was interrupted. Waiting work was never dispatched; reconnect and re-observe before submitting a fresh request.')
  }
  private rejectWaiting(entry:WaitingOperation,code:string,message:string,recovery?:string) {
    const index=this.waiting.indexOf(entry)
    if(index<0)return
    this.waiting.splice(index,1);clearTimeout(entry.timer)
    const result={operationId:entry.message.id,category:code,executionState:'not_started',rejectedBeforeAdmission:true,retrySafe:true,cancellationConfirmed:true,quarantined:!!this.active&&(this.active.timedOut||this.active.interrupted),recovery:recovery??'This request was never dispatched. Check browser_runtime_health and current target/authority before submitting a fresh request ID; never replay the blocking operation.'}
    entry.send({type:'result',id:entry.message.id,ok:false,outcome:'not_dispatched',error:{code,message},result})
    this.recent.push({scope:entry.message.scope,result});if(this.recent.length>32)this.recent.shift()
    entry.finish()
  }
  private flushWaiting(code:string,message:string,scope?:CommandScope) {
    for(const entry of [...this.waiting])if(!scope||sameScope(entry.message.scope,scope))this.rejectWaiting(entry,code,message)
  }
  private cancel(id:string,socket:WebSocket,reason?:string) {
    const entry=this.waiting.find(w=>w.message.id===id&&w.socket===socket)
    if(entry){this.rejectWaiting(entry,reason==='deadline'?'queue_wait_expired':'queue_cancelled','Cancelled or expired while waiting; no action was dispatched.');this.drain();return}
    if(this.active?.id===id&&this.active.socket===socket) {
      // A caller deadline does not abort page execution. Natural late completion
      // can establish settlement; explicit cancellation remains quarantined.
      if(reason==='deadline')this.active.expire();else this.interrupt('queue_interrupted')
    }
  }
  private dispatchReady(message:any,socket:WebSocket) {
    const entry=this.waiting[0]
    if(!entry||entry.socket!==socket||entry.message.id!==message.id||!entry.checking)return
    if(message.allowed!==true){this.rejectWaiting(entry,'scope_rejected','Authority expired or was revoked while waiting. No action was dispatched.');this.drain();return}
    entry.authorized=true;this.drain()
  }
  private drain() {
    if(this.active||this.paused||this.stopping)return
    const entry=this.waiting[0]
    if(!entry)return
    const {message,socket}=entry
    if(socket!==this.socket||socket.readyState!==WebSocket.OPEN){this.rejectWaiting(entry,'queue_disconnected','Connection changed while waiting. No action was dispatched.');this.drain();return}
    if(Date.now()>=entry.waitUntil||Date.now()>=entry.deadlineAt){this.rejectWaiting(entry,'queue_wait_expired','Queue wait or caller deadline expired. No action was dispatched.');this.drain();return}
    try {entry.guard()} catch(error) {
      if(error instanceof RuntimeFault&&error.code==='user_in_control')this.rejectWaiting(entry,'user_in_control',USER_IN_CONTROL_MESSAGE,error.recovery)
      else if(error instanceof RuntimeFault&&error.code==='browser_session_ended')this.rejectWaiting(entry,error.code,faultMessage(error.code),error.recovery)
      else this.rejectWaiting(entry,'stale_queued_request','Scope, target identity or document changed while waiting. No action was dispatched.')
      this.drain();return
    }
    if(message.revalidate===true&&!entry.authorized) {
      if(!entry.checking){entry.checking=true;entry.send({type:'dispatch_check',id:message.id})}
      return
    }
    this.waiting.shift();clearTimeout(entry.timer)
    void this.execute(entry).catch(()=>socket.close(1011)).finally(entry.finish)
  }
  private remember(active:ActiveOperation,result:Record<string,unknown>){this.recent.push({scope:active.scope,result:{operationId:active.id,...result}});if(this.recent.length>32)this.recent.shift()}
  state = 'disconnected'
  paused = false
  /** Takeover: the tab the user controls through live view, as the server last said (reset on every disconnect). */
  private control?: string
  /** The server's latest watch frame on this connection; it can arrive before the live producer exists. */
  private watch?: unknown
  private readonly takeover: TakeoverInput
  constructor(readonly runtime: NativeRuntime, readonly server: string, private token: string, readonly previewDirectory: string, readonly liveEnabled = false) {
    this.takeover = new TakeoverInput({
      getPage: id => { try { return this.runtime.engine.page(id) } catch { return undefined } },
      idFor: page => this.runtime.engine.idFor(page),
      events: page => this.runtime.engine.pageEvents(page),
      agentActivity: tab => {
        const active = this.active
        if (!active || active.settled || active.tabId !== tab || !INPUT_OPERATIONS.has(active.op)) return undefined
        let timer: ReturnType<typeof setTimeout> | undefined
        // Bounded by the action's deadline: a quarantined action never holds the user's input longer.
        return Promise.race([active.done, new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(0, active.deadlineAt - Date.now())) })]).finally(() => clearTimeout(timer))
      },
      onTabs: (tabs, current) => { if (this.control) this.controlled(tabs, current) },
      // Control frames (and so these events) only follow the server's ready frame on this socket.
      sendEvent: event => { const socket = this.socket; if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event)) },
      hostMac: process.platform === 'darwin',
      // Fit (live-fit.v1): over the agent's own viewport, through the tab's one override session.
      setViewport: (id, viewport) => this.runtime.engine.takeoverViewport(id, viewport),
    })
  }
  /**
   * Takeover (live-control.v1): the server says the user controls `tab` now (or no tab),
   * and with live-fit.v1 the size its tabs are laid out at (`viewport`, Fit).
   * Requires local live-view opt-in; the runtime then refuses agent work on that tab
   * and on pages it opens during the takeover.
   */
  private setControl(tab: string | undefined, viewport?: unknown) {
    if (tab !== undefined && (!this.liveEnabled || !isRuntimeTabId(tab))) tab = undefined
    const fit = tab ? sanitizeTakeoverViewport(viewport) ?? undefined : undefined
    if (tab === this.control) { if (tab) this.takeover.fit(fit); return }
    this.control = tab
    if (tab) {
      this.controlled([tab], tab)
      this.takeover.activate(tab, fit)
    } else {
      this.takeover.deactivate()
      this.controlled([], undefined)
    }
    this.drain()
  }
  /** The tabs the user controls changed: agent work on them is refused (queued work too) and the stream stays on the current one. */
  private controlled(tabs: readonly string[], current: string | undefined) {
    this.runtime.userControlledTabs = new Set(tabs)
    for (const entry of [...this.waiting]) if (typeof entry.message.args?.tabId === 'string' && this.runtime.userControlledTabs.has(entry.message.args.tabId) && entry.message.op !== 'release_tab')
      this.rejectWaiting(entry, 'user_in_control', USER_IN_CONTROL_MESSAGE, USER_IN_CONTROL_RECOVERY)
    void this.live?.setControl(current).catch(() => {})
  }
  async start() {
    while (!this.stopping) {
      if (this.paused) { await new Promise(r=>setTimeout(r,250)); continue }
      await this.connect().catch(()=>{})
      // The server restores a takeover after reconnecting; until then the agent's tabs are its own.
      this.setControl(undefined)
      this.watch = undefined
      await this.live?.stop(); this.live=undefined
      await this.runtime.disconnect()
      this.state = this.paused ? 'paused' : 'disconnected'
      if (!this.stopping) await new Promise(r=>setTimeout(r,2000))
    }
  }
  private async connect() {
    const u = new URL('/ws/browser',this.server); u.protocol = u.protocol==='https:'?'wss:':'ws:'
    const socket = new WebSocket(u,{maxPayload:LIMIT,handshakeTimeout:15000,followRedirects:false})
    this.socket = socket
    await new Promise<void>((resolve,reject) => {
      socket.once('error',reject); socket.once('close',()=>{this.interrupt('queue_disconnected');clearInterval(heartbeat);resolve()})
      const heartbeat=setInterval(()=> { if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify({type:'ping'})) },20000)
      heartbeat.unref()
      socket.once('open',()=> {
        if(this.paused||this.stopping||socket!==this.socket||socket.readyState!==WebSocket.OPEN)return
        this.state = 'authenticating'
        socket.send(JSON.stringify({type:'auth',token:this.token,client:{protocol:3,version:CLI_VERSION,instanceId:this.runtime.instanceId,operations:[...BROWSER_OPERATIONS,...this.runtime.plugins.flatMap(p=>p.operations),'session_end','release_tab','runtime_health','runtime_recover'],capabilities:['runtime-queue.v1','runtime-quarantine.v1','binary-artifacts.v1','browser-controls.v1','screenshot-ids.v1','webmcp.page-context.v1','clipboard.native.v1','native-transfers.v1','secrets.v1','forwarding.v1','live-view.v1','live-control.v1','live-navigate.v1',CAPABILITIES.liveFit,BROWSER_SESSIONS_CAPABILITY,'outline-views.v1',CAPABILITIES.webmcpCallByName,CAPABILITIES.runJsRead,CAPABILITIES.actionTargets,CAPABILITIES.screenshotDelivery,CAPABILITIES.waitConditions,CAPABILITIES.httpAuth,CAPABILITIES.readOnlyScopes],liveView:{enabled:this.liveEnabled}}}))
      })
      socket.on('message', (bytes,binary)=> {
        if(binary || Buffer.byteLength(bytes.toString())>LIMIT) { socket.close(1009); return }
        let message:any
        try { message=JSON.parse(bytes.toString()) } catch { socket.close(1003); return }
        if(message.type==='ready') {
          if(this.paused||this.stopping||socket!==this.socket||socket.readyState!==WebSocket.OPEN)return
          if(message.protocol!==3 || typeof message.browserId!=='string' || !Number.isSafeInteger(message.credentialEpoch) || message.credentialEpoch < 1 || this.state!=='authenticating') { socket.close(1002); return }
          this.state='initializing';
          void (async()=> {
          await this.runtime.reconnect(message.browserId)
          // A local pause/stop or transport change can win while hooks initialize.
          // Never let that stale completion publish connected or start live view.
          if(this.paused||this.stopping||socket!==this.socket||socket.readyState!==WebSocket.OPEN)return
          this.state='connected';
          this.live=new NativeLiveProducer({mediaUrl:mediaURL(this.server),token:this.token,instanceId:this.runtime.instanceId,credentialEpoch:message.credentialEpoch,authorizePage:async page=>{try{this.runtime.assertPageAvailable(page);return true}catch{return false}},getPage:id=>{try { return this.runtime.engine.page(id) } catch { return undefined }},sendEvent:event=>{if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify(event))}})
          // A takeover the server restored while hooks initialized pins the stream from the start.
          if(this.control) void this.live.setControl(this.takeover.currentTab??this.control).catch(()=>{})
          // So does a watch frame that arrived meanwhile (viewers kept watching across the reconnect).
          if(this.watch) void this.live.onWatch(this.watch as WatchFrame).catch(()=>{})
          void this.live.setEnabled(this.liveEnabled)
          console.error('Browser MCP connected (dedicated Chrome; local pause available)')
          })().catch(()=>socket.close(1011))
        } else if(message.type==='watch') { if(socket===this.socket){ this.watch=message; void this.live?.onWatch(message).catch(()=>{}) } }
        else if(message.type==='control') { if(socket===this.socket) this.setControl(message.active===true?message.runtimeTabId:undefined,message.active===true?message.viewport:undefined) }
        else if(message.type==='input') { if(socket===this.socket&&this.control) this.takeover.input(message) }
        else if(message.type==='ping') socket.send(JSON.stringify({type:'pong'}))
        else if(message.type==='cancel'&&typeof message.id==='string')this.cancel(message.id,socket,message.reason)
        else if(message.type==='dispatch_ready')this.dispatchReady(message,socket)
        else if(message.type==='command') {
          if(this.state!=='connected'||this.paused) { socket.send(JSON.stringify({type:'result',id:message.id,ok:false,outcome:'not_dispatched',error:{code:this.paused?'runtime_paused':'runtime_initializing',message:'Runtime is paused or initializing; no action was dispatched.'},result:{executionState:'not_started',retrySafe:true,recovery:'Use local browser-mcp browser status for independent health. Resume locally if paused; retry health after the runtime connects.'}}));return }
          let admittedEpoch:number
          try { admittedEpoch=this.runtime.scopeEpoch(message.scope) } catch { socket.send(JSON.stringify({type:'result',id:message.id,ok:false,outcome:'not_dispatched',error:{code:'invalid_scope',message:'Scope rejected at admission'}}));return }
          void this.command(message,socket,admittedEpoch).catch(()=>socket.close(1011))
        }
      })
    })
  }
  private async command(message:any,socket:WebSocket,admittedEpoch:number) {
    const send=(value:unknown)=> { const encoded=JSON.stringify(value); if(socket.readyState===WebSocket.OPEN&&Buffer.byteLength(encoded)<LIMIT) socket.send(encoded) }
    if(this.paused || socket!==this.socket || socket.readyState!==WebSocket.OPEN) return
    if(typeof message.id!=='string'||!message.id||typeof message.op!=='string'||!message.args||typeof message.args!=='object') { socket.close(1002); return }
    if(this.seen.has(message.id)) { send({type:'result',id:message.id,ok:false,outcome:'unknown',error:{code:'duplicate_operation',message:'Operation was already admitted. It will not be replayed.'}}); return }
    if(this.seen.size>=100000) { socket.close(1013,'Runtime operation budget exhausted; restart Chrome'); return }
    try { if(this.runtime.scopeEpoch(message.scope as CommandScope)!==admittedEpoch) throw new Error('Revoked queued command') } catch { send({type:'result',id:message.id,ok:false,outcome:'not_dispatched',error:{code:'invalid_scope',message:'Scope rejected'}}); return }
    this.seen.add(message.id)
    if(message.deadlineAt!==undefined&&(!Number.isFinite(message.deadlineAt)||message.deadlineAt<=Date.now())){send({type:'result',id:message.id,ok:false,outcome:'not_dispatched',error:{code:'queue_wait_expired',message:'Caller deadline expired; no action was dispatched.'},result:{executionState:'not_started',retrySafe:true}});return}
    if(message.op==='runtime_health'){send({type:'result',id:message.id,ok:true,result:this.health(message.scope),outcome:'completed'});return}
    if(message.op==='runtime_recover'){await this.recover(message,send);return}
    if(message.op==='session_end') {
      this.flushWaiting('queue_scope_ended','Session ended while waiting. No action was dispatched.',message.scope)
      if(this.active&&sameScope(this.active.scope,message.scope))this.interrupt('queue_interrupted')
      await this.runtime.endSession(message.scope)
      this.drain()
      send({type:'result',id:message.id,ok:true,result:{ended:true},outcome:'completed'});return
    }
    const reject=(code:string,text:string,extra:Record<string,unknown>={})=>send({type:'result',id:message.id,ok:false,outcome:'not_dispatched',error:{code,message:text},result:{operationId:message.id,category:code,executionState:'not_started',rejectedBeforeAdmission:true,retrySafe:true,quarantined:false,...extra}})
    if(this.active&&(this.active.timedOut||this.active.interrupted)) {
      reject('blocked_by_prior_operation','A prior operation is quarantined. No action was queued or dispatched.',{category:'runtime_quarantined',blocker:this.blocker(this.active,message.scope),quarantined:true,recovery:'Call browser_runtime_health. Never replay the prior mutation; wait for natural late settlement or request approved recovery.'});return
    }
    if(this.waiting.length>=QUEUE_LIMITS.maxWaiting || this.waiting.filter(w=>sameScope(w.message.scope,message.scope)).length>=QUEUE_LIMITS.maxWaitingPerScope) {
      reject('queue_full','The bounded runtime queue or this scope\'s waiting allowance is full. No action was dispatched.',{queueLimits:QUEUE_LIMITS,retryAfterMs:250,recovery:'Wait for outstanding requests to settle; then retry only this never-dispatched request with a fresh request ID.'});return
    }
    const now=Date.now(), timeoutMs=Math.max(1,Math.min(120000,Number(message.timeoutMs)||30000))
    const deadlineAt=message.deadlineAt===undefined?now+timeoutMs:Number(message.deadlineAt)
    if(!Number.isFinite(deadlineAt)||deadlineAt<=now){reject('queue_wait_expired','Caller deadline expired before admission. No action was dispatched.');return}
    let guard:(checkDocument?:boolean)=>void
    try {guard=this.runtime.admissionGuard(message.args,message.scope,message.op);guard()}catch(error){
      if(error instanceof RuntimeFault&&error.code==='user_in_control'){reject('user_in_control',USER_IN_CONTROL_MESSAGE,{recovery:error.recovery});return}
      // A tab of an ended browser session: say so, so the agent does not look for it again.
      if(error instanceof RuntimeFault&&error.code==='browser_session_ended'){reject(error.code,faultMessage(error.code),{...error.details,recovery:error.recovery});return}
      reject('stale_queued_request','Scope or target is unavailable. No action was dispatched.');return
    }
    await new Promise<void>(finish=>{
      const waitMs=Math.max(1,Math.min(QUEUE_LIMITS.maxWaitMs,message.queueWaitMs===undefined?QUEUE_LIMITS.maxWaitMs:Number(message.queueWaitMs)||1))
      const entry:WaitingOperation={message,socket,send,guard,timeoutMs,deadlineAt:Math.min(deadlineAt,now+120000),waitUntil:Math.min(deadlineAt,now+waitMs),checking:false,authorized:false,finish}
      this.waiting.push(entry)
      entry.timer=setTimeout(()=>{this.rejectWaiting(entry,'queue_wait_expired','Queue wait or caller deadline expired. No action was dispatched.');this.drain()},Math.max(1,entry.waitUntil-now))
      this.drain()
    })
  }
  private async execute(entry:WaitingOperation) {
    const {message,socket,send}=entry
    let finish!:()=>void, interrupt!:()=>void, expire!:()=>void
    const active:ActiveOperation={id:message.id,scope:{...message.scope},socket,tabId:typeof message.args.tabId==='string'?message.args.tabId:undefined,op:message.op,startedAt:Date.now(),deadlineAt:Math.min(entry.deadlineAt,Date.now()+entry.timeoutMs),timedOut:false,interrupted:false,settled:false,recovering:false,dispatched:false,done:new Promise<void>(resolve=>{finish=resolve}),interrupt:()=>interrupt(),expire:()=>expire()}
    this.active=active
    let stage=message.op==='screenshot'?'screenshot_prepare':'execute',stageStartedAt=Date.now(),timer:ReturnType<typeof setTimeout>|undefined
    const screenshotStage=message.op==='screenshot'?(next:ScreenshotStage)=>{stage=next;stageStartedAt=Date.now();active.screenshotStage=next}:undefined
    screenshotStage?.('screenshot_prepare')
    const timing=()=>message.op==='screenshot'?{elapsedMs:Math.max(0,Date.now()-active.startedAt),stageElapsedMs:Math.max(0,Date.now()-stageStartedAt)}:undefined
    // Aborting an HTTP upload is not cancellation of browser execution. The latter
    // must still settle naturally or remain quarantined for approved recovery.
    const screenshotUpload=new AbortController()
    const expired=new Promise<void>(resolve=>{
      const terminal=(cancelled:boolean)=>{
        if(active.interrupted||active.settled)return
        if(active.timedOut){if(cancelled){active.interrupted=true;this.runtime.cancelOperation(active.id)}return}
        if(cancelled)active.interrupted=true;else active.timedOut=true
        clearTimeout(timer)
        screenshotUpload.abort()
        if(message.op==='screenshot')console.error(JSON.stringify({event:'runtime_failure',diagnosticId:active.id,operationId:active.id,operation:message.op,stage,code:cancelled?'runtime_interrupted':'runtime_timeout',outcome:active.dispatched?'failed':'not_dispatched',...timing()}))
        send({type:'result',id:message.id,ok:false,outcome:!active.dispatched?'not_dispatched':isObservation(message.op,message.args)?'failed':'unknown',error:{code:cancelled?'runtime_interrupted':'runtime_timeout',message:active.dispatched?'Execution is not confirmed cancelled; do not replay a mutation.':'Interrupted or expired before browser dispatch; no action was dispatched.'},result:{operationId:active.id,diagnosticId:active.id,category:cancelled?'execution_interrupted':'execution_timeout',stage,...timing(),callerDeadline:cancelled?'interrupted':'expired',executionState:active.dispatched?'unresolved':'not_started',quarantined:true,cancellationConfirmed:!active.dispatched,retrySafe:!active.dispatched,recovery:'Use browser_runtime_health independently. Never replay uncertain work; request explicit user-approved recovery if needed.'}})
        this.flushWaiting('blocked_by_prior_operation','A prior operation timed out or was interrupted. This waiting request was never dispatched.')
        if(cancelled)this.runtime.cancelOperation(active.id)
        resolve()
      }
      interrupt=()=>terminal(true);expire=()=>terminal(false)
      timer=setTimeout(expire,Math.max(1,active.deadlineAt-Date.now()))
    })
    const task=(async()=>{let response:unknown;try {
      // The user's last input and its release in this tab settle before the agent acts there again.
      if(typeof message.args.tabId==='string')await this.takeover.settled(message.args.tabId)
      const beforeDispatch=()=>{
        if(active.timedOut||active.interrupted||this.stopping||this.paused||socket!==this.socket||socket.readyState!==WebSocket.OPEN||Date.now()>=active.deadlineAt)
          throw new RuntimeFault('queue_wait_expired','Request expired or was interrupted before browser dispatch.',true)
        // After the first dispatch an operation may deliberately navigate (batch,
        // post-action observation). Keep identity/ownership/deadline checks, but
        // do not compare those continuations against the pre-operation document.
        entry.guard(!active.dispatched);active.dispatched=true
      }
      const result = await this.runtime.execute(message.op,message.args,message.scope,message.id,beforeDispatch,screenshotStage) as any
      if(active.timedOut || active.interrupted || this.paused || this.stopping || socket!==this.socket || socket.readyState!==WebSocket.OPEN) return
      this.runtime.validateScope(message.scope)
      if(typeof message.args.tabId==='string') {
        void this.live?.followTab(message.args.tabId)
        this.live?.emitCursor({type:'action',phase:'end',ok:true,at:Date.now(),runtimeTabId:message.args.tabId,tool:message.op})
      }
      stage='transfer'
      const blobs:any[]=[]
      // deliver file or both (!735): the full-resolution file is never part of the result JSON.
      const fileBytes=message.op==='screenshot'&&Buffer.isBuffer(result?.fileBytes)?result.fileBytes as Buffer:undefined
      if(message.op==='screenshot'&&result&&typeof result==='object')delete result.fileBytes
      if(result?.base64 && message.op==='screenshot') {
        screenshotStage?.('screenshot_encode')
        const bytes=Buffer.from(result.base64,'base64'); delete result.base64
        // Viewport and full-page captures are JPEG, crops PNG (browser-runtime.ts).
        const jpeg=result.mimeType==='image/jpeg'; delete result.mimeType
        screenshotStage?.('screenshot_upload')
        // Leave room for the terminal receipt; never start a fresh 30s upload at
        // the end of a 45s operation. No retry or recapture on transfer failure.
        const remaining=active.deadlineAt-Date.now()-1000
        if(remaining<=0)throw new RuntimeFault('screenshot_upload_timeout','Call browser_runtime_health. Capture completed but there was no remaining upload budget; no image was delivered and no automatic retry occurred.')
        blobs.push(await this.upload(bytes,'screenshot',jpeg?'screenshot.jpg':'screenshot.png',jpeg?'image/jpeg':'image/png',AbortSignal.any([screenshotUpload.signal,AbortSignal.timeout(Math.min(10_000,remaining))])))
        screenshotStage?.('screenshot_reply')
      }
      if(fileBytes&&result.file&&typeof result.file==='object') {
        // Its own blob, which the server retains and links like an export or artifact.
        screenshotStage?.('screenshot_upload')
        const remaining=active.deadlineAt-Date.now()-1000
        if(remaining<=0)throw new RuntimeFault('screenshot_upload_timeout','Call browser_runtime_health. Capture completed but there was no remaining upload budget; no file was delivered and no automatic retry occurred.')
        blobs.push(await this.upload(fileBytes,'screenshot_file',path.basename(String(result.file.name)),String(result.file.mimeType),AbortSignal.any([screenshotUpload.signal,AbortSignal.timeout(Math.min(30_000,remaining))])))
        screenshotStage?.('screenshot_reply')
      }
      if(message.op==='export_page' && Array.isArray(result?.exports)) for(const item of result.exports) {
        const filename=Buffer.from(item.downloadId,'base64url').toString('utf8')
        if(path.basename(filename)!==filename) throw new Error('Invalid export file')
        const filenamePath=path.join(this.previewDirectory,filename)
        const stat=await fs.lstat(filenamePath)
        if(!stat.isFile()||stat.isSymbolicLink()||stat.size>20*1024*1024) throw new Error('Invalid export file')
        blobs.push(await this.upload(await fs.readFile(filenamePath),'export',item.filename,item.mimeType))
        await fs.unlink(filenamePath); delete item.downloadId
      }
      if(message.op==='run_js' && Array.isArray(result?.artifacts)) {
        for(const artifact of result.artifacts) blobs.push(await this.upload(artifact.base64!==undefined?Buffer.from(artifact.base64,'base64'):Buffer.from(artifact.content),'artifact',path.basename(artifact.filename),artifact.mimeType??'text/plain'))
        result.artifacts=result.artifacts.map((a:any)=>({filename:path.basename(a.filename)}))
      }
      if(Buffer.byteLength(JSON.stringify(result))>1800000) throw new Error('Result budget exceeded')
      response={type:'result',id:message.id,ok:true,result:wireResult(message.op,result),blobs,outcome:result?.status==='unknown'?'unknown':'completed'}
    } catch(error) {
      if(message.op==='screenshot'&&(active.timedOut||active.interrupted)) {
        // The caller already received its terminal receipt. Do not log a second
        // ordinary failure (often the upload abort) as if it were delivered.
        console.error(JSON.stringify({event:'screenshot_late_settlement',operationId:active.id,stage,...timing(),callerDeadline:active.interrupted?'interrupted':'expired'}))
      } else {
        // Nothing was dispatched before the first beforeDispatch: whatever failed then is a definite refusal (!729).
        const failure=failureFor(error,message.op,message.id,stage,timing(),active.dispatched,isObservation(message.op,message.args))
        // A failure that carries the tab it opened (open_tab, !793) encodes that tab as a result does,
        // so the server registers it and presents its public ID.
        const details=failure.result as Record<string,unknown>
        if(details.tab&&typeof details.tab==='object')details.tab=wireResult('metadata',details.tab)
        if(message.op==='screenshot')this.remember(active,{operation:message.op,...failure.result,outcome:failure.outcome})
        // Context destruction can settle evaluation before Playwright delivers the
        // frame navigation event. Do not drain old-document requests in that gap.
        if(failure.error.code==='context_destroyed'&&active.tabId) {
          for(const waiting of [...this.waiting])if(waiting.message.args.tabId===active.tabId)
            this.rejectWaiting(waiting,'stale_queued_request','The target document changed while waiting. No action was dispatched; observe it again before submitting a fresh request.')
        }
        response={type:'result',id:message.id,ok:false,...failure}
      }
    } finally {
      clearTimeout(timer);active.settled=true;finish()
      if(active.timedOut||active.interrupted)this.remember(active,{...(message.op==='screenshot'?{operation:message.op,stage,...timing()}:{}),callerDeadline:active.timedOut?'expired':'interrupted',executionState:active.interrupted?'settled_after_interruption':'settled_late',outcome:'unknown',retrySafe:false,cancellationConfirmed:false})
      if(this.active===active&&(!active.interrupted||!active.dispatched)&&!active.recovering)this.active=undefined
    }
    // Publish only after settlement and admission cleanup, including failed/unsupported
    // operations. Late/interrupted results must not overwrite the unknown-outcome receipt.
    if(response&&!active.timedOut&&!active.interrupted)send(response)
    this.drain()
    })()
    await Promise.race([task,expired])
  }
  private async recover(message:any,send:(value:unknown)=>void) {
    const active=this.active
    const reject=(code:string,messageText:string)=>send({type:'result',id:message.id,ok:false,outcome:'not_dispatched',error:{code,message:messageText}})
    if(!active||active.id!==message.args.operationId||!sameScope(active.scope,message.scope))return reject('recovery_unavailable','No matching blocked operation belongs to this session.')
    if(!(active.timedOut||active.interrupted)||!active.tabId||active.recovering)return reject('recovery_unavailable','Recovery requires a quarantined tab operation, with no recovery already running.')
    if(message.args.method!=='close_tab'||typeof message.args.approval!=='string'||!message.args.approval.trim())return reject('approval_required','Explicit user approval to close the blocked tab is required. This may discard unsaved page state; profile data is retained.')
    this.flushWaiting('queue_recovery','Recovery invalidated waiting requests. No action was dispatched.')
    active.recovering=true
    const work=(async()=>{
      await this.runtime.closeBlockedTab(active.tabId!,message.scope,active.id)
      await active.done
      this.remember(active,{executionState:'target_closed',terminationConfirmed:true,outcome:'unknown',retrySafe:false,replayed:false})
      if(this.active===active)this.active=undefined
      return {recovered:true,operationId:active.id,executionState:'target_closed',terminationConfirmed:true,originalOutcome:'unknown',retrySafe:false,replayed:false,profilePreserved:true}
    })()
    let timer:ReturnType<typeof setTimeout>|undefined
    try {
      const result=await Promise.race([work,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('Recovery timeout')),5000)})])
      send({type:'result',id:message.id,ok:true,result,outcome:'completed'})
    } catch {
      // Never issue another close automatically: late completion remains observable in health.
      send({type:'result',id:message.id,ok:false,outcome:'unknown',error:{code:'recovery_uncertain',message:'Recovery completion is unconfirmed. Do not repeat it; query browser_runtime_health or ask the user to stop and restart this dedicated runtime.'},result:{operationId:active.id,retrySafe:false,cancellationConfirmed:false}})
    } finally {clearTimeout(timer)}
  }
  private async upload(bytes:Buffer,role:string,name:string,mimeType:string,signal=AbortSignal.timeout(30000)) {
    if(bytes.length>20*1024*1024) throw new Error('Preview exceeds 20 MiB')
    const blobId=randomUUID(),sha256=createHash('sha256').update(bytes).digest('hex')
    const response=await fetch(new URL(`/api/runtime/blobs/${blobId}`,this.server),{method:'PUT',headers:{Authorization:`Bearer ${this.token}`,'Content-Type':'application/octet-stream','X-Runtime-Instance':this.runtime.instanceId,'X-Content-SHA256':sha256},body:bytes as unknown as BodyInit,redirect:'error',signal})
    if(!response.ok) throw new Error('Preview upload failed')
    return {blobId,role,name,mimeType,size:bytes.length,sha256}
  }
  async pause() { this.paused=true; this.interrupt('queue_paused'); this.state='paused'; this.socket?.close(); this.setControl(undefined); await this.live?.stop(); await this.takeover.stop(); await this.runtime.disconnect() }
  resume() {
    if(!this.paused)return
    // Local acknowledgement only: start() reconnects asynchronously. Do not
    // return stale paused health or claim connected before initialization ends.
    this.paused=false; this.state='reconnecting'
  }
  async stop() { this.stopping=true; this.interrupt('queue_shutdown'); this.socket?.close(); this.setControl(undefined); await this.live?.stop(); await this.takeover.stop(); await this.runtime.disconnect() }
}
