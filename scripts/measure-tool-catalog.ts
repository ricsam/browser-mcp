/**
 * Measures what tools/list serves (listedTools(), the projection backend/mcp.ts
 * advertises) and the server instructions, in characters of JSON. Static tooling
 * for catalog-size work, not a test: it prints numbers and asserts nothing.
 *   bun scripts/measure-tool-catalog.ts          # totals, shared blocks and per-tool sizes
 *   bun scripts/measure-tool-catalog.ts --json   # the same as JSON
 */
import { SERVER_INSTRUCTIONS } from '../backend/mcp'
import { browserTools, listedTools } from '../shared/browser-tools'

type Listed = ReturnType<typeof listedTools>[number]
const chars = (value: unknown) => JSON.stringify(value).length
const definitions = browserTools()
const apps = listedTools(definitions, { apps: true })
const plain = listedTools(definitions, { apps: false })

/** Characters an argument adds to the tools that take it ("name":schema plus its comma). */
const block = (name: string, holders = apps.filter(tool => Object.hasOwn(tool.inputSchema.properties, name))) =>
  ({ tools: holders.length, chars: holders.reduce((sum, tool) => sum + chars({ [name]: tool.inputSchema.properties[name] }) - 1, 0) })
const perTool = (tool: Listed) => ({ name: tool.name, chars: chars(tool), description: tool.description.length, inputSchema: chars(tool.inputSchema) })

const report = {
  toolsList: {
    appsClient: { tools: apps.length, chars: chars({ tools: apps }) },
    otherClient: { tools: plain.length, chars: chars({ tools: plain }) },
  },
  instructions: SERVER_INSTRUCTIONS.length,
  descriptions: apps.reduce((sum, tool) => sum + tool.description.length, 0),
  blocks: {
    ...Object.fromEntries(['observe', 'expect', 'expectNavigation', 'screenshotId'].map(name => [name, block(name)])),
    'browser_batch steps': block('steps', apps.filter(tool => tool.name === 'browser_batch')),
  },
  tools: apps.map(perTool).sort((a, b) => b.chars - a.chars),
}

if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2))
else {
  const { appsClient, otherClient } = report.toolsList
  console.log(`tools/list: ${appsClient.chars} characters, ${appsClient.tools} tools (MCP Apps client); ${otherClient.chars}, ${otherClient.tools} tools (other clients)`)
  console.log(`instructions: ${report.instructions} characters; tool descriptions: ${report.descriptions}`)
  for (const [name, { tools, chars }] of Object.entries(report.blocks)) console.log(`${name}: ${chars} characters on ${tools} tools`)
  console.log('')
  for (const tool of report.tools)
    console.log(`${tool.name.padEnd(32)} ${String(tool.chars).padStart(6)}  description ${String(tool.description).padStart(5)}  inputSchema ${String(tool.inputSchema).padStart(6)}`)
}
