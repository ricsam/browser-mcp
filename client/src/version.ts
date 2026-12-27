import { version } from '../package.json'

/**
 * The client's version: its package.json's, the version npm publishes it as. The build
 * (scripts/build-client.ts) inlines only this string, so `--version` and the clientInfo the
 * client sends the server cannot drift from the package.
 */
export const CLIENT_VERSION: string = version
