const fs = require('node:fs');
const path = require('node:path');
const { check, hash, sync } = require('./webdav.cjs');

function accountId(address, user) {
  const url = new URL(address);
  url.pathname = url.pathname.replace(/\/+$/, '') + '/';
  return hash(JSON.stringify([url.href, user, []]));
}

// Import the old per-notebook comparison records once, without modifying them.
function importHistory(before, profile, parent, dav, names) {
  for (const name of names) {
    const root = path.join(parent, check(name));
    const file = path.join(profile, hash(root).slice(0, 24) + '-' + dav.child(name).id + '.json');
    if (!fs.existsSync(file)) continue;
    before.set(name + '/', { dir: true });
    for (const [rel, record] of Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))) {
      before.set(name + '/' + rel, record);
      for (let i = rel.indexOf('/'); i >= 0; i = rel.indexOf('/', i + 1)) {
        before.set(name + '/' + rel.slice(0, i + 1), { dir: true });
      }
    }
  }
}

async function syncFolders({ parent, dav, profile, mode, plans, managed = [], progress }) {
  if (!fs.lstatSync(parent).isDirectory() || fs.realpathSync(parent) !== parent) {
    throw Error('本地笔记根目录不可用，请重新选择');
  }
  const stateFile = path.join(profile, 'account-' + dav.id + '-' + hash(parent).slice(0, 24) + '.json');
  const groups = new Map();
  const account = {
    initialize(before, folders) {
      const names = [...folders].filter((name) => !name.includes('/') && !name.startsWith('.'));
      if (!fs.existsSync(stateFile)) {
        importHistory(before, profile, parent, dav, new Set([...names, ...managed]));
      }
      for (const name of names.sort()) {
        groups.set(name, { name, root: path.join(parent, name), actions: [] });
      }
    },
  };
  const actions = await sync(parent, dav, stateFile, mode, progress, plans, account);
  for (const action of actions) {
    const rel = action[1];
    const key = rel.includes('/') ? rel.split('/')[0] : '';
    if (!groups.has(key)) groups.set(key, { name: '根目录', root: parent, actions: [] });
    groups.get(key).actions.push(action);
  }
  return [...groups.values()];
}

module.exports = { syncFolders, accountId };
