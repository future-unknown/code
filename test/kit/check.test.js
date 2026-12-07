import should from 'should'
import { withTree, human } from './helpers.js'
import { analyze } from '../../lib/kit/index.js'

function messages (problems) {
  return problems.map((problem) => `${problem.path}:${problem.line} ${problem.message}`)
}

describe('checks', () => {
  it('reports a syntax error where it is', () => {
    const { problems } = analyze('a.js', 'const a = 1\nconst = 2\n')
    problems.should.match([{ line: 2, column: 7 }])
  })

  it('says markup in a .js file belongs in a .jsx file or an htm string', () => {
    analyze('a.js', 'export const a = <div>hi</div>\n').problems[0].message.should.startWith('markup outside a string: JSX belongs in a .jsx file')
    analyze('a.jsx', 'export const a = <div>hi</div>\n').problems.should.be.empty()
  })

  it('says a module that does not parse has its imports unchecked', () => {
    analyze('a.js', 'import x from "x"\nconst = 2\n').problems[0].message.should.endWith('(its imports are checked once it parses)')
    analyze('a.css', 'a { color: red\n').problems.forEach((problem) => problem.message.should.not.match(/imports are checked/))
  })

  it('parses JSX and TypeScript, and finds their imports', () => {
    analyze('a.jsx', 'import x from "./x.js"\nexport default () => <div>{x}</div>\n').refs.should.match([{ specifier: './x.js', line: 1 }])
    analyze('a.ts', 'import type { T } from "./t.js"\nimport { v } from "./v.js"\nexport const n: number = v\n').refs.map((ref) => ref.specifier).should.eql(['./v.js'])
    analyze('a.tsx', 'const a = <b>\n').problems.should.not.be.empty()
  })

  it('reads the names an import takes and a module exports', () => {
    const { refs, exports } = analyze('a.js', "import x, { a as b, 'd-e' as f } from './x.js'\nimport * as ns from './y.js'\nimport './z.js'\nexport { q } from './q.js'\nexport const k = 1\nexport default 2\n")
    refs.map((ref) => ref.names).should.eql([['default', 'a', 'd-e'], undefined, [], ['q']])
    exports.should.eql(['q', 'k', 'default'])
    should(analyze('b.js', "export * from './x.js'\n").exports).be.null()
    analyze('c.ts', 'import { type T, v } from "./v.js"\nexport enum E { A }\nexport type Z = number\nexport const n = v\n').should.match({ refs: [{ names: ['v'] }], exports: ['E', 'n'] })
  })

  it('says when an import takes a name its file does not export', async () => {
    const { kit, treeId } = await withTree()
    await kit.writeFile({ treeId, path: 'lib.js', content: 'export const SCALE = [1, 2, 3, 4]\n', actor: human })
    await kit.writeFile({ treeId, path: 'all.js', content: 'export * from "./lib.js"\n', actor: human })
    const { problems } = await kit.writeFile({ treeId, path: 'app.js', content: 'import { SCALE, SCALES } from "./lib.js"\nimport lib from "./lib.js"\nimport { anything } from "./all.js"\nimport * as everything from "./lib.js"\n', actor: human })
    messages(problems).should.eql([
      'app.js:1 ./lib.js has no export named SCALES',
      'app.js:2 ./lib.js has no default export'
    ])
  })

  it('says when a script uses a name nothing declares, and which file exports it', async () => {
    const { kit, treeId } = await withTree()
    await kit.writeFile({ treeId, path: 'data.js', content: 'export function loadRows () { return [] }\nexport function saveRows (rows) { return rows }\n', actor: human })
    const { problems } = await kit.writeFile({
      treeId,
      path: 'app.js',
      content: 'import { loadRows } from "./data.js"\nconst rows = loadRows()\nsaveRows(rows)\nrender(rows)\nfunction show () { return rows.length + missing }\nshow()\n',
      actor: human
    })
    messages(problems).should.eql([
      'app.js:3 saveRows is not defined: nothing here declares or imports it, and it is not the browser\'s; data.js exports it, so import it',
      'app.js:4 render is not defined: nothing here declares or imports it, and it is not the browser\'s',
      'app.js:5 missing is not defined: nothing here declares or imports it, and it is not the browser\'s'
    ])
  })

  it('takes a name as defined when the file, the browser or a typeof says so', () => {
    const fine = [
      'run()\nfunction run () { return later }\nvar later = 1\n',
      'import * as api from "./a.js"\nimport d, { n as m } from "./a.js"\napi.x(d, m)\n',
      'const A = class B { #p = 1; m () { return B } }\nconst f = function g () { return g }\nnew A(); f()\n',
      'try { x() } catch ({ message }) { console.log(message) }\nfunction x () { return arguments.length + new.target }\n',
      'document.querySelector("a"); fetch(location.href); new URL(import.meta.url); structuredClone({}); localStorage.x\ncustomElements.define("x-a", class extends HTMLElement {})\nawait Promise.resolve()\n',
      'if (typeof gtag !== "undefined") gtag("event")\n',
      'window.app = {}; globalThis["store"] = {}; Object.assign(window, { go })\nfunction go () { return app && store }\n',
      'export { q } from "./a.js"\nexport * as ns from "./a.js"\n'
    ]
    for (const text of fine) should(analyze('a.js', text).free).eql([])
    analyze('a.js', 'const o = { title }\ntotal = 1\nprocess.env.X\n').free.map((use) => use.name).should.eql(['title', 'total', 'process'])
    // JSX and TypeScript are not what a browser runs: their names are not read.
    should(analyze('a.tsx', 'declare const shop: { name: string }\nexport const C = () => <b>{shop.name}{nothing}</b>\n').free).eql([])
  })

  it('knows the names a tree\'s scripts make global, and takes a tree at its word when a script comes from elsewhere', async () => {
    const { kit, treeId } = await withTree()
    await kit.writeFile({ treeId, path: 'helpers.js', content: 'function money (n) { return "$" + n }\nconst RATE = 2\ncount = 0\n', actor: human })
    await kit.writeFile({ treeId, path: 'setup.js', content: 'window.app = { name: "shop" }\n', actor: human })
    const page = '<!doctype html>\n<script src="helpers.js"></script>\n<script type="module" src="setup.js"></script>\n<script>\nvar title = app.name\nfunction greet () { return money(RATE) + title + count + nowhere }\n</script>\n<script type="module">\ngreet()\ntitle.trim()\nlost()\n</script>\n'
    const { problems } = await kit.writeFile({ treeId, path: 'index.html', content: page, actor: human })
    messages(problems).should.eql([
      'index.html:6 nowhere is not defined: nothing here declares or imports it, and it is not the browser\'s',
      'index.html:11 lost is not defined: nothing here declares or imports it, and it is not the browser\'s'
    ])
    // A module's top-level names are its own: another script cannot use them.
    await kit.writeFile({ treeId, path: 'helpers.js', content: 'export function money (n) { return "$" + n }\n', actor: human })
    const moved = await kit.writeFile({ treeId, path: 'index.html', content: page.replace('<script src="helpers.js">', '<script type="module" src="helpers.js">'), actor: human })
    messages(moved.problems).filter((message) => /money|RATE/.test(message)).should.eql([
      'index.html:6 money is not defined: nothing here declares or imports it, and it is not the browser\'s; helpers.js exports it, so import it',
      'index.html:6 RATE is not defined: nothing here declares or imports it, and it is not the browser\'s'
    ])
    const elsewhere = await kit.writeFile({ treeId, path: 'index.html', content: page + '<script src="https://cdn.example.com/chart.js"></script>\n', actor: human })
    messages(elsewhere.problems).should.eql([])
  })

  it('returns the tree\'s problems with every write', async () => {
    const { kit, treeId } = await withTree()
    const { problems } = await kit.writeFile({ treeId, path: 'index.html', content: '<link rel="stylesheet" href="style.css">\n<script type="module" src="app.js"></script>\n', actor: human })
    messages(problems).should.eql([
      'index.html:1 style.css is not a file in this tree',
      'index.html:2 app.js is not a file in this tree'
    ])
    await kit.writeFile({ treeId, path: 'style.css', content: 'body { background: url(bg.png) }\n', actor: human })
    const after = await kit.writeFile({ treeId, path: 'app.js', content: 'import "./missing"\n', actor: human })
    messages(after.problems).should.eql([
      'app.js:1 ./missing is not a file in this tree',
      'style.css:1 bg.png is not a file in this tree'
    ])
  })

  it('says browsers add no extensions, and names a file mistaken for a package', async () => {
    const { kit, treeId } = await withTree()
    await kit.writeFile({ treeId, path: 'util.js', content: 'export const u = 1\n', actor: human })
    const { problems } = await kit.writeFile({ treeId, path: 'app.js', content: 'import { u } from "./util"\nimport x from "util.js"\n', actor: human })
    messages(problems).should.eql([
      'app.js:1 ./util is not a file; browsers add no extensions, so write ./util.js',
      'app.js:2 util.js reads as a package name; write ./util.js for the file'
    ])
  })

  it('wants packages pinned, and refuses Node modules', async () => {
    const { kit, treeId } = await withTree()
    const { problems } = await kit.writeFile({ treeId, path: 'app.js', content: 'import { h } from "preact"\nimport hooks from "preact/hooks"\nimport fs from "node:fs"\n', actor: human })
    messages(problems).should.eql([
      'app.js:1 preact is not in the import map; pin preact to add it',
      'app.js:2 preact/hooks is not in the import map; pin preact to add it',
      'app.js:3 node:fs is a Node module; a site runs in the browser'
    ])
    const pinned = await kit.pin({ treeId, package: 'preact', actor: human })
    messages(pinned.problems).should.eql(['app.js:3 node:fs is a Node module; a site runs in the browser'])
  })

  it('checks inline module scripts, and refuses an inline import map', async () => {
    const { kit, treeId } = await withTree()
    const { problems } = await kit.writeFile({
      treeId,
      path: 'index.html',
      content: '<!doctype html>\n<script type="importmap">{}</script>\n<script type="module">\nimport x from "./x.js"\n</script>\n<a href="/elsewhere">ok</a>\n',
      actor: human
    })
    messages(problems).should.eql([
      'index.html:2 this tree\'s import map is imports.json, which publishing adds to each page; pin packages into it instead of an inline map',
      'index.html:4 ./x.js is not a file in this tree'
    ])
  })

  it('leaves URLs alone and accepts a link to a folder with an index', async () => {
    const { kit, treeId } = await withTree()
    await kit.writeFile({ treeId, path: 'docs/index.html', content: '<p>docs</p>\n', actor: human })
    const { problems } = await kit.writeFile({
      treeId,
      path: 'index.html',
      content: '<script src="https://cdn.example.com/x.js"></script>\n<iframe src="docs/"></iframe>\n<img src="data:image/png;base64,AA==">\n',
      actor: human
    })
    problems.should.eql([])
  })

  it('reports problems in imports.json itself', async () => {
    const { kit, treeId } = await withTree()
    const { problems } = await kit.writeFile({ treeId, path: 'imports.json', content: '{"imports": {"a": 1}}', actor: human })
    problems.should.match([{ path: 'imports.json', message: /something other than a URL/ }])
  })

  it('checks the tree as of a change', async () => {
    const { kit, treeId } = await withTree()
    const broken = await kit.writeFile({ treeId, path: 'a.js', content: 'const = 1', actor: human })
    await kit.writeFile({ treeId, path: 'a.js', content: 'const a = 1', actor: human })
    ;(await kit.check({ treeId })).problems.should.eql([])
    const then = await kit.check({ treeId, changeId: broken.changeId })
    then.should.match({ changeId: broken.changeId, files: 1 })
    then.problems.should.have.length(1)
  })
})
