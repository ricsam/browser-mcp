import { chmod, mkdir, readdir, unlink } from 'node:fs/promises'
import path from 'node:path'
const root=path.resolve(import.meta.dir,'..')
const output=path.join(root,'cli/dist')
await mkdir(output,{recursive:true})
const result=await Bun.build({entrypoints:[path.join(root,'cli/src/main.ts')],outdir:output,target:'node',format:'esm',splitting:true,minify:false,sourcemap:'none',external:['playwright-core','ws'],naming:{entry:'main.js',chunk:'chunk-[hash].js'}})
if(!result.success) throw new AggregateError(result.logs,'CLI build failed')
for(const file of result.outputs) {
  const text=await file.text()
  if(/(?:from\s*|import\s*\()\s*["'](?:@ricsam\/r5d|bun:|\.\.\/)/.test(text)) throw new Error('Private or source-relative dependency in CLI bundle')
}
const generated = new Set(result.outputs.map(file=>path.basename(file.path)))
// Only remove our well-known generated bundle filenames; preserve unrelated files.
for(const file of await readdir(output)) if(/^(main|chunk-[a-z0-9]+)\.js$/.test(file)&&!generated.has(file)) await unlink(path.join(output,file))
await chmod(path.join(output,'main.js'),0o755)
console.log(`Built Node CLI (${result.outputs.length} modules); external dependencies: playwright-core@1.63.0, ws@8.22.0`)
