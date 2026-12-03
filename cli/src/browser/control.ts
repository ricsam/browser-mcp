import fs from 'node:fs/promises'
import path from 'node:path'
import type net from 'node:net'
import { cleanupSteps, onceAsync } from './cleanup'
import { assertControlPaths, assertControlSocketPath, privateControlPrefix } from './control-path'

/** libuv unlinks its bound pathname on close (including process exit), without
 * checking its inode. Bind privately and publish a hard link, so it can never
 * unlink a replaced public control socket. No public listener is overwritten. */
export async function listenControl(server: net.Server, root: string, controlPath: string) {
  assertControlPaths(root, controlPath)
  const rootStat = await fs.lstat(root)
  const directory = await fs.mkdtemp(path.join(root,privateControlPrefix))
  const dirStat = await fs.lstat(directory), boundPath = path.join(directory,'s')
  let socketStat: Awaited<ReturnType<typeof fs.lstat>> | undefined, published = false
  const close = onceAsync(() => cleanupSteps([
    ['Control listener', async () => {
      if (server.listening) await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()))
    }],
    ['Control pathname', async () => {
      if (!published) return
      const parent = await fs.lstat(root)
      if (await fs.realpath(root)!==root || !parent.isDirectory() || parent.isSymbolicLink() || parent.dev!==rootStat.dev || parent.ino!==rootStat.ino || parent.uid!==rootStat.uid) throw new Error(`Control root ownership changed; retained ${controlPath}`)
      const stat = await fs.lstat(controlPath).catch(error=>{if(error.code!=='ENOENT')throw error})
      if (!stat) return
      if (!stat.isSocket() || !socketStat || stat.nlink!==1 || stat.dev!==socketStat.dev || stat.ino!==socketStat.ino || stat.ctimeMs!==socketStat.ctimeMs || stat.mode!==socketStat.mode || stat.uid!==socketStat.uid) throw new Error(`Control socket ownership changed; retained ${controlPath}`)
      await fs.unlink(controlPath)
    }],
    ['Private control directory', async () => {
      const stat = await fs.lstat(directory)
      if (await fs.realpath(directory)!==directory || !stat.isDirectory() || stat.isSymbolicLink() || stat.dev!==dirStat.dev || stat.ino!==dirStat.ino || stat.uid!==dirStat.uid) throw new Error(`Control directory ownership changed; retained ${directory}`)
      // Nonrecursive removal: do not scavenge unexpected files.
      await fs.unlink(path.join(directory,'ownership.json'))
      await fs.rmdir(directory)
    }],
  ]))
  try {
    await fs.writeFile(path.join(directory,'ownership.json'),JSON.stringify({pid:process.pid,controlPath,ownedPaths:[directory,boundPath]}),{mode:0o600,flag:'wx'})
    assertControlSocketPath(boundPath)
    await new Promise<void>((resolve,reject)=> {server.once('error',reject);server.listen(boundPath,resolve)})
    socketStat=await fs.lstat(boundPath)
    await fs.chmod(boundPath,0o600)
    await fs.link(boundPath,controlPath)
    published=true
    // Only the public inode remains; the private name stays reserved by its
    // owned directory until close. A crash's private directory is recovery-only.
    await fs.unlink(boundPath)
    socketStat=await fs.lstat(controlPath)
    return close
  } catch (error) {
    try {await close()} catch (cleanupError) {throw new AggregateError([error,cleanupError],`${error}\n${cleanupError}`)}
    throw error
  }
}
