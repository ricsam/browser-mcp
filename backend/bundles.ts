import { createHash, randomBytes } from 'node:crypto'

/**
 * One tar archive of several retained export/artifact resources, so an agent can fetch every file of
 * a result through one single-use link with one shell command (!736). The archive is a list of chunks
 * that share the members' retained bytes: only headers and padding are new memory. POSIX ustar, with
 * a pax `path` record for names longer than 100 bytes or outside printable ASCII, as GNU tar, bsdtar
 * (macOS) and busybox tar extract.
 */
export type BundleMember = { name: string; bytes: Uint8Array; mtimeMs: number }
export type Bundle = {
  /** Random, so every bundle gets a directory and archive name of its own. */
  id: string
  /** The archive's file name, `browser-mcp-<id>.tar`. */
  name: string
  /** The directory the command unpacks the files into, `browser-mcp-<id>`. */
  directory: string
  /** Each member's file name in the archive, in member order: its own name, made unique. */
  names: string[]
  chunks: Uint8Array[]
  size: number
  sha256: string
}
export class BundleTooLargeError extends Error { constructor(readonly size: number) { super('Bundle too large') } }

const BLOCK = 512
/** Shared padding and the end-of-archive marker (two zero blocks). Never written to. */
const ZEROS = new Uint8Array(2 * BLOCK)
/** ustar size and mtime fields hold 11 octal digits. */
const MAX_OCTAL = 8 ** 11 - 1
const encoder = new TextEncoder()
const NOT_PRINTABLE_ASCII = /[^\x20-\x7e]/

/**
 * Names on disk: each member's own name in Unicode NFC (libarchive, as macOS tar, writes NFC whatever
 * the archive holds), made unique without regard to case or normalization, as macOS and Windows file
 * systems compare names. A repeated name gets -2, -3 … before its extension.
 */
export function bundleNames(names: readonly string[]): string[] {
  const taken = new Set<string>()
  return names.map(original => {
    const name = original.normalize('NFC')
    let candidate = name
    for (let n = 2; taken.has(candidate.toLowerCase()); n++) {
      const dot = name.lastIndexOf('.')
      candidate = dot > 0 ? `${name.slice(0, dot)}-${n}${name.slice(dot)}` : `${name}-${n}`
    }
    taken.add(candidate.toLowerCase())
    return candidate
  })
}

const padding = (size: number) => ZEROS.subarray(0, (BLOCK - (size % BLOCK)) % BLOCK)
/** The ustar name field: printable ASCII, at most 100 bytes. A pax record carries the exact name. */
const headerName = (name: string) => encoder.encode(name.replace(/[^\x20-\x7e]/g, '_')).subarray(0, 100)

function header(name: Uint8Array, size: number, mtime: number, type: '0' | 'x'): Uint8Array {
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_OCTAL || mtime > MAX_OCTAL) throw new Error('Invalid tar entry')
  const block = new Uint8Array(BLOCK)
  const put = (offset: number, text: string) => block.set(encoder.encode(text), offset)
  block.set(name, 0)
  put(100, '0000600\0') // mode: readable by the extracting user only
  put(108, '0000000\0') // uid
  put(116, '0000000\0') // gid
  put(124, `${size.toString(8).padStart(11, '0')}\0`)
  put(136, `${mtime.toString(8).padStart(11, '0')}\0`)
  put(148, '        ') // checksum, counted as spaces
  put(156, type)
  put(257, 'ustar\0')
  put(263, '00')
  let sum = 0
  for (const byte of block) sum += byte
  put(148, `${sum.toString(8).padStart(6, '0')}\0 `)
  return block
}

/** A pax extended-header record `<length> <key>=<value>\n`, whose length counts its own digits. */
function paxRecord(key: string, value: string): Uint8Array {
  const body = ` ${key}=${value}\n`
  const bodyBytes = encoder.encode(body).byteLength
  let length = bodyBytes + String(bodyBytes).length
  if (String(length).length !== String(bodyBytes).length) length = bodyBytes + String(length).length
  return encoder.encode(`${length}${body}`)
}

/**
 * The tar archive of `members`, as chunks that share their bytes, with its size and SHA-256. Refuses
 * an archive larger than maxBytes before hashing anything.
 */
export async function tarBundle(members: readonly BundleMember[], maxBytes: number): Promise<Bundle> {
  const id = randomBytes(4).toString('hex')
  const names = bundleNames(members.map(member => member.name))
  const chunks: Uint8Array[] = []
  members.forEach((member, index) => {
    const name = names[index]!
    const mtime = Math.max(0, Math.floor(member.mtimeMs / 1000))
    if (encoder.encode(name).byteLength > 100 || NOT_PRINTABLE_ASCII.test(name)) {
      const record = paxRecord('path', name)
      chunks.push(header(headerName(`PaxHeader/${name}`), record.byteLength, mtime, 'x'), record, padding(record.byteLength))
    }
    chunks.push(header(headerName(name), member.bytes.byteLength, mtime, '0'), member.bytes, padding(member.bytes.byteLength))
  })
  chunks.push(ZEROS)
  const parts = chunks.filter(chunk => chunk.byteLength > 0)
  const size = parts.reduce((total, chunk) => total + chunk.byteLength, 0)
  if (size > maxBytes) throw new BundleTooLargeError(size)
  // Hash in slices so a large archive does not hold the event loop for long.
  const hash = createHash('sha256')
  let sinceYield = 0
  for (const chunk of parts) {
    hash.update(chunk)
    sinceYield += chunk.byteLength
    if (sinceYield >= 16 * 1024 * 1024) { sinceYield = 0; await new Promise(resolve => setImmediate(resolve)) }
  }
  return { id, name: `browser-mcp-${id}.tar`, directory: `browser-mcp-${id}`, names, chunks: parts, size, sha256: hash.digest('hex') }
}

export const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

/**
 * One ready-to-run POSIX shell command (sh, bash, zsh) that fetches a bundle's single-use link once,
 * checks the archive's SHA-256 with sha256sum (Linux) or shasum (macOS), unpacks it into a new
 * directory and removes the archive. It holds only server-made strings (the archive and directory
 * names, the URL and the hash), never a page-derived file name.
 */
export function bundleCommand(bundle: Pick<Bundle, 'name' | 'directory' | 'sha256'>, url: string): string {
  return [
    `curl --fail --silent --show-error --output ${bundle.name} ${shellQuote(url)}`,
    `echo '${bundle.sha256}  ${bundle.name}' | if command -v sha256sum >/dev/null; then sha256sum -c; else shasum -a 256 -c; fi`,
    `mkdir ${bundle.directory}`,
    `tar -xf ${bundle.name} -C ${bundle.directory}`,
    `rm ${bundle.name}`,
  ].join(' && ')
}

const formatSize = (bytes: number) => bytes < 1024 ? `${bytes} bytes` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`

/** Plain result text for a bundle: what the command does, the command on a line of its own, and what to do when the link is gone. */
export function bundleText(bundle: Pick<Bundle, 'directory'>, files: number, bytes: number, command: string, expiresAt: number, source: string): string {
  return [
    `All ${files} files (${formatSize(bytes)}) are also in one tar bundle. This one shell command fetches its single-use link (expires ${new Date(expiresAt).toISOString()}), checks the archive's SHA-256 and unpacks the files into ./${bundle.directory}/, each under the bundleName of its entry in resources:`,
    '',
    command,
    '',
    `If curl reports HTTP 404 or 410, get new links for all of them with one browser_create_download call using bundle.reissue.arguments and a fresh idempotency key. Never repeat ${source} to get the files again.`,
  ].join('\n')
}
