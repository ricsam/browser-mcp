import { resolve } from 'node:path'
import { mkdir, rm } from 'node:fs/promises'

const edition = process.env.EDITION ?? 'community'
if (edition !== 'community' && edition !== 'managed') throw new Error('EDITION must be community or managed')
await rm('dist/server.js', { force: true })
await mkdir('dist', { recursive: true })
const web = Bun.spawn(['bun', 'run', 'build'], { cwd: resolve('frontend'), stdout: 'inherit', stderr: 'inherit' })
if (await web.exited) throw new Error('Frontend build failed')
const result = await Bun.build({
  entrypoints: ['backend/server.ts', 'backend/migrate.ts'],
  outdir: 'dist',
  target: 'bun',
  minify: false,
  sourcemap: 'none',
  plugins: [{
    name: 'edition',
    setup(build) {
      build.onResolve({ filter: /^@edition$/ }, () => ({ path: resolve(`backend/editions/${edition}.ts`) }))
    },
  }],
})
if (!result.success) { console.error(result.logs); process.exit(1) }
console.log(`Built ${edition} edition`)
