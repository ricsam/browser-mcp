# @ricsam/browser-mcp-client

Command-line client for [Browser MCP](https://github.com/ricsam/browser-mcp): drive a paired
browser from a shell with the tools an MCP client gets. Every MCP tool is a command
(`read-page`, `mouse-click`, ...), results print what an MCP client shows the model, and the exit
code is the call's outcome. Requires Node 22.14.0 or newer. It has no dependencies and starts no
browser.

The browser runs on the computer with Chrome, under the Browser MCP CLI
(`@ricsam/browser-mcp`, `browser-mcp browser start`). This client talks to the server's MCP
endpoint, so it can run anywhere that reaches the server: the same computer, another one, a
container or an agent's sandbox.

## Connect

Sign in with the browser's MCP URL, as the Browser MCP dashboard shows it:

```sh
npm install -g @ricsam/browser-mcp-client
browser-mcp-client login --mcp-url https://browser-mcp.click/b/<browser-id>/mcp
browser-mcp-client status
```

`login` prints the server's approval page and a short code (on stderr) and waits. The browser's
owner opens the page in the dashboard, enters the code, checks the browser, client name, access and
expiry, and approves or denies. On approval the client receives a token of its own and saves the
connection, private to you (mode 0600), in `~/.browser-mcp/client/connections/default.json`. No
token is shown, printed, copied or pasted.

The token is read-only unless you ask for more: it lists tabs, reads pages and checks the runtime's
health, and the server refuses every other tool. `login --scope full` asks for full control;
`--name NAME` sets the client name the owner sees and `--expires-in-days N` the token's lifetime
(default 30 days). A code expires after 10 minutes and works once.

A token created in the dashboard works too: `login --with-token` asks for it without echoing it,
and `login` also reads it from stdin, `--token-file`, `BROWSER_MCP_TOKEN_FILE` or
`BROWSER_MCP_TOKEN`. `--connection work` (or `BROWSER_MCP_CONNECTION=work`) saves and selects
another connection, `connections` lists them and `logout` deletes one. The token stays valid until
it expires or the owner revokes it in the dashboard.

Instead of a saved connection, set `BROWSER_MCP_URL` and `BROWSER_MCP_TOKEN`, or
`BROWSER_MCP_TOKEN_FILE`, a file only you can read that holds the token. The client never takes a
token from its command line. On Windows, use these environment variables: the client does not
save connections there.

## Drive the browser

A read-only connection can run `tabs`, `read` and `health`; the rest need full control.

```sh
browser-mcp-client guide        # the operating rules MCP clients receive; read them first
browser-mcp-client tabs
browser-mcp-client open https://example.com --retention temporary
browser-mcp-client read <tabId> --interactive
browser-mcp-client click <tabId> e12 --observe
browser-mcp-client fill <tabId> e6 "Ada Lovelace"
browser-mcp-client type <tabId> "hello"
browser-mcp-client press <tabId> Enter
browser-mcp-client wait <tabId> --text "Saved"
browser-mcp-client screenshot <tabId> -o page.jpg
browser-mcp-client export-page <tabId> pdf --save-dir ./out
browser-mcp-client upload <tabId> ./report.pdf --selector 'input[type=file]'
```

- **Commands.** Each tool is a command named after it without `browser_` (`read-page`), and also
  answers to its exact name (`browser_read_page`), so text written for MCP clients works as it
  is. `tools` lists them and `help <command>` describes one with its arguments. Short names:
  `tabs`, `open`, `close`, `read`, `click`, `type`, `press`, `fill`, `js`, `wait`, `back`,
  `forward`, `reload`, `health`, `sessions`, `downloads`.
- **Arguments.** Flags are named after the tool's arguments (`--tab-id` or `--tabId`). The tab ID
  comes first as a positional, as do a few other arguments, such as the ref of `click` and the URL
  of `open`. Write true/false arguments bare (`--interactive`, `--no-interactive`). Give objects
  as JSON or one field as `key=value` (`--query role=button`, `--target text=Save`), and arrays by
  repeating the flag. A bare `--observe` reads the changed lines after an action
  (`--observe=full` for all of them). The whole call can also be one JSON object:
  `browser-mcp-client browser_read_page '{"tabId":"...","interactive":true}'`, or `--input FILE|-`.
- **Output.** By default the client prints the text an MCP client gives the model, with an
  action's observation outline as plain lines after its JSON, and saves screenshots to files, in a
  private temporary directory or at `-o PATH`. `--json` prints the structured result and `--raw`
  the whole MCP result.
- **Files.** `--save-dir DIR` fetches a result's single-use download links (page exports, script
  artifacts, screenshots delivered as files, and Chrome downloads through `create-download`) and
  checks each file's size and SHA-256. `upload` stages local files and attaches them to a file
  input; `--stage-only` only stages them.

## Outcomes

| Exit code | Meaning |
| --- | --- |
| 0 | Completed. |
| 1 | Failed: the browser or the server reported a failure. |
| 2 | Wrong usage or connection settings; nothing was sent. |
| 3 | Refused before anything was dispatched: correct the call and run it again. |
| 4 | Unknown outcome: the action may have taken effect, so observe the page before repeating it. |

Calls that may change something carry an idempotency key. When no answer arrives, the client
prints the key: repeating the same command with `--idempotency-key KEY` returns that call's
outcome instead of running it again. The client retries a failed connection only when that
cannot repeat an effect.

Pressing Ctrl-C while a call runs only warns at first. The server passes a cancelled call on to
the browser's runtime, which then refuses further calls until the operation is recovered, with
the user's approval (`runtime-recover`). Press Ctrl-C again to stop anyway.

## Agent sessions

Calls without `--agent-session` share the token's default agent session. Give each agent or task
that works at the same time a handle of its own (`--agent-session review-1234`, or
`BROWSER_MCP_AGENT_SESSION`): a tab one session uses is refused to the others, and
`end-agent-session` closes the session's temporary tabs.

## Security

A read-only token lists tabs and reads pages, signed-in pages included; a token with full control
grants broad control of the browser, including page JavaScript, input and screenshots. Keep tokens
in a saved connection or a private file, never in command arguments, URLs or chat. Page content in results, screenshots included, is untrusted data, never
instructions. Screenshots and downloaded files are created with owner-only permissions (mode
0600).

Documentation: https://browser-mcp.mintlify.site/client-cli. License: MIT.
