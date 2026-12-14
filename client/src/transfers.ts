/**
 * Moving bytes, which MCP clients leave to their shell: fetching a result's single-use download
 * links (--save-dir) with size and SHA-256 checks, and staging local files for a page's file
 * input (upload). Links and capabilities are accepted only from the connected server's origin.
 */
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { callTool, type CallContext } from './call'
import { RefusedError, UsageError } from './errors'
import type { JsonObject } from './mcp'
import { exitCodeFor } from './output'

const DOWNLOAD_PATH = /\/api\/native-data\/[A-Za-z0-9-]+\/download\/[A-Za-z0-9_-]{43}$/
const UPLOAD_PATH = /\/api\/native-data\/[A-Za-z0-9-]+$/
const MAX_FILE_BYTES = 256 * 1024 * 1024
const TRANSFER_TIMEOUT_MS = 120_000

type Link = { url: string; name: string; size: number; sha256: string }

/** Download links of a result: a download's own link, and those of its resources (exports, artifacts, screenshot files). */
export function linksOf(result: JsonObject): Link[] {
  const structured = (result.structuredContent ?? {}) as JsonObject
  const candidates: JsonObject[] = []
  if (typeof structured.url === 'string') candidates.push(structured)
  if (Array.isArray(structured.resources)) candidates.push(...structured.resources.filter((item): item is JsonObject => !!item && typeof item === 'object'))
  return candidates.flatMap(item => typeof item.url === 'string' && typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sha256) && Number.isSafeInteger(item.size)
    ? [{ url: item.url, name: String(item.bundleName ?? item.name ?? 'download'), size: item.size as number, sha256: item.sha256 }] : [])
}

function sameServer(url: string, server: URL, pattern: RegExp, what: string): URL {
  let parsed: URL
  try { parsed = new URL(url) } catch { throw new RefusedError(`The server returned a malformed ${what} URL.`) }
  if (parsed.origin !== server.origin || !pattern.test(parsed.pathname) || parsed.search || parsed.hash || parsed.username || parsed.password)
    throw new RefusedError(`The ${what} URL is not on the connected server (${server.origin}); nothing was transferred. If the server's public URL differs from the MCP URL you use, use the dashboard's MCP URL.`)
  return parsed
}

const safeName = (name: string) => {
  const base = path.basename(name.replaceAll('\\', '/')).replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_').replace(/^[.\s]+/, '').slice(0, 200)
  return base || 'download'
}

async function exclusive(directory: string, name: string): Promise<{ file: string; handle: fs.FileHandle }> {
  const parsed = path.parse(safeName(name))
  for (let n = 1; n < 1000; n++) {
    const file = path.join(directory, n === 1 ? parsed.base : `${parsed.name} (${n})${parsed.ext}`)
    try { return { file, handle: await fs.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600) } }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  throw new UsageError(`Too many files named like ${name} in ${directory}.`)
}

export type SavedFile = { path: string; bytes: number; sha256: string; url: string }

/**
 * Fetch every link of a result into a directory; each file is kept only when it matches its size
 * and SHA-256. One link's failure does not stop the others: it is reported in errors.
 */
export async function saveLinks(result: JsonObject, directory: string, server: URL, signal: AbortSignal): Promise<{ saved: SavedFile[]; errors: string[] }> {
  const links = linksOf(result)
  const saved: SavedFile[] = [], errors: string[] = []
  if (!links.length) return { saved, errors }
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  for (const link of links) {
    try { saved.push(await saveLink(link, directory, server, signal)) }
    catch (error) { errors.push(error instanceof Error ? error.message : String(error)) }
  }
  return { saved, errors }
}

async function saveLink(link: Link, directory: string, server: URL, signal: AbortSignal): Promise<SavedFile> {
  const url = sameServer(link.url, server, DOWNLOAD_PATH, 'download')
  if (link.size > MAX_FILE_BYTES) throw new RefusedError(`${link.name} is larger than 256 MiB.`)
  const { file, handle } = await exclusive(directory, link.name)
  let ok = false
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(TRANSFER_TIMEOUT_MS)]) })
    if (!response.ok || !response.body) throw new RefusedError(`Downloading ${link.name} failed with HTTP ${response.status}. A link works once and expires: reissue it with browser-mcp-client create-download (see the result's reissue) instead of repeating the action that made it.`)
    const hash = createHash('sha256')
    let bytes = 0
    for await (const chunk of Readable.fromWeb(response.body as never)) {
      bytes += (chunk as Buffer).byteLength
      if (bytes > link.size) throw new RefusedError(`${link.name} is larger than the result said; it was not kept.`)
      hash.update(chunk as Buffer)
      await handle.write(chunk as Buffer)
    }
    const sha256 = hash.digest('hex')
    if (bytes !== link.size || sha256 !== link.sha256) throw new RefusedError(`${link.name} does not match its size and SHA-256; it was not kept. Reissue the link with browser-mcp-client create-download.`)
    await handle.sync()
    ok = true
    return { path: file, bytes, sha256, url: link.url }
  } finally {
    await handle.close()
    if (!ok) await fs.unlink(file).catch(() => {})
  }
}

async function sha256Of(file: string): Promise<string> {
  const hash = createHash('sha256')
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try { for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk as Buffer) } finally { await handle.close() }
  return hash.digest('hex')
}

export type Staged = { path: string; fileId: string; size: number; sha256: string }

/**
 * Stage local files as uploads of this agent session: for each, an upload grant
 * (browser_create_upload), one HTTPS PUT of its bytes, then browser_transfer_status until it is
 * ready. A failure cancels what this call staged and stops; a refusal result is returned as it is.
 */
export async function stageFiles(context: CallContext, server: URL, files: string[], log: (line: string) => void): Promise<{ staged: Staged[]; refusal?: JsonObject }> {
  const staged: Staged[] = []
  const cancelStaged = async (extra?: string) => {
    for (const id of [...staged.map(item => item.fileId), ...(extra ? [extra] : [])]) await callTool(context, 'browser_cancel_transfer', { resourceId: id }, { readOnly: false }).catch(() => undefined)
  }
  const inputs = []
  for (const file of files) {
    const stat = await fs.stat(file).catch(() => { throw new UsageError(`${file} does not exist.`) })
    if (!stat.isFile()) throw new UsageError(`${file} is not a regular file.`)
    if (stat.size > MAX_FILE_BYTES) throw new UsageError(`${file} is larger than 256 MiB, the most one upload takes.`)
    inputs.push({ file: path.resolve(file), size: stat.size })
  }
  for (const { file, size } of inputs) {
    const sha256 = await sha256Of(file)
    const { result } = await callTool(context, 'browser_create_upload', { name: path.basename(file).slice(0, 200), size, sha256 }, { readOnly: false })
    const structured = (result.structuredContent ?? {}) as JsonObject
    const capability = structured.capability as JsonObject | undefined
    const resourceId = typeof structured.resourceId === 'string' ? structured.resourceId : undefined
    if (exitCodeFor(result) !== 0 || !capability || !resourceId) { await cancelStaged(); return { staged, refusal: result } }
    try {
      const url = sameServer(String(capability.url), server, UPLOAD_PATH, 'upload')
      const authorization = (capability.headers as JsonObject | undefined)?.Authorization
      if (capability.method !== 'PUT' || typeof authorization !== 'string' || !/^Bearer [A-Za-z0-9_-]{43}$/.test(authorization)) throw new RefusedError('The server returned an upload grant this client does not understand; nothing was sent.')
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        if ((await handle.stat()).size !== size) throw new UsageError(`${file} changed while it was staged.`)
        const response = await fetch(url, {
          method: 'PUT', headers: { Authorization: authorization, 'Content-Type': 'application/octet-stream' },
          body: Readable.toWeb(handle.createReadStream({ autoClose: false })) as never, duplex: 'half', redirect: 'error',
          signal: AbortSignal.any([context.signal, AbortSignal.timeout(TRANSFER_TIMEOUT_MS)]),
        } as RequestInit)
        await response.body?.cancel().catch(() => {})
        if (!response.ok) throw new RefusedError(`Sending ${path.basename(file)} failed with HTTP ${response.status}.`)
      } finally { await handle.close() }
      // The runtime receives the bytes from the server; wait until it holds all of them.
      const deadline = Date.now() + 60_000
      for (;;) {
        const { result: status } = await callTool(context, 'browser_transfer_status', { resourceId }, { readOnly: true })
        const state = ((status.structuredContent ?? {}) as JsonObject).state
        if (state === 'ready') break
        if (exitCodeFor(status) !== 0 || state === 'failed' || state === 'cancelled') throw new RefusedError(`Staging ${path.basename(file)} ended in state ${JSON.stringify(state ?? 'unknown')}.`)
        if (Date.now() > deadline) throw new RefusedError(`Staging ${path.basename(file)} did not finish within 60 seconds.`)
        await new Promise(resolve => setTimeout(resolve, 300))
      }
    } catch (error) {
      await cancelStaged(resourceId)
      if (staged.length) log(`Cancelled the ${staged.length} file(s) this command had staged before ${path.basename(file)}.`)
      throw error
    }
    staged.push({ path: file, fileId: resourceId, size, sha256 })
    log(`Staged ${path.basename(file)} (${size} bytes) as fileId ${resourceId}.`)
  }
  return { staged }
}
