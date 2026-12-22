import { build } from 'esbuild'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

const result = await build({
  entryPoints: ['editor.js'], bundle: true, platform: 'browser', format: 'iife',
  target: 'safari17', minify: true, write: false, metafile: true,
})
const shell = await readFile('index.html', 'utf8')
const code = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')
await mkdir('dist', {recursive: true})
await writeFile('dist/editor.html', shell.replace('/*BUNDLE*/', () => code))
const packages = new Set(Object.keys(result.metafile.inputs).filter(name => name.startsWith('node_modules/'))
  .map(name => name.match(/^node_modules\/(?:@[^/]+\/)?[^/]+/)[0]))
let licenses = ''
for (const pkg of packages) {
  const meta = JSON.parse(await readFile(join(pkg, 'package.json'), 'utf8'))
  const license = await readFile(join(pkg, 'LICENSE'), 'utf8').catch(() => readFile(join(pkg, 'LICENSE.md'), 'utf8'))
  licenses += meta.name + ' ' + meta.version + '\n' + license + '\n\n'
}
await writeFile('dist/THIRD_PARTY.txt', licenses)
