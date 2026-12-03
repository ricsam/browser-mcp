#!/usr/bin/env node
const args=process.argv.slice(2)
const command=args.shift()
// Like every other module, the version loads on demand, so the entry imports nothing.
const version=async()=>(await import('./version')).CLI_VERSION
async function main() {
  if(!command||command==='--help'||command==='help') { console.log(`@ricsam/browser-mcp ${await version()}\nUsage: browser-mcp browser start|status|pause|resume|stop|recover [options]\n       browser-mcp files upload|download [options]\n       browser-mcp secrets export|exec [options]\n       browser-mcp forward --capability-file PATH\nLaunch multiple browsers: browser-mcp browser start --profile work --profile personal\nBrowser dependencies load only for browser commands. No automatic Chrome downloads.`); return }
  if(command==='--version') { console.log(await version()); return }
  if(command==='browser') return (await import('./browser/main')).runBrowser(args)
  if(command==='files') return (await import('./agent/files')).runFilesCommand(args)
  if(command==='secrets') return (await import('./agent/secrets')).runSecretsCommand(args)
  if(command==='forward') return (await import('./agent/forward')).runForward(args)
  throw new Error('Unknown command. Use --help.')
}
main().catch(error=>{console.error(error instanceof Error?error.message:'Command failed');process.exitCode=1})
