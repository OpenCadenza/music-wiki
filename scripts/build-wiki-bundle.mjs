import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, posix, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'

const DEFAULT_REPOSITORY = 'OpenCadenza/music-wiki'
const WIKI_MARKDOWN_MAX_BYTES = 512 * 1024
const WIKI_BUNDLE_MAX_BYTES = 32 * 1024 * 1024
const WIKI_GZIP_MAX_BYTES = 8 * 1024 * 1024
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,79}$/
const COMMIT_PATTERN = /^[a-f0-9]{40}$/
const HASH_PATTERN = /^[a-f0-9]{64}$/
const REPOSITORY_PATTERN = /^[a-z0-9_-]+\/[a-z0-9_.-]+$/i
const BASE_PATH_PATTERN = /^\/(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)*$/
const ASSET_PATH_PATTERN =
  /^notation\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,159}\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,119}\.(svg|mp3|mid|midi|ly|abc|json)$/
const NOTATION_ID_PATTERN = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,159}$/
const NOTATION_LANGUAGES = new Set(['lilypond', 'abc', 'ly'])
const HTTP_URL_PATTERN = /^https?:\/\//

function parseCli(argv) {
  const options = {}
  const names = new Map([
    ['repository', 'repository'],
    ['repo', 'repository'],
    ['branch', 'branch'],
    ['slug', 'slug'],
    ['label', 'label'],
    ['commit', 'commit'],
    ['base-path', 'basePath'],
    ['basePath', 'basePath'],
    ['content-dir', 'contentDir'],
    ['contentDir', 'contentDir'],
    ['provenance-dir', 'provenanceDir'],
    ['provenanceDir', 'provenanceDir'],
    ['notation-manifest', 'notationManifest'],
    ['notationManifest', 'notationManifest'],
    ['branches-json', 'branchesJson'],
    ['branchesJson', 'branchesJson'],
    ['out-file', 'outFile'],
    ['outFile', 'outFile'],
    ['registry-out-file', 'registryOutFile'],
    ['registryOutFile', 'registryOutFile'],
    ['root', 'root'],
    ['help', 'help'],
    ['h', 'help']
  ])
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (!argument.startsWith('--') && argument !== '-h') {
      throw new Error(`Unexpected argument: ${argument}`)
    }
    if (argument === '-h' || argument === '--help') {
      options.help = true
      continue
    }
    const equals = argument.indexOf('=')
    const rawName = argument.slice(2, equals < 0 ? undefined : equals)
    const name = names.get(rawName)
    if (!name) throw new Error(`Unknown option: --${rawName}`)
    if (name === 'help') {
      options.help = true
      continue
    }
    let value
    if (equals >= 0) {
      value = argument.slice(equals + 1)
    } else {
      index += 1
      value = argv[index]
      if (value === undefined) throw new Error(`Missing value for --${rawName}`)
    }
    options[name] = value
  }
  return options
}

function usage() {
  return [
    'Usage: node scripts/build-wiki-bundle.mjs [options]',
    '',
    'Options (environment fallbacks in parentheses):',
    '  --repository <owner/repo>          (WIKI_REPOSITORY / GITHUB_REPOSITORY)',
    '  --branch <branch>                  (WIKI_BRANCH / GITHUB_REF_NAME)',
    '  --slug <slug>                      (WIKI_SLUG)',
    '  --label <label>                    (WIKI_LABEL)',
    '  --commit <40-char-sha>             (WIKI_COMMIT / GITHUB_SHA)',
    '  --base-path </music-wiki/...>      (WIKI_BASE_PATH)',
    '  --content-dir <dir>                (WIKI_CONTENT_DIR, default content)',
    '  --provenance-dir <dir>             (WIKI_PROVENANCE_DIR, default provenance)',
    '  --notation-manifest <file>         (WIKI_NOTATION_MANIFEST, default public/notation/manifest.json)',
    '  --branches-json <file>             (WIKI_BRANCHES_JSON, default branches.json)',
    '  --out-file <file>                  (WIKI_OUT_FILE, default dist/wiki-data/<slug>.json)',
    '  --registry-out-file <file>         (WIKI_REGISTRY_OUT_FILE, optional)',
    '  --root <dir>                       (WIKI_ROOT, default current directory)'
  ].join('\n')
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

function yamlError() {
  throw new SyntaxError('Invalid or unsupported Music Wiki frontmatter')
}

/** Split YAML flow collections without splitting inside nested values or quotes. */
function flowParts(value, delimiter) {
  const parts = []
  let quote = ''
  let nesting = 0
  let start = 0
  for (let i = 0; i < value.length; i++) {
    const char = value[i]
    if (quote) {
      if (char === '\\' && quote === '"') i++
      else if (char === quote && quote === "'" && value[i + 1] === "'") i++
      else if (char === quote) quote = ''
    } else if (
      (char === "'" || char === '"') &&
      (i === 0 || /[\s[\{,:]/.test(value[i - 1]))
    ) {
      quote = char
    } else if (char === '[' || char === '{') {
      nesting++
    } else if (char === ']' || char === '}') {
      nesting--
    } else if (char === delimiter && nesting === 0) {
      parts.push(value.slice(start, i).trim())
      start = i + 1
    }
  }
  if (quote || nesting) yamlError()
  parts.push(value.slice(start).trim())
  return parts
}

function mappingPair(value, flow = false) {
  const match =
    /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^:[\]{},]+?):(?:\s+|$)/.exec(value) ??
    (flow ? /^("[^"]*"|'[^']*'|[\w-]+):\s*/.exec(value) : null)
  if (!match) return null
  const key = String(yamlScalar(match[1], 0))
  if (!key || ['__proto__', 'constructor', 'prototype', '<<'].includes(key)) {
    yamlError()
  }
  return [key, value.slice(match[0].length)]
}

function yamlScalar(raw, depth) {
  if (depth > 40) yamlError()
  const value = raw.trim()
  if (!value || /^(null|~)$/i.test(value)) return null
  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === 'true'
  if (/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)) {
    const number = Number(value)
    if (Number.isFinite(number)) return number
  }
  if (value.startsWith('"')) return JSON.parse(value)
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'")
  }
  if (value.startsWith('[') && value.endsWith(']')) {
    return flowParts(value.slice(1, -1), ',')
      .filter(Boolean)
      .map((part) => yamlScalar(part, depth + 1))
  }
  if (value.startsWith('{') && value.endsWith('}')) {
    const object = {}
    for (const part of flowParts(value.slice(1, -1), ',').filter(Boolean)) {
      const pair = mappingPair(part, true)
      if (!pair || Object.hasOwn(object, pair[0])) yamlError()
      object[pair[0]] = yamlScalar(pair[1], depth + 1)
    }
    return object
  }
  if (/^[&*!'"[{]/.test(value)) yamlError()
  return value
}

function yamlComment(value) {
  if (!/(?:^|\s)#/.test(value)) return value
  let quote = ''
  for (let i = 0; i < value.length; i++) {
    const char = value[i]
    if (quote) {
      if (char === '\\' && quote === '"') i++
      else if (char === quote && quote === "'" && value[i + 1] === "'") i++
      else if (char === quote) quote = ''
    } else if (
      (char === "'" || char === '"') &&
      (i === 0 || /[\s[\{,:]/.test(value[i - 1]))
    ) {
      quote = char
    } else if (char === '#' && (i === 0 || /\s/.test(value[i - 1]))) {
      return value.slice(0, i).trimEnd()
    }
  }
  return value
}

/** Read the data-only YAML used by Music Wiki. No YAML tags, aliases or merges. */
function parseFrontmatterYaml(markdown) {
  const lines = markdown
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
  if (!/^---[ \t]*$/.test(lines[0])) {
    return { frontmatter: {}, markdown: lines.join('\n'), lineOffset: 0 }
  }
  const end = lines.findIndex(
    (line, i) => i > 0 && /^(---|\.\.\.)[ \t]*$/.test(line)
  )
  if (end < 0) {
    return { frontmatter: {}, markdown: lines.join('\n'), lineOffset: 0 }
  }
  const yaml = lines.slice(1, end)
  let cursor = 0
  const indent = (line) => /^ */.exec(line)[0].length
  const sequenceItem = /^-(?:\s+|$)/
  function skipBlank() {
    while (cursor < yaml.length && /^(?:\s*#.*|\s*)$/.test(yaml[cursor])) {
      cursor++
    }
  }
  function child(parent, depth, indentless = false) {
    skipBlank()
    const line = yaml[cursor]
    if (line === undefined) return null
    const next = indent(line)
    if (
      next > parent ||
      (indentless && next === parent && sequenceItem.test(line.trimStart()))
    ) {
      return block(next, depth + 1)
    }
    return null
  }
  function entryValue(raw, level, depth, indentless = false) {
    const value = yamlComment(raw).trim()
    if (!value) return child(level, depth, indentless)
    if (/^[|>][+-]?$/.test(value)) {
      const content = []
      let base = Infinity
      while (cursor < yaml.length) {
        const line = yaml[cursor]
        if (line.trim() && indent(line) <= level) break
        if (line.trim()) base = Math.min(base, indent(line))
        content.push(line)
        cursor++
      }
      const body = content.map((line) => line.slice(base)).join('\n')
      const folded = value[0] === '>' ? body.replace(/(?<=\S)\n(?=\S)/g, ' ') : body
      if (value.endsWith('+')) return folded + '\n'
      return (
        folded.replace(/\n+$/, '') +
        (value.endsWith('-') || !content.length ? '' : '\n')
      )
    }
    return yamlScalar(value, depth)
  }
  function block(level, depth) {
    if (depth > 40) yamlError()
    skipBlank()
    const first = yaml[cursor]
    if (!first) return {}
    if (sequenceItem.test(first.slice(level))) {
      const values = []
      while (cursor < yaml.length) {
        const line = yaml[cursor]
        const marker = sequenceItem.exec(line.slice(level))
        if (indent(line) !== level || !marker) break
        const value = line.slice(level + marker[0].length)
        if (mappingPair(value)) {
          // Treat the first "- key: value" as a mapping at its true column.
          const column = level + marker[0].length
          yaml[cursor] = ' '.repeat(column) + value
          values.push(block(column, depth + 1))
        } else {
          cursor++
          values.push(entryValue(value, level, depth))
        }
        skipBlank()
      }
      return values
    }
    const result = {}
    while (cursor < yaml.length && indent(yaml[cursor]) === level) {
      const line = yaml[cursor].slice(level)
      if (sequenceItem.test(line)) break
      const pair = mappingPair(line)
      if (!pair || Object.hasOwn(result, pair[0])) yamlError()
      cursor++
      result[pair[0]] = entryValue(pair[1], level, depth, true)
      skipBlank()
    }
    return result
  }
  skipBlank()
  const frontmatter = block(indent(yaml[cursor] ?? ''), 0)
  if (
    cursor !== yaml.length ||
    !frontmatter ||
    typeof frontmatter !== 'object' ||
    Array.isArray(frontmatter)
  ) {
    yamlError()
  }
  return {
    frontmatter,
    markdown: lines.slice(end + 1).join('\n'),
    lineOffset: end + 1
  }
}

function splitWikiMarkdown(markdown) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const fences = []
  const prose = [...lines]
  for (let index = 0; index < lines.length; index++) {
    const open = /^ {0,3}([`~]{3,})\s*(.*)$/.exec(lines[index])
    if (!open || !/^(`+|~+)$/.test(open[1])) continue
    const marker = open[1]
    const closing = new RegExp(
      '^ {0,3}' + marker[0] + '{' + marker.length + ',}\\s*$'
    )
    const line = index + 1
    const code = []
    prose[index] = ''
    for (index++; index < lines.length; index++) {
      prose[index] = ''
      if (closing.test(lines[index])) break
      if (index === lines.length - 1 && lines[index] === '') break
      const indentation = /^ */.exec(open[0])[0].length
      code.push(
        lines[index].replace(new RegExp('^ {0,' + indentation + '}'), '')
      )
    }
    fences.push({
      language: (open[2].trim().split(/[\s{]/)[0] ?? '').toLowerCase(),
      code: code.length ? code.join('\n') + '\n' : '',
      line
    })
  }
  return { prose, fences }
}

function stripWikiVueScriptSetup(markdown) {
  const { prose } = splitWikiMarkdown(markdown)
  const original = markdown.replace(/\r\n?/g, '\n').split('\n')
  // A mask with matching line and column offsets keeps fenced source untouched.
  const mask = prose
    .map((line, index) => line || ' '.repeat(original[index].length))
    .join('\n')
  const scripts = [
    ...mask.matchAll(
      /<script\b[^>]*\bsetup\b[^>]*>[\s\S]*?(?:<\/script\s*>|$)/gi
    )
  ]
  let text = original.join('\n')
  for (const match of scripts.reverse()) {
    const start = match.index
    const end = start + match[0].length
    text =
      text.slice(0, start) +
      text.slice(start, end).replace(/[^\n]/g, ' ') +
      text.slice(end)
  }
  const components = [
    ...new Set(
      [
        ...splitWikiMarkdown(text)
          .prose.join('\n')
          .matchAll(/<(TextureFacts|TextureCatalog)\b/g)
      ].map((match) => match[1])
    )
  ]
  return {
    markdown: text,
    strippedScriptSetup: scripts.length > 0,
    components
  }
}

function slugifyVitePressHeading(heading) {
  return heading
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/[\s~`!@#$%^&*()\-_+=[\]{}|\\;:"'“”‘’<>,.?/]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^(\d)/, '_$1')
    .toLowerCase()
}

function dedupeVitePressHeadings(headings) {
  const used = new Set()
  return headings.map((heading) => {
    const base = heading.id || slugifyVitePressHeading(heading.text)
    let id = base
    for (let suffix = 1; used.has(id); suffix++) id = base + '-' + suffix
    used.add(id)
    return { ...heading, id }
  })
}

function isValidGitBranch(branch) {
  if (
    typeof branch !== 'string' ||
    branch.length > 240 ||
    branch.startsWith('-') ||
    branch === '@' ||
    /[\u0000-\u0020\u007f~^:?*[\]\\\p{Surrogate}]/u.test(branch) ||
    branch.includes('@{') ||
    branch.includes('..')
  ) {
    return false
  }
  return branch
    .split('/')
    .every(
      (part) =>
        part && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock')
    )
}

function normalizeWikiBranchSlug(branch, slug) {
  if (!isValidGitBranch(branch)) return null
  const value =
    slug ?? branch.toLowerCase().replace(/[^a-z0-9-]+/g, '-')
  return SLUG_PATTERN.test(value) && (value === 'main') === (branch === 'main')
    ? value
    : null
}

function normalizeWikiPagePath(path) {
  if (
    typeof path !== 'string' ||
    path.length > 1024 ||
    !path.endsWith('.md') ||
    /[\\\u0000-\u001f\u007f-\u009f:%?#<>|"*\p{Surrogate}]/u.test(path)
  ) {
    return null
  }
  return path.split('/').some((part) => !part || part === '.' || part === '..')
    ? null
    : path
}

function encodeWikiPath(path) {
  return path.split('/').map(encodeURIComponent).join('/')
}

function buildMusicWikiVikingUri(input) {
  const slug = normalizeWikiBranchSlug(input.branch, input.slug)
  const path = normalizeWikiPagePath(input.path)
  if (!slug || !path) throw new TypeError('Invalid Music Wiki reference')
  const root = slug === 'main' ? 'music-wiki' : 'music-wiki-' + slug
  return (
    'viking://resources/public/' +
    root +
    '/' +
    path +
    (input.heading ? '#' + input.heading : '')
  )
}

function extractWikiHeadings(markdown, page) {
  const { markdown: body } = parseFrontmatterYaml(markdown)
  const lines = splitWikiMarkdown(body).prose
  const headings = []
  for (let i = 0; i < lines.length; i++) {
    const atx = /^ {0,3}(#{1,6})[ \t]+(.*)$/.exec(lines[i])
    const setext = i > 0 && /^ {0,3}(=+|-+)\s*$/.exec(lines[i])
    const previous = lines[i - 1]?.trim()
    const raw =
      atx?.[2]?.trimEnd().replace(/[ \t]+#+$/, '') ??
      (setext && previous && !/^[#>|<*-]/.test(previous) ? previous : null)
    if (!raw) continue
    const custom = /\s*\{#([^\s{}]+)\}\s*$/.exec(raw)
    const text = raw
      .replace(/\s*\{#[^\s{}]+\}\s*$/, '')
      .replace(/!?\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/`+([^`]+)`+/g, '$1')
      .replace(/(\*\*|__|\*|_)(?!\s)(.*?)\1/g, '$2')
      .trim()
    if (text) {
      headings.push({
        depth: atx ? atx[1].length : setext && setext[1][0] === '=' ? 1 : 2,
        text,
        ...(custom && { id: custom[1] })
      })
    }
  }
  return dedupeVitePressHeadings(headings).map((heading) => ({
    ...heading,
    uri: buildMusicWikiVikingUri({ ...page, heading: heading.text })
  }))
}

function resolveWikiLinks(markdown, page, pages) {
  const links = []
  for (const match of splitWikiMarkdown(markdown)
    .prose.join('\n')
    .matchAll(
      /!?\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:\s+["'][^\n]*?["'])?\s*\)/g
    )) {
    const raw = (match[1] ?? match[2])
    if (raw.length > 4096) continue
    if (/^(https?:|mailto:|\/\/)/i.test(raw)) {
      links.push({ raw, external: true })
      continue
    }
    try {
      const [linkPath, fragment] = raw.split(/#(.*)/s, 2)
      const decoded = decodeURIComponent(linkPath.split('?')[0])
      if (/^[^/]+:|\\/.test(decoded)) throw new Error('Unsupported Wiki link')
      const path = decoded
        ? decoded.startsWith('/')
          ? posix.normalize(decoded.slice(1))
          : posix.join(posix.dirname(page.path), decoded)
        : page.path
      const basename = path.replace(/\/$/, '')
      const candidates =
        basename === '.' || !basename
          ? ['index.md']
          : [
              basename.replace(/\.html$/, '.md'),
              basename + '.md',
              basename + '/index.md'
            ]
      const target = candidates.find((candidate) => pages.has(candidate))
      const anchor = fragment ? decodeURIComponent(fragment) : undefined
      const heading =
        anchor && target
          ? pages
              .get(target)
              ?.headings.find(
                (heading) => heading.id === anchor || heading.text === anchor
              )
          : undefined
      links.push({
        raw,
        ...(target ? { resolvedPath: target } : { unresolved: true }),
        ...(anchor && {
          anchor: heading?.id ?? slugifyVitePressHeading(anchor)
        })
      })
    } catch {
      links.push({ raw, unresolved: true })
    }
  }
  return links
}

function assertCondition(condition, message) {
  if (!condition) throw new Error(`Wiki bundle validation failed: ${message}`)
}

function assertUrl(value, name) {
  assertCondition(
    typeof value === 'string' &&
      value.length <= 4096 &&
      HTTP_URL_PATTERN.test(value),
    `${name} must be an absolute http(s) URL`
  )
}

function validateNotationBlock(block, index) {
  const prefix = `notation.blocks[${index}]`
  assertCondition(
    typeof block === 'object' && block !== null && !Array.isArray(block),
    `${prefix} must be an object`
  )
  assertCondition(
    new Set(Object.keys(block)).size === Object.keys(block).length &&
      Object.keys(block).every((key) =>
        ['id', 'hash', 'title', 'location', 'language', 'status', 'svg', 'audio', 'source'].includes(key)
      ),
    `${prefix} has unexpected fields`
  )
  assertCondition(
    typeof block.id === 'string' && NOTATION_ID_PATTERN.test(block.id),
    `${prefix}.id is invalid`
  )
  assertCondition(
    typeof block.hash === 'string' && HASH_PATTERN.test(block.hash),
    `${prefix}.hash is invalid`
  )
  if (block.title !== undefined) {
    assertCondition(
      typeof block.title === 'string' && block.title.length >= 1 && block.title.length <= 2048,
      `${prefix}.title is invalid`
    )
  }
  if (block.location !== undefined) {
    assertCondition(
      typeof block.location === 'string' && block.location.length <= 8192,
      `${prefix}.location is invalid`
    )
  }
  assertCondition(
    NOTATION_LANGUAGES.has(block.language),
    `${prefix}.language is invalid`
  )
  assertCondition(
    typeof block.status === 'string' && block.status.length >= 1 && block.status.length <= 100,
    `${prefix}.status is invalid`
  )
  assertCondition(
    Array.isArray(block.svg) &&
      block.svg.length <= 200 &&
      block.svg.every((path) => typeof path === 'string' && ASSET_PATH_PATTERN.test(path)),
    `${prefix}.svg is invalid`
  )
  for (const field of ['audio', 'source']) {
    if (block[field] !== undefined) {
      assertCondition(
        typeof block[field] === 'string' && ASSET_PATH_PATTERN.test(block[field]),
        `${prefix}.${field} is invalid`
      )
    }
  }
}

function validateBundle(bundle) {
  assertCondition(bundle.schemaVersion === 1, 'schemaVersion must be 1')
  assertCondition(
    typeof bundle.repository === 'string' &&
      bundle.repository.length <= 200 &&
      REPOSITORY_PATTERN.test(bundle.repository) &&
      !/\/\.{1,2}$/.test(bundle.repository),
    'repository is invalid'
  )
  assertCondition(isValidGitBranch(bundle.branch), 'branch is invalid')
  assertCondition(
    typeof bundle.slug === 'string' &&
      SLUG_PATTERN.test(bundle.slug) &&
      normalizeWikiBranchSlug(bundle.branch, bundle.slug) !== null,
    'slug does not match branch'
  )
  if (bundle.label !== undefined) {
    assertCondition(
      typeof bundle.label === 'string' &&
        bundle.label.length >= 1 &&
        bundle.label.length <= 2048,
      'label is invalid'
    )
  }
  assertCondition(
    typeof bundle.commit === 'string' && COMMIT_PATTERN.test(bundle.commit),
    'commit is invalid'
  )
  assertCondition(
    typeof bundle.contentHash === 'string' && HASH_PATTERN.test(bundle.contentHash),
    'contentHash is invalid'
  )
  assertCondition(
    typeof bundle.generatedAt === 'string' &&
      !Number.isNaN(Date.parse(bundle.generatedAt)) &&
      new Date(bundle.generatedAt).toISOString() === bundle.generatedAt,
    'generatedAt is invalid'
  )
  assertCondition(
    typeof bundle.basePath === 'string' &&
      bundle.basePath.length <= 512 &&
      BASE_PATH_PATTERN.test(bundle.basePath),
    'basePath is invalid'
  )
  if (bundle.title !== undefined) {
    assertCondition(
      typeof bundle.title === 'string' &&
        bundle.title.length >= 1 &&
        bundle.title.length <= 2048,
      'title is invalid'
    )
  }
  assertCondition(
    typeof bundle.defaultBranch === 'string' &&
      SLUG_PATTERN.test(bundle.defaultBranch),
    'defaultBranch is invalid'
  )
  assertCondition(
    Array.isArray(bundle.pages) && bundle.pages.length >= 1 && bundle.pages.length <= 2000,
    'pages must contain between 1 and 2000 entries'
  )
  assertCondition(
    Array.isArray(bundle.forms) && bundle.forms.length <= 2000,
    'forms is invalid'
  )
  assertCondition(
    typeof bundle.notation === 'object' &&
      bundle.notation !== null &&
      !Array.isArray(bundle.notation) &&
      Array.isArray(bundle.notation.blocks) &&
      bundle.notation.blocks.length <= 10000,
    'notation is invalid'
  )
  if (bundle.notation.manifestVersion !== undefined) {
    assertCondition(
      typeof bundle.notation.manifestVersion === 'string' &&
        bundle.notation.manifestVersion.length <= 128,
      'notation.manifestVersion is invalid'
    )
  }
  const blockIds = new Map()
  for (const [index, block] of bundle.notation.blocks.entries()) {
    validateNotationBlock(block, index)
    assertCondition(!blockIds.has(block.id), `duplicate notation block ID ${block.id}`)
    blockIds.set(block.id, block.hash)
  }
  const blockHashes = new Set(blockIds.values())
  const pagePaths = new Set()
  for (const [index, page] of bundle.pages.entries()) {
    const prefix = `pages[${index}]`
    assertCondition(
      typeof page.path === 'string' && normalizeWikiPagePath(page.path) !== null,
      `${prefix}.path is invalid`
    )
    assertCondition(!pagePaths.has(page.path), `duplicate page path ${page.path}`)
    pagePaths.add(page.path)
    assertCondition(
      typeof page.title === 'string' &&
        page.title.length >= 1 &&
        page.title.length <= 2048,
      `${prefix}.title is invalid`
    )
    if (page.description !== undefined) {
      assertCondition(
        typeof page.description === 'string' && page.description.length <= 8192,
        `${prefix}.description is invalid`
      )
    }
    assertCondition(
      typeof page.frontmatter === 'object' &&
        page.frontmatter !== null &&
        !Array.isArray(page.frontmatter),
      `${prefix}.frontmatter is invalid`
    )
    assertCondition(
      typeof page.markdown === 'string' &&
        page.markdown.length <= WIKI_MARKDOWN_MAX_BYTES &&
        Buffer.byteLength(page.markdown, 'utf8') <= WIKI_MARKDOWN_MAX_BYTES,
      `${prefix}.markdown is invalid or too large`
    )
    if (page.strippedScriptSetup !== undefined) {
      assertCondition(
        typeof page.strippedScriptSetup === 'boolean',
        `${prefix}.strippedScriptSetup is invalid`
      )
    }
    if (page.components !== undefined) {
      assertCondition(
        Array.isArray(page.components) &&
          page.components.length <= 500 &&
          page.components.every(
            (component) => typeof component === 'string' && component.length <= 128
          ),
        `${prefix}.components is invalid`
      )
    }
    assertCondition(
      Array.isArray(page.headings) && page.headings.length <= 500,
      `${prefix}.headings is invalid`
    )
    const headingIds = new Set()
    for (const heading of page.headings) {
      assertCondition(
        Number.isInteger(heading.depth) &&
          heading.depth >= 1 &&
          heading.depth <= 6 &&
          typeof heading.text === 'string' &&
          heading.text.length >= 1 &&
          heading.text.length <= 2048 &&
          typeof heading.id === 'string' &&
          heading.id.length <= 2048 &&
          typeof heading.uri === 'string' &&
          heading.uri.length <= 4096 &&
          heading.uri.startsWith('viking://resources/public/music-wiki'),
        `${prefix}.headings entry is invalid`
      )
      assertCondition(
        !headingIds.has(heading.id),
        `${prefix}.headings has duplicate id ${heading.id}`
      )
      headingIds.add(heading.id)
      assertCondition(
        heading.uri ===
          buildMusicWikiVikingUri({
            branch: bundle.branch,
            slug: bundle.slug,
            path: page.path,
            heading: heading.text
          }),
        `${prefix}.heading ${heading.id} has invalid uri`
      )
    }
    assertCondition(
      Array.isArray(page.links) && page.links.length <= 10000,
      `${prefix}.links is invalid`
    )
    for (const link of page.links) {
      assertCondition(
        typeof link.raw === 'string' &&
          link.raw.length <= 4096 &&
          (link.resolvedPath === undefined ||
            normalizeWikiPagePath(link.resolvedPath) !== null) &&
          (link.anchor === undefined ||
            (typeof link.anchor === 'string' && link.anchor.length <= 2048)) &&
          (link.external === undefined || typeof link.external === 'boolean') &&
          (link.unresolved === undefined || typeof link.unresolved === 'boolean'),
        `${prefix}.links entry is invalid`
      )
    }
    assertCondition(
      Array.isArray(page.notationBlocks) && page.notationBlocks.length <= 10000,
      `${prefix}.notationBlocks is invalid`
    )
    for (const reference of page.notationBlocks) {
      assertCondition(
        typeof reference.hash === 'string' &&
          HASH_PATTERN.test(reference.hash) &&
          (reference.blockId === undefined ||
            (typeof reference.blockId === 'string' &&
              NOTATION_ID_PATTERN.test(reference.blockId))) &&
          (reference.fenceLine === undefined ||
            (Number.isInteger(reference.fenceLine) && reference.fenceLine > 0)),
        `${prefix}.notationBlocks entry is invalid`
      )
      assertCondition(
        reference.blockId
          ? blockIds.get(reference.blockId) === reference.hash
          : blockHashes.has(reference.hash),
        `${prefix}.notationBlocks references an unknown block`
      )
    }
    if (page.provenanceUrl !== undefined) assertUrl(page.provenanceUrl, `${prefix}.provenanceUrl`)
    if (page.sourceUrl !== undefined) assertUrl(page.sourceUrl, `${prefix}.sourceUrl`)
  }
  const serialized = JSON.stringify(bundle)
  assertCondition(
    Buffer.byteLength(serialized, 'utf8') <= WIKI_BUNDLE_MAX_BYTES,
    'bundle exceeds 32 MiB'
  )
  assertCondition(
    gzipSync(Buffer.from(serialized, 'utf8')).length <= WIKI_GZIP_MAX_BYTES,
    'bundle gzip exceeds 8 MiB'
  )
}

function validateRegistry(registry) {
  assertCondition(
    typeof registry === 'object' && registry !== null && !Array.isArray(registry),
    'registry must be an object'
  )
  assertCondition(
    typeof registry.defaultBranch === 'string' &&
      SLUG_PATTERN.test(registry.defaultBranch),
    'registry.defaultBranch is invalid'
  )
  assertCondition(
    Array.isArray(registry.branches) &&
      registry.branches.length >= 1 &&
      registry.branches.length <= 64,
    'registry.branches must contain between 1 and 64 entries'
  )
  const slugs = new Set()
  const branches = new Set()
  for (const entry of registry.branches) {
    assertCondition(
      typeof entry === 'object' && entry !== null && !Array.isArray(entry),
      'registry branch entry is invalid'
    )
    assertCondition(
      typeof entry.branch === 'string' &&
        isValidGitBranch(entry.branch) &&
        typeof entry.slug === 'string' &&
        normalizeWikiBranchSlug(entry.branch, entry.slug) !== null &&
        typeof entry.label === 'string' &&
        entry.label.length >= 1 &&
        entry.label.length <= 2048,
      'registry branch entry has invalid branch, slug or label'
    )
    if (entry.knowledgeProfile !== undefined) {
      assertCondition(
        entry.knowledgeProfile === null ||
          (typeof entry.knowledgeProfile === 'string' &&
            /^[\w.-]{1,128}$/.test(entry.knowledgeProfile)),
        'registry branch entry has invalid knowledgeProfile'
      )
    }
    assertCondition(!slugs.has(entry.slug), `duplicate registry slug ${entry.slug}`)
    assertCondition(!branches.has(entry.branch), `duplicate registry branch ${entry.branch}`)
    slugs.add(entry.slug)
    branches.add(entry.branch)
  }
  assertCondition(
    slugs.has(registry.defaultBranch),
    'registry.defaultBranch must reference a registered branch'
  )
}

function readBranches(branchesPath, required) {
  if (!existsSync(branchesPath)) {
    if (required) throw new Error(`branches.json not found: ${branchesPath}`)
    return null
  }
  const raw = JSON.parse(readFileSync(branchesPath, 'utf8'))
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('branches.json must be a non-empty array')
  }
  if (!raw.some((entry) => entry && entry.slug === '')) {
    throw new Error('branches.json needs one entry without a slug for the main site')
  }
  const slugs = new Set()
  const branches = new Set()
  const entries = raw.map((entry) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error('branches.json entries must be objects')
    }
    if (typeof entry.label !== 'string' || entry.label.trim() === '') {
      throw new Error(`branches.json: every entry needs a label (${JSON.stringify(entry)})`)
    }
    if (typeof entry.branch !== 'string' || entry.branch.trim() === '') {
      throw new Error(`branches.json: ${entry.label} needs a branch name`)
    }
    if (typeof entry.slug !== 'string') {
      throw new Error(`branches.json: ${entry.label} needs a slug (empty for the main site)`)
    }
    const slug = normalizeWikiBranchSlug(entry.branch, entry.slug || undefined)
    if (!slug) {
      throw new Error(
        `branches.json: branch "${entry.branch}" with slug "${entry.slug}" is invalid`
      )
    }
    if (slugs.has(slug)) throw new Error(`branches.json: duplicate slug "${slug}"`)
    if (branches.has(entry.branch)) {
      throw new Error(`branches.json: duplicate branch "${entry.branch}"`)
    }
    if (
      Object.hasOwn(entry, 'knowledgeProfile') &&
      entry.knowledgeProfile !== null &&
      (typeof entry.knowledgeProfile !== 'string' ||
        !/^[\w.-]{1,128}$/.test(entry.knowledgeProfile))
    ) {
      throw new Error(`branches.json: ${entry.label} has an invalid knowledgeProfile`)
    }
    slugs.add(slug)
    branches.add(entry.branch)
    return { entry, slug }
  })
  return entries
}

function walkMarkdown(contentRoot) {
  const files = []
  function walk(directory) {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name, 'en')
    )
    for (const entry of entries) {
      const path = resolve(directory, entry.name)
      if (entry.isDirectory()) {
        if (directory === contentRoot && entry.name === 'public') continue
        walk(path)
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        files.push(path)
      }
    }
  }
  walk(contentRoot)
  return files
}

function buildNotation(manifestPath) {
  if (!existsSync(manifestPath)) {
    throw new Error(`Notation manifest is missing: ${manifestPath}`)
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (
    typeof manifest !== 'object' ||
    manifest === null ||
    !Array.isArray(manifest.blocks)
  ) {
    throw new Error('Notation manifest must contain a blocks array')
  }
  const version = manifest.manifestVersion ?? manifest.schemaVersion
  const relative = (path) =>
    typeof path === 'string' && path.startsWith('/') ? path.slice(1) : path
  const seenHashes = new Set()
  const blocks = manifest.blocks.map((raw, index) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new Error(`Notation manifest block ${index} must be an object`)
    }
    const block = {
      id: raw.id,
      hash: raw.hash,
      ...(raw.title && { title: raw.title }),
      ...(raw.location && { location: raw.location }),
      language: raw.language,
      status: raw.status,
      svg: Array.isArray(raw.svg) ? raw.svg.map(relative) : raw.svg,
      ...(raw.audio && { audio: relative(raw.audio) }),
      ...(raw.source && { source: relative(raw.source) })
    }
    validateNotationBlock(block, index)
    if (seenHashes.has(block.hash)) {
      throw new Error(`Notation manifest has duplicate block hash ${block.hash}`)
    }
    seenHashes.add(block.hash)
    return block
  })
  return {
    ...(version === undefined || version === null
      ? {}
      : { manifestVersion: String(version) }),
    blocks
  }
}

function main() {
  const cli = parseCli(process.argv.slice(2))
  if (cli.help) {
    console.log(usage())
    return
  }
  const root = resolve(cli.root ?? process.env.WIKI_ROOT ?? process.cwd())
  const repository =
    cli.repository ??
    process.env.WIKI_REPOSITORY ??
    process.env.GITHUB_REPOSITORY ??
    process.env.REPOSITORY ??
    DEFAULT_REPOSITORY
  if (
    typeof repository !== 'string' ||
    repository.length > 200 ||
    !REPOSITORY_PATTERN.test(repository) ||
    /\/\.{1,2}$/.test(repository)
  ) {
    throw new Error(`Invalid repository: ${repository}`)
  }
  const branch =
    cli.branch ??
    process.env.WIKI_BRANCH ??
    process.env.GITHUB_REF_NAME ??
    process.env.BRANCH
  if (!branch) throw new Error('branch is required (--branch or WIKI_BRANCH)')
  if (!isValidGitBranch(branch)) throw new Error(`Invalid branch: ${branch}`)

  const branchesPath = resolve(
    root,
    cli.branchesJson ??
      process.env.WIKI_BRANCHES_JSON ??
      process.env.BRANCHES_JSON ??
      'branches.json'
  )
  const branches = readBranches(branchesPath, false)
  const branchEntry = branches?.find(({ entry }) => entry.branch === branch)?.entry
  const requestedSlug = cli.slug ?? process.env.WIKI_SLUG ?? process.env.SLUG
  const slug = normalizeWikiBranchSlug(
    branch,
    requestedSlug || (branchEntry ? branchEntry.slug || undefined : undefined)
  )
  if (!slug) throw new Error(`Invalid branch/slug combination: ${branch} / ${requestedSlug ?? ''}`)
  const label =
    cli.label ??
    process.env.WIKI_LABEL ??
    process.env.LABEL ??
    branchEntry?.label ??
    branch
  if (typeof label !== 'string' || label.length < 1 || label.length > 2048) {
    throw new Error('label must be between 1 and 2048 characters')
  }
  const basePath =
    cli.basePath ??
    process.env.WIKI_BASE_PATH ??
    process.env.BASE_PATH ??
    (slug === 'main' ? '/music-wiki/' : `/music-wiki/dev/${slug}/`)
  if (basePath.length > 512 || !BASE_PATH_PATTERN.test(basePath)) {
    throw new Error(`Invalid basePath: ${basePath}`)
  }
  let commit =
    cli.commit ??
    process.env.WIKI_COMMIT ??
    process.env.GITHUB_SHA ??
    process.env.COMMIT
  if (!commit) {
    try {
      commit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
        encoding: 'utf8'
      }).trim()
    } catch {
      throw new Error('commit is required (--commit or WIKI_COMMIT)')
    }
  }
  if (!COMMIT_PATTERN.test(commit)) {
    throw new Error('commit must be a 40-character lowercase hexadecimal SHA')
  }

  const contentRoot = resolve(
    root,
    cli.contentDir ??
      process.env.WIKI_CONTENT_DIR ??
      process.env.CONTENT_DIR ??
      'content'
  )
  const provenanceRoot = resolve(
    root,
    cli.provenanceDir ??
      process.env.WIKI_PROVENANCE_DIR ??
      process.env.PROVENANCE_DIR ??
      'provenance'
  )
  const manifestPath = resolve(
    root,
    cli.notationManifest ??
      process.env.WIKI_NOTATION_MANIFEST ??
      process.env.NOTATION_MANIFEST ??
      'public/notation/manifest.json'
  )
  if (!existsSync(contentRoot) || !statSync(contentRoot).isDirectory()) {
    throw new Error(`Content directory not found: ${contentRoot}`)
  }
  const defaultBranch =
    branches?.find(({ entry }) => !entry.slug)?.slug ?? 'main'
  const notation = buildNotation(manifestPath)
  const byHash = new Map(notation.blocks.map((block) => [block.hash, block]))
  const github = `https://github.com/${repository}/blob/${commit}/`

  const pagePaths = walkMarkdown(contentRoot).map((file) => {
    const relativePath = file.slice(contentRoot.length + 1).split('\\').join('/')
    const path = normalizeWikiPagePath(relativePath)
    if (!path) throw new Error(`Invalid content page path: ${relativePath}`)
    return { file, path }
  })
  pagePaths.sort((a, b) => a.path.localeCompare(b.path, 'en'))
  if (pagePaths.length === 0) throw new Error('No Markdown pages found in content directory')
  if (pagePaths.length > 2000) throw new Error('Wiki bundle supports at most 2000 pages')

  const pages = new Map()
  const forms = []
  const seenPaths = new Set()
  for (const { file, path } of pagePaths) {
    if (seenPaths.has(path)) throw new Error(`Duplicate content page path: ${path}`)
    seenPaths.add(path)
    const raw = readFileSync(file, 'utf8')
    let parsed
    try {
      parsed = parseFrontmatterYaml(raw)
    } catch (error) {
      throw new Error(`${path}: ${error.message}`)
    }
    const { frontmatter, markdown: body, lineOffset } = parsed
    const { markdown, strippedScriptSetup, components } = stripWikiVueScriptSetup(body)
    const headings = extractWikiHeadings(markdown, { branch, slug, path })
    const title =
      typeof frontmatter.title === 'string' && frontmatter.title.trim()
        ? frontmatter.title
        : headings.find((heading) => heading.depth === 1)?.text ??
          posix.basename(path, '.md')
    const notationBlocks = splitWikiMarkdown(markdown).fences.flatMap((fence) => {
      if (!NOTATION_LANGUAGES.has(fence.language)) return []
      const hash = sha256(fence.code)
      const block = byHash.get(hash)
      if (!block) {
        throw new Error(
          `${path}:${lineOffset + fence.line}: notation block ${hash} is missing from the manifest`
        )
      }
      return [{ hash, blockId: block.id, fenceLine: lineOffset + fence.line }]
    })
    const provenanceFile = resolve(provenanceRoot, ...path.split('/'))
    const hasProvenance =
      provenanceFile.startsWith(provenanceRoot + (process.platform === 'win32' ? '\\' : '/')) &&
      existsSync(provenanceFile) &&
      statSync(provenanceFile).isFile()
    const page = {
      path,
      title,
      frontmatter,
      markdown,
      strippedScriptSetup,
      components,
      headings,
      notationBlocks,
      links: [],
      ...(typeof frontmatter.description === 'string' && {
        description: frontmatter.description
      }),
      sourceUrl: github + 'content/' + encodeWikiPath(path),
      ...(hasProvenance && {
        provenanceUrl: github + 'provenance/' + encodeWikiPath(path)
      })
    }
    pages.set(path, page)
    if (frontmatter.kind === 'form') forms.push({ ...frontmatter, path, title })
  }
  for (const page of pages.values()) {
    page.links = resolveWikiLinks(page.markdown, page, pages)
  }
  const used = new Set(
    [...pages.values()].flatMap((page) =>
      page.notationBlocks.map(({ blockId }) => blockId)
    )
  )
  const bundleCore = {
    schemaVersion: 1,
    repository,
    branch,
    slug,
    label,
    commit,
    basePath,
    defaultBranch,
    title: pages.get('index.md')?.title ?? 'Music Wiki',
    pages: [...pages.values()],
    forms,
    notation: {
      ...notation,
      blocks: notation.blocks.filter(({ id }) => used.has(id))
    }
  }
  const contentHash = sha256(JSON.stringify(bundleCore))
  const generatedAt = new Date().toISOString()
  const bundle = { ...bundleCore, contentHash, generatedAt }
  validateBundle(bundle)
  const serialized = JSON.stringify(bundle) + '\n'
  const outFile = resolve(
    root,
    cli.outFile ??
      process.env.WIKI_OUT_FILE ??
      process.env.OUT_FILE ??
      `dist/wiki-data/${slug}.json`
  )
  mkdirSync(dirname(outFile), { recursive: true })
  writeFileSync(outFile, serialized, 'utf8')
  const gzipBytes = gzipSync(Buffer.from(serialized, 'utf8')).length

  let registryOutFile
  const requestedRegistryOutFile =
    cli.registryOutFile ??
    process.env.WIKI_REGISTRY_OUT_FILE ??
    process.env.REGISTRY_OUT_FILE
  if (requestedRegistryOutFile) {
    if (!branches) throw new Error('branches.json is required to build registry.json')
    const registry = {
      defaultBranch,
      branches: branches.map(({ entry, slug: entrySlug }) => ({
        branch: entry.branch,
        slug: entrySlug,
        label: entry.label,
        ...(Object.hasOwn(entry, 'knowledgeProfile') && {
          knowledgeProfile: entry.knowledgeProfile
        })
      }))
    }
    validateRegistry(registry)
    registryOutFile = resolve(root, requestedRegistryOutFile)
    mkdirSync(dirname(registryOutFile), { recursive: true })
    writeFileSync(registryOutFile, JSON.stringify(registry, null, 2) + '\n', 'utf8')
  }

  const summary = [
    `wiki bundle built: ${repository}@${branch} (${slug})`,
    `pages=${pages.size}`,
    `forms=${forms.length}`,
    `notationBlocks=${bundle.notation.blocks.length}`,
    `gzipBytes=${gzipBytes}`,
    `contentHash=${contentHash}`,
    `out=${outFile}`
  ].join(' ')
  console.log(summary)
  if (registryOutFile) console.log(`wiki registry built: ${registryOutFile}`)
  // Fail loudly if the generated output cannot round-trip through JSON.
  JSON.parse(readFileSync(outFile, 'utf8'))
}

try {
  main()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
