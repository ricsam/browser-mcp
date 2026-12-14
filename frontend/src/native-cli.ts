// Resolve the published CLI, not the server/source version (which may be unreleased).
const nativeCliPackage = "@ricsam/browser-mcp@latest";

export function nativeBrowserCommands(server: string) {
  const args = `browser start --server ${server} --profile work`;
  return {
    quickStart: `npx ${nativeCliPackage} ${args}`,
    installAndStart: `npm install -g ${nativeCliPackage}\nbrowser-mcp ${args}`,
  };
}

// The command-line client, a separate dependency-free package that calls a browser's MCP tools.
const clientCliPackage = "@ricsam/browser-mcp-client@latest";

/**
 * Install and sign in. login shows an approval page and a code; once the browser's owner approves it
 * in the dashboard, the client receives a token of its own, so no token is ever copied or pasted.
 */
export function clientCliCommands(mcpUrl: string) {
  return `npm install -g ${clientCliPackage}\nbrowser-mcp-client login --mcp-url ${mcpUrl}\nbrowser-mcp-client tabs`;
}
