import { version } from '../package.json'

/**
 * The server's release version, reported as the MCP `serverInfo.version`: the
 * root package.json's. The build inlines only this string into
 * dist/server.js; running from source reads it from package.json. Nothing
 * else declares it, so a release cannot ship a stale server version (!587).
 */
export const SERVER_VERSION: string = version
