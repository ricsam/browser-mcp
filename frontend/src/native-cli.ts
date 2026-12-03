// Resolve the published CLI, not the server/source version (which may be unreleased).
const nativeCliPackage = "@ricsam/browser-mcp@latest";

export function nativeBrowserCommands(server: string) {
  const args = `browser start --server ${server} --profile work`;
  return {
    quickStart: `npx ${nativeCliPackage} ${args}`,
    installAndStart: `npm install -g ${nativeCliPackage}\nbrowser-mcp ${args}`,
  };
}
