// The app resolves each identifier within the roots authorized for this prompt.
const workspace = { type: 'string', description: 'Exact workspace key supplied in the current turn. Required for file paths when multiple roots are open. Omit together with path for list or search across all roots.' };
const path = { type: 'string', description: 'Relative path inside the current PageWeave workspace. Never use absolute paths or ..' };
const version = { type: 'string', description: 'Exact version returned by workspace_read or the previous successful write.' };
const encoding = { type: 'string', enum: ['utf8', 'base64'] };
const offset = { type: 'integer', minimum: 0 };
const recursive = { type: 'boolean' };
const string = { type: 'string' };
const categoryID = { type: 'string', description: 'Exact categoryID from workspace_categories. For expand/collapse, "root" means the workspace row.' };
const strings = { type: 'array', items: string, minItems: 1 };
const operations = ['create', 'update', 'move', 'reorder', 'assign', 'remove_category', 'add_shortcut', 'remove_shortcuts', 'expand', 'collapse'];
const allWorkspaces = new Set(['get_selection', 'list_selections', 'get_active_document', 'list_open_tabs', 'sidebar_history', 'sidebar_undo']);
const documentTarget = { path, tabID: { type: 'string', description: 'Opaque ID from list_open_tabs. Use instead of a path.' } };
const location = { ...documentTarget, text: string, occurrence: { type: 'integer', minimum: 1 }, from: offset, to: offset, revision: string };
const locate = 'Target the active document by default, or a tabID or workspace and path. Pass exact text (and one-based occurrence if repeated), OR from, to and revision from document_outline or get_active_document. LF-normalized UTF-16, end exclusive. Does not modify content or authorize replacement.';
function tool(name, description, properties, required, readOnlyHint) {
  return { name, description, inputSchema: { type: 'object', properties: allWorkspaces.has(name) ? properties : {workspace, ...properties}, required, additionalProperties: false },
    annotations: { readOnlyHint, destructiveHint: ['workspace_sidebar', 'workspace_edit', 'workspace_write', 'workspace_trash', 'sidebar_undo'].includes(name), openWorldHint: false } };
}
export const workspaceTools = [
  tool('workspace_categories', 'Read the actual PageWeave sidebar, including collapsed categories and file assignments. Not filesystem folders. Omit workspace to query all roots. Optional exact case-insensitive category name OR categoryID. Descendants and files included by default. categoryPath is an array, [] means unclassified. selectedCategory, when present, is the current sidebar category. A shortcut exposes only its name, itemID and filing information. Use versions[workspace] for sidebar operations, nextOffset for pagination.',
    { name: string, categoryID, recursive, includeFiles: { type: 'boolean' }, offset }, [], true),
  tool('workspace_sidebar', 'Organize the PageWeave sidebar without changing disk files. Use workspace_categories first and the returned version after every operation. create(name,targetID), update(categoryID plus name/icon/colorHex), move(categoryID,targetID), reorder(categoryID,beforeID or omit to put last), assign(targetID, paths and/or itemIDs) in one batch. remove_category(categoryID) removes that branch but keeps files and shortcuts unclassified. add_shortcut(sourceWorkspace,path,targetID) references an authorized original. remove_shortcuts(itemIDs) forgets links only. expand/collapse(categoryID,recursive). Only remove on explicit request.',
    { operation: { type: 'string', enum: operations }, version: { type: 'string', description: 'Current sidebar version for this workspace, not a file version.' },
      categoryID, targetID: { type: 'string', description: 'Destination categoryID or "root" for top level/unclassified.' },
      beforeID: string, name: string, icon: { type: 'string', description: 'SF Symbol name' },
      colorHex: { type: 'string', description: '#RRGGBB, empty string resets color' },
      paths: { ...strings, description: 'Exact regular file names in this sidebar, not virtual paths.' },
      itemIDs: { ...strings, description: 'itemIDs of files or shortcuts from this workspace.' },
      recursive, sourceWorkspace: string, path }, ['workspace', 'operation', 'version'], false),
  tool('workspace_list', 'List files and folders of any type, including unopened files. Omit path for root. Pass nextOffset to page.',
    { path, recursive, offset }, [], true),
  tool('workspace_search', 'Find names and literal UTF-8 text recursively in the workspace. Returns matching paths and excerpts. Page with nextOffset.',
    { path, query: string, offset }, ['query'], true),
  tool('workspace_read', 'Read file and get version. UTF-8 by default, base64 for binary. Byte offset and nextOffset for large files. metadataOnly for version and size.',
    { path, encoding, offset, metadataOnly: { type: 'boolean' } }, ['path'], true),
  tool('workspace_write', 'Create a file with parent folders or replace an existing file only with its version. Raw UTF-8 or base64 content.',
    { path, content: string, encoding, version }, ['path', 'content'], false),
  tool('workspace_edit', 'Replace exactly one literal match in a UTF-8 file. Read it first. Preserve all unrelated source.',
    { path, version, oldText: string, newText: string }, ['path', 'version', 'oldText', 'newText'], false),
  tool('workspace_trash', 'Move one file to the macOS Trash only when the user asks for deletion. Obtain its version first.',
    { path, version }, ['path', 'version'], false),
  tool('workspace_compare', 'Group saved files locally by SHA-256, even across different names. Detect same names with different bytes. By default scan all roots recursively. For a subset pass workspace and optional paths, then optionally otherWorkspace and otherPaths. Group rows by sha256, page with nextOffset. File versions are not comparable hashes.',
    { paths: strings, otherWorkspace: workspace, otherPaths: strings, recursive, filter: { type:'string', enum:['all','duplicates','conflicts','unique'] }, offset }, [], true),
  tool('sidebar_history', 'Read Agent sidebar organization history, grouped by prompt across currently added workspaces. Newest first. Includes operations, turnID and undone flag. Supply turnID to inspect per-item before/after states. canUndo indicates connected roots only, undo will also check for conflicts. Page with nextOffset.',
    { turnID:string, offset }, [], true),
  tool('sidebar_undo', 'Only when explicitly asked, undo one whole Agent sidebar turn by turnID from sidebar_history. Restores categories, assignments and shortcuts in one transaction. Conflicting later changes block undo. Disk files are never changed.',
    { turnID: string }, ['turnID'], false),
  tool('workspace_links', 'Inspect saved Markdown, HTML or CSS references, resources, missing local links and incoming references within one workspace. Pass an attachment path to find its referrers. Omit path to audit the workspace in one call. Filter broken paths/anchors, attachments or shared files. backlinks defaults to true. External URLs are not fetched. Page with nextOffset.',
    { path, backlinks:{type:'boolean'}, filter:{type:'string', enum:['all','broken','attachments','shared']}, offset }, [], true),
  tool('workspace_copy', 'Batch copy saved files locally, preserving relative paths, without overwriting. Use includeAttachments:true for referenced local non-document files including CSS resources. List linked documents explicitly in paths. dryRun:true previews conflicts and skipped references. Identical targets are reused. Any conflicting file aborts the entire batch. Does not copy sidebar classifications.',
    { paths: strings, destinationWorkspace: workspace, destinationFolder: path, includeAttachments:{type:'boolean'}, dryRun:{type:'boolean'} },
    ['workspace','destinationWorkspace','paths'], false),
  tool('document_outline', 'Find headings, sections, tables, Markdown code blocks and HTML elements. Defaults to active source, including unsaved edits. Optional workspace path or tabID. Filter by kind, HTML tag or substring in label, tag, ID or classes. Returns line/column, LF UTF-16 from/to (exclusive), sectionEnd for headings and revision for reveal_range or set_selection. Page with nextOffset.',
    { ...documentTarget, tag:string, kind:{type:'string',enum:['heading','table','code','element']}, query:string, offset }, [], true),
  tool('get_selection', 'Read the current live source or preview selection, its file, mapping status and source offsets when available. No replacement permission is granted.', {}, [], true),
  tool('list_selections', 'Read the selections and whole-document references attached to THIS prompt. These are snapshots with up to 4000 characters each, not edit targets. If none are attached, reports the active selection. Page with nextOffset.',
    { offset }, [], true),
  tool('get_active_document', 'Read the active Markdown or HTML editor including unsaved edits, with revision. Page using nextOffset in LF-normalized UTF-16 units.',
    { offset }, [], true),
  tool('list_open_tabs', 'List open PageWeave documents with tabID, active state and authorized workspace-relative paths. Page with nextOffset.', { offset }, [], true),
  tool('reveal_range', 'Scroll the source to a range and highlight it without changing the selection. ' + locate, location, [], false),
  tool('set_selection', 'Select a source range in the editor for the user. ' + locate, location, [], false),
];

export function validateWorkspaceCall(tool, args) {
  const schema = tool.inputSchema;
  if (!args || typeof args !== 'object' || Array.isArray(args) || schema.required.some(key => !Object.hasOwn(args, key))) {
    throw new Error('缺少工作目录操作参数。');
  }
  if (['document_outline', 'reveal_range', 'set_selection'].includes(tool.name) &&
      ((args.tabID !== undefined && (args.path !== undefined || args.workspace !== undefined)) ||
       (args.workspace !== undefined && args.path === undefined))) throw new Error('请指定一个明确的目标文档。');
  if (['reveal_range', 'set_selection'].includes(tool.name)) {
    if ('text' in args ? !args.text || 'from' in args || 'to' in args :
      !args.revision || !('from' in args) || !('to' in args) || args.to <= args.from || 'occurrence' in args)
      throw new Error('请提供原文，或文档版本与有效的起止位置。');
  }
  for (const [key, value] of Object.entries(args)) {
    const spec = Object.hasOwn(schema.properties, key) && schema.properties[key];
    if (!spec || (spec.type === 'array' ? !Array.isArray(value) || !value.length || value.some(v => typeof v !== 'string' || !v) :
        spec.type === 'integer' ? !Number.isSafeInteger(value) || value < (spec.minimum ?? 0) : typeof value !== spec.type) ||
        (spec.enum && !spec.enum.includes(value))) throw new Error('工作目录操作参数无效。');
  }
}
