import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { selectMacCodex } from '../runtime/macos-codex.mjs';
import { createNodeSpawner } from '../runtime/node-spawner.mjs';

test('macOS compares desktop, PATH and the global ACP native Codex and respects explicit overrides', {
  skip: process.platform !== 'darwin',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'PageWeave cli test '));
  t.after(() => rm(root, {recursive:true,force:true}));
  const program = async (path, version) => {
    await writeFile(path, '#!/bin/sh\necho codex-cli ' + version + '\n', {mode:0o755});
    return path;
  };
  const cli = await program(join(root,'codex'), '0.169.1');
  const app = await program(join(root,'desktop'), '0.177.1');
  const bridge = join(root,'bridge');
  await symlink(await program(join(root,'acp.js'), '2.9.0'), bridge);
  const pkg = join(root,'node_modules/@openai/codex');
  const target = (process.arch === 'arm64' ? 'aarch64' : 'x86_64') + '-apple-darwin';
  const bin = join(pkg,'vendor',target,'bin');
  await mkdir(bin,{recursive:true});
  await mkdir(join(pkg,'bin'));
  await writeFile(join(pkg,'package.json'), JSON.stringify({name:'@openai/codex',bin:'bin/codex.js',version:'0.171.0'}));
  await program(join(pkg,'bin/codex.js'),'bad');
  const native = await program(join(bin,'codex'),'0.171.0');
  const choose = (desktop, env = {}) => selectMacCodex(createNodeSpawner(env),env,process.execPath,bridge,cli,desktop);
  assert.equal(await choose([app]),app);
  assert.equal(await choose([app],{CODEX_PATH:cli}),cli);
  assert.equal((await choose([])).endsWith('/vendor/'+target+'/bin/codex'),true);
  await program(native,'0.177.1');
  await program(cli,'0.177.1');
  assert.equal(await choose([app]),cli);
  await assert.rejects(choose([app],{CODEX_PATH:join(root,'gone')}), /CODEX_PATH/);
});
