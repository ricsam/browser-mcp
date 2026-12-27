/** `guide`: the server's instructions to MCP clients, with how they map onto this client's commands. */
import { SERVER_INSTRUCTIONS } from '../../shared/server-instructions'

export function guide(): string {
  return `How browser-mcp-client maps onto the tools
==========================================
Each command is one MCP tool call. Where the rules below name a tool, run it by that name
(browser-mcp-client browser_read_page '{"tabId":"..."}') or by its command (browser-mcp-client
read-page <tabId>); "browser-mcp-client help <command>" lists a tool's arguments. Results print the
text an MCP client gives the model, with an action's observation outline as plain lines after its
JSON; screenshots are saved as files and their paths printed.

- The exit code is the outcome: 0 completed, 1 failed, 3 refused before admission (nothing was
  dispatched: correct the call), 4 unknown (it may have taken effect: never repeat it blindly).
- Calls that may change something carry an idempotency key, which the client prints when no
  result arrives: repeating the same command with --idempotency-key KEY reads that call's outcome
  instead of running it again.
- Agent sessions: calls without --agent-session share the token's default agent session. Give each
  concurrent agent or task its own handle (--agent-session or BROWSER_MCP_AGENT_SESSION), so tab
  ownership and temporary tabs stay apart; end-agent-session closes its temporary tabs.
- Downloads come as single-use links: --save-dir DIR fetches them and checks their SHA-256.
  "browser-mcp-client upload <tabId> <file>... --ref <ref>" stages local files and attaches them.

Recipes (B is browser-mcp-client; every line is one command):
  Start      B tabs ; B open <url> --retention temporary   (prints the new tabId)
  Read       B read <tabId> --interactive   (refs such as e12) ; B read <tabId> --query text=Save
  Act        B click <tabId> <ref> --observe ; B fill <tabId> <ref> "value" ; B type <tabId> "text" ; B press <tabId> Enter
  Verify     B click <tabId> <ref> --observe --expect text=Saved ; B wait <tabId> --text Saved
  Files      B screenshot <tabId> -o shot.jpg ; B export-page <tabId> pdf --save-dir ./out
  Upload     B upload <tabId> ./file.pdf --ref <ref of the file input or its button>
  Dialogs    B events <tabId> --kind dialog ; B handle-dialog <tabId> <dialogId> accept
  Finish     B end-agent-session   (closes this agent session's temporary tabs)

Server instructions
===================
${SERVER_INSTRUCTIONS}
`
}
