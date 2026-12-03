import fs from 'node:fs/promises'
import { constants, type Stats } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import net from 'node:net'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { assertControlSocketPath } from './control-path'

export function controlSocketPath(root: string, profile: string): string {
  return path.join(root, `control-${createHash('sha256').update(profile).digest('hex').slice(0,16)}.sock`)
}
const code = (e: unknown) => (e as NodeJS.ErrnoException).code
const fail = (file: string, reason: string): never => { throw new Error(`Recovery refused: ${reason}: ${file}. Stop the prior host and Chrome, verify ownership and retry browser recover; do not blindly delete artifacts.`) }
async function directories(directory: string) {
  let cursor = path.parse(directory).root
  for (const part of directory.slice(cursor.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part)
    const s = await fs.lstat(cursor)
    if (!s.isDirectory() || s.isSymbolicLink()) fail(cursor, 'unsafe directory ancestor')
  }
}
async function privateDir(directory: string) {
  await directories(directory)
  const s = await fs.lstat(directory)
  if (s.uid !== process.getuid?.() || (s.mode & 0o777) !== 0o700) fail(directory, 'directory must be owned by current user with mode 0700')
}
async function artifact(file: string, socket = false): Promise<Stats | undefined> {
  let s: Stats
  try { s = await fs.lstat(file) } catch(e) { if (code(e) === 'ENOENT') return; throw e }
  if (s.isSymbolicLink() || !(socket ? s.isSocket() : s.isFile()) || s.nlink !== 1 || s.uid !== process.getuid?.() || (s.mode & 0o077) !== 0) fail(file, 'unsafe artifact type, links, owner or permissions')
  return s
}
function dead(pid: number, file: string) {
  try { process.kill(pid, 0) } catch(e) { if (code(e) === 'ESRCH') return; fail(file, `cannot prove PID ${pid} absent (${code(e)})`) }
  fail(file, `PID ${pid} exists (including possible PID reuse)`)
}
export async function assertProfileStopped(profile: string): Promise<void> {
  // ps gives untruncated arguments on both supported platforms. Refuse any
  // matching profile, even an unrelated process: false positives are safe.
  let stdout: string
  try { ({ stdout } = await promisify(execFile)('ps', ['-axww', '-o', 'pid=,command='], { timeout: 5000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } })) } catch { return fail(profile, 'process scan failed or was truncated') }
  const lines = stdout.trim().split('\n')
  if (!lines.length || lines.some(line => !/^\s*\d+\s+\S/.test(line))) fail(profile, 'uncertain process scan')
  for (const line of lines) {
    const pid = Number(line.trim().split(/\s+/, 1)[0])
    if (pid !== process.pid && (line.includes(profile) || /(?:chrome|chromium)/i.test(line) && /--user-data-dir(?:\s|=)/.test(line) && !line.includes('--user-data-dir=/'))) {
      fail(profile, `possible surviving profile process: PID ${pid}`)
    }
  }
  const singleton = path.join(profile, 'SingletonLock')
  let s: Stats
  try { s = await fs.lstat(singleton) } catch(e) { if (code(e) === 'ENOENT') return; throw e }
  if (!s.isSymbolicLink() || s.uid !== process.getuid?.()) fail(singleton, 'unrecognized Chromium singleton lock')
  const target = await fs.readlink(singleton), match = /^(.*)-(\d+)$/.exec(target)
  if (!match || match[1] !== os.hostname() || !Number.isSafeInteger(Number(match[2])) || Number(match[2]) <= 0) fail(singleton, 'foreign or unrecognized Chromium owner')
  dead(Number(match![2]), singleton)
}
async function refusedSocket(file: string) {
  assertControlSocketPath(file)
  await new Promise<void>((resolve, reject) => {
    const socket = net.createConnection(file)
    const finish = (error?: Error) => { socket.destroy(); error ? reject(error) : resolve() }
    socket.setTimeout(1000, () => finish(new Error(`Recovery refused: socket probe timed out: ${file}`)))
    socket.once('connect', () => finish(new Error(`Recovery refused: live control listener: ${file}`)))
    socket.once('error', e => code(e) === 'ECONNREFUSED' ? finish() : finish(new Error(`Recovery refused: uncertain socket probe (${code(e)}): ${file}`)))
  })
}
function same(a: Stats | undefined, b: Stats | undefined) {
  return a === undefined ? b === undefined : b !== undefined && a.dev === b.dev && a.ino === b.ino && a.ctimeMs === b.ctimeMs && a.size === b.size && a.mode === b.mode && a.uid === b.uid
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** Read a runtime.lock and check its schema and exact profile directory; returns its owner and raw text. */
async function readLock(lock: string, profile: string, original: Stats, handle: fs.FileHandle) {
  if (original.size > 16384) fail(lock, 'oversized lock')
  if (!same(original, await handle.stat())) fail(lock, 'lock changed while opening')
  const raw = await handle.readFile('utf8')
  let owner: any
  try { owner = JSON.parse(raw) } catch { fail(lock, 'invalid lock JSON') }
  if (!owner || typeof owner !== 'object' || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || owner.profile !== profile || typeof owner.ephemeral !== 'boolean' || !['nonce','instanceId'].every(k => typeof owner[k] === 'string' && UUID.test(owner[k]))) fail(lock, 'invalid lock schema or mismatched exact profile (legacy 0.3.5 fields required)')
  return { owner: owner as { pid: number }, raw }
}
/**
 * The stale run locks of a profile's isolated browser sessions (browser-sessions.ts), each in
 * sessions/<profile>/<session-id>/runtime.lock: removed only when its owner process and every
 * Chrome of that session's profile are gone, like the profile's own lock. Profile data stays.
 */
async function recoverSessionLocks(root: string, name: string): Promise<number> {
  const parent = path.join(root, 'sessions', name)
  try { await fs.lstat(parent) } catch (e) { if (code(e) === 'ENOENT') return 0; throw e }
  await privateDir(root); await privateDir(path.join(root, 'sessions')); await privateDir(parent)
  let recovered = 0
  for (const entry of await fs.readdir(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || !UUID.test(entry.name)) continue
    const profile = path.join(parent, entry.name), lock = path.join(profile, 'runtime.lock')
    await privateDir(profile)
    const original = await artifact(lock)
    if (!original) continue
    const handle = await fs.open(lock, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const { owner, raw } = await readLock(lock, profile, original, handle)
      dead(owner.pid, lock); await assertProfileStopped(profile)
      await privateDir(profile)
      if (!same(original, await handle.stat()) || !same(original, await artifact(lock)) || await fs.readFile(lock, 'utf8') !== raw) fail(lock, 'lock changed during liveness probe')
      dead(owner.pid, lock)
      await fs.unlink(lock)
      recovered++
    } finally { await handle.close() }
  }
  return recovered
}
export async function recoverProfile(root: string, name: string): Promise<{ sessionLocks: number }> {
  if (!['linux', 'darwin'].includes(process.platform)) throw new Error('Recovery is supported only on Linux and macOS')
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(name)) throw new Error('Profile must be a simple name, not a path')
  root = path.resolve(root)
  const profile = path.join(root, 'profiles', name), lock = path.join(profile, 'runtime.lock'), socket = controlSocketPath(root, name)
  // Never probe a truncated name or remove artifacts at an unsupported path.
  assertControlSocketPath(socket)
  try {
    await privateDir(root); await privateDir(path.join(root, 'profiles')); await privateDir(profile)
    const original = await artifact(lock), originalSocket = await artifact(socket, true)
    if (!original) {
      if (originalSocket) fail(socket, `socket has no provenance because ${lock} is absent`)
    } else {
      const handle = await fs.open(lock, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const { owner, raw } = await readLock(lock, profile, original, handle)
        const validate = async () => {
          await privateDir(root); await privateDir(path.join(root, 'profiles')); await privateDir(profile)
          dead(owner.pid, lock); await assertProfileStopped(profile)
          if (!same(original, await artifact(lock)) || await fs.readFile(lock, 'utf8') !== raw || !same(originalSocket, await artifact(socket, true))) fail(lock, `artifact identity changed (socket ${socket})`)
          if (originalSocket) await refusedSocket(socket)
          dead(owner.pid, lock)
          if (!same(original, await handle.stat()) || !same(original, await artifact(lock)) || !same(originalSocket, await artifact(socket, true))) fail(lock, 'artifact identity changed during liveness probe')
        }
        await validate()
        if (originalSocket) await fs.unlink(socket)
        // Keep lock provenance until the socket is removed. Recheck before unlink.
        dead(owner.pid, lock)
        if (!same(original, await handle.stat()) || !same(original, await artifact(lock))) fail(lock, 'lock changed before unlink')
        await fs.unlink(lock)
      } finally { await handle.close() }
    }
  } catch(e) { throw new Error(`Cannot recover profile ${profile} (lock ${lock}, socket ${socket}): ${(e as Error).message}`) }
  try { return { sessionLocks: await recoverSessionLocks(root, name) } }
  catch(e) { throw new Error(`Cannot recover the browser sessions of profile ${name} (${path.join(root, 'sessions', name)}): ${(e as Error).message}`) }
}
