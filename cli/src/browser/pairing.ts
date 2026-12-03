import fs from 'node:fs/promises'
import path from 'node:path'
import { randomBytes, createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
export function serverURL(raw: string) {
  const u = new URL(raw)
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(u.hostname))) throw new Error('Server must use HTTPS (HTTP is permitted only for loopback development)')
  if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) throw new Error('Server must be a canonical origin')
  return u.origin
}
export async function credential(root: string, server: string, profile: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const filename = path.join(root,`credential-${createHash('sha256').update(`${server}\n${profile}`).digest('hex').slice(0,24)}.json`)
  try {
    const stat = await fs.lstat(filename)
    if (!stat.isFile() || stat.isSymbolicLink() || (process.platform !== 'win32' && (stat.mode & 0o077))) throw new Error('Unsafe credential file')
    const value = JSON.parse(await fs.readFile(filename,'utf8'))
    if (value.server !== server || !/^br_[\w-]+$/.test(value.token)) throw new Error('Invalid credential file')
    return value.token as string
  } catch(e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
  const post = async (route: string, body: unknown) => {
    const response = await fetch(server+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),redirect:'error',signal:signal ? AbortSignal.any([signal,AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000)})
    if (!response.ok) throw new Error(`Pairing rejected (${response.status})`)
    return await response.json() as any
  }
  const verifier = randomBytes(32).toString('base64url'), challenge = createHash('sha256').update(verifier).digest('hex')
  const grant = await post('/api/device/start',{name:`Native Chrome (${profile})`,challenge})
  const verification = new URL(grant.verificationUrl)
  if (verification.origin !== server) throw new Error('Pairing origin mismatch')
  console.error(`Approve this dedicated browser (${profile}): ${verification.href}`)
  const deadline = Date.now()+Math.min(600,Number(grant.expiresIn))*1000
  while (Date.now()<deadline) {
    await delay(Math.max(3,Number(grant.interval))*1000,undefined,{signal})
    const result = await post('/api/device/poll',{deviceCode:grant.deviceCode,verifier})
    if (result.status === 'pending') continue
    const token = result.connectionToken
    if (typeof token !== 'string' || !/^br_[\w-]+$/.test(token)) throw new Error('Pairing did not return a browser credential')
    signal?.throwIfAborted()
    await fs.writeFile(filename,JSON.stringify({server,token}),{mode:0o600,flag:'wx'})
    return token
  }
  throw new Error('Pairing expired')
}
