import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
const require = createRequire(new URL('../HTMLEditor/package.json', import.meta.url))
const { build } = require('esbuild')
await mkdir('build', {recursive:true})
const markdownIt = await readFile('Vendor/YankNote/node_modules/markdown-it/dist/markdown-it.min.js','utf8')
await build({
  entryPoints: ['scripts/document-tools.mjs'], bundle:true, platform:'browser', target:'safari17',
  format:'iife', globalName:'DocumentTools', minify:true, outfile:'build/document-tools.js',
  nodePaths: [fileURLToPath(new URL('../HTMLEditor/node_modules', import.meta.url))],
  banner:{js: markdownIt + '\n'}
})
await writeFile('build/markdown-it-LICENSE.txt', await readFile('Vendor/YankNote/node_modules/markdown-it/LICENSE'))
