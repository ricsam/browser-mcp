#!/usr/bin/env node
import { createInterface } from 'node:readline/promises'
import { readFile } from 'node:fs/promises'
import { fstatSync, type Stats } from 'node:fs'
import os from 'node:os'
import { closest, missingRequired, parseGlobals, parseToolArgs, type Options } from './args'
import { callTool, describeFailure, type CallContext } from './call'
import { aliasesOf, buildCatalog, commandName, type Catalog, type Command } from './commands'
import { checkAgentSession, checkCanSave, checkConnectionName, checkMcpUrl, checkToken, connectionPath, DEFAULT_CONNECTION, deleteConnection, describeScope, displayPath, listConnections, readPrivateFile, resolveConnection, saveConnection, tokenScope, type Connection, type TokenScope } from './connection'
import { EXIT, exitCodeOf, UsageError } from './errors'
import { guide } from './guide'
import { commandHelp, toolsList, topHelp } from './help'
import { McpClient, McpError, type JsonObject } from './mcp'
import { isAppOnlyTool, READ_SCOPE_TOOLS } from '../../shared/browser-tools'
import { exitCodeFor, outcomeNote, printResult, saveImages, type OutputMode } from './output'
import { signInWithBrowser } from './signin'
import { linksOf, saveLinks, stageFiles, type SavedFile } from './transfers'
import { CLIENT_VERSION } from './version'

const BIN = 'browser-mcp-client'
const CLIENT_INFO = { name: BIN, version: CLIENT_VERSION }

const COMMAND_HELP: Record<string, string> = {
  login: `Usage: ${BIN} login [--connection NAME] [--mcp-url URL] [--scope read|full] [--name NAME] [--expires-in-days N]
       ${BIN} login [--connection NAME] [--mcp-url URL] --with-token [--no-verify]

Save a connection: the MCP URL of one browser (https://<server>/b/<browser-id>/mcp, as the dashboard
shows it) and an MCP token for it, in ~/.browser-mcp/client/connections/NAME.json, private to you
(mode 0600; NAME "default" unless --connection says otherwise).

By default the token comes from sign-in by browser approval: login prints an approval page of the
server and a short code (on stderr) and waits. The browser's owner opens the page in the dashboard,
enters the code, checks the browser, client name, access and expiry, and approves or denies. No token
is shown, printed or pasted anywhere. The token is read-only unless --scope full asks for full control:
read-only tokens can list tabs, read pages and check the runtime's health, nothing else.
  --scope read|full       The access to ask for (default read).
  --name NAME             The client name the owner sees and the token is listed under (default
                          "${BIN} on <host name>").
  --expires-in-days N     How long the token lasts, 1 to 365 days (default 30).

An MCP token created in the dashboard is saved instead when one is given: from --token-file,
BROWSER_MCP_TOKEN_FILE or BROWSER_MCP_TOKEN, piped into stdin, or with --with-token asked for without
echo (or read from stdin until it ends). A token is never taken from the command line. login checks
that the server accepts it (--no-verify skips the check).`,
  logout: `Usage: ${BIN} logout [--connection NAME]

Delete a saved connection's file. The token stays valid until it expires or the browser's owner
revokes it in the dashboard (MCP tokens, listed under the client name).`,
  status: `Usage: ${BIN} status [--json]

Show which browser the client would use, where its URL and token come from and what the token may
do, then ask the server for the runtime's health (browser_runtime_health): whether the browser is
connected, its version and any blocked operation.`,
  connections: `Usage: ${BIN} connections [--json]

List saved connections (names, URLs, access and expiry; never tokens).`,
  tools: `Usage: ${BIN} tools [--server] [--json]

List the tool commands. --server lists the tools the connected server offers instead, and marks
those this client does not know (call them with ${BIN} call <tool> '{...}').`,
  call: `Usage: ${BIN} call <tool> ['{JSON arguments}'] [--input FILE|-]

Call a tool by its exact name with a JSON object of arguments, also one this client does not list
(a newer server's). For listed tools this is the same as running the tool's command.`,
  upload: `Usage: ${BIN} upload <tabId> <file>... (--ref REF | --selector SELECTOR | --chooser-id ID) [--frames SELECTOR]...
       ${BIN} upload --stage-only <file>...

Attach local files to one file input of a page, as browser_create_upload, an HTTPS PUT of each
file's bytes, browser_transfer_status and browser_upload_files do: the files are staged one after
another (each at most 256 MiB), then attached together. Attaching may submit to the website at once;
never repeat an attachment whose outcome is unknown. --stage-only stages the files and prints their
fileIds for browser_upload_files, without attaching anything.`,
  guide: `Usage: ${BIN} guide

Print the operating rules MCP clients receive as server instructions, with how they map onto this
client. Read them before driving a browser.`,
}

async function main(argv: string[]): Promise<number> {
  process.stdout.on('error', error => { if ((error as NodeJS.ErrnoException).code === 'EPIPE') process.exit(0); throw error })
  const { options, command, rest } = parseGlobals(argv)
  if (options.version && !command) { console.log(CLIENT_VERSION); return EXIT.ok }
  const catalog = buildCatalog()
  if (!command || (command === 'help' && !rest.length)) {
    if (!command && rest.length && !options.help) throw new UsageError(`Unexpected ${rest[0]}: a command comes first. Run ${BIN} --help.`)
    console.log(topHelp()); return EXIT.ok
  }
  if (command === 'help') {
    const target = rest[0]!
    if (COMMAND_HELP[target]) { console.log(COMMAND_HELP[target]); return EXIT.ok }
    console.log(commandHelp(resolveCommand(catalog, target))); return EXIT.ok
  }
  if (options.help) {
    if (COMMAND_HELP[command]) { console.log(COMMAND_HELP[command]); return EXIT.ok }
    console.log(commandHelp(resolveCommand(catalog, command))); return EXIT.ok
  }
  switch (command) {
    case 'guide': noArguments(command, rest); console.log(guide()); return EXIT.ok
    case 'tools': return tools(options, rest, catalog)
    case 'login': return login(options, rest)
    case 'logout': return logout(options, rest)
    case 'connections': return connections(options, rest)
    case 'status': return status(options, rest)
    case 'call': return call(options, rest, catalog)
    case 'upload': return upload(options, rest, catalog)
  }
  return runTool(resolveCommand(catalog, command), rest, options)
}

function resolveCommand(catalog: Catalog, name: string): Command {
  const command = catalog.byName.get(name)
  if (command) return command
  const names = [...catalog.byName.keys(), ...Object.keys(COMMAND_HELP)]
  const suggestion = closest(name, names)
  throw new UsageError(`Unknown command ${JSON.stringify(name)}.${suggestion ? ` Did you mean ${suggestion}?` : ''} ${BIN} tools lists the tool commands; ${BIN} --help the others.`)
}

function noArguments(command: string, rest: string[], allowed: string[] = []) {
  const extra = rest.find(token => !allowed.includes(token))
  if (extra) throw new UsageError(`${command} does not take ${extra}. Run ${BIN} help ${command}.`)
}

const outputMode = (options: Options): OutputMode => options.raw ? 'raw' : options.json ? 'json' : 'text'

/**
 * Ctrl-C while a tool call is in flight first only warns: the server passes a cancelled call on to
 * the browser's runtime, which then refuses every later call until that operation is recovered
 * with the user's approval. A second Ctrl-C, or SIGTERM, stops anyway.
 */
function interrupts(): Pick<CallContext, 'signal' | 'inflight'> {
  const controller = new AbortController()
  let requests = 0, warned = false
  process.on('SIGINT', () => {
    if (requests > 0 && !warned) {
      warned = true
      process.stderr.write(`\n${BIN}: still waiting for the browser's answer. Stopping now cancels the call, and the browser's runtime then refuses further calls until that operation is recovered. Press Ctrl-C again to stop anyway.\n`)
      return
    }
    controller.abort()
  })
  process.once('SIGTERM', () => controller.abort())
  return { signal: controller.signal, inflight: { begin: () => { requests++ }, end: () => { requests-- } } }
}

async function context(options: Options): Promise<{ connection: Connection; context: CallContext }> {
  const connection = await resolveConnection(options)
  const handle = options.agentSession ?? (process.env.BROWSER_MCP_AGENT_SESSION || undefined)
  const agentSession = handle === undefined ? undefined : checkAgentSession(handle)
  return { connection, context: { client: new McpClient(connection, CLIENT_INFO), agentSession, ...interrupts() } }
}

async function readStdin(limit: number, what: string): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of process.stdin) {
    const buffer = Buffer.from(chunk as Buffer)
    size += buffer.byteLength
    if (size > limit) throw new UsageError(`${what} on stdin is larger than ${limit} bytes.`)
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function readInput(spec: string): Promise<Record<string, unknown>> {
  const text = spec === '-' ? await readStdin(4 * 1024 * 1024, 'The JSON input') : await readFile(spec, 'utf8').catch(error => { throw new UsageError(`Cannot read ${spec} (${(error as NodeJS.ErrnoException).code ?? 'error'}).`) })
  let value: unknown
  try { value = JSON.parse(text) } catch (error) { throw new UsageError(`--input ${spec} is not valid JSON: ${(error as Error).message}`) }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UsageError(`--input ${spec} must hold a JSON object of arguments.`)
  return value as Record<string, unknown>
}

async function toolArguments(command: Command, rest: string[], options: Options): Promise<Record<string, unknown>> {
  const args = parseToolArgs(command, rest, options.input ? await readInput(options.input) : {})
  const missing = missingRequired(command, args)
  if (missing.length) {
    const hint = missing.includes('tabId') ? ` Get a tabId from ${BIN} tabs or ${BIN} open <url>.` : ''
    throw new UsageError(`${command.name} needs ${missing.map(name => command.positionals.includes(name) ? `<${name}>` : `--${name.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}`).join(', ')}.${hint} Usage: ${BIN} help ${command.name}`)
  }
  return args
}

async function present(result: JsonObject, options: Options, connection: Connection, signal: AbortSignal, idempotencyKey: string | undefined, name: string): Promise<number> {
  const images = await saveImages(result, options.output)
  const notes: string[] = []
  let saved: SavedFile[] = []
  let failed = false
  if (options.saveDir) {
    if (!linksOf(result).length) notes.push('The result has no download links to save.')
    else {
      try {
        const outcome = await saveLinks(result, options.saveDir, connection.url, signal)
        saved = outcome.saved
        for (const error of outcome.errors) { failed = true; notes.push(`Not saved: ${error}`) }
      } catch (error) { failed = true; notes.push(`Could not save the result's files: ${error instanceof Error ? error.message : String(error)}`) }
    }
  }
  const note = outcomeNote(result, idempotencyKey, name)
  if (note) notes.push(note)
  printResult(result, outputMode(options), { images, saved, notes })
  const code = exitCodeFor(result)
  return failed && code === EXIT.ok ? EXIT.failed : code
}

async function runTool(command: Command, rest: string[], options: Options): Promise<number> {
  const args = await toolArguments(command, rest, options)
  const { connection, context: call } = await context(options)
  const { result, idempotencyKey } = await callTool(call, command.tool.name, args, { readOnly: command.tool.annotations.readOnlyHint === true, idempotencyKey: options.idempotencyKey })
  return present(result, options, connection, call.signal, idempotencyKey, command.name)
}

async function call(options: Options, rest: string[], catalog: Catalog): Promise<number> {
  const [name, ...more] = rest
  if (!name || name.startsWith('-')) throw new UsageError(`Usage: ${BIN} call <tool> ['{JSON arguments}'] [--input FILE|-]`)
  const known = catalog.byTool.get(name)
  if (known) return runTool(known, more, options)
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(name)) throw new UsageError(`${JSON.stringify(name)} is not a tool name.`)
  let args: Record<string, unknown> = options.input ? await readInput(options.input) : {}
  for (const word of more) {
    if (!word.trim().startsWith('{')) throw new UsageError(`${BIN} does not know ${name}, so it takes its arguments only as one JSON object ('{...}' or --input FILE|-).`)
    let value: unknown
    try { value = JSON.parse(word) } catch (error) { throw new UsageError(`The arguments are not valid JSON: ${(error as Error).message}`) }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UsageError('The arguments must be one JSON object.')
    args = { ...args, ...value as Record<string, unknown> }
  }
  const { connection, context: callContext } = await context(options)
  // A tool this client does not know may change something: it gets an idempotency key.
  const { result, idempotencyKey } = await callTool(callContext, name, args, { readOnly: false, idempotencyKey: options.idempotencyKey })
  return present(result, options, connection, callContext.signal, idempotencyKey, name)
}

async function upload(options: Options, rest: string[], catalog: Catalog): Promise<number> {
  const stageOnly = rest.includes('--stage-only')
  const tokens = rest.filter(token => token !== '--stage-only')
  const attach = catalog.byTool.get('browser_upload_files')!
  const { fileIds: _fileIds, ...target } = attach.tool.inputSchema.properties
  const files = { type: 'array', items: { type: 'string' }, description: 'Local files to stage.' }
  const properties = stageOnly ? { files } : { ...target, files }
  const synthetic: Command = {
    name: 'upload',
    tool: { ...attach.tool, inputSchema: { ...attach.tool.inputSchema, properties, required: stageOnly ? ['files'] : ['tabId', 'files'] } },
    positionals: stageOnly ? ['files'] : ['tabId', 'files'],
  }
  const args = await toolArguments(synthetic, tokens, options)
  if (!stageOnly && args.ref === undefined && args.selector === undefined && args.chooserId === undefined)
    throw new UsageError(`upload needs the file input: --ref (from ${BIN} read), --selector, or --chooser-id (from ${BIN} events). Or pass --stage-only to stage the files without attaching them.`)
  const { connection, context: callContext } = await context(options)
  const { staged, refusal } = await stageFiles(callContext, connection.url, args.files as string[], line => process.stderr.write(`${line}\n`))
  if (refusal) return present(refusal, options, connection, callContext.signal, undefined, 'create-upload')
  if (stageOnly) {
    console.log(JSON.stringify({ fileIds: staged.map(item => item.fileId), files: staged }, null, 2))
    process.stderr.write(`Attach them with ${BIN} upload-files <tabId> ${staged.map(item => item.fileId).join(' ')} --ref <ref>, before they expire.\n`)
    return EXIT.ok
  }
  const { files: _files, ...attachArgs } = args
  const { result, idempotencyKey } = await callTool(callContext, 'browser_upload_files', { ...attachArgs, fileIds: staged.map(item => item.fileId) }, { readOnly: false, idempotencyKey: options.idempotencyKey })
  return present(result, options, connection, callContext.signal, idempotencyKey, 'upload-files')
}

async function tools(options: Options, rest: string[], catalog: Catalog): Promise<number> {
  noArguments('tools', rest, ['--server'])
  if (!rest.includes('--server')) {
    if (options.json) console.log(JSON.stringify(catalog.commands.filter(command => !command.hidden).map(command => ({ command: command.name, aliases: aliasesOf(command), tool: command.tool.name, title: command.tool.title, readOnly: command.tool.annotations.readOnlyHint === true })), null, 2))
    else console.log(toolsList(catalog))
    return EXIT.ok
  }
  const { connection, context: callContext } = await context(options)
  let listed: JsonObject[]
  try { listed = await callContext.client.listTools({ signal: callContext.signal }) } catch (error) { throw describeFailure(error, 'tools/list', true) }
  const rows = listed.map(tool => ({ tool: String(tool.name), title: String(tool.title ?? ''), command: catalog.byTool.has(String(tool.name)) ? commandName(String(tool.name)) : null }))
  if (options.json) { console.log(JSON.stringify(rows, null, 2)); return EXIT.ok }
  const width = Math.max(...rows.map(row => row.tool.length)) + 2
  console.log(`The server offers ${rows.length} tools (protocol ${callContext.client.protocol}).`)
  for (const row of rows) console.log(`  ${row.tool.padEnd(width)}${row.command ? row.command.padEnd(24) : 'not listed by this client; use call'.padEnd(24)} ${row.title}`)
  const offered = new Set(rows.map(row => row.tool))
  // Tools only an MCP App uses are listed to MCP Apps clients alone, but stay callable by name.
  const missing = catalog.commands.filter(command => !command.hidden && !isAppOnlyTool(command.tool) && !offered.has(command.tool.name)).map(command => command.tool.name)
  const readOnly = connection.scope === 'read' && rows.every(row => READ_SCOPE_TOOLS.has(row.tool))
  if (readOnly) console.log(`This connection's token is read-only, so the server offers only these tools. For the others, sign in with ${BIN} login --scope full (the browser's owner approves it).`)
  else if (missing.length) console.log(`Not offered by this server: ${missing.join(', ')}.`)
  return EXIT.ok
}

async function login(options: Options, rest: string[]): Promise<number> {
  const flags = loginFlags(rest)
  const name = checkConnectionName(options.connection ?? (process.env.BROWSER_MCP_CONNECTION || DEFAULT_CONNECTION))
  const tty = process.stdin.isTTY === true
  let urlText = options.mcpUrl ?? (process.env.BROWSER_MCP_URL || undefined)
  if (!urlText) {
    if (!tty) throw new UsageError(`login needs --mcp-url https://<server>/b/<browser-id>/mcp (the dashboard shows it for the browser).`)
    const prompt = createInterface({ input: process.stdin, output: process.stderr })
    try { urlText = await prompt.question('MCP URL (https://<server>/b/<browser-id>/mcp): ') } finally { prompt.close() }
  }
  const url = checkMcpUrl(urlText)
  // A token given in one of these ways is saved as before; without one, the browser's owner approves a sign-in.
  let token: string | undefined
  if (options.tokenFile) token = checkToken(await readPrivateFile(options.tokenFile, 4096, 'Token file'), `Token file ${options.tokenFile}`)
  else if (process.env.BROWSER_MCP_TOKEN_FILE) token = checkToken(await readPrivateFile(process.env.BROWSER_MCP_TOKEN_FILE, 4096, 'Token file'), 'BROWSER_MCP_TOKEN_FILE')
  else if (process.env.BROWSER_MCP_TOKEN) token = checkToken(process.env.BROWSER_MCP_TOKEN, 'BROWSER_MCP_TOKEN')
  else if (flags.withToken) token = tty ? checkToken(await promptHidden('MCP token (input hidden): '), 'The token you entered') : checkToken(await readStdin(4096, 'The token'), 'stdin')
  else if (!tty) {
    const piped = await pipedInput(4096)
    if (piped !== undefined) token = checkToken(piped, 'stdin')
  }
  if (token === undefined) return signIn(name, url, flags)
  if (flags.scope || flags.clientName || flags.days) throw new UsageError('--scope, --name and --expires-in-days are for sign-in by browser approval; a token keeps what it was created with. Leave them out, or leave out the token.')
  let server = ''
  if (flags.verify) {
    const client = new McpClient({ url, token }, CLIENT_INFO)
    try {
      const discovered = await client.request('server/discover', {}, { signal: interrupts().signal })
      const info = (discovered._meta as JsonObject | undefined)?.['io.modelcontextprotocol/serverInfo'] as JsonObject | undefined
      server = info?.version ? ` The server (Browser MCP ${String(info.version)}) accepted the token.` : ' The server accepted the token.'
    } catch (error) {
      // A server of the 2025 protocol has no server/discover, but it authenticated the request.
      if (error instanceof McpError && error.code === -32601) server = ' The server accepted the token.'
      else throw describeFailure(error, 'server/discover', true)
    }
  }
  const scope = tokenScope(token)
  const file = await saveConnection(name, url, token, { ...(scope ? { scope } : {}), signedInWith: 'token' })
  console.log(`Saved connection "${name}" for ${url} in ${displayPath(file)}.${server}`)
  console.log(name === DEFAULT_CONNECTION ? `Try: ${BIN} tabs` : `Use it with --connection ${name} (or BROWSER_MCP_CONNECTION=${name}), for example: ${BIN} -c ${name} tabs`)
  return EXIT.ok
}

type LoginFlags = { verify: boolean; withToken: boolean; scope?: TokenScope; clientName?: string; days?: number }
function loginFlags(rest: string[]): LoginFlags {
  const flags: LoginFlags = { verify: true, withToken: false }
  for (let index = 0; index < rest.length; index++) {
    const word = rest[index]!
    const eq = word.startsWith('--') ? word.indexOf('=') : -1
    const flag = eq > 0 ? word.slice(0, eq) : word
    const value = () => {
      const text = eq > 0 ? word.slice(eq + 1) : rest[++index]
      if (text === undefined || (eq < 0 && text.startsWith('--'))) throw new UsageError(`${flag} needs a value.`)
      return text
    }
    if (flag === '--no-verify' && eq < 0) flags.verify = false
    else if (flag === '--with-token' && eq < 0) flags.withToken = true
    else if (flag === '--scope') {
      const scope = value()
      if (scope !== 'read' && scope !== 'full') throw new UsageError('--scope is read (list tabs, read pages; the default) or full (every tool).')
      flags.scope = scope
    } else if (flag === '--name') {
      const name = value().trim()
      if (!name || name.length > 100 || /[\x00-\x1f\x7f]/.test(name)) throw new UsageError('--name takes 1 to 100 characters without control characters.')
      flags.clientName = name
    } else if (flag === '--expires-in-days') {
      const days = Number(value())
      if (!Number.isInteger(days) || days < 1 || days > 365) throw new UsageError('--expires-in-days takes a whole number of days from 1 to 365.')
      flags.days = days
    } else throw new UsageError(`login does not take ${word}. Run ${BIN} help login.`)
  }
  return flags
}

/** Sign-in by browser approval: the owner approves in the dashboard; the token goes only into the connection file. */
async function signIn(name: string, url: URL, flags: LoginFlags): Promise<number> {
  // Fail before anyone is asked to approve: the token could not be saved.
  await checkCanSave(name)
  const controller = new AbortController()
  process.once('SIGINT', () => controller.abort())
  process.once('SIGTERM', () => controller.abort())
  const clientName = flags.clientName ?? `${BIN} on ${os.hostname().replace(/[\x00-\x1f\x7f]/g, '').slice(0, 64) || 'this computer'}`
  const grant = await signInWithBrowser({
    url, scope: flags.scope ?? 'read', clientName, expiresInDays: flags.days ?? 30, signal: controller.signal,
    say: text => process.stderr.write(`${text}\n`),
  })
  let file: string
  try {
    file = await saveConnection(name, url, grant.token, { scope: grant.scope, expiresAt: grant.expiresAt, browserName: grant.browser.name, signedInWith: 'browser-approval' })
  } catch (error) {
    throw new UsageError(`The sign-in was approved, but the connection could not be saved: ${error instanceof Error ? error.message : String(error)} The token was not shown anywhere; revoke "${clientName}" in the MCP tokens of browser "${grant.browser.name}" in the dashboard, then run login again.`)
  }
  console.log(`Saved connection "${name}" for ${url} in ${displayPath(file)}: ${describeScope(grant.scope)} to browser "${grant.browser.name}" until ${grant.expiresAt}.`)
  console.log(name === DEFAULT_CONNECTION ? `Try: ${BIN} tabs` : `Use it with --connection ${name} (or BROWSER_MCP_CONNECTION=${name}), for example: ${BIN} -c ${name} tabs`)
  return EXIT.ok
}

/**
 * A token piped or redirected into stdin, or undefined when stdin holds none: /dev/null, a closed
 * stdin, an empty file, or a pipe that nobody writes to within a few seconds (as some agent
 * harnesses leave it), so that login then signs in by browser approval instead of waiting.
 */
async function pipedInput(limit: number, firstByteMs = 3_000, endMs = 30_000): Promise<string | undefined> {
  let stat: Stats
  try { stat = fstatSync(0) } catch { return undefined }
  if (stat.isFile()) { const text = await readStdin(limit, 'The token'); return text.trim() ? text : undefined }
  if (!stat.isFIFO() && !stat.isSocket()) return undefined
  const stdin = process.stdin
  return new Promise<string | undefined>((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let timer = setTimeout(() => finish(undefined), firstByteMs)
    const finish = (value: string | undefined, error?: Error) => {
      clearTimeout(timer)
      stdin.off('data', onData); stdin.off('end', onEnd); stdin.off('error', onError)
      stdin.pause()
      if (value === undefined) stdin.destroy()
      if (error) reject(error); else resolve(value)
    }
    const onData = (chunk: Buffer | string) => {
      const buffer = Buffer.from(chunk)
      if (!size) { clearTimeout(timer); timer = setTimeout(() => finish(undefined, new UsageError(`stdin did not end within ${endMs / 1000} seconds after the token began; pipe the token in and close stdin, or use --token-file.`)), endMs) }
      size += buffer.byteLength
      if (size > limit) return finish(undefined, new UsageError(`The token on stdin is larger than ${limit} bytes.`))
      chunks.push(buffer)
    }
    const onEnd = () => { const text = Buffer.concat(chunks).toString('utf8'); finish(text.trim() ? text : undefined) }
    const onError = (error: Error) => finish(undefined, error)
    stdin.on('data', onData)
    stdin.once('end', onEnd)
    stdin.once('error', onError)
  })
}

async function promptHidden(question: string): Promise<string> {
  const stdin = process.stdin
  process.stderr.write(question)
  stdin.setRawMode(true)
  stdin.resume()
  stdin.setEncoding('utf8')
  return new Promise<string>((resolve, reject) => {
    let value = ''
    const finish = () => { stdin.off('data', onData); stdin.setRawMode(false); stdin.pause(); process.stderr.write('\n') }
    const onData = (chunk: string) => {
      for (const character of chunk) {
        if (character === '\r' || character === '\n' || character === '\u0004') { finish(); resolve(value); return }
        if (character === '\u0003') { finish(); reject(new UsageError('Cancelled; nothing was saved.')); return }
        if (character === '\u007f' || character === '\b') value = value.slice(0, -1)
        else if (character >= ' ') value += character
      }
    }
    stdin.on('data', onData)
  })
}

async function logout(options: Options, rest: string[]): Promise<number> {
  noArguments('logout', rest)
  const name = checkConnectionName(options.connection ?? (process.env.BROWSER_MCP_CONNECTION || DEFAULT_CONNECTION))
  const file = await deleteConnection(name)
  if (!file) { console.log(`No saved connection named "${name}" (${displayPath(connectionPath(name))}).`); return EXIT.ok }
  console.log(`Deleted saved connection "${name}" (${displayPath(file)}). The token stays valid until it expires or you revoke it in the dashboard.`)
  return EXIT.ok
}

async function connections(options: Options, rest: string[]): Promise<number> {
  noArguments('connections', rest)
  const rows = await listConnections()
  if (options.json) { console.log(JSON.stringify(rows, null, 2)); return EXIT.ok }
  if (!rows.length) { console.log(`No saved connections. Save one with ${BIN} login --mcp-url <url>.`); return EXIT.ok }
  const width = Math.max(...rows.map(row => row.name.length)) + 2
  for (const row of rows) console.log(`${row.name.padEnd(width)}${row.problem ? `unusable: ${row.problem}` : `${row.url}  ${row.scope === 'read' ? 'read-only' : row.scope === 'full' ? 'full control' : 'access unknown'}${row.expiresAt ? `, expires ${row.expiresAt}` : ''}${row.savedAt ? `  (saved ${row.savedAt})` : ''}`}`)
  return EXIT.ok
}

async function status(options: Options, rest: string[]): Promise<number> {
  noArguments('status', rest)
  const { connection, context: callContext } = await context(options)
  const { result } = await callTool(callContext, 'browser_runtime_health', {}, { readOnly: true })
  const info = (result._meta as JsonObject | undefined)?.['io.modelcontextprotocol/serverInfo'] as JsonObject | undefined
  const summary = {
    connection: connection.name ?? null,
    url: connection.url.toString(),
    urlFrom: connection.urlSource,
    tokenFrom: connection.tokenSource,
    access: connection.scope ?? null,
    tokenExpiresAt: connection.expiresAt ?? null,
    agentSession: callContext.agentSession ?? null,
    server: info ? { name: info.name ?? null, version: info.version ?? null } : null,
    protocol: callContext.client.protocol,
    outcome: (result._meta as JsonObject | undefined)?.['dev.r5d/outcome'] ?? 'completed',
    runtime: result.structuredContent ?? null,
  }
  if (options.json || options.raw) { console.log(JSON.stringify(summary, null, 2)); return exitCodeFor(result) }
  console.log([
    `MCP URL:        ${summary.url} (from ${summary.urlFrom})`,
    `Token:          from ${summary.tokenFrom}`,
    `Access:         ${describeScope(connection.scope)}${connection.expiresAt ? `, until ${connection.expiresAt}` : ''}`,
    `Agent session:  ${summary.agentSession ?? "the token's default agent session"}`,
    `Server:         ${info ? `Browser MCP ${String(info.version ?? '')}`.trim() : 'unknown version'}, protocol ${summary.protocol}`,
    'Runtime health:',
  ].join('\n'))
  for (const block of Array.isArray(result.content) ? result.content as JsonObject[] : []) if (block?.type === 'text') console.log(String(block.text))
  const note = outcomeNote(result, undefined, 'runtime-health')
  if (note) process.stderr.write(`${note}\n`)
  return exitCodeFor(result)
}

main(process.argv.slice(2)).then(code => { process.exitCode = code }, error => {
  process.stderr.write(`${BIN}: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = exitCodeOf(error)
})
