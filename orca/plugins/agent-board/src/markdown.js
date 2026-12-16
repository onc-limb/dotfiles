// A small Markdown reader for the agents' answers: headings, paragraphs, lists, quotes, code blocks and tables,
// with bold, italic, inline code and links inside them. It builds elements and puts the words in as text, so
// markup in a message never becomes HTML. Anything it does not know stays as written.

/** @param {Document} doc @param {string} tag @param {string} [className] */
function make(doc, tag, className) {
  const node = doc.createElement(tag)
  if (className) node.className = className
  return node
}

const INLINE = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|\*\*(?=\S)([\s\S]*?\S)\*\*|__(?=\S)([\s\S]*?\S)__|(?<![\w*])\*(?=[^\s*])([^*]*?[^\s*])\*(?![\w*])|(?<![\w_])_(?=[^\s_])([^_]*?[^\s_])_(?![\w_])|\[([^\]\n]+)\]\(([^)\s]+)\)/g

/** Text with bold, italic, inline code and links, as child nodes of parent.
 * @param {Document} doc @param {HTMLElement} parent @param {string} text */
export function appendInline(doc, parent, text) {
  let last = 0
  for (const match of text.matchAll(INLINE)) {
    const index = match.index ?? 0
    if (index > last) parent.append(doc.createTextNode(text.slice(last, index)))
    const [, , code, bold, boldUnder, italic, italicUnder, label, url] = match
    if (code !== undefined) {
      const node = make(doc, 'code')
      node.textContent = code.length > 1 && code.startsWith(' ') && code.endsWith(' ') ? code.slice(1, -1) : code
      parent.append(node)
    } else if (bold !== undefined || boldUnder !== undefined) {
      const node = make(doc, 'strong')
      appendInline(doc, node, bold ?? boldUnder)
      parent.append(node)
    } else if (italic !== undefined || italicUnder !== undefined) {
      const node = make(doc, 'em')
      appendInline(doc, node, italic ?? italicUnder)
      parent.append(node)
    } else {
      // The board cannot open pages; a link shows its words, and its address on hover.
      const node = make(doc, 'span', 'md-link')
      node.title = url
      appendInline(doc, node, label)
      parent.append(node)
    }
    last = index + match[0].length
  }
  if (last < text.length) parent.append(doc.createTextNode(text.slice(last)))
}

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+-]*)/
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/
const BULLET = /^(\s*)[-*+]\s+(.*)$/
const ORDERED = /^(\s*)(\d{1,9})[.)]\s+(.*)$/
const QUOTE = /^ {0,3}>\s?(.*)$/
const RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/

/** @param {string} line */
function cells(line) {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return inner.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, '|'))
}

/** @param {string} line */
const isBlank = (line) => line.trim() === ''

/** @param {string} line */
function startsBlock(line) {
  return FENCE.test(line) || HEADING.test(line) || BULLET.test(line) || ORDERED.test(line) || QUOTE.test(line) || RULE.test(line)
}

/** The Markdown of text as elements in a container.
 * @param {Document} doc @param {string} text @returns {HTMLElement} */
export function renderMarkdown(doc, text) {
  const root = make(doc, 'div', 'md')
  appendBlocks(doc, root, text.replace(/\r\n?/g, '\n').split('\n'))
  return root
}

/** @param {Document} doc @param {HTMLElement} parent @param {string[]} lines */
function appendBlocks(doc, parent, lines) {
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (isBlank(line)) {
      index += 1
      continue
    }
    const fence = line.match(FENCE)
    if (fence) {
      const close = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}\\s*$`)
      const body = []
      index += 1
      while (index < lines.length && !close.test(lines[index])) body.push(lines[index++])
      index += 1
      const pre = make(doc, 'pre')
      const code = make(doc, 'code')
      code.textContent = body.join('\n')
      if (fence[2]) pre.dataset.language = fence[2]
      pre.append(code)
      parent.append(pre)
      continue
    }
    const heading = line.match(HEADING)
    if (heading) {
      // Inside a small tile every heading is a modest one.
      const node = make(doc, `h${Math.min(6, heading[1].length + 3)}`, 'md-heading')
      appendInline(doc, node, heading[2])
      parent.append(node)
      index += 1
      continue
    }
    if (RULE.test(line)) {
      parent.append(make(doc, 'hr'))
      index += 1
      continue
    }
    if (line.includes('|') && index + 1 < lines.length && TABLE_SEPARATOR.test(lines[index + 1]) &&
      cells(line).length === cells(lines[index + 1]).length) {
      const head = cells(line)
      const align = cells(lines[index + 1]).map((cell) =>
        cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'end' : '')
      const wrap = make(doc, 'div', 'md-table')
      const table = make(doc, 'table')
      const thead = make(doc, 'thead')
      const headRow = make(doc, 'tr')
      head.forEach((cell, column) => {
        const th = make(doc, 'th')
        if (align[column]) th.dataset.align = align[column]
        appendInline(doc, th, cell)
        headRow.append(th)
      })
      thead.append(headRow)
      const tbody = make(doc, 'tbody')
      index += 2
      while (index < lines.length && lines[index].includes('|') && !isBlank(lines[index])) {
        const row = make(doc, 'tr')
        const values = cells(lines[index])
        head.forEach((_, column) => {
          const td = make(doc, 'td')
          if (align[column]) td.dataset.align = align[column]
          appendInline(doc, td, values[column] ?? '')
          row.append(td)
        })
        tbody.append(row)
        index += 1
      }
      table.append(thead, tbody)
      wrap.append(table)
      parent.append(wrap)
      continue
    }
    if (QUOTE.test(line)) {
      const body = []
      while (index < lines.length && QUOTE.test(lines[index])) body.push(lines[index++].replace(QUOTE, '$1'))
      const quote = make(doc, 'blockquote')
      appendBlocks(doc, quote, body)
      parent.append(quote)
      continue
    }
    const listStart = line.match(BULLET) ?? line.match(ORDERED)
    if (listStart) {
      index = appendList(doc, parent, lines, index)
      continue
    }
    const paragraph = [line.trim()]
    index += 1
    while (index < lines.length && !isBlank(lines[index]) && !startsBlock(lines[index]) &&
      !(lines[index].includes('|') && index + 1 < lines.length && TABLE_SEPARATOR.test(lines[index + 1]))) {
      paragraph.push(lines[index].trim())
      index += 1
    }
    const node = make(doc, 'p')
    paragraph.forEach((part, position) => {
      if (position) node.append(make(doc, 'br'))
      appendInline(doc, node, part)
    })
    parent.append(node)
  }
}

/** A list from lines[start], with deeper-indented items as nested lists. Returns the index after it.
 * @param {Document} doc @param {HTMLElement} parent @param {string[]} lines @param {number} start */
function appendList(doc, parent, lines, start) {
  const first = lines[start].match(BULLET) ?? lines[start].match(ORDERED)
  const ordered = !lines[start].match(BULLET)
  const indent = first?.[1].length ?? 0
  const list = make(doc, ordered ? 'ol' : 'ul')
  if (ordered && first && first[2] !== '1') list.setAttribute('start', first[2])
  /** @type {HTMLElement | null} */
  let item = null
  let index = start
  while (index < lines.length) {
    const line = lines[index]
    if (isBlank(line)) {
      // A blank line ends the list unless the next line goes on with it.
      const next = lines[index + 1]
      const nextItem = next !== undefined && (next.match(BULLET) ?? next.match(ORDERED))
      if (!nextItem || (nextItem[1].length ?? 0) < indent) break
      index += 1
      continue
    }
    const match = line.match(ordered ? ORDERED : BULLET) ?? line.match(ordered ? BULLET : ORDERED)
    const depth = match ? match[1].length : line.length - line.trimStart().length
    if (match && depth > indent && item) {
      index = appendList(doc, item, lines, index)
      continue
    }
    if (match && depth < indent) break
    if (match && depth === indent) {
      if (Boolean(line.match(BULLET)) === ordered) break
      item = make(doc, 'li')
      const content = ordered ? match[3] : match[2]
      const task = content.match(/^\[([ xX])\]\s+(.*)$/)
      if (task) {
        item.className = 'md-task'
        item.dataset.done = String(task[1] !== ' ')
        item.append(doc.createTextNode(task[1] !== ' ' ? '☑ ' : '☐ '))
        appendInline(doc, item, task[2])
      } else {
        appendInline(doc, item, content)
      }
      list.append(item)
      index += 1
      continue
    }
    // A line of text under an item continues it.
    if (!item || depth <= indent && startsBlock(line)) break
    item.append(make(doc, 'br'))
    appendInline(doc, item, line.trim())
    index += 1
  }
  parent.append(list)
  return index
}
