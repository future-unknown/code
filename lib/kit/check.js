/**
 * Checks: what stands in for "run it and see" when there is no build
 * and no filesystem.
 *
 * Each file is analyzed alone — parsed, and its references collected —
 * by `analyze`, which depends only on the file's extension and text,
 * so callers cache it by content. `findProblems` then resolves every
 * reference against the tree the way a browser would: relative paths
 * to files that must exist exactly (browsers add no extensions), bare
 * package names through the import map, URLs left alone. It also says
 * which names a script uses that nothing declares: not the file, not
 * the browser, and not another script of the tree that makes globals.
 */

import { transformSync } from 'esbuild'
import { init as initLexer, parse as lexModule } from 'es-module-lexer'
import { parse as parseHtml } from 'parse5'
import { parse as parseScript } from 'acorn'
import { analyze as scopesOf } from 'eslint-scope'
import globals from 'globals'
import { extname, resolveReference } from './paths.js'
import { IMPORT_MAP_PATH, lookupImport, readImportMap } from './imports.js'

const SCRIPT_LOADERS = Object.freeze({
  '.js': 'js', '.mjs': 'js', '.jsx': 'jsx', '.ts': 'ts', '.mts': 'ts', '.tsx': 'tsx'
})
const HTML_EXTENSIONS = new Set(['.html', '.htm'])

// The extensions a browser would not add for you, tried when a
// relative import names no file, to say which one was meant.
const SUGGESTED_EXTENSIONS = ['.js', '.mjs', '.jsx', '.ts', '.tsx']

// Inline scripts the page runs as JavaScript; anything else (JSON,
// templates) is data.
const SCRIPT_TYPES = new Set(['', 'module', 'text/javascript', 'application/javascript'])

// <link rel> values whose href the page loads.
const LOADED_LINKS = new Set(['stylesheet', 'modulepreload', 'preload', 'icon', 'manifest', 'apple-touch-icon'])

// Elements whose src the page loads.
const SOURCED_ELEMENTS = new Set(['img', 'source', 'video', 'audio', 'track', 'iframe', 'embed'])

// Node's built-in modules, named without the node: prefix, which an
// agent reaching for a server habit might import.
const NODE_BUILTINS = new Set([
  'fs', 'path', 'os', 'crypto', 'child_process', 'http', 'https', 'net', 'stream', 'zlib', 'worker_threads', 'fs/promises'
])

// esbuild's word for markup in a .js file, which is JSX written in the
// wrong file or an htm template that has slipped out of its string.
const JSX_IN_JS = /JSX syntax extension is not currently enabled/
const JSX_IN_JS_MESSAGE = 'markup outside a string: JSX belongs in a .jsx file, and an htm template inside its html`…` string'

const TSCONFIG = Object.freeze({ compilerOptions: { verbatimModuleSyntax: true } })

// The names a browser gives every script, and the one every function
// has. A name used but declared nowhere and not among these is not
// defined when the line runs.
const BROWSER_NAMES = new Set([...Object.keys(globals.builtin), ...Object.keys(globals.browser), 'arguments'])

// The objects a script sets a property on to make a name global.
const GLOBAL_OBJECTS = new Set(['window', 'globalThis', 'self'])

// Where a script is not a module a browser's own words are a script's;
// acorn reads either.
const SCRIPT_SOURCES = Object.freeze(['module', 'script'])

// The newest edition the scope reader names; later syntax adds no scopes.
const SCOPE_ECMA_VERSION = 2022

/** Load the module lexer; call once before analyze. */
export async function ready () {
  await initLexer
}

/**
 * A file's own problems and the references it makes.
 *
 * @param {string} path used for its extension alone
 * @param {string} text
 * @returns {{ problems: Array<{ line: number|null, column: number|null, message: string }>,
 *             refs: Array<{ specifier: string, kind: 'import'|'asset', line: number|null, column: number|null, names?: string[], classic?: true }>,
 *             exports?: string[]|null,
 *             free?: Array<{ name: string, line: number, column: number }>,
 *             globals?: string[], top?: string[], unknownGlobals?: true }}
 *   an import's `names` are the bindings it takes from the module
 *   ('default' among them), absent when it takes the whole namespace;
 *   a script's `exports` are its exported names, null when it
 *   re-exports another module's whole (`export * from`). `free` are the
 *   names JavaScript uses that it does not declare and a browser does
 *   not give, each where it is first used. `globals` are the names it
 *   makes global for every script of the page (window.name = …), and
 *   `top` the ones it would make global loaded as a plain script, which
 *   a page's `classic` reference to it says it is. A page that loads a
 *   plain script from another site has `unknownGlobals`: names nobody
 *   here can list.
 */
export function analyze (path, text) {
  const ext = extname(path)
  if (SCRIPT_LOADERS[ext]) return analyzeScript(SCRIPT_LOADERS[ext], text, { module: true })
  if (HTML_EXTENSIONS.has(ext)) return analyzeHtml(text)
  if (ext === '.css') return analyzeCss(text)
  if (ext === '.json') return analyzeJson(text)
  return { problems: [], refs: [] }
}

function analyzeScript (loader, text, { module, lineOffset = 0 }) {
  const shift = (line) => (line === null ? null : line + lineOffset)
  let compiled
  try {
    compiled = transformSync(text, { loader, jsx: 'transform', logLevel: 'silent', tsconfigRaw: TSCONFIG }).code
  } catch (error) {
    const errors = error.errors?.length ? error.errors : [{ text: error.message }]
    const problems = errors.map((e) => ({
      line: shift(e.location?.line ?? null),
      column: e.location ? e.location.column + 1 : null,
      message: loader === 'js' && JSX_IN_JS.test(e.text) ? JSX_IN_JS_MESSAGE : e.text
    }))
    // A module's imports are read from its parse, so none of them is
    // checked until it parses: say so, or a missing package seems to
    // appear only once the syntax is fixed.
    if (module) problems[0].message += ' (its imports are checked once it parses)'
    return { problems, refs: [] }
  }
  // Names are read from JavaScript as it is written, the way a browser
  // runs it; JSX and TypeScript are not what a browser is given.
  const names = loader === 'js' ? scriptNames(text, { module }) : null
  const free = names ? names.free.map((use) => ({ ...use, line: shift(use.line) })) : []
  if (!module) return { problems: [], refs: [], free, globals: names ? [...names.globals, ...names.top] : [] }
  const { refs, exports } = scriptModule(text, compiled)
  return {
    problems: [],
    refs: refs.map((ref) => ({ ...ref, line: shift(ref.line) })),
    exports,
    free,
    globals: names?.globals ?? [],
    top: names?.top ?? []
  }
}

// The names a script uses and declares nowhere (`free`), the names it
// makes global by setting them on the window (`globals`), and the ones
// it declares at its top or assigns undeclared (`top`), which are
// global too when a page loads it as a plain script. A name the script
// asks about with typeof is one it knows may be missing, and is not
// free. Null when the script cannot be read, which esbuild has already
// said or allowed.
function scriptNames (text, { module }) {
  let tree = null
  for (const sourceType of module ? SCRIPT_SOURCES : [...SCRIPT_SOURCES].reverse()) {
    try {
      tree = parseScript(text, { ecmaVersion: 'latest', sourceType, locations: true, ranges: true, allowHashBang: true })
      break
    } catch {}
  }
  if (!tree) return null
  let scope
  try {
    scope = scopesOf(tree, { ecmaVersion: SCOPE_ECMA_VERSION, sourceType: tree.sourceType }).globalScope
  } catch {
    return null
  }
  const asked = new Set()
  const made = new Set()
  const assigned = new Set()
  walk(tree, (node) => {
    if (node.type === 'UnaryExpression' && node.operator === 'typeof' && node.argument.type === 'Identifier') asked.add(node.argument.name)
    if (node.type === 'AssignmentExpression') {
      if (node.left.type === 'Identifier') assigned.add(node.left.name)
      const name = globalProperty(node.left)
      if (name) made.add(name)
    }
    // Object.assign(window, { a, b })
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed &&
      node.callee.object.name === 'Object' && node.callee.property.name === 'assign' &&
      node.arguments[0]?.type === 'Identifier' && GLOBAL_OBJECTS.has(node.arguments[0].name)) {
      for (const source of node.arguments.slice(1)) {
        if (source.type !== 'ObjectExpression') continue
        for (const property of source.properties) {
          if (property.type === 'Property' && !property.computed) made.add(property.key.name ?? String(property.key.value))
        }
      }
    }
  })
  // A module's top-level names are in the scope within the global one.
  const top = new Set([scope, ...scope.childScopes.filter((child) => child.type === 'module')].flatMap((held) => held.variables.map((variable) => variable.name)))
  const free = new Map()
  for (const { identifier } of scope.through) {
    const name = identifier.name
    if (BROWSER_NAMES.has(name) || asked.has(name) || made.has(name)) continue
    if (assigned.has(name)) top.add(name)
    const first = free.get(name)
    if (!first || identifier.range[0] < first.range[0]) free.set(name, identifier)
  }
  return {
    free: [...free.values()].map((identifier) => ({ name: identifier.name, line: identifier.loc.start.line, column: identifier.loc.start.column + 1 })),
    globals: [...made],
    top: [...top]
  }
}

// The name an assignment makes global: window.name = …, globalThis['name'] = ….
function globalProperty (target) {
  if (target.type !== 'MemberExpression' || target.object.type !== 'Identifier' || !GLOBAL_OBJECTS.has(target.object.name)) return null
  if (!target.computed) return target.property.name ?? null
  return target.property.type === 'Literal' && typeof target.property.value === 'string' ? target.property.value : null
}

// Every node of a parsed script, parents before children.
function walk (node, visit) {
  visit(node)
  for (const key in node) {
    const value = node[key]
    if (!value || typeof value !== 'object' || key === 'loc') continue
    if (Array.isArray(value)) {
      for (const child of value) if (child && typeof child.type === 'string') walk(child, visit)
    } else if (typeof value.type === 'string') {
      walk(value, visit)
    }
  }
}

// The imports a script makes, with where each is written and the
// names each takes, and the names it exports. The lexer reads
// JavaScript and erasable TypeScript; JSX it cannot, so a file it
// refuses is lexed as esbuild compiled it, and each specifier found
// again in the source to say where. Exports are always read from the
// compiled module, the one a browser runs: TypeScript's types are gone
// from it and its enums are there.
function scriptModule (text, compiled) {
  let lexed = text
  let imports
  let positioned = true
  try {
    [imports] = lexModule(text)
  } catch {
    lexed = compiled
    ;[imports] = lexModule(compiled)
    positioned = false
  }
  const [, exports] = lexModule(compiled)
  const refs = []
  for (const entry of imports) {
    if (typeof entry.specifier !== 'string' || entry.typeOnly) continue
    const names = entry.type === 'static' ? importedNames(lexed.slice(entry.importStart, entry.start)) : null
    const at = positioned ? entry.start : findQuoted(text, entry.specifier)
    refs.push({ specifier: entry.specifier, kind: 'import', ...position(text, at), ...(names ? { names } : {}) })
  }
  const whole = exports.some((entry) => entry.type === 'reexport-all')
  return { refs, exports: whole ? null : exports.filter((entry) => !entry.typeOnly && entry.name).map((entry) => entry.name) }
}

const STATEMENT_HEAD = /^(?:import|export)\s*/
const STATEMENT_TAIL = /\s*from\s*['"`]?$/

// The names a static import or re-export statement takes from its
// module, read from the text before its specifier — 'default' for a
// default import — or null when it takes the whole namespace.
function importedNames (clause) {
  let body = clause.replace(STATEMENT_HEAD, '').replace(STATEMENT_TAIL, '').trim()
  body = body.replace(/['"`]$/, '').trim()
  if (body === '' || body === '*' || /^\*\s*as\b/.test(body)) return body === '' ? [] : null
  const names = []
  const brace = body.indexOf('{')
  const head = (brace === -1 ? body : body.slice(0, brace)).replace(/,\s*$/, '').trim()
  if (head) {
    if (/\*\s*as\b/.test(head)) return null
    names.push('default')
  }
  if (brace !== -1) {
    const inner = body.slice(brace + 1, body.lastIndexOf('}'))
    for (const part of inner.split(',')) {
      const spec = part.trim()
      if (!spec || /^type\s/.test(spec)) continue
      const name = spec.split(/\s+as\s+/)[0].trim().replace(/^['"]|['"]$/g, '')
      if (name) names.push(name)
    }
  }
  return names
}

function findQuoted (text, specifier) {
  for (const quote of ['"', "'", '`']) {
    const at = text.indexOf(`${quote}${specifier}${quote}`)
    if (at !== -1) return at + 1
  }
  return -1
}

function position (text, index) {
  if (index < 0) return { line: null, column: null }
  let line = 1
  let lineStart = 0
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) {
      line++
      lineStart = i + 1
    }
  }
  return { line, column: index - lineStart + 1 }
}

function analyzeHtml (text) {
  const problems = []
  const refs = []
  const names = { free: [], globals: new Set(), unknown: false }
  const document = parseHtml(text, { sourceCodeLocationInfo: true })
  const visit = (node) => {
    if (node.tagName) inspectElement(node, problems, refs, names)
    for (const child of node.childNodes ?? []) visit(child)
    if (node.content) visit(node.content)
  }
  visit(document)
  return { problems, refs, free: names.free, globals: [...names.globals], ...(names.unknown ? { unknownGlobals: true } : {}) }
}

function inspectElement (node, problems, refs, names) {
  const attrs = Object.fromEntries(node.attrs.map((attr) => [attr.name.toLowerCase(), attr.value]))
  const at = (name) => {
    const location = node.sourceCodeLocation?.attrs?.[name] ?? node.sourceCodeLocation
    return location ? { line: location.startLine, column: location.startCol } : { line: null, column: null }
  }
  const asset = (name) => {
    if (attrs[name] !== undefined) refs.push({ specifier: attrs[name], kind: 'asset', ...at(name) })
  }
  const tag = node.tagName
  if (tag === 'script') {
    const type = (attrs.type ?? '').trim().toLowerCase()
    if (type === 'importmap') {
      problems.push({ ...at('type'), message: 'this tree\'s import map is imports.json, which publishing adds to each page; pin packages into it instead of an inline map' })
      return
    }
    if (attrs.src !== undefined) {
      // A plain script makes its top-level names global for the page:
      // one of this tree is read for them, one from elsewhere cannot be.
      asset('src')
      if (SCRIPT_TYPES.has(type) && type !== 'module') {
        if (ELSEWHERE.test(attrs.src.trim())) names.unknown = true
        else refs[refs.length - 1].classic = true
      }
      return
    }
    if (!SCRIPT_TYPES.has(type)) return
    const body = node.childNodes[0]
    if (!body?.value) return
    const lineOffset = (body.sourceCodeLocation?.startLine ?? 1) - 1
    const result = analyzeScript('js', body.value, { module: type === 'module', lineOffset })
    problems.push(...result.problems)
    refs.push(...result.refs)
    names.free.push(...(result.free ?? []))
    for (const name of result.globals ?? []) names.globals.add(name)
    return
  }
  if (tag === 'link') {
    const rels = (attrs.rel ?? '').toLowerCase().split(/\s+/)
    if (rels.some((rel) => LOADED_LINKS.has(rel))) asset('href')
    return
  }
  if (SOURCED_ELEMENTS.has(tag)) asset('src')
}

// A reference to another site: a scheme, or a host with none.
const ELSEWHERE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i

const CSS_IMPORT = /@import\s+(?:url\(\s*)?(['"]?)([^'")\s;]+)\1/g
const CSS_URL = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g

function analyzeCss (text) {
  const problems = []
  try {
    transformSync(text, { loader: 'css', logLevel: 'silent' })
  } catch (error) {
    for (const e of error.errors ?? [{ text: error.message }]) {
      problems.push({ line: e.location?.line ?? null, column: e.location ? e.location.column + 1 : null, message: e.text })
    }
  }
  const refs = []
  const seen = new Set()
  for (const pattern of [CSS_IMPORT, CSS_URL]) {
    for (const match of text.matchAll(pattern)) {
      const index = match.index + match[0].indexOf(match[2])
      if (seen.has(index)) continue
      seen.add(index)
      refs.push({ specifier: match[2], kind: 'asset', ...position(text, index) })
    }
  }
  return { problems, refs }
}

function analyzeJson (text) {
  try {
    JSON.parse(text)
    return { problems: [], refs: [] }
  } catch (error) {
    const at = /position (\d+)/.exec(error.message)
    return { problems: [{ ...(at ? position(text, Number(at[1])) : { line: null, column: null }), message: error.message }], refs: [] }
  }
}

/**
 * Every problem in a tree: each file's own, and each reference that
 * resolves to nothing.
 *
 * @param {{ files: Array<{ path: string, analysis: ReturnType<typeof analyze>|null }>, importMap: string|null }} tree
 *   `analysis` is null for a binary file; `importMap` is imports.json's text, or null without one
 * @returns {Array<{ path: string, line: number|null, column: number|null, message: string }>}
 */
export function findProblems ({ files, importMap }) {
  const paths = new Set(files.map((file) => file.path))
  const exportsOf = new Map(files.map((file) => [file.path, file.analysis?.exports]))
  const { map, problem } = readImportMap(importMap)
  const problems = []
  if (problem) problems.push({ path: IMPORT_MAP_PATH, line: null, column: null, message: problem })
  for (const { path, analysis } of files) {
    if (!analysis) continue
    for (const own of analysis.problems) problems.push({ path, ...own })
    for (const ref of analysis.refs) {
      const message = referenceProblem(path, ref, paths, map) ?? namesProblem(path, ref, exportsOf)
      if (message) problems.push({ path, line: ref.line, column: ref.column, message })
    }
  }
  problems.push(...nameProblems(files, exportsOf))
  return problems.sort(byPlace)
}

// The names scripts use that nothing defines: not their own file, not
// the browser, and not a script of the tree that makes names global (by
// setting them on the window, or by being loaded as a plain script).
// A tree whose page loads a plain script from another site gets
// globals nobody here can list, so its names are taken at their word.
function nameProblems (files, exportsOf) {
  const read = files.filter((file) => file.analysis)
  if (read.some((file) => file.analysis.unknownGlobals)) return []
  const paths = new Set(files.map((file) => file.path))
  const classic = new Set()
  for (const { path, analysis } of read) {
    for (const ref of analysis.refs) {
      if (ref.classic) classic.add(resolveReference(path, decode(ref.specifier.trim().split(/[?#]/)[0])))
    }
  }
  const shared = new Set()
  for (const { path, analysis } of read) {
    for (const name of analysis.globals ?? []) shared.add(name)
    if (classic.has(path)) for (const name of analysis.top ?? []) shared.add(name)
  }
  const problems = []
  for (const { path, analysis } of read) {
    for (const use of analysis.free ?? []) {
      if (shared.has(use.name)) continue
      const from = [...exportsOf].filter(([other, exported]) => other !== path && paths.has(other) && exported?.includes(use.name)).map(([other]) => other)
      const hint = from.length ? `; ${from.join(' and ')} export${from.length === 1 ? 's' : ''} it, so import it` : ''
      problems.push({ path, line: use.line, column: use.column, message: `${use.name} is not defined: nothing here declares or imports it, and it is not the browser's${hint}` })
    }
  }
  return problems
}

function byPlace (a, b) {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1
  return (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0)
}

function referenceProblem (from, ref, paths, map) {
  const specifier = ref.specifier.trim()
  if (specifier === '' || specifier.startsWith('#') || specifier.startsWith('//')) return null
  if (/^[a-z][a-z0-9+.-]*:/i.test(specifier)) {
    return specifier.startsWith('node:')
      ? `${specifier} is a Node module; a site runs in the browser`
      : null
  }
  const isPath = specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/')
  if (ref.kind === 'import' && !isPath) {
    if (lookupImport(map, specifier) !== null) return null
    if (NODE_BUILTINS.has(specifier)) return `${specifier} is a Node module; a site runs in the browser`
    if (paths.has(resolveReference(from, specifier))) {
      return `${specifier} reads as a package name; write ./${specifier} for the file`
    }
    return `${specifier} is not in the import map; pin ${packageOf(specifier)} to add it`
  }
  const target = resolveReference(from, decode(specifier.split(/[?#]/)[0]))
  if (target === null) return `${specifier} points outside the tree`
  if (paths.has(target)) return null
  if (ref.kind === 'asset') {
    const index = target === '' ? 'index.html' : `${target}/index.html`
    if (paths.has(index)) return null
    return `${specifier} is not a file in this tree`
  }
  for (const ext of SUGGESTED_EXTENSIONS) {
    if (paths.has(`${target}${ext}`)) return `${specifier} is not a file; browsers add no extensions, so write ${specifier}${ext}`
  }
  if (paths.has(`${target}/index.js`)) return `${specifier} is a folder; browsers add no index, so write ${specifier.replace(/\/$/, '')}/index.js`
  return `${specifier} is not a file in this tree`
}

// The names an import takes that the tree's file it resolves to does
// not export. Packages, and modules whose exports can't all be read
// (a whole re-export), are taken at their word.
function namesProblem (from, ref, exportsOf) {
  if (ref.kind !== 'import' || !ref.names?.length) return null
  const specifier = ref.specifier.trim()
  if (!(specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/'))) return null
  const exported = exportsOf.get(resolveReference(from, decode(specifier.split(/[?#]/)[0])))
  if (!exported) return null
  const missing = ref.names.filter((name) => !exported.includes(name))
  if (!missing.length) return null
  const named = missing.filter((name) => name !== 'default')
  const parts = []
  if (missing.includes('default')) parts.push('no default export')
  if (named.length) parts.push(`no export named ${named.join(', ')}`)
  return `${specifier} has ${parts.join(' and ')}`
}

function packageOf (specifier) {
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

function decode (path) {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}
