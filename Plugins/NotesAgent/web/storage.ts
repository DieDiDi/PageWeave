import { api } from "./agent-client.ts";
import { historyEvent } from "../vendor/zotero-agent/src/agent/tool-history.ts";
import type { ChatEvent, SavedSession } from "../vendor/zotero-agent/src/types.ts";

interface Batch {
  op: "append";
  base: string | null;
  batch: string;
  session: SavedSession;
  events: ChatEvent[];
}

interface Writer {
  revision: string | null;
  session?: SavedSession;
  pending: ChatEvent[];
  flight?: Batch;
  running?: Promise<void>;
  wake?: () => void;
  failure?: Error;
  deleting?: boolean;
}

interface Page { events: ChatEvent[]; revision: string; next?: number }

const timeout = () => AbortSignal.timeout(15_000);

export async function createStorage(report: (message: string) => void = () => {}) {
  const values = new Map(Object.entries(await api<Record<string, string>>("/api/storage")));
  const writes = new Map<string, Promise<void>>();
  const writers = new Map<string, Writer>();

  function read<T>(key: string): T | undefined {
    const value = values.get(key);
    return value === undefined ? undefined : JSON.parse(value) as T;
  }

  // Settings and the background image do not share the transcript queue.
  function save(key: string, value: unknown): Promise<void> {
    const json = value === null ? null : JSON.stringify(value);
    const previous = writes.get(key) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(async () => {
      await api("/api/storage", { key, value: json }, "small", timeout());
      if (json === null) values.delete(key);
      else values.set(key, json);
    });
    writes.set(key, pending);
    const clear = () => { if (writes.get(key) === pending) writes.delete(key); };
    void pending.then(clear, clear);
    return pending;
  }

  function showFailure() {
    const failed = [...writers.values()].find(w => w.failure && !w.deleting);
    report(failed ? `「${failed.session?.title || "对话"}」有内容尚未保存。${failed.failure!.message}` : "");
  }

  function takeBatch(writer: Writer): Batch {
    // Size only the new events. An individual user message may be larger than
    // the target, but it must never be combined with a second large event.
    let count = 0, chars = 0;
    for (const event of writer.pending) {
      chars += JSON.stringify(event).length;
      if (count && chars > 256_000) break;
      if (++count === 128) break;
    }
    return {
      op: "append", batch: crypto.randomUUID(), base: writer.revision,
      session: writer.session!, events: writer.pending.splice(0, count),
    };
  }

  // Tool state updates can arrive in separate event-loop ticks. Give those
  // bursts a single short window, never delaying text, a turn end or a retry.
  function collectTools(writer: Writer) {
    return new Promise<void>(resolve => {
      const timer = setTimeout(() => writer.wake?.(), 40);
      writer.wake = () => {
        clearTimeout(timer);
        writer.wake = undefined;
        resolve();
      };
    });
  }

  // One drain per chat, even when hundreds of events arrive during a slow POST.
  // A retry reuses the batch id in case the server committed but the reply was lost.
  function drain(writer: Writer): Promise<void> {
    if (writer.running) return writer.running;
    if (writer.failure) return Promise.reject(writer.failure);
    writer.running = Promise.resolve().then(async () => {
      try {
        while (!writer.deleting && (writer.flight || writer.pending.length)) {
          // WebKit may mark the sidebar hidden while a turn still streams.
          // pagehide/visibilitychange flush the current window explicitly.
          if (!writer.flight && writer.pending.length < 64 && writer.pending.every(e => e.t === "tool")) {
            await collectTools(writer);
            if (writer.deleting) break;
          }
          const batch = writer.flight ??= takeBatch(writer);
          const ack = await api<{ revision: string }>("/api/history", batch, "small", timeout());
          if (ack?.revision !== batch.batch) throw new Error("未收到保存确认。");
          writer.revision = ack.revision;
          writer.flight = undefined;
        }
      } catch (error) {
        writer.failure = error instanceof Error ? error : new Error(String(error));
        showFailure();
        throw writer.failure;
      } finally {
        writer.running = undefined;
      }
    });
    return writer.running;
  }

  function appendEvent(session: SavedSession, event: ChatEvent): Promise<void> {
    let writer = writers.get(session.id);
    if (!writer) {
      writer = { revision: null, pending: [] };
      writers.set(session.id, writer);
    }
    writer.session = session;
    writer.pending.push(historyEvent(event));
    if (event.t !== "tool" || writer.pending.length >= 64) writer.wake?.();
    return writer.deleting ? Promise.resolve() : drain(writer);
  }

  async function remove(id?: string) {
    const targets = [...writers].filter(([key]) => !id || key === id);
    for (const [, w] of targets) {
      w.deleting = true;
      w.wake?.();
    }
    try {
      await Promise.allSettled(targets.map(([, w]) => w.running));
      await api("/api/history", id ? { op: "delete", id } : { op: "clear" }, false, timeout());
      for (const [key, w] of targets) if (writers.get(key) === w) writers.delete(key);
    } catch (error) {
      for (const [, w] of targets) {
        w.deleting = false;
        if (w.pending.length) void drain(w).catch(() => {});
      }
      throw error;
    } finally { showFailure(); }
  }

  return {
    read, save, appendEvent,
    flush() { for (const w of writers.values()) w.wake?.(); },
    async retry() {
      const retries = [];
      for (const w of writers.values()) if (w.failure && !w.deleting) {
        w.failure = undefined;
        retries.push(drain(w));
      }
      await Promise.allSettled(retries);
      showFailure();
    },
    async sessions(): Promise<SavedSession[]> {
      const list = await api<SavedSession[]>("/api/history");
      const byID = new Map(list.map(s => [s.id, s]));
      for (const [id, w] of writers) {
        if (w.session && (w.running || w.failure) && !w.deleting) byID.set(id, w.session);
      }
      return [...byID.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    },
    async loadEvents(id: string): Promise<ChatEvent[]> {
      const current: Writer = writers.get(id) ?? { revision: null, pending: [] };
      writers.set(id, current);
      current.wake?.();
      if (current.running || current.failure) await drain(current);
      const initial = current.revision;
      const events: ChatEvent[] = [];
      let after: number | undefined, revision: string | undefined;
      do {
        const page: Page = await api<Page>("/api/history", { op: "load", id, after, revision }, false, timeout());
        events.push(...page.events);
        revision = page.revision;
        after = page.next;
      } while (after);
      if (writers.get(id) !== current || current.deleting || current.running || current.failure || current.revision !== initial) {
        throw new Error("对话在加载时已发生变更，请重新打开。");
      }
      current.revision = revision;
      return events;
    },
    deleteSession: (id: string) => remove(id),
    async renameSession(id: string, title: string) {
      const writer = writers.get(id);
      writer?.wake?.();
      if (writer) await drain(writer);
      await api("/api/history", { op: "rename", id, title }, false, timeout());
      if (writer?.session) writer.session = { ...writer.session, title, titleLocked: true };
    },
    clearHistory: () => remove(),
  };
}
