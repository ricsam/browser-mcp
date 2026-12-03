import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { connectForward } from '../forward/connector.js';
import type { ForwardCapability } from '../../../shared/forwarding.js';

export async function runForward(args: string[]): Promise<void> {
  if(args.includes('--help')){console.log('browser-mcp forward --capability-file <private-json-file> | --stdin\nOne lease, no reconnect. Capability bytes are sensitive; never pass a token in argv.');return;}
  let text:string;
  if(args.length===1&&args[0]==='--stdin') {
    const parts:Buffer[]=[];let size=0;for await(const chunk of process.stdin){const b=Buffer.from(chunk);size+=b.length;if(size>16_384)throw new Error('capability too large');parts.push(b);}text=Buffer.concat(parts).toString('utf8');
  } else if(args.length===2&&args[0]==='--capability-file') {
    const handle=await open(args[1]!,constants.O_RDONLY|constants.O_NOFOLLOW);
    try {const stat=await handle.stat();if(!stat.isFile()||stat.size>16_384||(process.platform!=='win32'&&((stat.mode&0o077)!==0||stat.uid!==process.getuid?.())))throw new Error('capability file must be private, owned, regular, <=16 KiB');text=await handle.readFile('utf8');}finally{await handle.close();}
  } else throw new Error('use forward --capability-file <path> or --stdin; tokens in arguments are not accepted');
  let cap:ForwardCapability;try{cap=JSON.parse(text);}catch{throw new Error('invalid capability JSON');}
  if(cap.role!=='agent')throw new Error('agent capability required');
  const connection=await connectForward(cap);
  const stop=()=>connection.close();process.once('SIGINT',stop);process.once('SIGTERM',stop);
  try{await connection.closed;}finally{process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);}
}
