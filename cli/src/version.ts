import { version } from '../package.json'

/**
 * The CLI's version: its package.json's, the version npm publishes it as. The
 * build (scripts/build-cli.ts) inlines only this string into the bundle, so
 * `--version`, `browser status` and the version the runtime reports to the
 * server cannot drift from the package (!587).
 */
export const CLI_VERSION: string = version
