import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import type { BrowserContext } from 'playwright-core'
import { launchOwnedChrome } from './owned-chrome'
import { cleanupSteps, onceAsync } from './cleanup'
import { assertProfileStopped } from './recovery'
import { ChromeLifecycle } from './chrome-lifecycle'
export function installationRoot() { return path.join(os.homedir(), '.browser-mcp') }
export async function privateDirectory(directory: string) {
  const absolute = path.resolve(directory)
  let cursor = path.parse(absolute).root
  for (const piece of absolute.slice(cursor.length).split(path.sep)) {
    cursor = path.join(cursor,piece)
    try { await fs.mkdir(cursor,{mode:0o700}) } catch(e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e }
    const stat = await fs.lstat(cursor)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Unsafe directory path')
  }
  const stat = await fs.stat(absolute)
  if (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())) throw new Error('Private directory must be owned by current user with mode 0700')
  return absolute
}
export async function discoverChrome(override?: string): Promise<string> {
  const candidates = override ? [override] : process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', path.join(os.homedir(),'Applications/Google Chrome.app/Contents/MacOS/Google Chrome')] : process.platform === 'win32' ? [process.env.PROGRAMFILES,process.env['PROGRAMFILES(X86)'],process.env.LOCALAPPDATA].filter(Boolean).map(p => path.join(p!,'Google','Chrome','Application','chrome.exe')) : ['/usr/bin/google-chrome-stable','/usr/bin/google-chrome','/opt/google/chrome/chrome']
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate)) throw new Error('Chrome override must be an absolute executable path')
    try {
      const real = await fs.realpath(candidate), stat = await fs.stat(real)
      if (!stat.isFile()) continue
      // Discovery is filesystem discovery, not a second browser launch. Chrome's
      // --version process can stall under host load (and is not portable across
      // platforms); timing it out must not turn an installed browser into "missing".
      // Playwright's bounded launch below is the authoritative compatibility check.
      await fs.access(real, fs.constants.X_OK)
      return real
    } catch {}
  }
  throw new Error('Installed Chrome not found. Install stable Google Chrome or supply --chrome-path /absolute/path. No browser is downloaded automatically.')
}
export type LaunchOptions = {
  profile?: string; ephemeral?: boolean; chromePath?: string; root?: string; signal?: AbortSignal
  /**
   * An isolated browser session's Chrome (browser-sessions.ts): its own private profile
   * directory inside the root (never a profiles/<name> path), started in the background.
   * `profile` stays the CLI profile it belongs to, for messages and recovery.
   */
  browserSession?: { directory: string; label: string }
}
export async function launchDedicated(options: LaunchOptions = {}) {
  if (process.platform === 'win32') throw new Error('Windows browser host is not yet supported: private ACL validation has not been verified. Agent-only commands remain available.')
  const name = options.profile ?? 'default'
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(name)) throw new Error('Profile must be a simple name, not a path')
  const root = await privateDirectory(options.root ?? installationRoot())
  const session = options.browserSession
  if (session && (options.ephemeral || !path.isAbsolute(session.directory) || path.resolve(session.directory) !== session.directory || !session.directory.startsWith(`${root}${path.sep}`)))
    throw new Error('A browser session profile must be an absolute path inside the installation root')
  const profile = session ? session.directory : path.join(await privateDirectory(path.join(root,'profiles')),options.ephemeral ? `ephemeral-${randomUUID()}` : name)
  await privateDirectory(profile)
  const profileStat = await fs.lstat(profile)
  options.signal?.throwIfAborted()
  const lockPath = path.join(profile,'runtime.lock'), nonce = randomUUID(), instanceId = randomUUID()
  let lock
  try { lock = await fs.open(lockPath,'wx',0o600) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    if (session) throw new Error(`The profile of browser session ${JSON.stringify(session.label)} is already locked: ${lockPath}. After stopping the previous CLI of profile ${name} and its Chrome processes, run browser-mcp browser recover --profile ${name}. Recovery refuses live or uncertain owners; never blindly remove locks.`)
    throw new Error(`Profile already locked: ${lockPath}. Use a different --profile to launch another browser. After stopping the previous CLI and Chrome, run browser-mcp browser recover --profile ${name}. Recovery refuses live or uncertain owners; never blindly remove locks or sockets.`)
  }
  const lockStat = await lock.stat()
  const lifecycle = new ChromeLifecycle({root,profile:session ? `${name}/${session.label}` : name,instanceId})
  const onAbort = () => { if (!lifecycle.hasEnded) lifecycle.requestShutdown('group-stop') }
  options.signal?.addEventListener('abort',onAbort,{once:true})
  if (options.signal?.aborted) onAbort()
  const runPath = path.join(profile,`run-${instanceId}`)
  const manifest = { instanceId, profile, runPath, lockPath, ephemeral:!!options.ephemeral, ownedPaths:[runPath,...(options.ephemeral ? [profile] : [])] }
  let context: BrowserContext | undefined, launched = false, lockWritten = false
  let chrome: Awaited<ReturnType<typeof launchOwnedChrome>> | undefined
  let runStat: Awaited<ReturnType<typeof fs.lstat>> | undefined
  const verifyProfile = async () => {
    const stat = await fs.lstat(profile)
    if (await fs.realpath(profile) !== profile || !stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== profileStat.dev || stat.ino !== profileStat.ino || stat.uid !== profileStat.uid || (stat.mode & 0o077)) throw new Error('Profile directory ownership changed; retained owned paths')
  }
  const verifyLock = async () => {
    await verifyProfile()
    const stat = await fs.lstat(lockPath)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.dev !== lockStat.dev || stat.ino !== lockStat.ino || stat.uid !== lockStat.uid || (stat.mode & 0o077)) throw new Error('Profile lock ownership changed; retained owned paths')
    if (lockWritten) {
      const stored = JSON.parse(await fs.readFile(lockPath,'utf8'))
      if (stored.nonce !== nonce || stored.instanceId !== instanceId || stored.pid !== process.pid || stored.profile !== profile) throw new Error('Profile lock ownership changed; retained owned paths')
    }
  }
  const close = onceAsync(async () => {
    let stopped = !launched
    try { await cleanupSteps([
      ['Chrome close', async () => { if (chrome) { await chrome.close(); await assertProfileStopped(profile); stopped = true } }],
      ['Owned profile cleanup', async () => {
        // A rejected close/launch is not proof Chrome exited. Keep the lock if
        // an exact-profile process survives or the process scan is uncertain.
        if (!stopped) await assertProfileStopped(profile)
        await verifyLock()
        await cleanupSteps([
          ['Run directory', async () => {
            if (!runStat) return
            const stat = await fs.lstat(runPath)
            if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== runStat.dev || stat.ino !== runStat.ino || stat.uid !== runStat.uid) throw new Error('Run directory ownership changed; retained path')
            await fs.rm(runPath,{recursive:true,force:true})
          }],
          ['Profile lock', async () => { await verifyLock(); await fs.unlink(lockPath) }],
        ])
        if (options.ephemeral) { await verifyProfile(); await fs.rm(profile,{recursive:true,force:true}) }
      }],
    ]) } finally { options.signal?.removeEventListener('abort',onAbort); await lock.close() }
  })
  try {
    // Pin the inode until cleanup, so replacement cannot reuse its identity.
    await lock.writeFile(JSON.stringify({pid:process.pid,nonce,instanceId,profile,ephemeral:!!options.ephemeral}))
    lockWritten = true
    await fs.mkdir(runPath,{mode:0o700})
    runStat = await fs.lstat(runPath)
    await fs.writeFile(path.join(runPath,'ownership.json'),JSON.stringify(manifest),{flag:'wx',mode:0o600})
    options.signal?.throwIfAborted()
    lifecycle.setStage('discovery')
    let executablePath: string
    try { executablePath = await discoverChrome(options.chromePath) }
    catch {
      options.signal?.throwIfAborted()
      lifecycle.fail('chrome-not-found')
      throw new Error(`${(await lifecycle.report()).summary} Install stable Google Chrome or supply --chrome-path /absolute/path.`)
    }
    options.signal?.throwIfAborted()
    launched = true
    // The CLI owns signals and the child process. Playwright's persistent
    // launcher forces a debugging pipe, which enables navigator.webdriver.
    chrome = await launchOwnedChrome({executablePath,profile,runPath,signal:options.signal,lifecycle,background:!!session})
    context = chrome.context
    options.signal?.throwIfAborted()
    return { context,instanceId,profile,runPath,close,manifest,lifecycle,downloads:chrome.downloads,startupPage:chrome.startupPage,chromeOpenedTabs:chrome.chromeOpenedTabs }
  } catch(error) {
    let cleanupError: unknown
    try { await close() } catch (caught) { cleanupError = caught }
    // An abort immediately after acquisition must not hide an independently
    // observed child failure before startProfile receives the session.
    if (chrome && lifecycle.hasEnded) {
      const result = await lifecycle.report()
      if (result.failed) error = new Error(result.summary)
    }
    if (cleanupError) throw new AggregateError([error,cleanupError], `${error instanceof Error ? error.message : error}\n${cleanupError instanceof Error ? cleanupError.message : cleanupError}`)
    throw error
  }
}
