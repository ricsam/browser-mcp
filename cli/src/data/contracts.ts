// Kept standalone: the published CLI never imports server/workspace sources.
export type Scope = {browserId:string;tokenId:string;sessionKey:string;instanceId:string};
export type Grant = {transferId:string;resourceId:string;purpose:'upload'|'download'|'secret-export';method:'PUT'|'GET';url:string;headers:{Authorization:string};expiresAt:number;limits:{maxBytes:number;maxAttempts:number;resumable:false}};
export const LIMITS={file:256*1024*1024,session:512*1024*1024,browser:1024*1024*1024,secret:1024*1024,value:65536,count:128,ttl:300000,duration:120000};
export const sameScope=(a:Scope,b:Scope)=>a.browserId===b.browserId&&a.tokenId===b.tokenId&&a.sessionKey===b.sessionKey&&a.instanceId===b.instanceId;
export const validName=(n:string)=>/^[A-Za-z_][A-Za-z0-9_]*$/.test(n);
export function secureDataUrl(u:URL,allowInsecureLoopback=false){return u.protocol==='https:'||(allowInsecureLoopback&&u.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(u.hostname));}
export function validateGrant(g:Grant, origin:string,resourceId:string,allowInsecureLoopback=false){const u=new URL(g.url);if(!secureDataUrl(u,allowInsecureLoopback)||u.origin!==new URL(origin).origin||u.username||u.password||u.search||u.hash||!/^\/api\/native-data\/[a-zA-Z0-9-]+\/runtime$/.test(u.pathname)||g.resourceId!==resourceId||g.expiresAt<=Date.now()||g.expiresAt>Date.now()+65000||!/^Bearer [A-Za-z0-9_-]{43}$/.test(g.headers.Authorization)||!Number.isSafeInteger(g.limits.maxBytes)||g.limits.maxBytes<0||g.limits.maxBytes>LIMITS.file)throw new Error('Invalid data grant');}
