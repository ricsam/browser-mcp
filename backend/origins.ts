/** Match actual authority, never attacker-supplied Forwarded/X-Forwarded-Host.
 * TLS may terminate at the configured proxy, which must preserve external Host.
 */
export function publicOriginBoundary(request: Request, { canonical }: { canonical: URL }): Response | null {
  return new URL(request.url).host === canonical.host ? null : Response.json({ error: 'Invalid host' }, { status: 403 })
}
