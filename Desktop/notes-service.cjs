const path = require('node:path');
const fs = require('node:fs');
const { dialog } = require('electron');

let startedPromise = null;
let serverInstance = null;
let originUrl = null;
let killPtyFn = null;

async function ensureNotesService(profileDir) {
  if (originUrl && serverInstance) return originUrl;
  if (startedPromise) return startedPromise;

  startedPromise = (async () => {
    const dataDir = path.join(profileDir, 'NotesWindow');
    fs.mkdirSync(dataDir, { recursive: true });
    if (!process.argv.some((a) => a.startsWith('--data-dir='))) {
      process.argv.push('--data-dir=' + dataDir);
    }

    const bundledPath = path.resolve(__dirname, '../Vendor/YankNote/dist/main/pw-embedded.cjs');
    const yn = fs.existsSync(bundledPath)
      ? require(bundledPath)
      : require('./yn-embedded-entry.cjs');

    killPtyFn = yn.killPtyProcesses;
    yn.registerAction('get-proxy-dispatcher', yn.getProxyDispatcher);
    yn.registerAction('new-proxy-dispatcher', yn.newProxyDispatcher);
    yn.registerAction('show-open-dialog', (options) => dialog.showOpenDialog(options));
    yn.registerAction('get-main-widow', () => undefined);
    for (const name of [
      'refresh-menus',
      'shortcuts.reload',
      'updater.change-source',
      'show-main-window',
      'hide-main-window',
    ]) {
      yn.registerAction(name, () => {});
    }

    yn.startup();
    yn.initEnvs();
    yn.config.set('editor.external-file-readonly', false);
    yn.config.set('extension.auto-upgrade', false);

    const result = yn.startServer(0, { embedded: true });
    if (!result?.server) throw new Error('Yank Note 笔记服务未能启动。');

    await new Promise((resolve, reject) => {
      if (result.server.listening) return resolve();
      result.server.once('listening', resolve);
      result.server.once('error', reject);
    });

    serverInstance = result.server;
    const addr = serverInstance.address();
    originUrl = `http://127.0.0.1:${addr.port}/`;
    return originUrl;
  })().catch((err) => {
    startedPromise = null;
    throw err;
  });

  return startedPromise;
}

async function stopNotesService() {
  try {
    if (killPtyFn) await Promise.allSettled([killPtyFn()]);
  } catch {}
  try {
    if (serverInstance) {
      await new Promise((resolve) => serverInstance.close(() => resolve()));
    }
  } catch {}
  serverInstance = null;
  originUrl = null;
  startedPromise = null;
}

module.exports = {
  ensureNotesService,
  stopNotesService,
};
