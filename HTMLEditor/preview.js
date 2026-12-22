import { parse } from 'parse5'

// Keep the original bytes in CodeMirror. Only the disposable preview tree is filtered.
const omitted = new Set(['base', 'meta', 'script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'portal', 'template', 'animate', 'set', 'animatetransform', 'animatemotion'])
const locations = new WeakMap()
const elements = new WeakMap()
const sources = new WeakMap()

// Navigation can use a containing element even when a text selection cannot
// safely be replaced. Never use this broader range as a write target.
export function htmlPreviewLocation (doc, source, x, y) {
  if (sources.get(doc) !== source) return null
  for (let el = doc.elementFromPoint(x, y); el && el !== doc.body; el = el.parentElement) {
    const loc = elements.get(el)
    if (loc) return loc
  }
  return null
}

// Cross-element ranges can be revealed without authorizing replacement of the markup.
export function htmlPreviewSpan (range, source) {
  const start = locations.get(range.startContainer)
  const end = locations.get(range.endContainer)
  if (start === undefined || end === undefined || range.collapsed ||
      sources.get(range.startContainer.ownerDocument) !== source) return null
  const from = start + range.startOffset, to = end + range.endOffset
  return from < to ? [from, to] : null
}

export function htmlSelectionOffsets (range, source) {
  const node = range.startContainer
  const start = locations.get(node)
  if (start === undefined || node !== range.endContainer || !node.ownerDocument ||
      sources.get(node.ownerDocument) !== source || range.collapsed) return null
  const from = start + range.startOffset
  const to = start + range.endOffset
  return source.slice(from, to) === range.toString() ? [from, to] : null
}

export function renderPage (doc, source) {
  if (sources.get(doc) === source) return
  const page = parse(source, { sourceCodeLocationInfo: true, scriptingEnabled: false })
  const scrollY = doc.defaultView?.scrollY || 0
  const html = doc.documentElement
  const head = doc.head
  const body = doc.body
  if (!head || !body) return
  for (const element of [html, head, body]) {
    for (const attr of Array.from(element.attributes)) element.removeAttribute(attr.name)
  }
  const base = doc.createElement('base')
  base.href = 'pageweave://assets/'
  head.replaceChildren(head.querySelector('meta'), base)
  body.replaceChildren()
  function append (parent, item) {
    if (item.nodeName === '#text') {
      const node = doc.createTextNode(item.value || '')
      const loc = item.sourceCodeLocation
      // Decoded entities and parser transformations have no safe literal offset.
      if (loc && source.slice(loc.startOffset, loc.endOffset) === node.data) locations.set(node, loc.startOffset)
      parent.appendChild(node)
      return
    }
    const tag = item.tagName?.toLowerCase()
    if (!tag || omitted.has(tag)) return
    if (tag === 'link' && !item.attrs?.some(a => a.name === 'rel' && a.value.toLowerCase() === 'stylesheet')) return
    let element
    try {
      element = tag === 'html' ? html : tag === 'head' ? head : tag === 'body' ? body
        : doc.createElementNS(item.namespaceURI || null, item.tagName)
    } catch { return } // Incomplete tag during typing.
    const loc = item.sourceCodeLocation
    if (loc && element !== body && element !== head && element !== html) {
      const start = loc.startTag?.endOffset ?? loc.startOffset
      const end = loc.endTag?.startOffset ?? loc.endOffset
      elements.set(element, start < end
        ? [start, Math.min(end, start + 512)]
        : [loc.startOffset, Math.min(loc.endOffset, loc.startOffset + 512)])
    }
    for (const attr of item.attrs || []) {
      if (/^(on|autofocus$|srcdoc$|ping$|action$|formaction$|target$|contenteditable$)/i.test(attr.name)) continue
      if (attr.name === 'href' && (tag === 'a' || tag === 'area')) continue
      try {
        element.setAttributeNS(attr.namespace || null, attr.prefix ? attr.prefix + ':' + attr.name : attr.name, attr.value)
      } catch { /* Ignore malformed attributes while editing. */ }
    }
    if (element !== html && element !== head && element !== body) parent.appendChild(element)
    for (const child of item.childNodes || []) append(element, child)
  }
  for (const child of page.childNodes || []) append(html, child)
  sources.set(doc, source)
  doc.defaultView?.scrollTo(0, scrollY)
}

