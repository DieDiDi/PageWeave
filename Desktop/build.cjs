const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const runNode = (script, cwd = root) =>
  execFileSync(process.execPath, [script], { cwd, stdio: 'inherit' });

// 1. Build NotesAgent plugin
runNode(path.join(root, 'Plugins/NotesAgent/build.mjs'));

// 2. Build HTMLEditor if needed & stage into Desktop/generated
runNode(path.join(root, 'HTMLEditor/build.mjs'), path.join(root, 'HTMLEditor'));

// 3. Build document-tools.js
runNode(path.join(root, 'scripts/build_document_tools.mjs'), root);

// 4. Build YankNote frontend & server if dist is missing
const ynDir = path.join(root, 'Vendor/YankNote');
if (
  !fs.existsSync(path.join(ynDir, 'dist/renderer/index.html')) ||
  !fs.existsSync(path.join(ynDir, 'dist/main/pmaster-server.js'))
) {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npmCmd, ['run', 'build:fe'], { cwd: ynDir, stdio: 'inherit', shell: true });
  execFileSync(
    process.execPath,
    [
      path.join(ynDir, 'node_modules/typescript/bin/tsc'),
      '--skipLibCheck',
      '--esModuleInterop',
      'true',
      '--target',
      'es2021',
      '--moduleResolution',
      'node',
      '--module',
      'commonjs',
      'src/main/pmaster-server.ts',
      '--outDir',
      './dist',
    ],
    { cwd: ynDir, stdio: 'inherit' },
  );
  runNode(path.join(ynDir, 'scripts/copy-assets.js'), ynDir);
}

// 5. Bundle YankNote embedded Koa backend & watch-worker so packaged app needs zero YankNote node_modules
esbuild.buildSync({
  entryPoints: [path.join(root, 'Desktop/yn-embedded-entry.cjs')],
  bundle: true,
  platform: 'node',
  target: 'node24',
  external: ['electron', 'node-pty', 'fsevents'],
  outfile: path.join(ynDir, 'dist/main/pw-embedded.cjs'),
  logLevel: 'warning',
});

if (fs.existsSync(path.join(ynDir, 'dist/main/server/watch-worker.js'))) {
  esbuild.buildSync({
    entryPoints: [path.join(ynDir, 'dist/main/server/watch-worker.js')],
    bundle: true,
    platform: 'node',
    target: 'node24',
    external: ['electron', 'fsevents'],
    outfile: path.join(ynDir, 'dist/main/server/watch-worker.bundled.js'),
    logLevel: 'warning',
  });
  fs.copyFileSync(
    path.join(ynDir, 'dist/main/server/watch-worker.bundled.js'),
    path.join(ynDir, 'dist/main/watch-worker.js'),
  );
}

// 6. Stage generated assets & bundle Desktop UI
const genDir = path.join(root, 'Desktop/generated');
fs.mkdirSync(genDir, { recursive: true });
fs.copyFileSync(path.join(root, 'HTMLEditor/dist/editor.html'), path.join(genDir, 'html-editor.html'));
fs.copyFileSync(path.join(root, 'build/document-tools.js'), path.join(genDir, 'document-tools.js'));

esbuild.buildSync({
  entryPoints: [path.join(root, 'Desktop/ui.js')],
  bundle: true,
  outfile: path.join(genDir, 'ui.js'),
  loader: { '.woff': 'file', '.woff2': 'file', '.ttf': 'file' },
  minify: true,
  legalComments: 'linked',
});

// 7. Optional Windows x64 Portable Package
if (process.argv.includes('--package')) {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new Error('请在 Windows x64 环境执行打包。');
  }
  const out = path.join(root, 'build/PageWeave-Windows-x64');
  const appDir = path.join(out, 'resources/app');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  fs.cpSync(path.join(root, 'node_modules/electron/dist'), out, { recursive: true });
  fs.renameSync(path.join(out, 'electron.exe'), path.join(out, 'PageWeave.exe'));

  const copyItems = [
    'Desktop/index.html',
    'Desktop/generated',
    'Desktop/main.cjs',
    'Desktop/preload.cjs',
    'Desktop/agent-preload.cjs',
    'Desktop/html-preload.cjs',
    'Desktop/yn-preload.cjs',
    'Desktop/notes-service.cjs',
    'Desktop/sqlite-store.cjs',
    'Desktop/mcp-host.cjs',
    'Desktop/layout-tree.cjs',
    'Desktop/plugin-catalog.cjs',
    'Desktop/editor-views.cjs',
    'Desktop/webdav.cjs',
    'Desktop/webdav-folders.cjs',
    'Desktop/workspace-tools.cjs',
    'Sources/NotesManagerFeature/markdown-attachments.js',
    'Resources/AppIcon.png',
    'HTMLEditor/dist',
    'Vendor/YankNote/dist',
    'Vendor/YankNote/help',
    'Vendor/YankNote/LICENSE',
    'Plugins/NotesScripts',
    'Plugins/NotesAgent/manifest.json',
    'Plugins/NotesAgent/server.mjs',
    'Plugins/NotesAgent/web',
    'Plugins/NotesAgent/runtime',
    'Plugins/NotesAgent/dist',
    'Plugins/NotesAgent/vendor',
    'Plugins/NotesAgent/package.json',
    'node_modules/@agentclientprotocol/codex-acp',
    'node_modules/saxes',
    'node_modules/xmlchars',
    'package.json',
    'LICENSE',
    'THIRD_PARTY_NOTICES.md',
  ];

  for (const rel of copyItems) {
    const src = path.join(root, rel);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(appDir, rel), { recursive: true });
    }
  }

  for (const docName of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'README-Windows.md']) {
    const src = path.join(root, docName);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(out, docName));
  }

  const exe = path.join(out, 'PageWeave.exe');
  const icon = path.join(out, 'resources/PageWeave.ico');
  require('png-to-ico')
    .default(path.join(root, 'Resources/AppIcon.png'))
    .then((bytes) => {
      fs.writeFileSync(icon, bytes);
      return require('rcedit').rcedit(exe, {
        icon,
        'product-version': '3.8.0',
        'file-version': '3.8.0',
        'version-string': {
          ProductName: 'PageWeave',
          FileDescription: 'PageWeave Markdown & HTML Editor',
          OriginalFilename: 'PageWeave.exe',
          CompanyName: 'PageWeave',
        },
      });
    })
    .then(() => console.log('Packaged:', exe));
}
