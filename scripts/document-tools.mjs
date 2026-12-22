// Local parsing in JavaScriptCore. Documents are strings, never loaded in a browser or evaluated.
import {parse} from 'parse5'
const markdown = globalThis.markdownit({html:true})
const tidy = text => text.replace(/\s+/g,' ').trim().slice(0,140)

export function inspect(text, extension, wantStructure, wantLinks) {
  const entries = [], refs = [], anchors = new Set()
  let base = ''
  const lines = [0]
  for (const match of text.matchAll(/\n/g)) lines.push(match.index + 1)
  const at = n => lines[n] ?? text.length
  const link = (ref,kind,line) => {
    if (!wantLinks || !ref || !ref.trim() || ref.trim() === '#' || (kind === 'resource' && ref.trim().startsWith('#'))) return
    const raw = ref.trim()
    if (/^(?:data|blob|javascript|mailto|tel):/i.test(raw)) return
    refs.push({ref:raw,kind,line})
  }
  function css(source,line) {
    if (!wantLinks) return
    const tokens = /\/\*[\s\S]*?\*\/|(?:\burl\(\s*|@import\s+(?!url\())(?:"([^"]*)"|'([^']*)'|([^\s)"']+))|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gi
    let offset = 0
    for (const match of source.matchAll(tokens)) {
      line += (source.slice(offset,match.index).match(/\n/g) || []).length
      offset = match.index
      link(match[1] || match[2] || match[3], 'resource',line)
    }
  }
  function html(source, startLine = 1, outline = false) {
    const stack = [parse(source,{sourceCodeLocationInfo:true,scriptingEnabled:false})]
    while (stack.length) {
      const node = stack.pop()
      const tag = node.tagName?.toLowerCase()
      const children = node.content?.childNodes || node.childNodes || []
      for (let i=children.length-1;i>=0;i--) stack.push(children[i])
      const loc = node.sourceCodeLocation
      if (!tag || !loc) continue
      const attrs = Object.fromEntries(node.attrs.map(a=>[a.name,a.value]))
      const line = startLine + loc.startLine - 1
      if (outline) {
        const level = /^h[1-6]$/.test(tag) ? Number(tag[1]) : 0
        const kind = level ? 'heading' : tag === 'table' ? 'table' : 'element'
        const label = attrs['aria-label'] || attrs.title || attrs.alt ||
          source.slice(loc.startTag?.endOffset ?? loc.startOffset, Math.min(loc.endOffset, loc.startOffset+400)).replace(/<[^>]*>/g,' ')
        entries.push({kind,tag,level,id:attrs.id || '',classes:attrs.class || '',label:tidy(label),line,column:loc.startCol,
          from:loc.startOffset,to:loc.endOffset})
      }
      if (!wantLinks) continue
      if (attrs.id) anchors.add(attrs.id)
      if (tag === 'a' && attrs.name) anchors.add(attrs.name)
      if (tag === 'base' && attrs.href && !base) base = attrs.href.trim()
      if (['a','area'].includes(tag)) link(attrs.href,'link',line)
      if (['image','use'].includes(tag) || (tag === 'link' && /\b(?:stylesheet|preload|icon)\b/i.test(attrs.rel))) link(attrs.href,'resource',line)
      if (['img','video','audio','track','source','embed','script','input','iframe'].includes(tag)) link(attrs.src,'resource',line)
      if (tag === 'video') link(attrs.poster,'resource',line)
      if (tag === 'object') link(attrs.data,'resource',line)
      if (attrs.srcset && ['img','source'].includes(tag)) {
        for (const item of attrs.srcset.matchAll(/(?:^|,)\s*(\S+?)(?:\s+\d+(?:\.\d+)?[wx])?(?=\s*,\s+|\s*$)/g)) link(item[1],'resource',line)
      }
      if (tag === 'style') css(children.map(n=>n.value || '').join(''),line)
      if (attrs.style) css(attrs.style,line)
    }
  }
  if (['htm','html'].includes(extension)) html(text,1,wantStructure)
  else if (extension === 'css') css(text,1)
  else {
    const tokens = markdown.parse(text,{})
    for (let i=0; i<tokens.length; i++) {
      const token = tokens[i], line = (token.map?.[0] ?? 0) + 1
      if (wantStructure && token.map && ['heading_open','table_open','fence','code_block'].includes(token.type)) {
        const kind = token.type === 'heading_open' ? 'heading' : token.type === 'table_open' ? 'table' : 'code'
        const from = at(token.map[0])
        let to = at(token.map[1])
        while (to>from && /[\r\n]/.test(text[to-1])) --to
        const label = kind==='heading' ? tokens[i+1]?.content : kind==='table' ? text.slice(from,at(line)) : token.info
        entries.push({kind,tag:token.tag,label:tidy(label || ''),level:kind==='heading'?Number(token.tag[1]):0,
          line,column:1,from,to})
      }
      if (!wantLinks) continue
      if (token.type === 'heading_open') anchors.add((tokens[i+1]?.content || '').trim().replace(/\s+/g,'-'))
      if (token.type === 'html_block') html(token.content,line)
      let inlineLine = line
      for (const c of token.children || []) {
        if (c.type === 'softbreak' || c.type === 'hardbreak') inlineLine++
        if (c.type === 'link_open') link(c.attrGet('href'),'link',inlineLine)
        if (c.type === 'image') link(c.attrGet('src'),'resource',inlineLine)
        if (c.type === 'html_inline') html(c.content,inlineLine)
        if (c.type === 'text') {
          for (const m of c.content.matchAll(/(!?)\[\[([^\]\n|]+)(?:\|[^\]\n]*)?\]\]/g)) link(m[2],m[1]?'resource':'wiki',inlineLine)
        }
      }
    }
  }
  const headings = []
  for (const item of entries) {
    if (item.kind !== 'heading') continue
    while (headings.length && headings.at(-1).level >= item.level) headings.pop().sectionEnd = item.from
    headings.push(item)
  }
  for (const item of headings) item.sectionEnd = text.length
  return JSON.stringify({entries,refs,base,anchors:[...anchors]})
}
