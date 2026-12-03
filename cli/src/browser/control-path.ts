import path from 'node:path'

export const privateControlPrefix = 'c-'

/** Conservatively reserve a terminating NUL in sockaddr_un.sun_path, even on
 * platforms that accept a full-width pathname. Check bytes ourselves: older
 * supported Node/libuv versions silently truncate
 * overlong names, potentially binding/connecting outside the owned directory. */
export function assertControlSocketPath(socketPath: string) {
  const limit = process.platform === 'linux' ? 107 : process.platform === 'darwin' ? 103 : undefined
  if (limit === undefined) throw new Error('Local browser control is supported only on Linux and macOS')
  if (socketPath.includes('\0')) throw new Error('Local control unavailable; stage=control-path reason=invalid-path. Use a real, private HOME directory without NUL characters.')
  const bytes = Buffer.byteLength(socketPath, 'utf8')
  if (bytes > limit) throw new Error(`Local control unavailable; stage=control-path reason=path-too-long bytes=${bytes} limit=${limit}. Use a shorter real, private HOME directory for all browser commands; symlink shortcuts are not supported. Before relocating existing data, stop its CLI and Chrome and verify ownership. No lock or socket was removed; do not delete artifacts to bypass this check.`)
}

export function assertControlPaths(root: string, publicPath: string) {
  assertControlSocketPath(publicPath)
  // mkdtemp appends six characters. Validate the actual result again at bind.
  assertControlSocketPath(path.join(root, `${privateControlPrefix}XXXXXX`, 's'))
}

/** Never interpolate a raw exception: paths, endpoints or credentials may be in it. */
export function controlFailure(stage: 'control-connect' | 'local-control' | 'control-cleanup', error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code
  const reason = typeof code === 'string' && ['EACCES','EPERM','EADDRINUSE','EEXIST','ENOENT','ECONNREFUSED','ENAMETOOLONG','EINVAL','ENOSPC','EMFILE','ENFILE','ETIMEDOUT'].includes(code) ? code : 'operation-failed'
  return new Error(`Local control failed; stage=${stage} reason=${reason}. Check that all browser commands use the same private HOME and profile. If the prior CLI and Chrome have stopped, use browser recover with that profile to verify stale artifacts; never blindly delete locks or sockets. Private error details suppressed.`)
}
