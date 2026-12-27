import fs from 'node:fs/promises'
import path from 'node:path'
import net from 'node:net'
import { setMaxListeners } from 'node:events'
import { launchDedicated, installationRoot, privateDirectory } from './lifecycle'
import { cleanupSteps, onceAsync } from './cleanup'
import { listenControl } from './control'
import { assertControlPaths, controlFailure } from './control-path'
import { controlSocketPath, recoverProfile } from './recovery'
import { credential, serverURL } from './pairing'
import { NativeRuntime } from '../runtime/native'
import { Relay } from '../runtime/relay'
import { createDataPlugin } from '../data/index'
import { createForwardPlugin } from '../forward/plugin'
import { createProfilingPlugin } from '../profiling/plugin'
import { OpenTabsRecorder, restoreTabs } from './tab-restore'
import { BrowserSessions } from './browser-sessions'
import type { ShutdownReason } from './chrome-lifecycle'
import { MAX_IMAGE_DIMENSION } from '../../../shared/protocol'
import { CLI_VERSION } from '../version'
type BrowserOptions = { profiles: string[]; ephemeral?: boolean; liveView?: boolean; passkeyDetection?: boolean; restoreTabs?: boolean; screenshotMaxEdge?: number; server?: string; 'chrome-path'?: string }
/** Smallest --screenshot-max-edge: below it, page text is no longer legible. */
const MIN_SCREENSHOT_EDGE = 512
function parse(args:string[]) {
  const options:BrowserOptions={profiles:[]}
  for(let i=0;i<args.length;i++) {
    const key=args[i]!
    if(key==='--ephemeral') options.ephemeral=true
    else if(key==='--live-view') options.liveView=true
    else if(key==='--no-passkey-detection') options.passkeyDetection=false
    else if(key==='--no-restore-tabs') options.restoreTabs=false
    else if(key==='--profile'||key==='--server'||key==='--chrome-path'||key==='--screenshot-max-edge') {
      if(!args[i+1]||args[i+1]!.startsWith('--')) throw new Error(`Missing ${key} value`)
      const value=args[++i]!
      if(key==='--profile') options.profiles.push(value)
      else if(key==='--screenshot-max-edge') {
        const edge=Number(value)
        if(!/^\d+$/.test(value)||edge<MIN_SCREENSHOT_EDGE||edge>MAX_IMAGE_DIMENSION) throw new Error(`--screenshot-max-edge must be a whole number of pixels from ${MIN_SCREENSHOT_EDGE} to ${MAX_IMAGE_DIMENSION}`)
        options.screenshotMaxEdge=edge
      }
      else options[key==='--server'?'server':'chrome-path']=value
    }
    else throw new Error(`Unknown browser option ${key}`)
  }
  return options
}
export async function runBrowser(args:string[]) {
  const command=args.shift()??'help'
  if(command==='help'||command==='--help'||args.includes('--help')) { console.log('browser-mcp browser start [--server https://browser-mcp.click] [--profile work] [--profile personal ...] [--ephemeral] [--chrome-path /path/to/chrome] [--live-view] [--no-passkey-detection] [--no-restore-tabs] [--screenshot-max-edge 2000]\nbrowser-mcp browser status|pause|resume|stop|recover [--profile work]\nRepeat --profile to launch multiple isolated browsers. Without --profile, uses default. Approve each new profile separately. Local controls target one profile; Ctrl-C closes all browsers started by this command. A launch/runtime failure stops the group.\nDedicated Chrome only. Foreground lifecycle with loopback CDP: stopping the CLI closes Chrome; no detach/reattach. A named profile reopens the web pages that were open when it last stopped; --no-restore-tabs starts with a blank window instead. Isolated browser sessions that agents create run a Chrome each, close with this command and keep their profiles under ~/.browser-mcp/sessions. recover removes only verified stale lock/socket artifacts, never profile data. Live view requires local --live-view opt-in (screenshots may expose secrets). --no-passkey-detection keeps the passkey prompt script out of pages. --screenshot-max-edge scales screenshots down so their longer side is at most that many pixels (512 to 2000, default 2000), for MCP clients or models that would otherwise resize larger images. Windows browser host is not yet supported.'); return }
  if(!['start','status','pause','resume','stop','recover'].includes(command)) throw new Error('Unknown browser command')
  const options=parse(args), profiles=options.profiles.length ? options.profiles : ['default']
  for(const profile of profiles) if(!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(profile)) throw new Error('Invalid profile name')
  if(new Set(profiles).size!==profiles.length) throw new Error('Duplicate profile names: use a different --profile for each browser')
  if(command!=='start'&&profiles.length!==1) throw new Error(`${command} accepts one --profile; run local controls separately for each browser`)
  // One signal owner for the entire foreground group. Register before any await
  // and retain handlers until every profile has finished its own safe cleanup.
  const abort=new AbortController()
  setMaxListeners(0,abort.signal)
  const requestStop=()=>abort.abort(new Error('Browser startup interrupted'))
  const signalStop=()=>abort.abort(new Error('Browser shutdown signal'))
  const signals=['SIGINT','SIGTERM','SIGHUP'] as const
  if(command==='start') for(const signal of signals) process.on(signal,signalStop)
  try {
    // Validate every profile before filesystem changes, Chrome launch or pairing.
    // The public connect path is longer than the private bind path; both matter.
    const requestedRoot=path.resolve(installationRoot())
    for(const profile of profiles) assertControlPaths(requestedRoot,controlSocketPath(requestedRoot,profile))
    const root=await privateDirectory(requestedRoot)
    if(command!=='start') {
      const profile=profiles[0]!, controlPath=controlSocketPath(root,profile)
      if(command==='recover') { const { sessionLocks }=await recoverProfile(root,profile); console.log(`Verified stale lock/socket cleanup complete for profile ${profile}${sessionLocks?` and ${sessionLocks} of its browser sessions`:''}; profile data retained.`); return }
      await new Promise<void>((resolve,reject)=> {
        const socket=net.connect(controlPath)
        socket.setTimeout(5000,()=>socket.destroy(new Error('Local control timeout')))
        socket.once('connect',()=>socket.write(JSON.stringify({command})+'\n'))
        socket.once('data',data=> { console.log(data.toString().trim()); socket.end(); resolve() }); socket.once('error',error=>reject(controlFailure('control-connect',error)))
      }); return
    }
    abort.signal.throwIfAborted()
    const server=serverURL(options.server??'https://browser-mcp.click')
    // Check all existing control paths before launching anything. Never erase
    // stale provenance or take over a running browser, even for a group launch.
    for(const profile of profiles) {
      const controlPath=controlSocketPath(root,profile)
      const previousSocket=await fs.lstat(controlPath).catch(error=>{if(error.code!=='ENOENT')throw controlFailure('local-control',error)})
      if(previousSocket) throw new Error(`Local control path already exists; stage=local-control reason=path-exists. Use a different --profile to launch another browser. If the prior host has stopped, run browser-mcp browser recover --profile ${profile}. Recovery verifies both runtime.lock and the socket; never blindly unlink either.`)
      abort.signal.throwIfAborted()
    }
    const results=await Promise.allSettled(profiles.map(async profile=> {
      try { await startProfile(root,server,profile,options,abort.signal) }
      catch(cause) {
        // A failed member must not leave a partially started group behind. This
        // does not run on local stop/window close, which only ends that member.
        requestStop()
        throw new Error(`Profile ${profile}: ${cause instanceof Error ? cause.message : cause}`,{cause})
      }
    }))
    const errors=results.flatMap(result=>result.status==='rejected'?[result.reason as Error]:[])
    if(errors.length) throw new AggregateError(errors,errors.map(error=>error.message).join('\n'))
  } catch(error) {
    if(error!==abort.signal.reason) throw error
  } finally {
    if(command==='start') for(const signal of signals) process.removeListener(signal,signalStop)
  }
}

async function startProfile(root:string,server:string,profile:string,options:BrowserOptions,groupSignal:AbortSignal) {
  const abort = new AbortController()
  let starting = true
  let session:Awaited<ReturnType<typeof launchDedicated>>|undefined
  let runtime:NativeRuntime|undefined, relay:Relay|undefined, local:net.Server|undefined
  // Named profiles only: follows the open tabs and saves them for the next start.
  let tabs:OpenTabsRecorder|undefined
  // Isolated browser sessions: one Chrome per named session, started on demand.
  let sessions:BrowserSessions|undefined
  const controlPath=controlSocketPath(root,profile)
  let stopControl:(()=>Promise<void>)|undefined
  const clients = new Set<net.Socket>()
  const runtimeCleanup = async (step: () => Promise<unknown> | undefined) => {
    try { await step() } catch { throw new Error('Runtime cleanup failed (details suppressed)') }
  }
  const close = onceAsync(async () => {
    session?.lifecycle.requestShutdown('owner-close')
    await cleanupSteps([
    // First, while Chrome and runtime.lock are still ours: save the tabs open when the
    // stop began. Never throws; a failed write is reported as a warning.
    ['Saved tabs', async () => { await tabs?.stop() }],
    ['Relay', () => runtimeCleanup(() => relay?.stop())],
    ['Runtime', () => runtimeCleanup(() => runtime?.shutdown())],
    // Every browser session's Chrome closes with the CLI, like the default one; their
    // profiles stay (an ephemeral profile's sessions are deleted).
    ['Browser sessions', async () => { await sessions?.close() }],
    ['Local control', async () => {
      for (const client of clients) client.destroy()
      try { await stopControl?.() } catch (error) { throw controlFailure('control-cleanup',error) }
    }],
    // Keep runtime.lock until after local control stops, preventing recovery or
    // another launch from taking over the socket while we are closing it.
    ['Browser session', async () => { await session?.close() }],
    ])
  })
  const endSession = () => {
    // Synchronously: Chrome may already be closing its tabs (Ctrl-C reaches it too), and
    // those closures must not reach the saved tabs.
    tabs?.freeze()
    abort.abort(new Error('Browser session ended'))
    if (!starting) void close().catch(() => {}) // finally awaits/reports this same promise
  }
  const requestStop = (reason: ShutdownReason) => {
    session?.lifecycle.requestShutdown(reason)
    endSession()
  }
  const groupStop = () => requestStop(groupSignal.reason?.message === 'Browser shutdown signal' ? 'signal' : 'group-stop')
  groupSignal.addEventListener('abort',groupStop,{once:true})
  if(groupSignal.aborted) groupStop()
  let failure: unknown, cleanupFailure: unknown
  let runtimeStage: 'pairing' | 'runtime-setup' | 'local-control' | 'restore-tabs' | 'relay' = 'pairing'
  try {
    abort.signal.throwIfAborted()
    session=await launchDedicated({root,profile,ephemeral:!!options.ephemeral,chromePath:options['chrome-path'],signal:abort.signal})
    // The owned process supervises close/disconnect and child exit separately.
    // A settled promise also catches termination immediately before this await.
    void session.lifecycle.ended.then(endSession)
    abort.signal.throwIfAborted()
    runtimeStage='pairing'
    const token=await credential(root,server,profile,abort.signal)
    abort.signal.throwIfAborted()
    runtimeStage='runtime-setup'
    const previews=path.join(session.runPath,'previews')
    runtime=new NativeRuntime(session.context,session.instanceId,previews,server,options.passkeyDetection!==false,options.screenshotMaxEdge)
    // Register each plugin immediately, so an interruption/failure during the
    // next factory cannot orphan the preceding plugin's resources.
    const data=await createDataPlugin(runtime,{directory:path.join(session.runPath,'data'),downloads:session.downloads,serverOrigin:server,allowInsecureLoopback:new URL(server).protocol==='http:',onSourceCleanupFailure:()=>{
      console.error('Download cleanup could not be verified; closing the owned browser to bound private spool retention. No website action was replayed.');
      requestStop('owner-close');
    }})
    runtime.plugins.push(data)
    abort.signal.throwIfAborted()
    runtime.plugins.push(createForwardPlugin({serverUrl:server}))
    // Recordings' files go to the data store as downloads of the agent session that made them.
    runtime.plugins.push(createProfilingPlugin(runtime,{directory:path.join(session.runPath,'profiles'),files:{adopt:(scope,source,file)=>data.adoptFile(scope,source,file)}}))
    // After the plugins: a browser session's Chrome that starts later hands each plugin its
    // download spool. An unreadable registry leaves sessions off; the default session works.
    try {
      sessions=await BrowserSessions.open({root,profile,directory:path.join(root,'sessions',path.basename(session.profile)),ephemeral:!!options.ephemeral,chromePath:options['chrome-path'],runtime,signal:abort.signal,log:line=>console.error(line)})
      runtime.sessions=sessions
    } catch(error) {
      abort.signal.throwIfAborted()
      console.error(`Browser sessions are unavailable for profile ${profile}: ${error instanceof Error?error.message:'unknown error'} The default session works as usual.`)
    }
    relay=new Relay(runtime,server,token,previews,!!options.liveView)
    abort.signal.throwIfAborted()
    runtimeStage='local-control'
    local=net.createServer(socket=> {
      clients.add(socket); socket.once('close',()=>clients.delete(socket))
      socket.setTimeout(2000,()=>socket.destroy()); let data='', handled=false
      socket.on('data',chunk=> {
        if(handled)return
        data+=chunk.toString(); if(data.length>1024){socket.destroy();return} if(!data.includes('\n'))return
        handled=true
        void (async()=> {
          const cmd=JSON.parse(data).command
          if(cmd==='pause')await relay!.pause()
          else if(cmd==='resume')relay!.resume()
          else if(cmd==='stop') { socket.end('{"state":"stopping"}\n'); requestStop('local-stop'); return }
          else if(cmd!=='status')throw new Error('Invalid command')
          socket.end(JSON.stringify({...relay!.health(),instanceId:session!.instanceId,profile,version:CLI_VERSION,protocol:3,...(sessions?{browserSessions:sessions.summary()}:{})})+'\n')
        })().catch(()=>socket.destroy())
      })
    })
    stopControl=await listenControl(local,root,controlPath)
    abort.signal.throwIfAborted()
    // A named profile reopens the tabs saved when it last stopped, now that the runtime
    // tracks and guards every page. Ephemeral profiles start blank and save nothing.
    runtimeStage='restore-tabs'
    let restored:string|undefined
    const browser=session.context.browser()
    if(!options.ephemeral&&browser) {
      tabs=new OpenTabsRecorder(session.profile,profile)
      restored=await restoreTabs(tabs,{browser,opener:runtime.engine,profile,reopen:options.restoreTabs!==false,signal:abort.signal,startupPage:session.startupPage,chromeOpenedTabs:session.chromeOpenedTabs})
      abort.signal.throwIfAborted()
    }
    starting=false
    console.error(`Dedicated Chrome running (${profile}). Local controls: browser-mcp browser pause|resume|status|stop --profile ${profile}. Ctrl-C closes all browsers started by this command.`)
    if(restored) console.error(restored)
    runtimeStage='relay'
    await relay.start()
  } catch (error) {
    // Work interrupted by a known stop/exit can throw a transport error instead
    // of AbortError. The lifecycle report, not that secondary exception, decides
    // whether this is a normal exit or an unexpected browser failure.
    if (session) {
      if (!session.lifecycle.hasEnded && !abort.signal.aborted) failure = runtimeStage==='local-control'
        ? controlFailure('local-control',error)
        : new Error(`Browser runtime failed; stage=${runtimeStage} reason=operation-failed (private details suppressed). Check local setup and server availability before restarting; do not delete profile data.`)
    } else if (error !== abort.signal.reason && !(abort.signal.aborted && error instanceof Error && error.name === 'AbortError')) failure = error
  } finally {
    try { await close() } catch (error) { cleanupFailure = error }
    finally { groupSignal.removeEventListener('abort',groupStop) }
  }
  if (session) {
    const result = await session.lifecycle.report()
    // Prefer the original child/lifecycle cause over downstream Playwright errors
    // from a closed context. Never let a cleanup rejection mask that cause.
    if (result.failed) failure = new Error(result.summary)
    else console.error(result.summary)
  }
  if (failure && cleanupFailure) throw new AggregateError([failure,cleanupFailure], `${failure instanceof Error ? failure.message : 'Browser failed'}\n${cleanupFailure instanceof Error ? cleanupFailure.message : 'Cleanup failed'}`)
  if (failure) throw failure
  if (cleanupFailure) throw cleanupFailure
}
