import type {
  AgentRuntime, AgentSession, BackendId, BackendStatus, Catalog, ChatEvent, PromptInput, StartOpts,
} from "../vendor/zotero-agent/src/types.ts";

export interface EmbeddedHost {
  apiOrigin: string;
  token: string;
  parentOrigin: string;
  nonce: string;
}

export interface NotesBackendStatus extends BackendStatus {
  bridge?: { packageName: string; version: string; directory: string; installedVersion?: string; canInstall: boolean };
}

export const embeddedHost = (window as Window & { __notesAgentEmbed?: EmbeddedHost }).__notesAgentEmbed;

export async function api<T>(path: string, body?: unknown, keepalive: boolean | "small" = false, signal?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = {};
  if (embeddedHost) headers.Authorization = `Bearer ${embeddedHost.token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const response = await fetch(new URL(path, embeddedHost?.apiOrigin ?? location.origin), {
    headers, signal,
    ...(payload !== undefined ? { method: "POST", body: payload,
      keepalive: keepalive === "small" ? payload.length < 12_000 : keepalive } : {}),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    const error = result?.error;
    const failure = new Error(typeof error === "string" ? error : (error?.message ?? `Agent 服务返回 ${response.status}`));
    if (result?.code === "ResumeError") failure.name = "ResumeError";
    throw Object.assign(failure, { status: response.status });
  }
  return await response.json() as T;
}

interface SessionDescription {
  connectionId: string;
  sessionId: string;
  backend: BackendId;
  account?: string;
  supportsImages: boolean;
  supportsEditorEdits?: boolean;
  supportsSteering?: boolean;
  canCompact: boolean;
  catalog: Catalog;
  defaultModel?: string;
}

type ActionResult = { catalog?: Catalog; canCompact?: boolean } | null;
type Incoming = ChatEvent | { t: "workspace_request"; id: string; name: string; args: Record<string, unknown> }
  | { t: "editor_replace"; id: string; text: string }
  | { t: "action_done"; ticket: string; result: ActionResult; error?: string };

let shared: PanelChannel | undefined;
class PanelChannel {
  readonly id = crypto.randomUUID();
  readonly ready: Promise<void>;
  readonly sessions = new Map<string, RemoteSession>();
  constructor() {
    const url = new URL("/api/agent/events", embeddedHost?.apiOrigin ?? location.origin);
    url.searchParams.set("channel", this.id);
    if (embeddedHost) url.searchParams.set("embed_token", embeddedHost.token);
    const stream = new EventSource(url);
    this.ready = new Promise((resolve, reject) => {
      const fail = () => {
        clearTimeout(timer);
        stream.close();
        if (shared === this) shared = undefined;
        const error = new Error("对话连接已断开，请重新发送。");
        reject(error);
        for (const session of this.sessions.values()) session.disconnect(error);
        this.sessions.clear();
      };
      const timer = window.setTimeout(fail, 8000);
      stream.onopen = () => { clearTimeout(timer); resolve(); };
      stream.onerror = fail;
    });
    stream.onmessage = ({ data }) => {
      let frame;
      try { frame = JSON.parse(data); } catch { return; }
      this.sessions.get(frame.connectionId)?.receive(frame.event);
    };
  }
}

class RemoteSession implements AgentSession {
  readonly sessionId: string;
  readonly backend: BackendId;
  readonly account?: string;
  readonly supportsImages: boolean;
  readonly supportsEditorEdits: boolean;
  readonly supportsSteering: boolean;
  canCompact: boolean;
  private readonly connectionId: string;
  private readonly initialModel?: string;
  private offered: Catalog;
  private readonly channel: PanelChannel;
  private readonly tickets = new Map<string, { resolve(value: ActionResult): void; reject(reason: Error): void }>();
  private readonly listeners = new Set<(event: ChatEvent) => void>();
  private closed = false;
  private workspace?: PromptInput["workspace"];
  private readonly sidebarChanges = new Map<string, number>();
  private editorEdit?: PromptInput["editorEdit"];

  constructor(info: SessionDescription, channel: PanelChannel) {
    this.connectionId = info.connectionId;
    this.sessionId = info.sessionId;
    this.backend = info.backend;
    this.account = info.account;
    this.supportsImages = info.supportsImages;
    this.supportsSteering = info.supportsSteering === true;
    this.supportsEditorEdits = info.supportsEditorEdits === true;
    this.canCompact = info.canCompact;
    this.offered = info.catalog;
    this.initialModel = info.defaultModel ?? info.catalog.model;
    this.channel = channel;
    channel.sessions.set(info.connectionId, this);
  }

  disconnect(error: Error) {
    for (const ticket of this.tickets.values()) ticket.reject(error);
    this.tickets.clear();
    this.workspace = undefined;
    this.editorEdit = undefined;
  }

  receive(event: Incoming) {
    if (event.t === "action_done") {
      const pending = this.tickets.get(event.ticket);
      this.tickets.delete(event.ticket);
      if (event.error) pending?.reject(new Error(event.error));
      else pending?.resolve(event.result);
    } else if (event.t === "workspace_request") {
      void this.workspaceRequest(event.id, event.name, event.args);
    } else if (event.t === "editor_replace") {
      void this.applyEditorEdit(event.id, event.text);
    } else this.emit(event);
  }

  models() { return this.offered.models; }
  currentModel() { return this.offered.model; }
  defaultModel() { return this.initialModel; }
  modes() { return this.offered.modes; }
  currentMode() { return this.offered.mode; }
  efforts() { return this.offered.efforts; }
  currentEffort() { return this.offered.effort; }

  on(listener: (event: ChatEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(event: ChatEvent) {
    for (const listener of this.listeners) listener(event);
  }

  private async workspaceRequest(id: string, name: string, args: Record<string, unknown>) {
    const grant = this.workspace;
    let result: unknown, error: string | undefined;
    try {
      if (!grant) throw new Error("本轮工作目录授权已结束。");
      result = await grant.request(name, args, () => this.workspace === grant);
      if (name === "workspace_sidebar" && this.workspace === grant) {
        // Keep a batch of category edits to one receipt per prompt instead of interrupting every tool step.
        const receipt = result as { changed?: boolean; moved?: number; alreadyAssigned?: number; unassigned?: number; removedCategories?: number; removedShortcuts?: number };
        const add = (label: string, count = 1) => {
          if (count > 0) this.sidebarChanges.set(label, (this.sidebarChanges.get(label) ?? 0) + count);
        };
        switch (args.operation) {
          case "assign": add("已归类", receipt.moved ?? 0); add("已在目标位置", receipt.alreadyAssigned ?? 0); break;
          case "create": add("新建分类"); break;
          case "update": add("更新分类"); break;
          case "move": if (receipt.changed) add("移动分类"); break;
          case "reorder": if (receipt.changed) add("调整排序"); break;
          case "remove_category": add("移除分类", receipt.removedCategories); add("保留文件和入口", receipt.unassigned ?? 0); break;
          case "add_shortcut": add("添加入口"); break;
          case "remove_shortcuts": add("移除入口", receipt.removedShortcuts); break;
        }
      } else if (name === "workspace_copy" && this.workspace === grant) {
        const receipt = result as { dryRun: boolean; copied: number; reused: number; skippedLinks: number };
        if (!receipt.dryRun) this.emit({ t: "notice", level: "info", message:
          "已复制 " + receipt.copied + " 个文件，复用 " + receipt.reused + " 个" +
          (receipt.skippedLinks ? "，跳过 " + receipt.skippedLinks + " 条引用" : "") });
      } else if (name === "sidebar_undo" && this.workspace === grant) {
        this.emit({ t: "notice", level: "info", message: "已撤销该轮侧栏整理，磁盘文件保持不变。" });
      } else if (["workspace_write", "workspace_edit", "workspace_trash"].includes(name)) {
        const root = grant.roots?.find(r => r.key === args.workspace);
        const prefix = root && grant.roots!.length > 1 ?
          (grant.roots!.some(r => r !== root && r.name === root.name) ? root.path : root.name) + "/" : "";
        this.emit({ t: "notice", level: "info", message: (name === "workspace_trash" ? "已移至废纸篓 " : "已写入 ") + prefix + args.path });
      }
    } catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
    await this.action("workspaceResult", { id, result, error }).catch(() => {});
  }

  private async applyEditorEdit(id: string, text: string) {
    const target = this.editorEdit;
    this.editorEdit = undefined;
    let applied = false;
    let error: string | undefined;
    try {
      if (!target) throw new Error("本轮编辑授权已结束。");
      await target.replace(text);
      applied = true;
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
    this.emit({ t: "notice", level: applied ? "info" : "warn", message: applied ? (target?.title ? "已修改「" + target.title + "」。" : "笔记已修改。") : (error || "编辑器没有提交这次修改。") });
    await this.action("editorResult", { id, applied, error }).catch(() => {});
  }

  private async action(method: string, args: Record<string, unknown> = {}, keepalive = false) {
    const body = { connectionId: this.connectionId, method, args };
    let result: ActionResult;
    if (method === "prompt" || method === "compact") {
      const ticket = crypto.randomUUID();
      try {
        result = await new Promise<ActionResult>((resolve, reject) => {
          this.tickets.set(ticket, { resolve, reject });
          void api("/api/agent/action", { ...body, ticket }).catch(reject);
        });
      } finally { this.tickets.delete(ticket); }
    } else result = await api<ActionResult>("/api/agent/action", body, keepalive);
    if (result?.catalog) this.offered = result.catalog;
    if (typeof result?.canCompact === "boolean") this.canCompact = result.canCompact;
  }

  setModel(id: string) { return this.action("setModel", { id }); }
  setMode(id: string) { return this.action("setMode", { id }); }
  setEffort(id: string) { return this.action("setEffort", { id }); }

  async steer(input: PromptInput) {
    const ticket = this.tickets.keys().next().value;
    if (!this.supportsSteering || !ticket) return false;
    const result = await api<{ injected: boolean }>("/api/agent/action", {
      connectionId: this.connectionId, method: "steer", args: { ticket, input: { text: input.text, images: input.images } },
    });
    return result.injected;
  }

  async prompt(input: PromptInput) {
    const { editorEdit, workspace, ...prompt } = input;
    this.workspace = workspace;
    this.editorEdit = editorEdit;
    try {
      await this.action("prompt", { input: prompt, workspace: workspace?.access, editorEdit: Boolean(editorEdit) });
    } finally {
      this.workspace = undefined;
      this.editorEdit = undefined;
      if (this.sidebarChanges.size) {
        const summary = Array.from(this.sidebarChanges, ([label, count]) => label + " " + count + " 项").join("，");
        this.sidebarChanges.clear();
        this.emit({ t: "notice", level: "info", message: "侧栏 · " + summary });
      }
    }
  }

  cancel() {
    this.workspace = undefined;
    this.editorEdit = undefined;
    return this.action("cancel");
  }
  compact() { return this.action("compact"); }
  respondPermission(id: string, optionId: string | null) {
    void this.action("permission", { id, optionId }).catch(() => {});
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.workspace = undefined;
    this.editorEdit = undefined;
    this.channel.sessions.delete(this.connectionId);
    this.disconnect(new Error("cancelled"));
    this.listeners.clear();
    await this.action("close", {}, true);
  }
}

let detection: Promise<NotesBackendStatus[]> | undefined;
export const agentRuntime = {
  detect: () => detection ??= api<NotesBackendStatus[]>("/api/agents").finally(() => { detection = undefined; }),
  cached: async (backend) => (await api<Catalog | null>("/api/agent/cached", { backend })) ?? undefined,
  catalog: (backend) => api<Catalog>("/api/agent/catalog", { backend }),
  async start(options: StartOpts) {
    const channel = shared ??= new PanelChannel();
    await channel.ready;
    const description = await api<SessionDescription>("/api/agent/start", { ...options, channel: channel.id });
    if (channel !== shared) throw new Error("对话连接已断开，请重新发送。");
    return new RemoteSession(description, channel);
  },
} satisfies AgentRuntime;

export const installCodexBridge = () => api<null>("/api/agent/install-bridge", { backend: "codex" });
