import { randomUUID } from 'node:crypto';
import type { RuntimeAccess } from '../runtime/plugins.js';
import { LIMITS,sameScope,validName,type Scope } from './contracts.js';
import { serializeSecrets } from './serialization.js';
interface Entry {id:string;scope:Scope;tabId:string;document:string;generation:number;origin:string;expiresAt:number;values:Record<string,string>}
/**
 * Values a capture took from one document: the tab's page, or the frame `frames` named. They last
 * five minutes and end with that document (its frame navigates, also within the document with
 * history.pushState or a fragment change, or goes away, or the page navigates), not with other
 * frames' navigations (!824, !832); a handoff, the tab's close, the session's end and a disconnect
 * end them too.
 */
export class SecretVault {
  private entries=new Map<string,Entry>();
  private epoch=0;
  constructor(private access:RuntimeAccess){}
  private sweep(){for(const [id,e] of this.entries)if(e.expiresAt<=Date.now())this.entries.delete(id);}
  // The vault's tab under the runtime's own name for its tab IDs, so that the server shows its public
  // tabId, in browser_list_secrets too, where it sits inside each vault (!839).
  private metadata(e:Entry){return {vaultId:e.id,names:Object.keys(e.values),count:Object.keys(e.values).length,expiresAt:e.expiresAt,runtimeTabId:e.tabId,generation:e.generation};}
  async capture(scope:Scope,tabId:string,code:string,frames?:string[]){
    if(code.length>65536)throw new Error('Capture rejected');
    const epoch=this.epoch,target=await this.access.resolveTarget(tabId,scope,frames);
    try {
      let timer:ReturnType<typeof setTimeout>|undefined;
      const values=await Promise.race([this.access.suppressDiagnostics(tabId,()=>target.frame.evaluate(async ({code,limits})=>{
        const values:Record<string,string>=Object.create(null);let bytes=0;
        const helper=Object.freeze({secrets:Object.freeze({set:async(name:unknown,value:unknown)=>{
          if(typeof name!=='string'||name.length>128||!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)||typeof value!=='string'||Object.hasOwn(values,name)||Object.keys(values).length>=limits.count)throw new Error('Capture rejected');
          const size=new TextEncoder().encode(value).length;if(size>limits.value||(bytes+=size+name.length+64)>limits.secret)throw new Error('Capture rejected');values[name]=value;
        }})});
        // Function-scoped argument only; no global binding or vault reader. Return value discarded.
        const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
        try{await new AsyncFunction('browserMcp',code)(helper);return values;}catch{throw new Error('Capture failed');}
      },{code,limits:LIMITS})),new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>reject(new Error('Capture timeout')),15000);timer.unref?.();})]).finally(()=>{if(timer)clearTimeout(timer);});
      target.assertCurrent();if(epoch!==this.epoch)throw new Error('Capture invalidated');
      this.sweep();const entries=[...this.entries.values()];if(entries.length>=128||entries.filter(e=>e.scope.browserId===scope.browserId).length>=64||entries.filter(e=>sameScope(e.scope,scope)).length>=32)throw new Error('Vault count exceeded');let total=entries.length*1024;for(const e of entries)for(const [name,v] of Object.entries(e.values))total+=Buffer.byteLength(v)+name.length+64;
      const clean:Record<string,string>=Object.create(null);for(const [name,value]of Object.entries(values)){if(!validName(name)||name.length>128||typeof value!=='string'||Buffer.byteLength(value)>LIMITS.value)throw new Error('Capture rejected');clean[name]=value;total+=Buffer.byteLength(value)+name.length+64;}
      if(!Object.keys(clean).length||Object.keys(clean).length>LIMITS.count||total+1024>LIMITS.secret)throw new Error('Vault quota exceeded');
      const entry:Entry={id:randomUUID(),scope:{...scope},tabId,document:target.document,generation:target.generation,origin:new URL(target.frame.url()).origin,expiresAt:Date.now()+LIMITS.ttl,values:clean};this.entries.set(entry.id,entry);return this.metadata(entry);
    } catch {throw new Error('Secret capture failed; values and diagnostics suppressed');}
  }
  list(scope:Scope){this.sweep();return [...this.entries.values()].filter(e=>sameScope(e.scope,scope)).map(e=>this.metadata(e));}
  delete(scope:Scope,ids:string[]){for(const id of ids){const e=this.entries.get(id);if(e&&sameScope(e.scope,scope))this.entries.delete(id);}return {deleted:true};}
  async snapshot(scope:Scope,id:string,names:string[],format:'json'|'dotenv') {this.sweep();const epoch=this.epoch;const e=this.entries.get(id);if(!e||!sameScope(e.scope,scope)||!names.length||new Set(names).size!==names.length)throw new Error('Unknown secret selection');const target=await this.access.resolveDocument(e.tabId,scope,e.document);target.assertCurrent();if(epoch!==this.epoch||this.entries.get(id)!==e||e.expiresAt<=Date.now())throw new Error('Secret export invalidated');if(new URL(target.frame.url()).origin!==e.origin)throw new Error('Stale secret document');const selected:Record<string,string>=Object.create(null);for(const name of names){if(!Object.hasOwn(e.values,name))throw new Error('Unknown secret selection');selected[name]=e.values[name]!;}return {bytes:Buffer.from(serializeSecrets(selected,format)),tabId:e.tabId,document:e.document,assertCurrent:()=>{target.assertCurrent();if(epoch!==this.epoch||this.entries.get(id)!==e||e.expiresAt<=Date.now())throw new Error('Secret export invalidated');}};}
  /**
   * An HTTP sign-in's username and password (!799), under the same rules as an export: an entry of
   * this scope that has not expired, whose source document is still current. The values go to one
   * CDP call in the runtime and never leave it.
   */
  async reveal(scope:Scope,id:string,names:{username:string;password:string}):Promise<{username:string;password:string}> {
    this.sweep();const epoch=this.epoch;const e=this.entries.get(id);
    if(!e||!sameScope(e.scope,scope)||!Object.hasOwn(e.values,names.username)||!Object.hasOwn(e.values,names.password))throw new Error('Unknown secret selection');
    const target=await this.access.resolveDocument(e.tabId,scope,e.document);target.assertCurrent();
    if(epoch!==this.epoch||this.entries.get(id)!==e||e.expiresAt<=Date.now())throw new Error('Secret selection invalidated');
    if(new URL(target.frame.url()).origin!==e.origin)throw new Error('Stale secret document');
    return {username:e.values[names.username]!,password:e.values[names.password]!};
  }
  /**
   * Removes the entries `predicate` matches. `invalidate` also refuses captures, exports and sign-ins
   * in progress: lifecycle revocations do. A document that ended does not need to: their own targets
   * find that, and a frame elsewhere in the tab that navigates must not refuse them (!824).
   */
  revoke(predicate:(e:{scope:Scope;tabId:string;document:string})=>boolean,invalidate=true){if(invalidate)this.epoch++;for(const[id,e]of this.entries)if(predicate(e))this.entries.delete(id);}
}
