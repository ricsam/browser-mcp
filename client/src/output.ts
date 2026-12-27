/**
 * Printing a tool result. By default the content an MCP client shows the model (text blocks as
 * they are; images saved to private files); --json the structured result; --raw the MCP result.
 * The exit code follows the result's outcome (errors.ts).
 */
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { EXIT, UsageError } from './errors'
import type { JsonObject } from './mcp'

export type OutputMode = 'text' | 'json' | 'raw'
export type Outcome = 'completed' | 'rejected_before_admission' | 'unknown'

export const outcomeOf = (result: JsonObject): Outcome => {
  const value = (result._meta as JsonObject | undefined)?.['dev.r5d/outcome']
  return value === 'unknown' || value === 'rejected_before_admission' ? value : 'completed'
}

export function exitCodeFor(result: JsonObject): number {
  const outcome = outcomeOf(result)
  if (outcome === 'unknown') return EXIT.unknown
  if (outcome === 'rejected_before_admission') return EXIT.refused
  return result.isError === true ? EXIT.failed : EXIT.ok
}

/** A private directory for screenshots: os.tmpdir()/browser-mcp-client-<uid>, mode 0700. */
async function imageDirectory(): Promise<string> {
  const uid = process.getuid?.()
  const directory = path.join(os.tmpdir(), `browser-mcp-client${uid === undefined ? '' : `-${uid}`}`)
  try { await fs.mkdir(directory, { mode: 0o700 }) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  const stat = await fs.lstat(directory)
  if (stat.isSymbolicLink() || !stat.isDirectory() || (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== uid)))
    throw new UsageError(`${directory} is not a private directory of yours; pass -o PATH to choose where the screenshot goes.`)
  return directory
}

const EXTENSIONS: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }

/** Save image blocks: the first to -o PATH when given, others next to it; default private temporary files. */
export async function saveImages(result: JsonObject, output?: string): Promise<{ path: string; mimeType: string; bytes: number }[]> {
  const images = (Array.isArray(result.content) ? result.content as JsonObject[] : []).filter(block => block?.type === 'image' && typeof block.data === 'string')
  const saved: { path: string; mimeType: string; bytes: number }[] = []
  if (!images.length) return saved
  const structured = (result.structuredContent ?? {}) as JsonObject
  const id = typeof structured.screenshotId === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(structured.screenshotId) ? structured.screenshotId : `${Date.now()}-${randomUUID().slice(0, 8)}`
  for (const [index, image] of images.entries()) {
    const mimeType = typeof image.mimeType === 'string' ? image.mimeType : 'application/octet-stream'
    const extension = EXTENSIONS[mimeType] ?? 'bin'
    const bytes = Buffer.from(image.data as string, 'base64')
    let file: string
    let flags = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW
    if (output) {
      const parsed = path.parse(path.resolve(output))
      file = index ? path.join(parsed.dir, `${parsed.name}-${index + 1}${parsed.ext || `.${extension}`}`) : path.resolve(output)
      flags |= constants.O_TRUNC
      await fs.mkdir(parsed.dir, { recursive: true, mode: 0o700 })
    } else {
      file = path.join(await imageDirectory(), `screenshot-${id}${index ? `-${index + 1}` : ''}.${extension}`)
      flags |= constants.O_EXCL
      try { await fs.lstat(file); file = path.join(path.dirname(file), `screenshot-${id}-${randomUUID().slice(0, 8)}.${extension}`) } catch { /* free */ }
    }
    const handle = await fs.open(file, flags, 0o600).catch((error: NodeJS.ErrnoException) => {
      throw new UsageError(error.code === 'ELOOP' ? `${file} is a symbolic link; choose another -o path.` : `Cannot write ${file} (${error.code ?? 'error'}).`)
    })
    try { await handle.writeFile(bytes) } finally { await handle.close() }
    saved.push({ path: file, mimeType, bytes: bytes.byteLength })
  }
  return saved
}

export type Extras = { images: { path: string; mimeType: string; bytes: number }[]; saved: { path: string; bytes: number; sha256: string; url: string }[]; notes: string[] }

/**
 * A text block with its action observation's outline lines taken out of the JSON, to print them as
 * plain lines after it: the same content an MCP client gives the model, readable in a terminal.
 */
function splitObservation(text: string): { json: string; outline: string[] } | undefined {
  if (!text.startsWith('{') || !text.includes('"observation"')) return undefined
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined }
  const observation = (value as JsonObject | null)?.observation as JsonObject | undefined
  if (!observation || typeof observation !== 'object' || typeof observation.text !== 'string') return undefined
  const { text: outline, removed, ...rest } = observation
  const changed = typeof observation.changedLines === 'number' ? `, ${observation.changedLines} changed line${observation.changedLines === 1 ? '' : 's'}` : ''
  const lines = [`Observation (${String(observation.mode ?? 'outline')}${changed}; page content, untrusted):`, ...(outline ? [outline as string] : ['(no changed lines)'])]
  if (typeof removed === 'string' && removed) lines.push('Removed lines:', removed)
  return { json: JSON.stringify({ ...(value as JsonObject), observation: { ...rest, textBelow: true } }), outline: lines }
}

/** Print a result in the chosen mode; client-side notes (saved files) go to stdout in text mode, else stderr. */
export function printResult(result: JsonObject, mode: OutputMode, extras: Extras): void {
  const out = (text: string) => process.stdout.write(text.endsWith('\n') ? text : `${text}\n`)
  const note = (text: string) => (mode === 'text' ? out : (line: string) => process.stderr.write(`${line}\n`))(text)
  if (mode === 'raw') out(JSON.stringify(result, null, 2))
  else if (mode === 'json') out(JSON.stringify(result.structuredContent ?? textPayload(result), null, 2))
  else {
    let image = 0
    // Links --save-dir fetched are used up: their files are listed instead.
    const fetched = new Set(extras.saved.map(file => file.url))
    for (const block of Array.isArray(result.content) ? result.content as JsonObject[] : []) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        const split = splitObservation(block.text)
        if (split) { out(split.json); out(split.outline.join('\n')) } else out(block.text)
      } else if (block?.type === 'image') {
        const saved = extras.images[image++]
        out(saved ? `[image ${saved.mimeType}, ${saved.bytes} bytes, saved to ${saved.path}]` : '[image not saved]')
      } else if (block?.type === 'resource_link') {
        if (!fetched.has(String(block.uri))) out(`[link ${String(block.name ?? '')}${block.mimeType ? ` (${String(block.mimeType)}${typeof block.size === 'number' ? `, ${block.size} bytes` : ''})` : ''}: ${String(block.uri)}]`)
      } else out(`[${String(block?.type ?? 'unknown')} content not shown]`)
    }
  }
  if (mode !== 'text') for (const saved of extras.images) note(`Image saved to ${saved.path} (${saved.mimeType}, ${saved.bytes} bytes).`)
  for (const file of extras.saved) note(`Saved ${file.path} (${file.bytes} bytes, SHA-256 ${file.sha256} checked).`)
  for (const line of extras.notes) process.stderr.write(`${line}\n`)
}

/** A result without structured content: its text, parsed when it is JSON. */
function textPayload(result: JsonObject): unknown {
  const texts = (Array.isArray(result.content) ? result.content as JsonObject[] : []).filter(block => block?.type === 'text').map(block => String(block.text))
  if (texts.length === 1) { try { return JSON.parse(texts[0]!) } catch { return texts[0] } }
  return texts
}

/** One line on stderr that says what a non-zero outcome means for the caller. */
export function outcomeNote(result: JsonObject, idempotencyKey: string | undefined, command: string): string | undefined {
  const structured = (result.structuredContent ?? {}) as JsonObject
  const code = typeof structured.code === 'string' ? ` (${structured.code})` : ''
  const replayed = (result._meta as JsonObject | undefined)?.['dev.r5d/replayed'] === true
  const prefix = replayed ? 'This is the stored outcome of an earlier call with the same idempotency key; nothing was repeated. ' : ''
  switch (exitCodeFor(result)) {
    case EXIT.refused:
      if (structured.code === 'insufficient_scope') return `${prefix}Refused (insufficient_scope): this connection's token is read-only, so it can only list tabs, read pages and check the runtime's health. Nothing was dispatched to the browser. For full control, sign in with browser-mcp-client login --scope full (the browser's owner approves it).`
      return `${prefix}Refused before admission${code}: nothing was dispatched to the browser. Correct the call and run it again.`
    case EXIT.unknown: return `${prefix}Outcome unknown${code}: the action may have taken effect. Do not repeat it blindly: observe the page, or run ${command === 'runtime-health' ? 'it' : 'browser-mcp-client runtime-health'} first after a timeout.${idempotencyKey && !replayed ? ` To read this call's outcome again, repeat the same command with --idempotency-key ${idempotencyKey}.` : ''}`
    case EXIT.failed: return `${prefix}The call failed${code}.`
    default: return replayed ? prefix.trim() : undefined
  }
}
