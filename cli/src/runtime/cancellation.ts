import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import type { BrowserContext } from 'playwright-core'
const current=new AsyncLocalStorage<AbortSignal>()
const installed=new WeakSet<object>()
/** Pinned private transport adapter: 1.63 dispatch supports per-call abort signals.
 * Abort stops pending actionability waits; already-dispatched page JS is uncertain. */
export function installCancellation(context:BrowserContext) {
 const require=createRequire(import.meta.url)
 if(require('playwright-core/package.json').version!=='1.63.0')throw new Error('Cancellation adapter unavailable')
 const connection=(context as any)._connection
 if(!connection||typeof connection.sendMessageToServer!=='function')throw new Error('Cancellation transport unavailable')
 if(installed.has(connection))return
 const original=connection.sendMessageToServer
 const source=Function.prototype.toString.call(original)
 if(original.length!==4 || !source.includes('options.signal') || !source.includes('__abort__'))throw new Error('Cancellation transport signature changed')
 connection.sendMessageToServer=function(object:any,method:string,params:any,options:any){
  const signal=current.getStore()
  return original.call(this,object,method,params,signal?{...options,signal}:options)
 }
 installed.add(connection)
}
export function withCancellation<T>(signal:AbortSignal,work:()=>Promise<T>):Promise<T>{return current.run(signal,work)}
/** Run work that outlives the operation that started it (a browser session's Chrome starting or
 * stopping), so cancelling that operation does not abort it midway. */
export function outsideCancellation<T>(work:()=>Promise<T>):Promise<T>{return current.exit(work)}
