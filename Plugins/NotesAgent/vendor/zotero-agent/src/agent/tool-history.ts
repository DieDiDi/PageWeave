import type { ChatEvent } from "../types.ts";

type Step = Extract<ChatEvent, { t: "tool" | "permission" }>;
type RecordValue = Record<string, unknown>;

function object(value: unknown): value is RecordValue {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function operation(input: unknown, name?: string, title?: string): string | undefined {
  const args = object(input) ? input : undefined;
  for (const candidate of [args?.tool, args?.toolName, name, title]) {
    if (typeof candidate !== "string") continue;
    const op = /^(?:mcp\.pmaster_note_editor\.|mcp__pmaster_note_editor__)?(workspace_write|workspace_read|workspace_edit|replace_range|get_active_document|get_selection|list_selections)$/.exec(candidate);
    if (op) return op[1];
  }
}

// Bound both nesting and total work. In particular, do not stringify a huge
// parameter merely to decide whether it should be shown in the transcript.
export function toolSummary(input: unknown, name?: string, title?: string): unknown {
  const op = operation(input, name, title);
  let remaining = 8_192;
  function visit(value: unknown, depth: number): unknown {
    if (depth > 8 || remaining <= 0) return "…";
    remaining -= 8;
    if (typeof value === "string") {
      // Some bridges wrap MCP arguments in a JSON string. Parse only a
      // bounded envelope, never a whole encoded file just for the preview.
      if (op && depth === 0 && value.length <= 32_768 && /^\s*\{/.test(value)) {
        try { return visit(JSON.parse(value), depth + 1); } catch { /* plain text */ }
      }
      if (value.length > remaining) return `[已省略长参数，${value.length} 字符]`;
      remaining -= value.length;
      return value;
    }
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const child of value) {
        if (remaining <= 0) { out.push("…"); break; }
        out.push(visit(child, depth + 1));
      }
      return out;
    }
    if (!object(value)) return value;
    const out: RecordValue = {};
    for (const key in value) {
      if (!Object.hasOwn(value, key) || key === "__proto__") continue;
      remaining -= key.length;
      if (remaining <= 0) { out["…"] = "已省略其余参数"; break; }
      const child = value[key];
      if (op && (key === "arguments" || key === "args") && typeof child === "string" && child.length <= 32_768 && /^\s*\{/.test(child)) {
        try { out[key] = visit(JSON.parse(child), depth + 1); continue; } catch { /* plain text */ }
      }
      if (typeof child === "string" && (
        (key === "content" && (op === "workspace_write" || value.encoding === "base64")) ||
        (op === "workspace_edit" && (key === "oldText" || key === "newText")) ||
        (op === "replace_range" && key === "text")
      )) {
        out[key + "Length"] = child.length;
        if (key === "content" && value.encoding === "base64") {
          out.bytes = Math.max(0, Math.floor(child.length * 3 / 4) - (child.endsWith("==") ? 2 : child.endsWith("=") ? 1 : 0));
        }
      } else out[key] = visit(child, depth + 1);
    }
    return out;
  }
  return visit(input, 0);
}

// Only the display/history path uses this function. workspace_request and
// editor_replace carry the real arguments to the native host separately.
export function compactStep<T extends Step>(event: T): T {
  const result = { ...event };
  if (event.title.length > 1_024) result.title = `[已省略长标题，${event.title.length} 字符]`;
  if (event.input !== undefined) result.input = toolSummary(event.input, event.name, event.title);
  if (event.t === "tool" && result.t === "tool" && event.output) {
    const op = operation(event.input, event.name, event.title);
    if (op && ["workspace_read", "get_active_document", "get_selection", "list_selections"].includes(op) && event.status !== "failed") {
      delete result.output;
    } else if (event.output.length > 20_000) {
      result.output = event.output.slice(0, 20_000) + "\n…";
    }
  }
  return result;
}

export function historyEvent(event: ChatEvent): ChatEvent {
  return event.t === "tool" || event.t === "permission" ? compactStep(event) : event;
}
