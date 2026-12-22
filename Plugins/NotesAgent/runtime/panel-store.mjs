// Node >= 24 is also required by the ACP runtime. SQLite keeps a busy chat's
// writes independent of the size of every other chat and of the background image.
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { historyEvent } from '../vendor/zotero-agent/src/agent/tool-history.ts';

function requireValue(condition, message = '对话存储参数无效。', status = 400) {
  if (!condition) throw Object.assign(new Error(message), { status });
}
const validID = id => typeof id === 'string' && /^[a-z0-9._:-]{1,160}$/i.test(id);
const string = value => typeof value === 'string';
const validSession = s => validID(s?.id) && string(s.title) && Number.isFinite(s.updatedAt) &&
  string(s.cwd) && string(s.backend) && string(s.agentSessionId);
function validPreference(key, value) {
  if (!string(value)) return false;
  if (key !== 'settings' && key !== 'background') return true;
  try {
    const data = JSON.parse(value);
    return key === 'background' ? string(data) : !!data && typeof data === 'object' && !Array.isArray(data);
  } catch { return false; }
}
function validEvent(event) {
  if (!event) return false;
  const turn = string(event.turn) && !!event.turn;
  switch (event.t) {
    case 'turn_start': case 'turn_end': return turn;
    case 'text': case 'thought': return turn && string(event.delta);
    case 'session_title': return string(event.title);
    case 'notice': return string(event.message);
    case 'user': return string(event.id) && string(event.text) &&
      Array.isArray(event.chips) && event.chips.every(chip => string(chip?.label));
    case 'plan': return turn && Array.isArray(event.entries) && event.entries.every(row => string(row?.content));
    case 'tool': return turn && string(event.id) && string(event.title) && (event.output === undefined || string(event.output));
    case 'permission': return turn && string(event.id) && string(event.title) && Array.isArray(event.options) &&
      event.options.every(option => string(option?.id) && string(option.name));
    default: return false;
  }
}

export function openPanelStore(directory) {
  const legacy = join(directory, 'panel-storage.json');
  const file = join(directory, 'panel-storage.sqlite');
  const db = new DatabaseSync(file);
  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = action();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* SQLite may have rolled back already. */ }
      throw error;
    }
  }

  try {
    chmodSync(file, 0o600);
    requireValue(db.prepare('PRAGMA user_version').get().user_version <= 1, '对话数据库来自较新的版本，请升级 PageWeave。');
    db.exec(`PRAGMA busy_timeout = 3000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY, metadata TEXT NOT NULL, revision TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        position INTEGER PRIMARY KEY, chat TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        step TEXT, data TEXT NOT NULL, UNIQUE(chat, step)
      );
      CREATE INDEX IF NOT EXISTS chat_position ON events(chat, position);`);

    const upsert = db.prepare(`INSERT INTO chats (id, metadata, revision) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata, revision=excluded.revision`);
    const get = db.prepare('SELECT metadata, revision FROM chats WHERE id=?');
    const add = db.prepare(`INSERT INTO events (chat, step, data) VALUES (?, ?, ?)
      ON CONFLICT(chat, step) DO UPDATE SET data=excluded.data WHERE data<>excluded.data`);
    const previous = db.prepare('SELECT data FROM events WHERE chat=? AND step=?');
    const page = db.prepare('SELECT position, data FROM events WHERE chat=? AND position>? ORDER BY position LIMIT 256');
    const setValue = db.prepare('INSERT OR REPLACE INTO preferences VALUES (?, ?)');
    const removeValue = db.prepare('DELETE FROM preferences WHERE key=?');

    function writeEvents(id, events) {
      for (const raw of events) {
        let event = historyEvent(raw);
        // A tool reports running/completed under the same id. Preserve the
        // position of its first event, including when other steps overlap it.
        const key = event.t === 'tool' && event.id && event.turn ? JSON.stringify([event.turn, event.id]) : null;
        if (key !== null) {
          const prior = previous.get(id, key);
          if (prior) event = historyEvent({ ...JSON.parse(prior.data), ...event });
        }
        add.run(id, key, JSON.stringify(event));
      }
    }

    // Import once in a transaction. A crash must not leave a half-imported
    // database, and reopening the panel must never resurrect a deleted chat.
    // The original JSON stays usable as a rollback copy until explicit deletion.
    if (!db.prepare('PRAGMA user_version').get().user_version) transaction(() => {
      if (db.prepare('PRAGMA user_version').get().user_version) return;
      const profile = existsSync(legacy) ? JSON.parse(readFileSync(legacy, 'utf8')) : {};
      requireValue(profile && typeof profile === 'object' && !Array.isArray(profile), '旧版笔记 Agent 的记录格式有误，已保留原文件。');
      let broken = 0;
      for (const [key, value] of Object.entries(profile)) {
        if (!key.startsWith('session:')) {
          if (validPreference(key, value)) setValue.run(key, value);
          else broken++;
          continue;
        }
        let record;
        try { record = JSON.parse(value); } catch { /* keep the original for recovery */ }
        const id = record?.session?.id;
        if (!validSession(record?.session) || key !== 'session:' + id || !Array.isArray(record.events) || !record.events.every(validEvent)) {
          broken++;
          continue;
        }
        upsert.run(id, JSON.stringify(record.session), randomUUID());
        writeEvents(id, record.events);
      }
      if (broken) setValue.run('_migrationWarning', JSON.stringify(`有 ${broken} 条旧记录格式异常，原始数据保留在 panel-storage.json。`));
      db.exec('PRAGMA user_version = 1');
    });

    function forgetLegacy(id) {
      if (!existsSync(legacy)) return;
      const old = JSON.parse(readFileSync(legacy, 'utf8'));
      const keys = Object.keys(old).filter(key => id ? key === 'session:' + id : key.startsWith('session:'));
      if (!keys.length) return;
      for (const key of keys) delete old[key];
      const temp = legacy + '.tmp-' + randomUUID();
      writeFileSync(temp, JSON.stringify(old), { mode: 0o600, flag: 'wx' });
      renameSync(temp, legacy);
    }

    function append({ session, base, batch, events }) {
      requireValue(validSession(session) && validID(batch) && (base === null || validID(base)));
      requireValue(Array.isArray(events) && events.length > 0 && events.length <= 256 && events.every(validEvent));
      const row = get.get(session.id);
      // Losing a POST reply must not duplicate text on retry. A stale tab
      // cannot overwrite another writer or recreate a chat after deletion.
      if (row?.revision === batch) return { revision: batch };
      requireValue((row?.revision ?? null) === base, '这条对话已在别处更改或删除，请重新打开。', 409);
      if (row) {
        const old = JSON.parse(row.metadata);
        if (old.titleLocked) session = { ...session, title: old.title, titleLocked: true };
      }
      upsert.run(session.id, JSON.stringify(session), batch);
      writeEvents(session.id, events);
      return { revision: batch };
    }

    function history(body) {
      const { op, id } = body;
      if (op === 'append') return transaction(() => append(body));
      if (op === 'clear') return transaction(() => {
        forgetLegacy();
        db.exec('DELETE FROM chats');
        removeValue.run('_migrationWarning');
        return null;
      });
      requireValue(validID(id));
      if (op === 'delete') return transaction(() => {
        forgetLegacy(id);
        db.prepare('DELETE FROM chats WHERE id=?').run(id);
        return null;
      });
      if (op === 'rename') return transaction(() => {
        const row = get.get(id);
        requireValue(row, '找不到这条对话。', 404);
        requireValue(typeof body.title === 'string' && body.title.trim() && body.title.length <= 1000);
        const session = { ...JSON.parse(row.metadata), title: body.title, titleLocked: true };
        upsert.run(id, JSON.stringify(session), row.revision);
        return null;
      });
      requireValue(op === 'load');
      const { after = 0 } = body;
      requireValue(Number.isSafeInteger(after) && after >= 0);
      const row = get.get(id);
      requireValue(row, '找不到这条对话。', 404);
      requireValue(!after || body.revision === row.revision, '对话在加载时已发生变更，请重新打开。', 409);
      const events = [];
      let chars = 0, next;
      for (const { position, data } of page.iterate(id, after)) {
        events.push(JSON.parse(data));
        chars += data.length;
        if (chars >= 512_000 || events.length === 256) { next = position; break; }
      }
      return { events, revision: row.revision, next };
    }

    return {
      values: () => Object.fromEntries(db.prepare('SELECT key, value FROM preferences').all().map(row => [row.key, row.value])),
      value: key => db.prepare('SELECT value FROM preferences WHERE key=?').get(key)?.value,
      save({ key, value }) {
        requireValue(typeof key === 'string' && /^[a-z0-9][a-z0-9._:/-]{0,159}$/i.test(key) && !key.startsWith('session:') &&
          (value === null || validPreference(key, value)), '无效的笔记 Agent 存储数据。');
        if (value === null) removeValue.run(key);
        else setValue.run(key, value);
      },
      list: () => db.prepare('SELECT metadata FROM chats').all().map(row => JSON.parse(row.metadata))
        .sort((a, b) => b.updatedAt - a.updatedAt),
      history,
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
