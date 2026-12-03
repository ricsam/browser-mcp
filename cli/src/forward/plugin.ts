import type { RuntimePlugin } from '../runtime/plugins.js';
import { sameScope, type ForwardCapability, type ForwardScope, FORWARD } from '../../../shared/forwarding.js';
import { connectForward, type ForwardConnection } from './connector.js';

export function createForwardPlugin(options: { serverUrl: string }): RuntimePlugin {
  const allowed=new URL(FORWARD.path,options.serverUrl);allowed.protocol='wss:';
  const leases=new Map<string,{scope:ForwardScope;connection:ForwardConnection}>();
  let generation=0;const pending=new Set<string>();
  return {
    operations:['forward.start','forward.stop','forward.list'],
    async execute(op,args,scope) {
      if(op==='forward.start') {
        const cap=args.capability as ForwardCapability;
        if(!cap||cap.role!=='browser'||!sameScope(scope,cap.scope)||cap.url!==allowed.toString())throw new Error('forward scope or server mismatch');
        if(leases.has(cap.id)||pending.has(cap.id)||leases.size+pending.size>=FORWARD.maxScopeLeases)throw new Error('forward runtime quota or duplicate');
        const admittedGeneration=generation;pending.add(cap.id);
        let connection:ForwardConnection;
        try {connection=await connectForward(cap);} finally {pending.delete(cap.id);}
        if(generation!==admittedGeneration){connection.close();throw new Error('forward scope ended during setup');}
        leases.set(cap.id,{scope:{...scope},connection});void connection.closed.then(()=>leases.delete(cap.id));
        return {id:cap.id,...connection.status()};
      }
      if(op==='forward.list')return [...leases].filter(([,l])=>sameScope(l.scope,scope)).map(([id,l])=>({id,...l.connection.status()}));
      if(op==='forward.stop'){const id=String(args.id);const l=leases.get(id);if(l&&!sameScope(scope,l.scope))throw new Error('forward not found');l?.connection.close();leases.delete(id);return {id,stopped:true};}
      throw new Error('unknown forward operation');
    },
    onDisconnect(){generation++;for(const l of leases.values())l.connection.close();leases.clear();},
    onSessionEnd(scope){generation++;for(const [id,l] of leases)if(sameScope(l.scope,scope)){l.connection.close();leases.delete(id);}},
  };
}
