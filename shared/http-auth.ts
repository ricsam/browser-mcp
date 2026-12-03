/**
 * HTTP sign-ins (Threadline !799): a server's Basic or Digest challenge to a page's navigation,
 * which Chrome would answer with a sign-in prompt of its own, outside the page. The runtime
 * reports it as a dialog of type `http_auth`; browser_handle_dialog answers it, and so does the
 * user in a live-view takeover. Shared by the server's preflight, the live-view relay and the
 * runtime, so no Node or browser imports.
 */

/** The dialog type of an HTTP sign-in, in browser_events, results and live view. */
export const HTTP_AUTH_DIALOG = 'http_auth'
/** The longest realm reported: the server's own text, shown as untrusted data. */
export const MAX_HTTP_AUTH_REALM = 200
/** The longest username and password a live-view viewer sends (UTF-16 code units). */
export const MAX_HTTP_AUTH_USERNAME = 256
export const MAX_HTTP_AUTH_PASSWORD = 512
/** handle_dialog arguments that sign in with values from the runtime's local secret vault. */
export const HTTP_AUTH_ARGUMENTS = ['vaultId', 'names', 'expectedOrigin'] as const
/** A vault entry's name (browser_capture_secrets), as the vault validates it. */
const VAULT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

/** Whether a handle_dialog call signs in with vault values: it names some of them. */
export function signsInWithVault(input: Readonly<Record<string, unknown>> | undefined): boolean {
  return !!input && HTTP_AUTH_ARGUMENTS.some(key => input[key] !== undefined && input[key] !== null)
}

/** An http(s) origin exactly as URL serializes it, such as https://example.com; undefined otherwise. */
export function exactOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 255) return undefined
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value ? value : undefined
  } catch { return undefined }
}

/**
 * Why handle_dialog's sign-in arguments do not fit, or undefined: vaultId, names {username,
 * password} (vault names, never values) and expectedOrigin together, only with decision accept,
 * never with promptText.
 */
export function httpAuthInputProblem(input: Readonly<Record<string, unknown>>): string | undefined {
  if (!signsInWithVault(input)) return undefined
  const missing = HTTP_AUTH_ARGUMENTS.filter(key => input[key] === undefined || input[key] === null)
  if (missing.length) return `An HTTP sign-in takes vaultId, names and expectedOrigin together: ${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} missing.`
  if (input.decision !== 'accept') return 'vaultId, names and expectedOrigin sign in with decision "accept". To cancel an HTTP sign-in, use decision "dismiss" without them.'
  if (input.promptText !== undefined) return 'promptText answers a JavaScript prompt. An HTTP sign-in takes vaultId, names and expectedOrigin instead.'
  if (typeof input.vaultId !== 'string' || !input.vaultId.trim() || input.vaultId.length > 128) return 'vaultId must be the vaultId of a local secret vault, from browser_capture_secrets or browser_list_secrets.'
  const names = input.names
  if (!names || typeof names !== 'object' || Array.isArray(names) || Object.keys(names).some(key => key !== 'username' && key !== 'password'))
    return 'names must be {"username": NAME, "password": NAME}: the names of the vault values that hold the username and the password, never the values.'
  for (const key of ['username', 'password'] as const) {
    const name = (names as Record<string, unknown>)[key]
    if (typeof name !== 'string' || !VAULT_NAME.test(name)) return `names.${key} must be the name of a value in the vault, such as ${key === 'username' ? 'SITE_USERNAME' : 'SITE_PASSWORD'}, never the value itself.`
  }
  if (!exactOrigin(input.expectedOrigin)) return 'expectedOrigin must be the exact origin the user authorized these credentials for, such as https://example.com: scheme, host and port only.'
  return undefined
}
