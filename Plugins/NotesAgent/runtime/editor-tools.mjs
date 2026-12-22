import { randomUUID } from 'node:crypto';

import { workspaceTools, validateWorkspaceCall } from './workspace-tools.mjs';

export const editorEndpoint = '/mcp/editor';
const serverName = 'pmaster_note_editor';
const toolName = 'replace_range';
const protocols = ['2025-11-25', '2025-06-18', '2025-03-26'];
const tool = {
  name: toolName,
  description: 'Apply a replacement to the authorized PageWeave range in the current prompt. Send raw source in the requested format (HTML or Markdown) for that range only, without code fences. A cursor range inserts your text. An empty replacement deletes a non-empty range.',
  annotations: { readOnlyHint: false, destructiveHint: true },
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['text'],
    properties: { text: { type: 'string', maxLength: 160000 } },
  },
};

// File requests can repeat in a turn. Only replace_range consumes the selection lease.
export function createEditorTool(origin) {
  const token = randomUUID();
  let deliver;
  let range = false;
  let workspace;
  const pending = new Map();

  function end() {
    deliver = workspace = undefined;
    range = false;
    for (const finish of pending.values()) finish('编辑已取消，或面板连接已断开。');
  }

  function allowed(name) {
    if (!deliver) return false;
    if (name === toolName) return range;
    const spec = workspaceTools.find(item => item.name === name);
    return !!spec && (workspace === 'write' || (workspace === 'read' && spec.annotations.readOnlyHint));
  }

  function request(name, args) {
    if (!allowed(name)) throw new Error('本轮没有该操作的权限，或选区已提交过修改。');
    const edit = name === toolName;
    if (edit) range = false;
    else validateWorkspaceCall(workspaceTools.find(item => item.name === name), args);
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => finish('等待应用确认超时，请检查文件状态。'),
        ['workspace_compare', 'workspace_copy', 'workspace_links'].includes(name) ? 180_000 : 30_000);
      function finish(error, result) {
        clearTimeout(timer);
        pending.delete(id);
        if (error) reject(new Error(error));
        else resolve(edit ? { applied: true } : result);
      }
      pending.set(id, finish);
      if (!deliver(edit ? { t: 'editor_replace', id, text: args.text } :
        { t: 'workspace_request', id, name, args })) finish('没有连接到 PageWeave 侧栏。');
    });
  }

  async function rpc(frame) {
    if (frame.jsonrpc !== '2.0' || typeof frame.method !== 'string') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    if (frame.id === undefined) return null;
    const reply = { jsonrpc: '2.0', id: frame.id };
    const { params } = frame;
    switch (frame.method) {
      case 'initialize':
        return { ...reply, result: {
          protocolVersion: protocols.includes(params?.protocolVersion) ? params.protocolVersion : protocols[0],
          capabilities: { tools: {} }, serverInfo: { name: serverName, version: '0.1.0' },
        } };
      case 'ping': return { ...reply, result: {} };
      case 'tools/list': return { ...reply, result: { tools: [tool, ...workspaceTools] } };
      case 'tools/call': {
        const args = params?.arguments === undefined ? {} : params.arguments;
        let result;
        try {
          if (params?.name === toolName && (typeof args?.text !== 'string' ||
              args.text.length > 160_000 || Object.keys(args).length !== 1)) {
            throw new Error('替换参数无效或正文过长。');
          }
          result = { content: [{ type: 'text', text: JSON.stringify(await request(params?.name, args)) }] };
        } catch (error) {
          result = { isError: true, content: [{ type: 'text', text: error.message }] };
        }
        return { ...reply, result };
      }
      default: return { ...reply, error: { code: -32601, message: 'Method not found' } };
    }
  }

  return {
    token,
    rpc,
    declaration: {
      name: serverName, type: 'http', url: origin + editorEndpoint,
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
    },
    begin(send, canReplace = true, access) {
      end();
      deliver = send;
      range = canReplace;
      workspace = access;
    },
    end,
    respond(id, error, result) { pending.get(id)?.(error, result); },
    mayApprove({ backend, name, title, input, isMcp }) {
      return [tool, ...workspaceTools].some(({ name: key }) => {
        if (!allowed(key)) return false;
        const qualified = `mcp__${serverName}__${key}`;
        if (backend === 'claude-code') return name === qualified;
        return backend === 'codex' && isMcp && (name === qualified ||
          title === `mcp.${serverName}.${key}` ||
          ((input?.server ?? input?.serverName) === serverName && (input?.tool ?? input?.toolName) === key));
      });
    },
  };
}
