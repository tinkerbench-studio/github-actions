/**
 * Reads the YAML a workflow file is written in, with no package: block and flow collections, plain, quoted and block scalars, comments,
 * anchors and aliases. Every scalar is a string (an empty value is ''), a mapping is an object with no prototype.
 *
 * It backs a security check, so it never guesses: anything it does not read (tags, `? ` keys, `<<` merge keys, directives, a second
 * document, tabs as indentation, a repeated key or anchor, the line breaks U+0085, U+2028 and U+2029) throws, and so does anything that is
 * not YAML.
 */

const MAX_DEPTH = 50

const isBlank = c => c === ' ' || c === '\t'
const isEnd = c => c === undefined || c === '\n'

export const parseYaml = text => {
  const source = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const anchors = new Map()
  const named = new Set()
  let pos = 0
  let depth = 0

  const lineStart = (at = pos) => source.lastIndexOf('\n', at - 1) + 1
  const column = () => (pos === 0 ? 0 : pos - lineStart())
  const fail = message => {
    const line = source.slice(0, pos).split('\n').length
    throw new Error(`line ${line}: ${message}`)
  }

  // Some readers break a line at these and some do not, so a file that holds one reads two ways.
  const other = source.search(/[\x85\u2028\u2029]/)
  if (other !== -1) {
    pos = other
    fail('a line break that is not a newline (U+0085, U+2028 or U+2029)')
  }

  const skipBlanks = () => {
    while (isBlank(source[pos])) pos++
  }
  /** At a `#` that starts a comment: one at the start of a line or after a space. */
  const atComment = () => source[pos] === '#' && (pos === 0 || /[ \t\n]/.test(source[pos - 1]))
  const skipComment = () => {
    if (atComment()) while (!isEnd(source[pos])) pos++
  }
  /** Nothing but a comment may follow a value on its line. */
  const endOfLine = () => {
    skipBlanks()
    skipComment()
    if (!isEnd(source[pos])) fail(`unexpected "${source.slice(pos, pos + 20).split('\n')[0]}"`)
  }
  /** Moves to the next character that is content, over blank lines and comments. */
  const nextContent = () => {
    for (;;) {
      skipBlanks()
      skipComment()
      if (source[pos] !== '\n') break
      pos++
    }
    if (pos >= source.length) return false
    const indent = source.slice(lineStart(), pos)
    if (/^ *\t/.test(indent)) fail('a tab is used as indentation')
    if (column() === 0 && /^(---|\.\.\.)(\s|$)/.test(source.slice(pos, pos + 4))) fail('a second document')
    return true
  }

  const atSequenceEntry = () => source[pos] === '-' && (isBlank(source[pos + 1]) || isEnd(source[pos + 1]))
  /** Whether what starts here is `key:` followed by a space or the end of the line. */
  const atMappingEntry = () => {
    const rest = source.slice(pos, source.indexOf('\n', pos) === -1 ? source.length : source.indexOf('\n', pos))
    if (rest[0] === '"') return /^"(?:[^"\\]|\\.)*"[ \t]*:(\s|$)/.test(rest)
    if (rest[0] === "'") return /^'(?:[^']|'')*'[ \t]*:(\s|$)/.test(rest)
    if (/^[[{|>&*!%@`]/.test(rest)) return false
    const colon = rest.search(/:(\s|$)/)
    return colon > 0 && !/(^|[ \t])#/.test(rest.slice(0, colon))
  }

  /** The lines of a quoted or plain scalar joined as YAML folds them: a line break is a space, and each blank line a newline. */
  const fold = lines => {
    let out = lines[0]
    let blank = 0
    for (let i = 1; i < lines.length; i++) {
      if (lines[i] === '' && i < lines.length - 1) blank++
      else {
        out += (blank > 0 ? '\n'.repeat(blank) : ' ') + lines[i]
        blank = 0
      }
    }
    return out
  }

  const ESCAPES = { 0: '\0', a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b', ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\x85', _: '\xa0', L: '\u2028', P: '\u2029', '\t': '\t' }

  const quoted = () => {
    const quote = source[pos++]
    let out = ''
    // The length of `out` a fold may not trim: blanks written as escapes stay.
    let kept = 0
    for (;;) {
      const c = source[pos]
      if (c === undefined) fail('a quoted value is not closed')
      if (c === quote) {
        if (quote === "'" && source[pos + 1] === "'") {
          out += "'"
          pos += 2
          continue
        }
        pos++
        return out
      }
      if (quote === '"' && c === '\\') {
        const next = source[pos + 1]
        if (next === '\n') {
          pos += 2
          skipBlanks()
          kept = out.length
          continue
        }
        const hex = { x: 2, u: 4, U: 8 }[next]
        if (hex) {
          const digits = source.slice(pos + 2, pos + 2 + hex)
          if (digits.length !== hex || !/^[0-9a-fA-F]+$/.test(digits)) fail('a bad escape')
          out += String.fromCodePoint(parseInt(digits, 16))
          pos += 2 + hex
        } else {
          if (!Object.hasOwn(ESCAPES, next)) fail('a bad escape')
          out += ESCAPES[next]
          pos += 2
        }
        kept = out.length
        continue
      }
      if (c === '\n') {
        out = out.slice(0, kept) + out.slice(kept).replace(/[ \t]+$/, '')
        let breaks = 0
        while (source[pos] === '\n') {
          pos++
          skipBlanks()
          breaks++
        }
        if (/^(---|\.\.\.)(\s|$)/.test(source.slice(lineStart(), lineStart() + 4))) fail('a quoted value is not closed')
        out += breaks === 1 ? ' ' : '\n'.repeat(breaks - 1)
        kept = out.length
        continue
      }
      out += c
      pos++
    }
  }

  const checkPlainStart = () => {
    const c = source[pos]
    if ('[]{},#&*!|>\'"%@`?:'.includes(c) || (c === '-' && (isBlank(source[pos + 1]) || isEnd(source[pos + 1])))) fail(`a value cannot start with "${c}"`)
  }

  /** A plain scalar in a block collection, with the lines indented past `parent` that continue it. */
  const plain = parent => {
    checkPlainStart()
    const lines = []
    let ended = false
    const takeLine = () => {
      const from = pos
      while (!isEnd(source[pos]) && !atComment()) {
        if (source[pos] === ':' && (isBlank(source[pos + 1]) || isEnd(source[pos + 1]))) fail('": " inside an unquoted value')
        pos++
      }
      ended = source[pos] === '#'
      lines.push(source.slice(from, pos).replace(/[ \t]+$/, ''))
      while (!isEnd(source[pos])) pos++
    }
    takeLine()
    while (!ended) {
      const back = pos
      let blanks = 0
      let indent = 0
      while (source[pos] === '\n') {
        pos++
        const from = pos
        skipBlanks()
        indent = pos - from
        if (source[pos] === '\n') blanks++
      }
      if (pos >= source.length || indent <= parent || source[pos] === '#') {
        pos = back
        break
      }
      for (let i = 0; i < blanks; i++) lines.push('')
      takeLine()
    }
    return fold(lines)
  }

  /** `|` and `>` values. `parent` is the indentation of the key or `-` that holds it. */
  const blockScalar = parent => {
    const style = source[pos++]
    let chomp = ''
    let explicit = 0
    const header = /^(?:([1-9])([+-])?|([+-])([1-9])?)?(?=[ \t\n]|$)/.exec(source.slice(pos, pos + 3))
    if (!header) fail('a bad block value header')
    pos += header[0].length
    chomp = header[2] ?? header[3] ?? ''
    explicit = Number(header[1] ?? header[4] ?? 0)
    endOfLine()
    let indent = explicit ? Math.max(parent, 0) + explicit : 0
    const lines = []
    while (source[pos] === '\n') {
      let at = pos + 1
      while (source[at] === ' ') at++
      const spaces = at - pos - 1
      const empty = isEnd(source[at])
      if (!empty) {
        if (!indent) {
          if (spaces <= parent) break
          indent = spaces
        }
        if (spaces < indent) break
      }
      let end = source.indexOf('\n', at)
      if (end === -1) end = source.length
      // Past the last line break there is no line.
      if (empty && at === source.length) break
      lines.push(indent && end - pos - 1 > indent ? source.slice(pos + 1 + indent, end) : '')
      pos = end
    }
    // Whether the last line of text ends in a line break: without one, there is none to keep.
    const closed = source[pos] === '\n'
    let last = lines.length
    while (last > 0 && lines[last - 1] === '') last--
    const body = lines.slice(0, last)
    let value = ''
    if (style === '|') value = body.join('\n')
    else {
      let previous
      let blank = 0
      for (const line of body) {
        if (line === '') {
          blank++
          continue
        }
        const spaced = isBlank(line[0])
        if (previous === undefined) value += '\n'.repeat(blank) + line
        else if (spaced || previous) value += '\n'.repeat(blank + 1) + line
        else value += (blank ? '\n'.repeat(blank) : ' ') + line
        previous = spaced
        blank = 0
      }
    }
    const trailing = lines.length - last
    if (chomp === '-') return value
    if (chomp === '+') return value + '\n'.repeat((body.length && (closed || trailing) ? 1 : 0) + trailing)
    return body.length && (closed || trailing) ? `${value}\n` : value
  }

  const addKey = (map, key, value) => {
    if (key === '<<') fail('a "<<" merge key')
    if (Object.hasOwn(map, key)) fail(`the key "${key}" is repeated`)
    map[key] = value
  }

  const flowSpace = () => {
    while (/[ \t\n]/.test(source[pos] ?? '') || atComment()) {
      if (atComment()) skipComment()
      else pos++
    }
  }
  const flowScalar = () => {
    if (source[pos] === '"' || source[pos] === "'") return quoted()
    checkPlainStart()
    const lines = []
    let from = pos
    const push = () => lines.push(source.slice(from, pos).trim())
    while (pos < source.length && !',[]{}'.includes(source[pos]) && !atComment()) {
      if (source[pos] === ':' && /[\s,[\]{}]/.test(source[pos + 1] ?? ' ')) break
      if (source[pos] === '\n') {
        push()
        from = pos + 1
      }
      pos++
    }
    push()
    while (lines.length > 1 && lines.at(-1) === '') lines.pop()
    return fold(lines)
  }
  const flow = () => {
    if (++depth > MAX_DEPTH) fail('nested too deeply')
    const open = source[pos++]
    const close = open === '[' ? ']' : '}'
    const out = open === '[' ? [] : Object.create(null)
    for (;;) {
      flowSpace()
      if (source[pos] === close) break
      const value = flowValue()
      flowSpace()
      if (open === '{') {
        if (typeof value !== 'string') fail('a collection used as a key')
        let entry = ''
        if (source[pos] === ':') {
          pos++
          flowSpace()
          if (source[pos] !== ',' && source[pos] !== close) entry = flowValue()
          flowSpace()
        }
        addKey(out, value, entry)
      } else {
        if (source[pos] === ':') fail('a mapping entry inside a flow list')
        out.push(value)
      }
      if (source[pos] === ',') pos++
      else if (source[pos] !== close) fail(`"${close}" expected`)
    }
    pos++
    depth--
    return out
  }
  const flowValue = () => {
    if (source[pos] === '[' || source[pos] === '{') return flow()
    if (source[pos] === '&' || source[pos] === '*') return anchored(() => {
      flowSpace()
      return flowValue()
    })
    return flowScalar()
  }

  const anchorName = () => {
    const match = /^[A-Za-z0-9_-]+(?=[\s,[\]{}]|$)/.exec(source.slice(pos + 1))
    if (!match) fail('an anchor or alias with no name, or one that is not letters, digits, "_" and "-"')
    pos += 1 + match[0].length
    return match[0]
  }
  /** `&name value` or `*name`. An alias gives the node itself, so whoever walks the tree must not walk one node twice without bound. */
  const anchored = read => {
    const alias = source[pos] === '*'
    const name = anchorName()
    if (alias) {
      if (!anchors.has(name)) fail(`the alias "${name}" names no anchor before it`)
      return anchors.get(name)
    }
    skipBlanks()
    if (source[pos] === '&' || source[pos] === '*') fail('a second anchor, or an anchored alias')
    if (named.has(name)) fail(`the anchor "${name}" is repeated`)
    named.add(name)
    const value = read()
    anchors.set(name, value)
    return value
  }

  /**
   * The value after `key:` or `-`. `parent` is that key's or dash's indentation; `compact` is true after a dash, where a mapping or a
   * list may start on the same line.
   */
  const valueAfter = (parent, compact, dash = compact) => {
    skipBlanks()
    skipComment()
    if (isEnd(source[pos])) {
      const back = pos
      if (nextContent()) {
        const indent = column()
        // A list may sit at its key's own indentation.
        if (indent > parent || (!dash && indent === parent && atSequenceEntry())) return block(parent)
      }
      pos = back
      return ''
    }
    const c = source[pos]
    if (c === '&' || c === '*') {
      return anchored(() => valueAfter(parent, false, dash))
    }
    if (c === '|' || c === '>') return blockScalar(parent)
    if (c === '[' || c === '{') {
      const value = flow()
      endOfLine()
      return value
    }
    if (compact && (atSequenceEntry() || atMappingEntry())) return block(parent)
    if (c === '"' || c === "'") {
      const value = quoted()
      endOfLine()
      return value
    }
    return plain(parent)
  }

  /** The node that starts here: a list, a mapping, or a value on a line of its own. */
  const block = parent => {
    if (++depth > MAX_DEPTH) fail('nested too deeply')
    const indent = column()
    let out
    if (atSequenceEntry()) {
      out = []
      for (;;) {
        pos++
        out.push(valueAfter(indent, true))
        const back = pos
        if (!nextContent() || column() < indent || (column() === indent && !atSequenceEntry())) {
          pos = back
          break
        }
        if (column() > indent) fail('bad indentation')
      }
    } else if (atMappingEntry()) {
      out = Object.create(null)
      for (;;) {
        let key
        if (source[pos] === '"' || source[pos] === "'") {
          key = quoted()
          skipBlanks()
        } else {
          checkPlainStart()
          const colon = source.slice(pos).search(/:(\s|$)/)
          key = source.slice(pos, pos + colon).trimEnd()
          pos += colon
        }
        pos++
        addKey(out, key, valueAfter(indent, false))
        const back = pos
        if (!nextContent() || column() < indent) {
          pos = back
          break
        }
        if (column() > indent || !atMappingEntry()) fail('bad indentation, or a line that is not "key: value"')
      }
    } else {
      out = valueAfter(parent, false)
    }
    depth--
    return out
  }

  // A leading `---` is read here: anywhere else it starts a second document.
  const marker = /^(?:[ \t]*(?:#[^\n]*)?\n)*---(?=[ \t\n]|$)/.exec(source)
  if (marker) {
    pos = marker[0].length
    endOfLine()
  }
  if (!nextContent()) return ''
  if (source[pos] === '%') fail('a directive')
  const value = block(-1)
  if (nextContent()) fail('content after the document, or bad indentation')
  return value
}
