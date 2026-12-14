#!/usr/bin/env node
import { createInterface } from 'node:readline/promises'
import { readFile } from 'node:fs/promises'
import { closest, missingRequired, parseGlobals, parseToolArgs, type Options } from './args'
import { callTool, describeFailure, type CallContext } from './call'
import { aliasesOf, buildCatalog, commandName, type Catalog, type Command } from './commands'
import { checkAgentSession, checkConnectionName, checkMcpUrl, checkToken, connectionPath, DEFAULT_CONNECTION, deleteConnection, displayPath, listConnections, readPrivateFile, resolveConnection, saveConnection, type Connection } from './connection'
import { EXIT, exitCodeOf, UsageError } from './errors'
import { guide } from './guide'
import { commandHelp, toolsList, topHelp } from './help'
import { McpClient, McpError, type JsonObject } from './mcp'
import { isAppOnlyTool } from '../../shared/browser-tools'
import { exitCodeFor, outcomeNote, printResult, saveImages, type OutputMode } from './output'
import { linksOf, saveLinks, stageFiles, type SavedFile } from './transfers'
import { CLIENT_VERSION } from './version'

const BIN = 'browser-mcp-client'
const CLIENT_INFO = { name: BIN, version: CLIENT_VERSION }

const COMMAND_HELP: Record<string, string> = {
  login: `Usage: ${BIN} login [--connection NAME] [--mcp-url URL] [--no-verify]

Save a connection: the MCP URL of one browser (https://<server>/b/<browser-id>/mcp, as the dashboard
shows it) and an MCP token created for it in the dashboard. The token is read from --token-file,
BROWSER_MCP_TOKEN_FILE or BROWSER_MCP_TOKEN, else from stdin (pipe it in), else asked for without
echo; it is never taken from the command line. The connection is saved, private to you (mode 0600),
in ~/.browser-mcp/client/connections/NAME.json (NAME "default" unless --connection says otherwise),
after checking that the server accepts the token (--no-verify skips the check).`,
  logout: `Usage: ${BIN} logout [--connection NAME]

Delete a saved connection's file. The token stays valid until it expires or you revoke it in the dashboard.`,
  status: `Usage: ${BIN} status [--json]

Show which browser the client would use and where its URL and token come from, then ask the server
for the runtime's health (browser_runtime_health): whether the browser is connected, its version and
any blocked operation.`,
  connections: `Usage: ${BIN} connections [--json]

List saved connections (names and URLs; never tokens).`,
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
  const { context: callContext } = await context(options)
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
  if (missing.length) console.log(`Not offered by this server: ${missing.join(', ')}.`)
  return EXIT.ok
}

async function login(options: Options, rest: string[]): Promise<number> {
  noArguments('login', rest, ['--no-verify'])
  const name = checkConnectionName(options.connection ?? (process.env.BROWSER_MCP_CONNECTION || DEFAULT_CONNECTION))
  const tty = process.stdin.isTTY === true
  let urlText = options.mcpUrl ?? (process.env.BROWSER_MCP_URL || undefined)
  if (!urlText) {
    if (!tty) throw new UsageError(`login needs --mcp-url https://<server>/b/<browser-id>/mcp (the dashboard shows it with the token).`)
    const prompt = createInterface({ input: process.stdin, output: process.stderr })
    try { urlText = await prompt.question('MCP URL (https://<server>/b/<browser-id>/mcp): ') } finally { prompt.close() }
  }
  const url = checkMcpUrl(urlText)
  let token: string
  if (options.tokenFile) token = checkToken(await readPrivateFile(options.tokenFile, 4096, 'Token file'), `Token file ${options.tokenFile}`)
  else if (process.env.BROWSER_MCP_TOKEN_FILE) token = checkToken(await readPrivateFile(process.env.BROWSER_MCP_TOKEN_FILE, 4096, 'Token file'), 'BROWSER_MCP_TOKEN_FILE')
  else if (process.env.BROWSER_MCP_TOKEN) token = checkToken(process.env.BROWSER_MCP_TOKEN, 'BROWSER_MCP_TOKEN')
  else if (!tty) token = checkToken(await readStdin(4096, 'The token'), 'stdin')
  else token = checkToken(await promptHidden('MCP token (input hidden): '), 'The token you entered')
  let server = ''
  if (!rest.includes('--no-verify')) {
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
  const file = await saveConnection(name, url, token)
  console.log(`Saved connection "${name}" for ${url} in ${displayPath(file)}.${server}`)
  console.log(name === DEFAULT_CONNECTION ? `Try: ${BIN} tabs` : `Use it with --connection ${name} (or BROWSER_MCP_CONNECTION=${name}), for example: ${BIN} -c ${name} tabs`)
  return EXIT.ok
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
  for (const row of rows) console.log(`${row.name.padEnd(width)}${row.problem ? `unusable: ${row.problem}` : `${row.url}${row.savedAt ? `  (saved ${row.savedAt})` : ''}`}`)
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
