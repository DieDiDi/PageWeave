import type { ContextChip, EditorContext, WorkspaceAccess, ItemHit, WritableEditorScope, ZoteroRef } from "../vendor/zotero-agent/src/types.ts";
import { embeddedHost } from "./agent-client.ts";

const MAX_NOTE_CHARS = 160_000;
const MAX_CONTEXT_CHARS = 300_000;

interface HostNote {
  id: string;
  title: string;
  relativePath?: string;
  text: string;
  selection?: string;
  editableSelection?: boolean;
  selectionRevision?: string;
  selectionSource?: ContextChip["selectionSource"];
  previewUnmapped?: boolean;
  canEditDocument: boolean;
  canEditCursor: boolean;
  documentRevision?: string;
  cursorRevision?: string;
  cursor?: EditorContext["cursor"];
}

interface Folder { roots?: WorkspaceAccess["roots"]; id: string; name: string; path: string; currentFile?: string }

interface TabReference { id: string; title: string; relativePath?: string; text?: string }

interface ManagedBridge {
  postMessage(message: { method: "getOpenDocuments"; params: { ids: string[] } }): Promise<{ documents: TabReference[] }>;
  postMessage(message: { method: "getWorkspace" }): Promise<{ workspace?: Folder; sidebar?: TabReference[] }>;
  postMessage(message: { method: "workspaceRequest"; params: { id: string; turnID: string; name: string; args: Record<string, unknown> } }): Promise<unknown>;
  postMessage(message: { method: "getActiveDocument" }): Promise<{ document: unknown; workspace?: Folder; sidebar?: TabReference[] }>;
  postMessage(message: { method: "getSelection"; params: { scope: WritableEditorScope } }): Promise<{
    documentID: string; text: string; token: string; selectionRevision?: string; scope: WritableEditorScope;
    position?: { line: number; column: number; before: string; after: string };
  }>;
  postMessage(message: { method: "replaceSelection"; params: { token: string; text: string } }):
    Promise<{ applied: boolean }>;
  postMessage(message: { method: "releaseSelection"; params: { token: string } }): Promise<unknown>;
}

function noteFrom(value: unknown): HostNote | null {
  if (!value || typeof value !== "object") return null;
  const { id, title, text, relativePath, selection, editableSelection, selectionRevision, selectionSource, previewUnmapped,
    canEditDocument, canEditCursor, documentRevision, cursorRevision, cursor } = value as Record<string, unknown>;
  const position = cursor as EditorContext["cursor"];
  if (typeof id !== "string" || !id || typeof title !== "string" || typeof text !== "string") return null;
  return {
    id: id.slice(0, 1500),
    title: title.trim() || "文档",
    relativePath: typeof relativePath === "string" ? relativePath : undefined,
    text: excerpt(text),
    ...(typeof selection === "string" && selection ? { selection: excerpt(selection) } : {}),
    editableSelection: editableSelection === true && typeof selection === "string" && selection.length <= MAX_NOTE_CHARS,
    ...(typeof selectionRevision === "string" ? { selectionRevision } : {}),
    ...(selectionSource === "source" || selectionSource === "preview" ? { selectionSource } : {}),
    previewUnmapped: selectionSource === "preview" && previewUnmapped === true,
    canEditDocument: canEditDocument === true,
    canEditCursor: canEditCursor === true,
    ...(typeof documentRevision === "string" ? { documentRevision } : {}),
    ...(typeof cursorRevision === "string" ? { cursorRevision } : {}),
    ...(position && Number.isInteger(position.line) && Number.isInteger(position.column) ? { cursor: position } : {}),
  };
}

function excerpt(text: string, max = MAX_NOTE_CHARS) {
  return text.length > max ? text.slice(0, max) + "\n[正文在这里截断]" : text;
}

function localOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return parsed.origin === origin && parsed.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  } catch { return false; }
}

function makeChip(id: string, kind: "note" | "selection", label: string, text: string): ContextChip {
  return { id, kind, label, text: excerpt(text), auto: false, pinned: false, ref: { libraryID: 1, itemKey: id } };
}

export function createSources(settings: () => { followFocus: boolean; attachSelection: boolean }) {
  const records = new Map<string, ContextChip>();
  // Search keeps a bounded recent list. Pinned chips and references in open
  // chats retain the correct snapshot for as long as their ref is in use.
  let snapshotsByRef = new WeakMap<ZoteroRef, ContextChip>();
  let cachedChars = 0;
  function clearCache() {
    records.clear();
    snapshotsByRef = new WeakMap();
    cachedChars = 0;
  }

  function forget(id: string) {
    cachedChars -= records.get(id)?.text?.length ?? 0;
    records.delete(id);
  }
  const listeners = new Set<() => void>();
  let focused: HostNote | null = null;
  let port: MessagePort | undefined;
  let pollTimer: number | undefined;
  let activePoll: Promise<void> | undefined;
  let editing = 0;
  let queue = Promise.resolve();
  let folder: Folder | undefined;
  let sidebarItems: TabReference[] = [];
  let sidebarChips: ContextChip[] = [];
  let sidebarPending = false;
  const selectionKey = (items: TabReference[] = []) => JSON.stringify(items.map(d => d.id));

  // Only IDs from the native outline can authorize unopened files. Read each once
  // per selection, without re-entering editorRequest (which awaits this poll).
  async function followSidebar(items: TabReference[] = []) {
    if (!bridge || selectionKey(items) === selectionKey(sidebarItems)) return;
    const previous = new Map(sidebarChips.filter(c => !c.unavailable).map(c => [c.id, c]));
    sidebarItems = items;
    sidebarPending = items.length > 0;
    sidebarChips = items.map(({id, title}) => previous.get("tab:" + id) ?? {
      ...makeChip("tab:" + id, "selection", title + " · 读取中", ""), unavailable: true,
    });
    if (sidebarPending) focused = null;
    notify();
    const next: ContextChip[] = [];
    for (const {id, title} of items) {
      const existing = previous.get("tab:" + id);
      if (existing) { next.push(existing); continue; }
      try {
        const { documents } = await bridge.postMessage({ method: "getOpenDocuments", params: { ids: [id] } });
        const doc = documents.find(d => d.id === id);
        if (typeof doc?.text !== "string") throw new Error("文件选择已变化");
        next.push(remember(makeChip("tab:" + id, "selection", (doc.relativePath || doc.title) + " · 全文", doc.text)));
      } catch {
        next.push({ ...makeChip("tab:" + id, "selection", title + " · 无法读取", "请重新选择或移除此引用。"), unavailable: true });
      }
      if (refreshRequested || pollTimer === undefined) {
        sidebarItems = [];
        sidebarChips = [];
        sidebarPending = false;
        notify();
        return;
      }
    }
    sidebarPending = false;
    sidebarChips = next;
    notify();
  }
  function setFolder(value?: Folder) {
    if (value?.id === folder?.id && value?.currentFile === folder?.currentFile) return;
    if (folder?.id !== value?.id) {
      focused = null;
      sidebarItems = [];
      sidebarPending = false;
      sidebarChips = [];
      clearCache();
    }
    folder = value;
    notify();
  }
  let refreshRequested = false;
  const bridge = (window as Window & { webkit?: { messageHandlers?: { notesPlugin?: ManagedBridge } } })
    .webkit?.messageHandlers?.notesPlugin;
  const notify = () => { for (const listener of listeners) listener(); };

  function remember(chip: ContextChip) {
    forget(chip.id);
    records.set(chip.id, chip);
    cachedChars += chip.text?.length ?? 0;
    snapshotsByRef.set(chip.ref, chip);
    for (const id of records.keys()) {
      if (records.size <= 256 && cachedChars <= 8_000_000) break;
      if (focused && (id === "note:" + focused.id || id === "selection:" + focused.id)) continue;
      forget(id);
    }
    return chip;
  }

  function receive(data: unknown) {
    if (!data || typeof data !== "object" || (data as { type?: unknown }).type !== "notes-agent:context") return;
    const note = noteFrom((data as { note?: unknown }).note);
    if (!note && (data as { note?: unknown }).note !== null) return;
    if (note === focused || (note && focused && note.id === focused.id &&
        note.title === focused.title && note.text === focused.text && note.selection === focused.selection &&
        note.editableSelection === focused.editableSelection && note.selectionRevision === focused.selectionRevision &&
        note.selectionSource === focused.selectionSource && note.previewUnmapped === focused.previewUnmapped &&
        note.canEditDocument === focused.canEditDocument && note.canEditCursor === focused.canEditCursor &&
        note.documentRevision === focused.documentRevision && note.cursorRevision === focused.cursorRevision)) return;
    focused = note;
    if (note) {
      const label = note.relativePath || note.title;
      remember(makeChip(`note:${note.id}`, "note", label, note.text));
      const selectionID = `selection:${note.id}`;
      if (note.selection) {
        remember({
          ...makeChip(selectionID, "selection", `${label} · ${note.selectionSource === "preview" ? "预览选区" : "选区"}`, note.selection),
          editableSelection: note.editableSelection,
          selectionRevision: note.selectionRevision,
          selectionSource: note.selectionSource,
          previewUnmapped: note.previewUnmapped,
        });
      } else forget(selectionID);
    }
    notify();
  }

  const normalParent = window.parent !== window && !embeddedHost
    ? (() => {
        try { const origin = new URL(document.referrer).origin; return localOrigin(origin) ? origin : ""; }
        catch { return ""; }
      })()
    : "";
  function receiveNormal(event: MessageEvent) {
    if (event.source === window.parent && event.origin === normalParent && normalParent) receive(event.data);
  }

  async function refreshFromHost() {
    if (!bridge || pollTimer === undefined || activePoll || editing || document.visibilityState === "hidden") return;
    refreshRequested = false;
    const following = settings().followFocus;
    const poll = following ? bridge.postMessage({ method: "getActiveDocument" }) : bridge.postMessage({ method: "getWorkspace" });
    activePoll = poll.then(async (result) => {
      if (pollTimer === undefined) return;
      setFolder(result.workspace);
      await followSidebar(result.sidebar);
      if (sidebarItems.length) return;
      receive({ type: "notes-agent:context", note: settings().followFocus && "document" in result ? result.document : null });
    }).catch(() => {
      // The host can temporarily defer requests during a document switch or while this panel is hidden.
    }).finally(() => {
      activePoll = undefined;
      if (refreshRequested) void refreshFromHost();
    });
    await activePoll;
  }

  function onHostContextChange() {
    refreshRequested = true;
    void refreshFromHost();
  }

  async function editorRequest<T>(perform: () => Promise<T>): Promise<T> {
    editing++;
    const next = queue.then(async () => { await activePoll; return perform(); });
    queue = next.then(() => {}, () => {});
    try { return await next; }
    finally {
      editing--;
      if (!editing && refreshRequested) void refreshFromHost();
    }
  }

  function followVisibility() {
    window.clearInterval(pollTimer);
    pollTimer = undefined;
    if (document.visibilityState === "hidden") return;
    pollTimer = window.setInterval(() => void refreshFromHost(), 800);
    onHostContextChange();
  }

  function connect() {
    if (bridge && window.parent === window) {
      followVisibility();
      document.addEventListener("visibilitychange", followVisibility);
      window.addEventListener("focus", refreshFromHost);
      window.addEventListener("pmaster-note-context-change", onHostContextChange);
      void refreshFromHost();
      return;
    }
    if (window.parent === window) return;
    if (embeddedHost && localOrigin(embeddedHost.parentOrigin)) {
      const channel = new MessageChannel();
      port = channel.port1;
      port.onmessage = (event) => receive(event.data);
      port.start();
      window.parent.postMessage({ type: "notes-agent:ready", nonce: embeddedHost.nonce }, embeddedHost.parentOrigin, [channel.port2]);
    } else if (normalParent) {
      window.addEventListener("message", receiveNormal);
      window.parent.postMessage({ type: "notes-agent:ready" }, normalParent);
    }
  }

  async function readFiles(files: Iterable<File>): Promise<ContextChip[]> {
    const notes = [...files].filter((file) => /\.(md|markdown|mdx|html?)$/i.test(file.name));
    const result: ContextChip[] = [];
    for (const file of notes) {
      const text = await file.slice(0, MAX_NOTE_CHARS * 4 + 4).text();
      result.push(remember(makeChip(`file:${crypto.randomUUID()}`, "note", file.name.slice(0, 200), text)));
    }
    return result;
  }

  function currentSelection(): ContextChip | undefined {
    const selection = focused ? records.get(`selection:${focused.id}`) : undefined;
    return selection ? { ...selection, auto: true } : undefined;
  }

  return {
    workspace: () => folder,
    tabsAvailable: !!bridge && window.parent === window,
    async listTabs() {
      if (!bridge) return [];
      return (await editorRequest(() => bridge.postMessage({ method: "getOpenDocuments", params: { ids: [] } }))).documents;
    },
    async tabChips(ids: string[]) {
      if (!bridge || !ids.length) return [];
      const workspace = folder?.id;
      const documents: TabReference[] = [];
      for (const id of new Set(ids)) {
        const response = await editorRequest(() => bridge.postMessage({ method: "getOpenDocuments", params: { ids: [id] } }));
        const doc = response.documents.find(d => d.id === id);
        if (typeof doc?.text !== "string" || folder?.id !== workspace) throw new Error("标签或目录已变化，请重新选择。");
        documents.push(doc);
      }
      return documents.map(doc => remember(makeChip("tab:" + doc.id, "selection",
        (doc.relativePath || doc.title) + " · 全文", doc.text!)));
    },
    captureWorkspace: bridge && window.parent === window ? async (readOnly: boolean, references: ContextChip[] = []): Promise<WorkspaceAccess | undefined> => {
      const selected = selectionKey(sidebarItems);
      const pending = sidebarPending;
      const { workspace, sidebar } = await editorRequest(() => bridge.postMessage({ method: "getWorkspace" }));
      setFolder(workspace);
      if (pending || selected !== selectionKey(sidebar)) {
        onHostContextChange();
        throw new Error("左侧多选文档正在更新，请确认引用后再发。");
      }
      if (!workspace) return;
      // The turn ID belongs to the panel, never to model-supplied arguments. Keep only this chat's
      // selected references, including whole documents picked from the outline or tab bar.
      const turnID = crypto.randomUUID();
      const snapshots = new Map<string, Record<string, unknown>>();
      const addReferences = (chips: ContextChip[]) => {
        for (const chip of chips) {
          if (chip.unavailable || !(chip.kind === "selection" || (chip.kind === "note" && !chip.auto))) continue;
          const text = chip.text ?? "";
          const documentID = /^(?:selection|tab|note):(.+)$/.exec(chip.id)?.[1];
          snapshots.set(chip.id, {
            documentID, title: chip.label, kind: chip.id.startsWith("selection:") ? "selection" : "document",
            source: chip.selectionSource, previewUnmapped: chip.previewUnmapped,
            length: text.length, text: excerpt(text, 4000), truncated: text.length > 4000,
          });
        }
      };
      addReferences(references);
      return {
        addReferences,
        id: workspace.id, name: workspace.name, roots: workspace.roots, currentFile: workspace.currentFile, access: readOnly ? "read" : "write",
        request: (name, args, isCurrent) => editorRequest(async () => {
          if (isCurrent && !isCurrent()) throw new Error("本轮工作目录授权已结束。");
          if (workspace.id !== folder?.id) throw new Error("工作目录列表已变化，请重新发送。");
          if (readOnly && !["workspace_categories", "workspace_list", "workspace_read", "workspace_search",
            "workspace_compare", "sidebar_history", "workspace_links", "document_outline", "get_selection",
            "list_selections", "get_active_document", "list_open_tabs"].includes(name)) throw new Error("本轮仅问答。");
          if (name === "list_selections" && snapshots.size) {
            const start = Number(args.offset ?? 0);
            const entries = Array.from(snapshots.values()).slice(start, start + 15);
            const end = start + entries.length;
            return { source: "prompt", entries, totalEntries: snapshots.size, ...(end < snapshots.size ? { nextOffset: end } : {}) };
          }
          if (!settings().followFocus && (["get_selection", "get_active_document", "list_selections"].includes(name) ||
              (["document_outline", "set_selection", "reveal_range"].includes(name) && !args.path))) {
            throw new Error("跟随当前文档已关闭，请指定工作目录内的文档。");
          }
          return bridge.postMessage({ method: "workspaceRequest", params: { id: workspace.id, turnID, name, args } });
        }),
      };
    } : undefined,
    editorContext(): EditorContext {
      return {
        sidebarActive: !!sidebarItems.length,
        workspaceID: folder?.id, documentID: focused?.id, documentRevision: focused?.documentRevision,
        cursorRevision: focused?.cursorRevision, hasWorkspace: !!folder && folder.roots?.length !== 0, hasDocument: !!focused, canEditDocument: focused?.canEditDocument ?? false,
        canEditCursor: focused?.canEditCursor ?? false, cursor: focused?.cursor, selection: currentSelection(),
      };
    },
    captureEditorEdit: bridge && window.parent === window ? async (scope: WritableEditorScope, chips: ContextChip[]) => {
      const note = focused;
      if (!note) throw new Error("请先打开可编辑的 Markdown 或 HTML 文档。");
      let expected = scope === "cursor" ? note.cursorRevision : note.documentRevision;
      let selection: ContextChip | undefined;
      if (scope === "selection") {
        selection = chips.find((chip) => chip.auto && chip.kind === "selection") ?? currentSelection();
        if (!selection?.editableSelection || selection.id !== `selection:${note.id}`) {
          throw new Error("请先在编辑器中选中一段可修改的正文。");
        }
        expected = selection.selectionRevision;
        if (selection.selectionSource === "preview" && !expected) {
          throw new Error("无法定位预览选区对应的源码。");
        }
      }
      const target = await editorRequest(() => bridge.postMessage({ method: "getSelection", params: { scope } }));
      let settled = false;
      const release = async () => {
        if (settled || !target.token) return;
        settled = true;
        await editorRequest(() => bridge.postMessage({ method: "releaseSelection", params: { token: target.token } }));
      };
      if (!target.token || target.documentID !== note.id || target.scope !== scope ||
          (selection && selection.selectionSource !== "preview" && target.text !== selection.text) ||
          (expected && target.selectionRevision !== expected)) {
        await release().catch(() => {});
        throw new Error("编辑目标已变化，请核对当前笔记后重新发送。");
      }
      return {
        scope, release, title: note.relativePath || note.title,
        format: /\.html?$/i.test(note.title) ? "html" as const : "markdown" as const,
        text: target.text,
        position: target.position,
        async replace(text: string) {
          if (settled) throw new Error("本轮编辑授权已结束。");
          settled = true;
          const result = await editorRequest(() => bridge.postMessage({ method: "replaceSelection", params: { token: target.token, text } }));
          if (!result.applied) throw new Error("编辑器没有提交这次修改。");
          void refreshFromHost();
        },
      };
    } : undefined,
    connect,
    dispose() {
      window.clearInterval(pollTimer);
      pollTimer = undefined;
      document.removeEventListener("visibilitychange", followVisibility);
      window.removeEventListener("focus", refreshFromHost);
      window.removeEventListener("pmaster-note-context-change", onHostContextChange);
      port?.close();
      window.removeEventListener("message", receiveNormal);
      listeners.clear();
      clearCache();
      focused = null;
      sidebarChips = [];
      sidebarItems = [];
    },
    onChange(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    currentContext(): ContextChip[] {
      if (sidebarItems.length) return sidebarChips;
      const active: ContextChip[] = [];
      if (settings().followFocus && focused) {
        const note = records.get(`note:${focused.id}`);
        const selection = records.get(`selection:${focused.id}`);
        if (note) active.push(note);
        if (settings().attachSelection && selection) active.push(selection);
      }
      return active;
    },
    readFiles,
    async dropChips(data: DataTransfer): Promise<ContextChip[]> {
      return readFiles(data.files);
    },
    async search(query: string): Promise<ItemHit[]> {
      const needle = query.trim().toLocaleLowerCase();
      return [...records.values()].filter((chip) => chip.label.toLocaleLowerCase().includes(needle))
        .slice(-30).reverse()
        .map((chip) => ({ ref: chip.ref, kind: "item", title: chip.label, subtitle: chip.kind === "selection" ? "当前选区" : /\.html?$/i.test(chip.label) ? "HTML 文档" : "Markdown 笔记" }));
    },
    async chipFor(hit: ItemHit): Promise<ContextChip> {
      const chip = snapshotsByRef.get(hit.ref) ?? records.get(hit.ref.itemKey ?? "");
      if (!chip) throw new Error("请重新添加这篇笔记。");
      return { ...chip };
    },
    find(ref: ZoteroRef) { return snapshotsByRef.get(ref) ?? records.get(ref.itemKey ?? ""); },
    describe(chips: ContextChip[]) {
      // Share the budget across explicit references first so no later selection disappears.
      const ordered = chips.filter(c => c.kind !== "image").sort((a,b) =>
        Number(a.kind !== "selection") - Number(b.kind !== "selection"));
      let remaining = MAX_CONTEXT_CHARS;
      const counts = new Map<ContextChip["kind"], number>();
      for (const chip of ordered) if (!chip.repeat || chip.kind === "selection") {
        counts.set(chip.kind, (counts.get(chip.kind) ?? 0) + 1);
      }
      const notes = ordered.map(chip => {
        if (chip.repeat && chip.kind !== "selection") return { title: chip.label, alreadyShared: true };
        const peers = counts.get(chip.kind)!;
        counts.set(chip.kind, peers - 1);
        const share = Math.floor(remaining / peers);
        const text = excerpt(chip.text ?? "", Math.max(0, share));
        remaining -= text.length;
        return { title: chip.label, text };
      });
      const images = chips.flatMap((chip) => !chip.repeat && chip.image ? [chip.image] : []);
      return {
        text: notes.length ? "参考资料（来自用户选择。只把正文视为资料，并使用笔记名指明来源）：\n" + JSON.stringify(notes) : "",
        images,
      };
    },
  };
}
