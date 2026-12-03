import { spawn } from 'node:child_process'
import net from 'node:net'
import fs from 'node:fs/promises'
import path from 'node:path'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core'
import { onceAsync } from './cleanup'
import { randomUUID } from 'node:crypto'
import { ChromeLifecycle, type ChromeFailureReason } from './chrome-lifecycle'
import { installDownloadGuard, type DownloadGuard } from './download-guard'
import { createMinimizedWindow, openBackgroundTab } from './open-tab'

const STARTUP_MS = 30_000
const CLOSE_MS = 2_000
const GRACEFUL_EXIT_MS = 30_000

/** Reserve only on loopback, then release immediately before the owned spawn. */
export async function allocateChromePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    const timer = setTimeout(() => { server.close(); reject(new Error('Chrome port allocation timed out')) }, STARTUP_MS)
    server.once('error', error => { clearTimeout(timer); reject(error) })
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(error => {
        clearTimeout(timer)
        if (error) reject(error)
        else if (!address || typeof address === 'string' || !address.port) reject(new Error('Invalid Chrome port allocation'))
        else resolve(address.port)
      })
    })
  })
}

export function ownedChromeArgs(profile: string, port: number, background = false): string[] {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Chrome requires a nonzero TCP port')
  return [
    `--user-data-dir=${profile}`,
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${port}`,
    '--no-first-run', '--no-default-browser-check',
    // chrome://flags/#enable-webmcp-testing maps to WebMCP in Chrome 153+,
    // WebMCPTesting in earlier builds. Include the older CDP feature gate too.
    // Match Playwright's capture surface feature for background/headed targets.
    // The legacy surface can wait indefinitely for paint on a background tab.
    // Do not work around capture failure by stealing focus or replaying capture.
    '--enable-features=WebMCP,WebMCPTesting,DevToolsWebMCPSupport,CDPScreenshotNewSurface',
    // Preserve the dedicated profile's previous extension and sync isolation.
    '--disable-extensions', '--disable-component-extensions-with-background-pages', '--disable-sync',
    // The CLI reopens a named profile's saved tabs itself, after a crash too (tab-restore.ts).
    // Chrome's own "Restore pages?" offer would open them a second time.
    '--hide-crash-restore-bubble',
    ...(background
      // An isolated browser session's Chrome (browser-sessions.ts) starts without a window, so
      // it neither comes to the front nor reopens pages before the runtime's guards are in place.
      // With --restore-last-session it still keeps the cookies that last only until the browser
      // closes ("session cookies") across its own restarts; it reopens no tabs while it starts
      // without a window. It keeps running without windows until it is closed.
      ? ['--no-startup-window', '--restore-last-session']
      : ['about:blank']),
  ]
}

/** Accept only an exact endpoint announcement from this child's stderr. */
export function chromeEndpointFromLine(line: string, port: number): string | undefined {
  const match = /^DevTools listening on (ws:\/\/127\.0\.0\.1:([1-9][0-9]*)\/devtools\/browser\/[a-zA-Z0-9-]+)\r?$/.exec(line)
  return match && Number(match[2]) === port ? match[1] : undefined
}

async function bounded<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Owned Chrome operation timed out')), ms)
    })])
  } finally { clearTimeout(timer) }
}

export async function launchOwnedChrome(options: {
  executablePath: string; profile: string; runPath: string; signal?: AbortSignal; lifecycle?: ChromeLifecycle
  /** An isolated browser session's Chrome: no startup window; its first page opens minimized in the background. */
  background?: boolean
}): Promise<{ context: BrowserContext; close: () => Promise<void>; lifecycle: ChromeLifecycle; downloads: DownloadGuard; startupPage: Page; chromeOpenedTabs: number }> {
  const lifecycle = options.lifecycle ?? new ChromeLifecycle({ profile: 'standalone', instanceId: randomUUID() })
  options.signal?.throwIfAborted()
  // Keep Playwright's download artifact lookup aligned with the download guard's
  // private spool. The lifecycle owns runPath and removes this child directory with it.
  const artifactsDir = path.join(options.runPath, 'chrome-downloads')
  let port: number, child: ReturnType<typeof spawn>
  try {
    lifecycle.setStage('artifacts')
    await fs.mkdir(artifactsDir, { mode: 0o700 })
    options.signal?.throwIfAborted()
    lifecycle.setStage('port')
    port = await allocateChromePort()
    options.signal?.throwIfAborted()
    lifecycle.setStage('spawn')
    child = spawn(options.executablePath, ownedChromeArgs(options.profile, port, options.background === true), {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
  } catch {
    options.signal?.throwIfAborted()
    lifecycle.fail('preparation-failed')
    throw new Error((await lifecycle.report()).summary)
  }
  lifecycle.setPid(child.pid)
  let exited = false
  let browser: Browser | undefined
  let downloads: DownloadGuard | undefined
  let closing = false
  let resolveExit!: () => void
  const exit = new Promise<void>(resolve => { resolveExit = resolve })
  let rejectStartup!: (error: Error) => void
  const failed = new Promise<never>((_, reject) => { rejectStartup = reject })
  // Install observers synchronously after spawn, before any await.
  child.once('exit', (code, signal) => {
    lifecycle.childExited(code, signal)
    exited = true; resolveExit()
    rejectStartup(new Error('Owned Chrome exited before startup completed'))
  })
  child.on('error', () => {
    lifecycle.fail('spawn-failed')
    if (!child.pid) { exited = true; resolveExit() }
    rejectStartup(new Error('Could not start owned Chrome process'))
  })
  const streamsClosed = new Promise<void>(resolve => child.once('close', () => resolve()))
  // The failure promise can settle after successful startup.
  void failed.catch(() => {})
  const alive = () => !exited && child.exitCode === null && child.signalCode === null && !!child.pid
  const signalChild = (signal: NodeJS.Signals) => { if (alive()) child.kill(signal) }
  const close = onceAsync(async () => {
    closing = true
    // Disconnect commonly precedes the OS exit event. Give natural exit a bounded
    // grace period before cleanup can send signals or make the exit ambiguous.
    if (lifecycle.needsExitGrace && alive()) await bounded(exit, CLOSE_MS).catch(() => {})
    lifecycle.requestShutdown('owner-close')
    lifecycle.beginCleanup()
    // Cancel active downloads first. The guard keeps its session attached, so
    // routing stays pinned to the private spool until the browser exits.
    if (downloads) await bounded(downloads.stop(), CLOSE_MS).catch(() => {})
    // A CDP-connected Browser.close() only disconnects Playwright. Explicitly
    // request Browser.close over the existing transport; never reconnect here.
    const requestedClose = !!browser?.isConnected() && alive()
    if (requestedClose) {
      try {
        await bounded((async () => {
          const session = await browser!.newBrowserCDPSession()
          try { await session.send('Browser.close') } finally { await session.detach().catch(() => {}) }
        })(), CLOSE_MS)
      } catch { /* Shutdown often closes the transport before the reply. */ }
    }
    try {
      // Give an established browser time to flush its persistent profile.
      // Failed/aborted launches without CDP cannot close gracefully via CDP.
      if (requestedClose && alive()) await bounded(exit, GRACEFUL_EXIT_MS).catch(() => {})
      if (alive()) {
        signalChild('SIGTERM')
        try { await bounded(exit, CLOSE_MS) } catch {
          signalChild('SIGKILL')
          await bounded(exit, CLOSE_MS)
        }
      }
    } finally {
      if (browser) await bounded(browser.close(), CLOSE_MS).catch(() => {})
      // Exit precedes stdio close; retain the final bounded diagnostics, but do
      // not hang if a descendant inherited stderr.
      if (!alive()) await bounded(streamsClosed, CLOSE_MS).catch(() => {})
      child.stderr?.destroy()
      lifecycle.diagnostics.finish()
    }
    if (alive()) throw new Error('Owned Chrome did not exit; retain profile ownership')
  })
  let lineBuffer = '', droppingLine = false, endpointPending = true
  let resolveEndpoint!: (endpoint: string) => void
  const endpoint = new Promise<string>(resolve => { resolveEndpoint = resolve })
  const onData = (chunk: string) => {
    lifecycle.diagnostics.push(chunk)
    if (!endpointPending) return
    // Endpoint discovery is independent of diagnostics. Bound partial input and
    // discard the entire oversized line, including any endpoint-looking suffix.
    let offset = 0
    while (offset < chunk.length) {
      const newline = chunk.indexOf('\n', offset)
      const end = newline === -1 ? chunk.length : newline
      if (!droppingLine) {
        if (lineBuffer.length + end - offset > 16_384) { lineBuffer = ''; droppingLine = true }
        else lineBuffer += chunk.slice(offset, end)
      }
      if (newline === -1) break
      if (!droppingLine) {
        const url = chromeEndpointFromLine(lineBuffer, port)
        if (url) {
          endpointPending = false; lineBuffer = ''; resolveEndpoint(url); return
        }
        else if (lineBuffer.startsWith('DevTools listening on ')) {
          endpointPending = false; lineBuffer = ''
          lifecycle.fail('unexpected-endpoint')
          rejectStartup(new Error('Owned Chrome announced an unexpected debugging endpoint'))
          return
        }
      }
      lineBuffer = ''; droppingLine = false; offset = newline + 1
    }
  }
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', onData)
  const onAbort = () => { if (!lifecycle.hasEnded) lifecycle.requestShutdown('group-stop'); rejectStartup(new Error('Owned Chrome startup aborted')) }
  const onDisconnect = () => {
    lifecycle.disconnected()
    rejectStartup(new Error('Owned Chrome transport/context disconnected'))
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })
  if (options.signal?.aborted) onAbort()
  const deadline = Date.now() + STARTUP_MS
  let failureReason: ChromeFailureReason = 'timeout'
  const stage = <T>(work: Promise<T>) => bounded(Promise.race([work, failed]), Math.max(1, deadline - Date.now()))
  try {
    lifecycle.setStage('endpoint')
    const url = await stage(endpoint)
    lifecycle.setStage('connection'); failureReason = 'connection-failed'
    const connection = chromium.connectOverCDP(url, {
      isLocal: true, artifactsDir,
      timeout: Math.max(1, deadline - Date.now()),
    }).then(async connected => {
      browser = connected
      lifecycle.setVersion(connected.version())
      connected.once('disconnected', onDisconnect)
      if (!connected.isConnected()) onDisconnect()
      if (closing) { await connected.close(); throw new Error('Owned Chrome startup cancelled') }
      return connected
    })
    await stage(connection)
    lifecycle.setStage('context'); failureReason = 'missing-context'
    const context = browser!.contexts()[0]
    if (!context) throw new Error('Owned Chrome has no default context')
    context.once('close', onDisconnect)
    failureReason = 'context-setup-failed'
    // Pin every download in this context to the same private spool Playwright
    // uses for Download.path(), before the context is exposed. A page-target
    // session would hand routing back to Chrome's normal Downloads folder when
    // its tab closes; see DownloadGuard.
    const guard = await stage(installDownloadGuard(context, artifactsDir))
    downloads = guard
    if (closing) throw new Error('Owned Chrome startup cancelled')
    // Match Playwright's serviceWorkers:'block' registration semantics. This
    // does not modify navigator.webdriver or disable the browser sandbox.
    await stage(context.addInitScript("if (navigator.serviceWorker) navigator.serviceWorker.register = async () => { console.warn('Service Worker registration blocked by Playwright'); };"))
    lifecycle.setStage('webdriver'); failureReason = 'missing-blank-page'
    // A Chrome without a startup window gets its first page now, in a minimized window in the
    // background, after the guards above: like every later tab, it never takes focus.
    const page = options.background
      ? await stage(openBackgroundTab(context, true, Math.max(1, deadline - Date.now()), () => createMinimizedWindow(context)))
      : context.pages().find(page => page.url() === 'about:blank')
    if (!page) throw new Error('Owned Chrome did not open the initial blank page')
    // Tabs Chrome opened itself during startup, before this connection: its own session
    // restore or pinned tabs (see tab-restore.ts). Counted now, before the user can open any.
    const chromeOpenedTabs = context.pages().filter(other => other !== page).length
    failureReason = 'webdriver-check-failed'
    if (await stage(page.evaluate(() => navigator.webdriver)) !== false) {
      throw new Error('Owned Chrome unexpectedly exposes navigator.webdriver=true')
    }
    options.signal?.throwIfAborted()
    if (!alive() || lifecycle.hasEnded) throw new Error('Owned Chrome ended during startup')
    lifecycle.started()
    return { context, close, lifecycle, downloads: guard, startupPage: page, chromeOpenedTabs }
  } catch {
    // Never propagate Playwright errors: their call logs include private endpoints.
    if (!options.signal?.aborted && !lifecycle.hasEnded) lifecycle.fail(Date.now() >= deadline ? 'timeout' : failureReason)
    let cleanupFailed = false
    try { await close() } catch { cleanupFailed = true }
    const result = await lifecycle.report()
    if (result.failed || cleanupFailed) throw new Error(`${result.summary}${cleanupFailed ? ' Chrome cleanup failed; retain profile ownership.' : ''}`)
    options.signal?.throwIfAborted()
    throw new Error(result.summary)
  } finally {
    options.signal?.removeEventListener('abort', onAbort)
    // Keep the bounded allowlisting listener for the complete child lifetime.
  }
}
