import Foundation
import WebKit

extension NotesContentController {
    public func activeDocumentSnapshot() async throws -> DocumentSnapshot? {
        guard showsDocument, let note = document, note.isMarkdown, let view = webView else { return nil }
        let value = try await view.callAsyncJavaScript("""
            const ctx = window.ctx;
            const state = ctx?.store.state;
            const doc = state?.currentFile;
            if (!doc?.status || doc.absolutePath !== path || !ctx.doc.isMarkdownFile(doc) ||
                !ctx.editor.isDefault()) return null;
            const editor = ctx.editor.getEditor();
            const model = editor?.getModel();
            if (!model || model.isDisposed() || model.uri.toString() !== ctx.doc.toUri(doc)) return null;
            const monaco = ctx.editor.getMonaco();
            """ + "\n" + Self.pluginSelectionState + "\n" + """
            const limit = pluginEditLimit;
            const content = model.getValue();
            const selection = currentPluginSelection();
            const range = selection?.range;
            const sourceOffset = pos => model.getOffsetAt(pos) - ((model.getEOL?.().length ?? 1) - 1) * (pos.lineNumber - 1);
            const writable = pluginEditorWritable && !state.inComposition;
            const whole = writable && content.length <= limit ? pluginEditRange('document') : null;
            const cursor = writable ? pluginEditRange('cursor', selection) : null;
            const position = cursor?.range.getStartPosition();
            return {
                text: content.length > limit ? content.slice(0, limit) + "\\n[正文在这里截断]" : content,
                canEditDocument: !!whole,
                ...(whole ? { documentRevision: pluginSelectionRevision(whole) } : {}),
                canEditCursor: !!cursor,
                ...(cursor ? { cursorRevision: pluginSelectionRevision(cursor),
                    cursor: { line: position.lineNumber, column: position.column } } : {}),
                ...(selection ? {
                    selection: selection.text.slice(0, limit),
                    selectionSource: selection.kind,
                    previewUnmapped: selection.kind === 'preview' && !range,
                    editableSelection: !!range && selection.text.length <= limit && writable,
                    ...(range ? {selectionFrom:sourceOffset(range.getStartPosition()), selectionTo:sourceOffset(range.getEndPosition())} : {}),
                    selectionRevision: range ? pluginSelectionRevision(selection) : null,
                } : {}),
            };
            """, arguments: ["path": note.file.path], in: nil, contentWorld: .page)
        guard showsDocument, webView === view, document?.file == note.file,
              let result = value as? [String: Any] else { return nil }
        return DocumentSnapshot(file: note.file, result: result)
    }

    // Preview text is always readable. Writes require the same unambiguous offsets in the rendered block and its source.
    static let pluginSelectionState = #"""
        const pluginEditLimit = 160000;
        const pluginEditorWritable = !ctx.args.FLAG_READONLY && doc.writeable !== false &&
            !editor.getOption(monaco.editor.EditorOption.readOnly);

        function focusedPreview(root) {
            return root.ownerDocument.defaultView?.frameElement === document.activeElement;
        }

        function insidePreview(root, range) {
            return !!range && root.contains(range.startContainer) && root.contains(range.endContainer);
        }

        function boundaryLength(node) {
            return node.nodeType === 3 ? node.data.length : node.childNodes.length;
        }

        function readPreviewSelection(root) {
            const owner = root.ownerDocument;
            const tree = root.getRootNode();
            return readPreviewRange(owner.getSelection(), root, tree) ??
                (tree === owner ? null : readPreviewRange(tree.getSelection?.(), root, tree));
        }

        function readPreviewRange(selection, root, tree) {
            if (!selection?.rangeCount) return null;
            const owner = root.ownerDocument;
            let range = selection.getRangeAt(0);
            if (!insidePreview(root, range)) {
                const composed = selection.getComposedRanges?.({ shadowRoots: tree === owner ? [] : [tree] })?.[0];
                if (!insidePreview(root, composed)) return null;
                range = owner.createRange();
                range.setStart(composed.startContainer, composed.startOffset);
                range.setEnd(composed.endContainer, composed.endOffset);
            }
            if (range.collapsed) return null;
            const text = selection.toString() || range.toString();
            if (!text) return null;
            return { range, text };
        }

        // Adapt the preview watcher from CodexPlugin/src/preview.mjs. Keep the last preview
        // selection through a native sidebar focus change, scoped to its model and render.
        function trackPreviewSelection() {
            let frameDocument;
            let detach;
            let remembered;
            let point;
            let sourceModel;
            let rendered;
            let notification;
            const marks = editor.createDecorationsCollection();
            const style = document.createElement('style');
            style.textContent = '.monaco-editor .pageweave-preview-match { background:#279dea55; box-shadow:inset 0 -2px #279dea; }';
            document.head.appendChild(style);

            function reveal() {
                const target = remembered || point;
                if (!target || !ctx.store.state.showEditor || target.model !== editor.getModel() ||
                    target.version !== target.model.getVersionId()) return;
                const range = target.range;
                if (!range) { marks.clear(); return; }
                marks.set([{ range, options: { inlineClassName: 'pageweave-preview-match' } }]);
                if (target === point) editor.revealRangeInCenter(range, monaco.editor.ScrollType.Immediate);
                else editor.revealRangeInCenterIfOutsideViewport(range, monaco.editor.ScrollType.Immediate);
            }

            function notify() {
                if (notification !== undefined) return;
                notification = setTimeout(() => {
                    notification = undefined;
                    window.webkit?.messageHandlers.newApp3Notes?.postMessage({ action: 'pluginContextChanged' });
                }, 35);
            }

            function remember(root, env, activeModel, selection) {
                point = undefined;
                const { startContainer, startOffset, endContainer, endOffset } = selection.range;
                const bounds = remembered?.bounds;
                if (remembered?.model === activeModel && remembered.env === env && remembered.version === activeModel.getVersionId() &&
                    bounds.startContainer === startContainer && bounds.endContainer === endContainer &&
                    bounds.startOffset === startOffset && bounds.endOffset === endOffset) return;
                remembered = { root, env, model: activeModel, version: activeModel.getVersionId(),
                    range: rendered === env ? mapPreviewPluginRange(selection.range, root, env, activeModel) : null,
                    text: selection.text, domText: selection.range.toString(),
                    bounds: { startContainer, startOffset, endContainer, endOffset } };
                sourceModel = undefined;
                reveal();
            }

            function attach(owner) {
                if (!owner || frameDocument === owner) return;
                detach?.();
                frameDocument = owner;
                rendered = ctx.view.getRenderEnv();
                remembered = undefined;
                point = undefined;
                let selectionTimer;

                function capture(clear) {
                    const root = ctx.view.getViewDom();
                    if (root?.ownerDocument !== owner) return;
                    const env = ctx.view.getRenderEnv();
                    const activeModel = ctx.editor.getEditor()?.getModel();
                    if (!env?.file || !activeModel || ctx.doc.toUri(env.file) !== activeModel.uri.toString()) return;
                    const selection = readPreviewSelection(root);
                    if (selection) {
                        remember(root, env, activeModel, selection);
                        notify();
                    } else if (clear) {
                        remembered = undefined;
                        marks.clear();
                        notify();
                    }
                }

                function changed() {
                    clearTimeout(selectionTimer);
                    selectionTimer = setTimeout(() => {
                        if (owner.hasFocus()) capture(false);
                    }, 35);
                }

                function interacted(event) {
                    const root = ctx.view.getViewDom();
                    if (!root || (!root.contains(event.target) && !event.composedPath().includes(root))) return;
                    clearTimeout(selectionTimer);
                    capture(true);
                }

                owner.addEventListener('selectionchange', changed);
                owner.addEventListener('pointerup', interacted, true);
                owner.addEventListener('keyup', interacted, true);
                detach = () => {
                    clearTimeout(selectionTimer);
                    owner.removeEventListener('selectionchange', changed);
                    owner.removeEventListener('pointerup', interacted, true);
                    owner.removeEventListener('keyup', interacted, true);
                };
            }

            function focusSource() {
                remembered = undefined;
                point = undefined;
                marks.clear();
                sourceModel = editor.getModel();
                notify();
            }

            editor.onDidFocusEditorText(focusSource);
            editor.onDidChangeCursorSelection(() => {
                if (editor.hasTextFocus()) focusSource();
                else notify();
            });
            editor.onDidChangeModel(() => {
                remembered = undefined;
                point = undefined;
                sourceModel = undefined;
                notify();
            });
            editor.onDidChangeModelContent(() => {
                remembered = undefined;
                point = undefined;
                marks.clear();
                notify();
            });
            ctx.registerHook('VIEW_RENDERED', () => {
                attach(ctx.view.getViewDom()?.ownerDocument);
                rendered = ctx.view.getRenderEnv();
                notify();
            });
            ctx.registerHook('VIEW_RENDER_IFRAME_READY', ({ iframe }) => attach(iframe.contentDocument));

            return {
                reveal,
                get pointed() { return !!point; },
                pick(x, y) {
                    const root = ctx.view.getViewDom();
                    const env = ctx.view.getRenderEnv();
                    const model = editor.getModel();
                    if (!root || !env?.file || !model || ctx.doc.toUri(env.file) !== model.uri.toString()) return;
                    attach(root.ownerDocument);
                    const selection = readPreviewSelection(root);
                    if (selection) {
                        remember(root, env, model, selection);
                        reveal();
                        return;
                    }
                    remembered = point = sourceModel = undefined;
                    marks.clear();
                    const target = root.getRootNode().elementFromPoint?.(x, y);
                    const attr = ctx.args.DOM_ATTR_NAME.SOURCE_LINE_START;
                    const block = target?.closest('[' + attr + ']');
                    const line = Number(block?.getAttribute(attr));
                    if (block && root.contains(block) && Number.isInteger(line) && line > 0 && line <= model.getLineCount() &&
                        env.source === model.getValue().replace(/\r\n/g, '\n')) {
                        point = { model, version: model.getVersionId(),
                            range: new monaco.Range(line, 1, line, model.getLineMaxColumn(line)) };
                        reveal();
                    }
                    notify();
                },
                locate(range, select) {
                    if (select) {
                        const root = ctx.view.getViewDom();
                        root?.ownerDocument.getSelection()?.removeAllRanges();
                        root?.getRootNode()?.getSelection?.()?.removeAllRanges();
                        focusSource();
                        editor.setSelection(range);
                    } else {
                        marks.set([{range, options:{inlineClassName:'pageweave-preview-match'}}]);
                    }
                    editor.revealRangeInCenter(range, monaco.editor.ScrollType.Immediate);
                },
                read(root, env, activeModel) {
                    attach(root.ownerDocument);
                    const focused = focusedPreview(root);
                    const selected = readPreviewSelection(root);
                    if (focused && selected) {
                        remember(root, env, activeModel, selected);
                        return { ...selected, preferred: true };
                    }
                    if (focused && root.ownerDocument.hasFocus()) return null;
                    if (remembered?.root === root && remembered.env === env && remembered.model === activeModel &&
                        remembered.version === activeModel.getVersionId() && insidePreview(root, remembered.bounds)) {
                        const { startContainer, startOffset, endContainer, endOffset } = remembered.bounds;
                        if (startOffset <= boundaryLength(startContainer) && endOffset <= boundaryLength(endContainer)) {
                            const range = root.ownerDocument.createRange();
                            range.setStart(startContainer, startOffset);
                            range.setEnd(endContainer, endOffset);
                            if (!range.collapsed && range.toString() === remembered.domText) {
                                return { range, text: remembered.text, preferred: true };
                            }
                        }
                    }
                    if (ctx.store.state.showEditor && sourceModel === activeModel) return null;
                    return selected && { ...selected, preferred: false };
                },
                didRender(env) { return rendered === env; },
            };
        }

        function previewPluginSelection(tracker) {
            if (!state.showView) return null;
            const root = ctx.view.getViewDom();
            const env = ctx.view.getRenderEnv();
            if (!root || !env?.file || ctx.doc.toUri(env.file) !== model.uri.toString()) return null;
            const selected = tracker.read(root, env, model);
            if (!selected) return null;
            const range = tracker.didRender(env) ? mapPreviewPluginRange(selected.range, root, env, model) : null;
            return { kind: 'preview', text: selected.text, preferred: selected.preferred, range };
        }

        const inlineTags = new Set(['STRONG', 'EM', 'S', 'DEL', 'MARK', 'SUB', 'SUP', 'CODE', 'A']);

        function previewBlock(node, root, lineAttributes) {
            if (node.nodeType !== 3) return null;
            const block = node.parentElement?.closest('p,h1,h2,h3,h4,h5,h6,li,td,th,pre');
            return block && root.contains(block) && block.matches(lineAttributes) ? block : null;
        }

        function previewInlineWrappers(node, block) {
            const wrappers = [];
            for (let parent = node.parentElement; parent && parent !== block; parent = parent.parentElement) {
                if (parent.tagName === 'SPAN' && block.tagName === 'PRE') continue;
                if (!inlineTags.has(parent.tagName)) return null;
                wrappers.push(parent);
            }
            return wrappers;
        }

        // Both left-to-right and right-to-left alignment must agree about the same
        // offset. Text such as repeated fragments or decoded HTML stays reference-only.
        function mapPreviewBoundary(block, node, offset, range, firstAttr, lastAttr, model) {
            const first = Number(block.getAttribute(firstAttr));
            const last = Number(block.getAttribute(lastAttr)) - 1;
            if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last < first ||
                last > model.getLineCount()) return null;
            const start = model.getOffsetAt({ lineNumber: first, column: 1 });
            const original = model.getValueInRange(new monaco.Range(first, 1, last, model.getLineMaxColumn(last)));
            if (original.length > 100000) return null;
            const source = original.replace(/\r\n/g, '\n');
            const walk = block.ownerDocument.createTreeWalker(block, 4);
            const runs = [];
            let target = -1;
            for (let text = walk.nextNode(); text; text = walk.nextNode()) {
                if (!text.data) continue;
                // Other inline text still anchors alignment, even when only its own range is read-only.
                if (!previewInlineWrappers(text, block) && range.intersectsNode(text)) return null;
                if (text === node) target = runs.length;
                runs.push(text.data);
            }
            if (target < 0 || offset > node.data.length) return null;
            let earliest = 0;
            let latest = source.length;
            for (let i = 0; i <= target; i++) {
                const match = source.indexOf(runs[i], earliest);
                if (match < 0) return null;
                earliest = match + (i === target ? 0 : runs[i].length);
            }
            for (let i = runs.length - 1; i >= target; i--) {
                const match = source.lastIndexOf(runs[i], latest - runs[i].length);
                if (match < 0 || match + runs[i].length > latest) return null;
                latest = match;
            }
            if (earliest !== latest) return null;
            const normalized = earliest + offset;
            const crCount = original.includes('\r\n') ? source.slice(0, normalized).split('\n').length - 1 : 0;
            return start + normalized + crCount;
        }

        function mapPreviewPluginRange(range, root, env, model) {
            if (model.getValue().replace(/\r\n/g, '\n') !== env.source) return null;
            const { SOURCE_LINE_START: firstAttr, SOURCE_LINE_END: lastAttr } = ctx.args.DOM_ATTR_NAME;
            const lineAttributes = `[${firstAttr}][${lastAttr}]`;
            const firstBlock = previewBlock(range.startContainer, root, lineAttributes);
            const lastBlock = previewBlock(range.endContainer, root, lineAttributes);
            if (!firstBlock || !lastBlock) return null;
            const firstWrappers = previewInlineWrappers(range.startContainer, firstBlock);
            const lastWrappers = previewInlineWrappers(range.endContainer, lastBlock);
            if (!firstWrappers || !lastWrappers || firstWrappers.length !== lastWrappers.length ||
                firstWrappers.some((element, i) => element !== lastWrappers[i])) return null;
            const start = mapPreviewBoundary(firstBlock, range.startContainer, range.startOffset, range, firstAttr, lastAttr, model);
            const end = mapPreviewBoundary(lastBlock, range.endContainer, range.endOffset, range, firstAttr, lastAttr, model);
            if (start === null || end === null || end <= start) return null;
            const from = model.getPositionAt(start);
            const to = model.getPositionAt(end);
            return new monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column);
        }

        function currentPluginSelection() {
            const tracker = window.__pmasterPluginSelection ??= trackPreviewSelection();
            const selected = state.showEditor ? editor.getSelections() : null;
            const range = selected?.length === 1 && !selected[0].isEmpty() ? selected[0] : null;
            const preview = previewPluginSelection(tracker);
            if (preview && (preview.preferred || !state.showEditor)) return preview;
            if (tracker.pointed && state.showView) return null;
            if (range) return { kind: 'source', text: model.getValueInRange(range), range };
            return editor.hasTextFocus() ? null : preview;
        }

        function pluginEditRange(scope, selection = undefined) {
            if (scope === 'document') return { kind: 'document', range: model.getFullModelRange() };
            if (scope === 'script') {
                const ranges = editor.getSelections();
                return ranges?.length === 1 ? { kind: 'source', range: ranges[0] } : null;
            }
            if (selection === undefined) selection = currentPluginSelection();
            if (scope === 'selection') return selection;
            if (scope !== 'cursor') return null;
            if (!selection && state.showView && window.__pmasterPluginSelection?.pointed) return null;
            const inPreview = selection?.kind === 'preview';
            const position = inPreview ? selection.range?.getEndPosition() :
                state.showEditor && editor.getSelections()?.length === 1 ? editor.getPosition() : null;
            if (!position) return null;
            const { lineNumber, column } = position;
            return { kind: inPreview ? 'preview-cursor' : 'source-cursor',
                range: new monaco.Range(lineNumber, column, lineNumber, column) };
        }

        function pluginSelectionRevision({ kind, range }) {
            return [model.id, model.getVersionId(), kind,
                model.getOffsetAt(range.getStartPosition()), model.getOffsetAt(range.getEndPosition())].join(':');
        }
        """#
}
