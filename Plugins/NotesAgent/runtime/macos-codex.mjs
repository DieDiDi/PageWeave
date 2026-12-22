// SPDX-License-Identifier: AGPL-3.0-or-later
// Adapted from 54yyyu/zotero-mcp #811 and #924. The Node host can resolve
// the native npm binary directly, including behind a global codex-acp symlink.
import { realpathSync } from 'node:fs';
import { resolveMacOSCodex } from '../vendor/zotero-agent/src/agent/codex-executable.ts';
import { isAbsolute } from 'node:path';
import { atLeast, locateBundledCodex } from '../vendor/zotero-agent/src/agent/bridges.ts';
import { executableFile } from './windows-launch.mjs';

export const desktopCodex = [
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  '/Applications/Codex.app/Contents/Resources/codex',
];

export async function selectMacCodex(spawner, env, node, bridge, cli, desktop = desktopCodex) {
  const explicit = env.CODEX_PATH;
  if (explicit && (!isAbsolute(explicit) || !executableFile(explicit))) {
    throw new Error('CODEX_PATH 未指向可执行的 Codex，请检查该路径。');
  }
  let bundled;
  if (!explicit && node && bridge) {
    try {
      bundled = await locateBundledCodex(spawner, env, node, { entry: realpathSync(bridge) });
    } catch { /* an external bridge may not have a bundled CLI */ }
  }
  const candidates = explicit ? [explicit] : [cli, ...desktop, bundled?.entry];
  const paths = [...new Set(candidates.filter(file => file && executableFile(file)))];
  const versions = await Promise.all(paths.map(async path => {
    try {
      if (node && realpathSync(path).endsWith('/bin/codex.js')) {
        const native = await resolveMacOSCodex(spawner, env, node, path).catch(() => null);
        if (native && executableFile(native)) path = native;
      }
      const result = await spawner.run(path, ['--version'], {env, timeoutMs: 5000});
      const version = result.code === 0 && result.stdout.match(/\b\d+\.\d+\.\d+\b/)?.[0];
      if (version) return {path, version};
    } catch { /* try the remaining installations */ }
  }));
  // On a tie keep the user's own installation, just as Zotero Agent does.
  let best;
  for (const candidate of versions) {
    if (candidate && (!best || !atLeast(best.version, candidate.version))) best = candidate;
  }
  if (!best) throw new Error('无法启动 Codex CLI，请检查 codex --version 或 CODEX_PATH。');
  return best.path;
}
