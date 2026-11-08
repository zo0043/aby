import { build } from 'esbuild'
import { copyFileSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(new URL('..', import.meta.url).pathname)
mkdirSync(resolve(root, 'packages/host/lib'), { recursive: true })
await build({
  entryPoints: [resolve(root, 'packages/host/src/index.ts')],
  outfile: resolve(root, 'packages/host/lib/index.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  sourcemap: false,
  external: ['@deepseek-ai/*'],
  logLevel: 'info',
})
copyFileSync(resolve(root, 'packages/client/src/client.js'), resolve(root, 'packages/host/lib/client.js'))
console.log('built packages/host/lib/index.js and lib/client.js')
