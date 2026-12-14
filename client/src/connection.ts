/**
 * Which browser the client talks to: an MCP URL and an MCP token, from command-line options,
 * environment variables or a connection saved by `login`. Tokens never come from command
 * arguments; saved connections and token files must be private to the current user.
 */
import { constants, type Stats } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { UsageError } from './errors'
import type { McpEndpoint } from './mcp'

export type Globals = {
  connection?: string
  mcpUrl?: string
  tokenFile?: string
  agentSession?: string
}
export type Connection = McpEndpoint & {
  /** The saved connection used, if any. */
  name?: string
  /** Where the URL and the token came from, for `status`. */
  urlSource: string
  tokenSource: string
  /** What the token may do, as its prefix says (read-only tokens start with mcpr_); undefined when it is not a Browser MCP token format. */
  scope?: TokenScope
  /** When the token expires, if the saved connection recorded it. */
  expiresAt?: string
}
/** read: list tabs, read pages and check the runtime's health; full: every tool. */
export type TokenScope = 'read' | 'full'
/** A saved connection's file. Only url and token are required; files saved by older clients have no more. */
type Saved = { url: string; token: string; savedAt?: string; scope?: TokenScope; expiresAt?: string; browserName?: string; signedInWith?: 'browser-approval' | 'token' }
export type SavedDetails = Pick<Saved, 'scope' | 'expiresAt' | 'browserName' | 'signedInWith'>

const CONNECTION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const TOKEN = /^[A-Za-z0-9_-]{20,256}$/
const AGENT_SESSION = /^[A-Za-z0-9_-]{8,128}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])
export const DEFAULT_CONNECTION = 'default'

export const clientRoot = () => path.join(os.homedir(), '.browser-mcp', 'client')
export const connectionsDirectory = () => path.join(clientRoot(), 'connections')
export const connectionPath = (name: string) => path.join(connectionsDirectory(), `${name}.json`)
/** The path as people read it: under the home directory, with ~. */
export function displayPath(file: string): string {
  const home = os.homedir()
  return file === home || file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file
}

export function checkConnectionName(name: string): string {
  if (!CONNECTION_NAME.test(name)) throw new UsageError(`A connection name is 1 to 64 letters, digits, dots, hyphens or underscores, starting with a letter or digit, such as "work"; got ${JSON.stringify(name)}.`)
  return name
}

/** An MCP URL of one browser: https://<server>/b/<browser-id>/mcp (plain http only on this computer's loopback). */
export function checkMcpUrl(text: string): URL {
  let url: URL
  try { url = new URL(text.trim()) } catch { throw new UsageError(`Not a URL: ${JSON.stringify(text)}. Use the /b/<browser-id>/mcp URL the dashboard shows for the browser.`) }
  if (url.username || url.password) throw new UsageError('The MCP URL must not contain credentials.')
  if (url.search || url.hash) throw new UsageError('The MCP URL takes no query or fragment; never put a token in a URL.')
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) throw new UsageError('The MCP URL must use https (plain http only for a server on this computer, such as http://127.0.0.1).')
  const match = /\/b\/([^/]+)\/mcp$/.exec(url.pathname)
  if (!match || !UUID.test(match[1]!)) throw new UsageError(`The MCP URL must end with /b/<browser-id>/mcp, as the dashboard shows it; got ${url.pathname}.`)
  return url
}

export function checkToken(text: string, source: string): string {
  const token = text.trim().replace(/^Bearer\s+/i, '')
  if (!TOKEN.test(token)) throw new UsageError(`${source} does not hold an MCP token (20 to 256 letters, digits, - and _).`)
  return token
}

/** A Browser MCP token's scope, from its prefix: mcpr_ read-only, mcp_ full control. */
export function tokenScope(token: string): TokenScope | undefined {
  return /^mcpr_[A-Za-z0-9_-]{43}$/.test(token) ? 'read' : /^mcp_[A-Za-z0-9_-]{43}$/.test(token) ? 'full' : undefined
}
const savedScope = (saved: Saved | undefined): TokenScope | undefined => saved?.scope === 'read' || saved?.scope === 'full' ? saved.scope : undefined
export const describeScope = (scope: TokenScope | undefined) =>
  scope === 'read' ? 'read-only (list tabs, read pages, runtime health)' : scope === 'full' ? 'full control' : 'unknown'

/** A browser's ID and the server's origin, from its MCP URL. */
export function browserOf(url: URL): { origin: string; browserId: string } {
  return { origin: url.origin, browserId: /\/b\/([^/]+)\/mcp$/.exec(url.pathname)![1]!.toLowerCase() }
}

export function checkAgentSession(handle: string): string {
  if (!AGENT_SESSION.test(handle)) throw new UsageError('An agent session handle is 8 to 128 letters, digits, - and _, such as "review-1234".')
  return handle
}

/** Read a small file that only its owner may read or write (mode 0600), refusing symlinks. */
export async function readPrivateFile(file: string, maxBytes: number, what: string): Promise<string> {
  let handle: fs.FileHandle
  try { handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW) } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') throw new UsageError(`${what} ${displayPath(file)} does not exist.`)
    if (code === 'ELOOP') throw new UsageError(`${what} ${displayPath(file)} is a symbolic link; use the file itself.`)
    throw new UsageError(`Cannot read ${what.toLowerCase()} ${displayPath(file)} (${code ?? 'error'}).`)
  }
  try {
    const stat = await handle.stat()
    checkPrivate(stat, file, what)
    if (stat.size > maxBytes) throw new UsageError(`${what} ${displayPath(file)} is larger than ${maxBytes} bytes.`)
    return await handle.readFile('utf8')
  } finally { await handle.close() }
}

function checkPrivate(stat: Stats, file: string, what: string) {
  if (!stat.isFile()) throw new UsageError(`${what} ${displayPath(file)} is not a regular file.`)
  if (process.platform === 'win32') return
  if ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) throw new UsageError(`${what} ${displayPath(file)} must be yours and private: chmod 600 ${file}`)
}

/** Create a directory and its missing parents with mode 0700, refusing symlinks; it must end up private. */
export async function privateDirectory(directory: string): Promise<string> {
  const absolute = path.resolve(directory)
  const home = os.homedir()
  // Walk from the home directory when it contains the path, so other users' parents are only inspected.
  let cursor = absolute.startsWith(home + path.sep) ? home : path.parse(absolute).root
  for (const piece of absolute.slice(cursor.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, piece)
    try { await fs.mkdir(cursor, { mode: 0o700 }) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    const stat = await fs.lstat(cursor)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new UsageError(`Unsafe directory: ${displayPath(cursor)} is not a plain directory.`)
  }
  const stat = await fs.stat(absolute)
  if (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())) throw new UsageError(`${displayPath(absolute)} must be yours with mode 0700: chmod 700 ${absolute}`)
  return absolute
}

export async function loadSaved(name: string): Promise<Saved | undefined> {
  const file = connectionPath(checkConnectionName(name))
  try { await fs.lstat(file) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  const text = await readPrivateFile(file, 16_384, 'Saved connection')
  let saved: Saved
  try { saved = JSON.parse(text) } catch { throw new UsageError(`Saved connection ${displayPath(file)} is not valid JSON; run browser-mcp-client login --connection ${name} again.`) }
  if (!saved || typeof saved.url !== 'string' || typeof saved.token !== 'string') throw new UsageError(`Saved connection ${displayPath(file)} is incomplete; run browser-mcp-client login --connection ${name} again.`)
  return saved
}

/** Check that a connection can be saved here, before asking anyone to approve one. */
export async function checkCanSave(name: string): Promise<void> {
  if (process.platform === 'win32') throw new UsageError('Saving a connection needs private file permissions, which this client does not set up on Windows. Set BROWSER_MCP_URL and BROWSER_MCP_TOKEN (or BROWSER_MCP_TOKEN_FILE) instead.')
  checkConnectionName(name)
  await privateDirectory(connectionsDirectory())
}

/** Save a connection atomically: a private temporary file renamed over the connection's file. */
export async function saveConnection(name: string, url: URL, token: string, details: SavedDetails = {}): Promise<string> {
  if (process.platform === 'win32') throw new UsageError('Saving a connection needs private file permissions, which this client does not set up on Windows. Set BROWSER_MCP_URL and BROWSER_MCP_TOKEN (or BROWSER_MCP_TOKEN_FILE) instead.')
  const directory = await privateDirectory(connectionsDirectory())
  const file = path.join(directory, `${checkConnectionName(name)}.json`)
  const temporary = path.join(directory, `.${name}.${randomUUID()}.tmp`)
  const handle = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try {
    await handle.writeFile(JSON.stringify({ url: url.toString(), token, savedAt: new Date().toISOString(), ...details } satisfies Saved, null, 2) + '\n')
    await handle.sync()
  } catch (error) {
    await handle.close(); await fs.unlink(temporary).catch(() => {}); throw error
  }
  await handle.close()
  try { await fs.rename(temporary, file) } catch (error) { await fs.unlink(temporary).catch(() => {}); throw error }
  return file
}

export async function deleteConnection(name: string): Promise<string | undefined> {
  const file = connectionPath(checkConnectionName(name))
  let stat: Stats
  try { stat = await fs.lstat(file) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new UsageError(`${displayPath(file)} is not a regular file; remove it yourself if it is not needed.`)
  await fs.unlink(file)
  return file
}

export async function listConnections(): Promise<{ name: string; url?: string; savedAt?: string; scope?: TokenScope; expiresAt?: string; problem?: string }[]> {
  let names: string[]
  try { names = await fs.readdir(connectionsDirectory()) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
  const rows = []
  for (const file of names.filter(name => name.endsWith('.json')).sort()) {
    const name = file.slice(0, -5)
    if (!CONNECTION_NAME.test(name)) continue
    try {
      const saved = await loadSaved(name)
      rows.push({ name, url: saved?.url, savedAt: saved?.savedAt, scope: saved ? tokenScope(saved.token) ?? savedScope(saved) : undefined, expiresAt: typeof saved?.expiresAt === 'string' ? saved.expiresAt : undefined })
    } catch (error) { rows.push({ name, problem: error instanceof Error ? error.message : 'unreadable' }) }
  }
  return rows
}

/**
 * Resolve the connection. The URL and the token are each taken from the first that is set:
 * the option (--mcp-url, --token-file), the environment (BROWSER_MCP_URL; BROWSER_MCP_TOKEN_FILE,
 * then BROWSER_MCP_TOKEN), the saved connection (--connection, BROWSER_MCP_CONNECTION, else "default").
 */
export async function resolveConnection(globals: Globals, env: NodeJS.ProcessEnv = process.env): Promise<Connection> {
  const explicit = globals.connection ?? (env.BROWSER_MCP_CONNECTION || undefined)
  const name = checkConnectionName(explicit ?? DEFAULT_CONNECTION)
  const needSaved = !(globals.mcpUrl ?? env.BROWSER_MCP_URL) || !(globals.tokenFile ?? env.BROWSER_MCP_TOKEN_FILE ?? env.BROWSER_MCP_TOKEN)
  const saved = needSaved || explicit ? await loadSaved(name) : undefined
  if (explicit && !saved) throw new UsageError(`No saved connection named ${JSON.stringify(name)}. Save one with: browser-mcp-client login --connection ${name} --mcp-url <url>`)
  const savedLabel = `saved connection "${name}" (${displayPath(connectionPath(name))})`

  let url: URL, urlSource: string
  if (globals.mcpUrl) { url = checkMcpUrl(globals.mcpUrl); urlSource = '--mcp-url' }
  else if (env.BROWSER_MCP_URL) { url = checkMcpUrl(env.BROWSER_MCP_URL); urlSource = 'BROWSER_MCP_URL' }
  else if (saved) { url = checkMcpUrl(saved.url); urlSource = savedLabel }
  else throw new UsageError(noConnection())

  let token: string, tokenSource: string
  if (globals.tokenFile) { token = checkToken(await readPrivateFile(globals.tokenFile, 4096, 'Token file'), `Token file ${globals.tokenFile}`); tokenSource = `--token-file ${globals.tokenFile}` }
  else if (env.BROWSER_MCP_TOKEN_FILE) { token = checkToken(await readPrivateFile(env.BROWSER_MCP_TOKEN_FILE, 4096, 'Token file'), `BROWSER_MCP_TOKEN_FILE (${env.BROWSER_MCP_TOKEN_FILE})`); tokenSource = `BROWSER_MCP_TOKEN_FILE (${env.BROWSER_MCP_TOKEN_FILE})` }
  else if (env.BROWSER_MCP_TOKEN) { token = checkToken(env.BROWSER_MCP_TOKEN, 'BROWSER_MCP_TOKEN'); tokenSource = 'BROWSER_MCP_TOKEN' }
  else if (saved) { token = checkToken(saved.token, savedLabel); tokenSource = savedLabel }
  else throw new UsageError(noConnection())

  const fromSaved = saved && token === saved.token ? saved : undefined
  const scope = tokenScope(token) ?? savedScope(fromSaved)
  const expiresAt = typeof fromSaved?.expiresAt === 'string' ? fromSaved.expiresAt : undefined
  return { url, token, urlSource, tokenSource, ...(saved ? { name } : {}), ...(scope ? { scope } : {}), ...(expiresAt ? { expiresAt } : {}) }
}

const noConnection = () => [
  'No browser to connect to. Sign in with the browser\'s MCP URL, as the Browser MCP dashboard shows it:',
  '  browser-mcp-client login --mcp-url https://<server>/b/<browser-id>/mcp',
  'and have the browser\'s owner approve the code it shows in the dashboard. Or set BROWSER_MCP_URL and',
  'BROWSER_MCP_TOKEN (or BROWSER_MCP_TOKEN_FILE, a private file holding an MCP token from the dashboard).',
].join('\n')
