/**
 * Wait conditions shared by the server's argument checks and the native runtime
 * (Threadline !732): bounds, the text shorthand and the URL patterns of ignoreUrls.
 * No browser or Node imports.
 */

/** Longest wait in one call (browser_wait_for, expect): a larger timeoutMs or time waits this long. Repeat the call to keep waiting. */
export const MAX_WAIT_MS = 25_000
export const DEFAULT_WAIT_MS = 10_000
export const MIN_WAIT_MS = 500
/** networkQuietMs bounds, in milliseconds. */
export const MIN_NETWORK_QUIET_MS = 100
export const MAX_NETWORK_QUIET_MS = 10_000
/** A request in flight longer than this is long-lived (a long poll): networkQuietMs does not wait for it. */
export const LONG_REQUEST_MS = 10_000
export const MAX_IGNORE_URLS = 20

/**
 * A request URL pattern of ignoreUrls. With `*` (within a path segment) or `**` (across segments)
 * it is a glob over the whole URL, as for url waits; without, it matches URLs that contain it.
 */
export function urlPatternMatches(pattern: string, url: string): boolean {
  if (!pattern.includes('*')) return url.includes(pattern)
  const source = pattern
    .split(/(\*\*|\*)/)
    .map(part => (part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')))
    .join('')
  return new RegExp(`^${source}$`).test(url)
}

/** Default match of a text shorthand: some match shows the text; for hidden/detached every match is gone. */
export const textMatch = (state: string): 'any' | 'all' => (state === 'hidden' || state === 'detached' ? 'all' : 'any')

/** Clamp a wait's timeoutMs (validated as an integer from MIN_WAIT_MS) to the longest wait of one call. */
export const clampWaitMs = (value: number) => Math.min(MAX_WAIT_MS, value)
