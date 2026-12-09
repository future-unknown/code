// A site that signs people in with Known, shows a wiki it reads, and stays
// current as the wiki changes. Everything it knows about itself (its client
// id, Known's address, the wikis attached to it) comes from the settings
// publishing adds to the page, so none of that is written here.
//
// How to read and write the wiki's data is at the bottom of this file.
import { createClient } from '@future-unknown/methodry'
import {
  createWatchStore, createWikiStore, followChanges, methodryAuth, sessionOfPage, siteOfPage
} from '@future-unknown/known-vision'

const el = (id) => document.getElementById(id)
const say = (text, kind = 'note') => {
  el('status').textContent = text
  el('status').dataset.kind = kind
}

const site = siteOfPage()
if (!site) {
  // Opened as a file, or from somewhere Known did not publish it.
  say('This page signs in with Known at its published address. Publish the site, then open it there.')
} else {
  start().catch((error) => say(error.message, 'error'))
}

async function start () {
  document.title = site.name
  el('title').textContent = site.name

  // The session: start() resumes a sign-in, or finishes one Known has just
  // sent back. Its status is 'signed-in', 'signed-out' or 'unreachable'.
  const session = await sessionOfPage()
  await session.getState().start()

  const sign = el('sign')
  sign.hidden = false
  sign.addEventListener('click', () => {
    const state = session.getState()
    if (state.status === 'signed-in') state.signOut()
    else state.signIn()
  })

  let stop = null
  const show = async () => {
    const { status } = session.getState()
    sign.textContent = status === 'signed-in' ? 'Sign out' : 'Sign in'
    stop?.()
    stop = null
    el('main').hidden = status !== 'signed-in'
    el('who').textContent = ''
    if (status === 'signed-in') stop = await open(session)
    else say(status === 'unreachable' ? 'Known cannot be reached right now. Try again shortly.' : 'Sign in to read this site.')
  }
  let shown = session.getState().status
  session.subscribe((state) => {
    if (state.status === shown) return
    shown = state.status
    show().catch((error) => say(error.message, 'error'))
  })
  await show()
}

// Signed in: who it is, then one wiki at a time, kept live. Answers the way
// to stop, for when the person signs out.
async function open (session) {
  // Calls go to Known as the person signed in: rpc.wiki.read(...) is the
  // method wiki.read. Each answers { response, refused }.
  const rpc = createClient(site.host, null, methodryAuth(session))

  // Who is signed in, and what they may do in each wiki the site reads:
  // { user, org, site, wikis: [{ name, title, level, capabilities }] }.
  const me = await rpc.site.whoami({})
  if (me.refused) {
    say(me.refused.message, 'error')
    return () => {}
  }
  el('who').textContent = me.response.user.name ?? me.response.user.id
  say('')

  // One watch for every wiki the site reads: it hears each change as it is
  // made, and the store reloads what it shows. No polling loop is needed.
  const watch = createWatchStore({ session, baseUrl: site.host })
  watch.getState().start()

  let closeWiki = null
  const choose = (name) => {
    closeWiki?.()
    closeWiki = openWiki(rpc, watch, name)
  }
  const wikis = el('wikis')
  wikis.replaceChildren(...me.response.wikis.map((wiki) => new Option(wiki.title ?? wiki.name, wiki.name)))
  wikis.hidden = me.response.wikis.length < 2
  wikis.onchange = () => choose(wikis.value)
  if (me.response.wikis.length) choose(me.response.wikis[0].name)
  else say('No wiki is attached to this site yet.')

  return () => {
    closeWiki?.()
    watch.getState().stop()
  }
}

// One wiki: its pages listed, one page shown with its records.
function openWiki (rpc, watch, name) {
  // The store holds what the page shows of one wiki: `tree`, `page` and
  // `records`, each with a status and an error. Paths are within the wiki:
  // '' is its root page, 'crm.contacts' a page under crm.
  const store = createWikiStore({ rpc, wiki: name })
  const unfollow = followChanges(watch, store)
  const unsubscribe = store.subscribe(render)

  const openPage = (path) => {
    store.getState().loadPage(path)
    // A page that holds records (a table or a log) lists them too.
    if (find(store.getState().tree, path)?.records) store.getState().loadRecords(path)
  }

  function render (state) {
    const pages = flatten(state.tree)
    el('pages').replaceChildren(...pages.map(({ node, depth }) => {
      const item = document.createElement('li')
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = node.title || node.slug
      button.style.paddingLeft = `${0.5 + depth}rem`
      if (node.path === state.pagePath) button.setAttribute('aria-current', 'page')
      button.addEventListener('click', () => openPage(node.path))
      item.append(button)
      return item
    }))

    el('page-title').textContent = state.page?.title ?? ''
    // A page's content is Markdown. It is shown as written here: pin a
    // Markdown library to render it.
    el('page-content').textContent = state.pageError ?? state.page?.content ?? ''

    const table = el('records')
    const holds = Boolean(find(state.tree, state.pagePath)?.records)
    table.hidden = !holds
    if (holds) table.replaceChildren(...rows(state.records))
  }

  store.getState().loadTree().then(() => openPage(''))

  return () => {
    unfollow()
    unsubscribe()
  }
}

// A record is its fields plus Known's stamps: _id (its key on a table),
// _v (its version), _ts (when it was written) and _actor (who wrote it).
function rows (records) {
  const fields = [...new Set(records.flatMap((record) => Object.keys(record).filter((field) => !field.startsWith('_'))))]
  const head = document.createElement('tr')
  head.append(...fields.map((field) => Object.assign(document.createElement('th'), { textContent: field })))
  return [head, ...records.map((record) => {
    const row = document.createElement('tr')
    row.append(...fields.map((field) => {
      const value = record[field]
      const text = value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value)
      return Object.assign(document.createElement('td'), { textContent: text })
    }))
    return row
  })]
}

function flatten (node, depth = 0) {
  if (!node) return []
  return [{ node, depth }, ...(node.children ?? []).flatMap((child) => flatten(child, depth + 1))]
}

function find (node, path) {
  if (!node || path === null || path === undefined) return null
  if (node.path === path) return node
  for (const child of node.children ?? []) {
    const found = find(child, path)
    if (found) return found
  }
  return null
}

// Reading and writing the wiki's data
// -----------------------------------
// Through the store (paths are within its wiki):
//
//   await store.getState().loadRecords('crm.contacts')           // then state.records
//   await store.getState().setRecord('crm.contacts', { id: 'jo', name: 'Jo' })
//   await store.getState().delRecord('crm.contacts', 'jo')
//
// Or by calling Known directly (paths name the wiki: '<wiki>:<page>'):
//
//   const { response, refused } = await rpc.wiki.records({ path: 'people:crm.contacts' })
//   response.records                                             // the rows; response.cursor when more follow
//
//   const one = await rpc.wiki.get({ path: 'people:crm.contacts', key: 'jo' })
//   one.response.record                                          // the row is under `record`, not at the top
//
//   // `value` is the whole row, key field included. ifAbsent adds it only if
//   // the key is free; ifVersion replaces it only if it is still at that _v.
//   await rpc.wiki.set({ path: 'people:crm.contacts', value: { id: 'jo', name: 'Jo' }, ifAbsent: true })
//   await rpc.wiki.set({ path: 'people:crm.contacts', value: { ...row, name: 'Jo S.' }, ifVersion: row._v })
//
// A refusal comes back as `refused`, with a message to show: nothing throws.
// The site writes only in a wiki attached to it for writing, and only what
// the person signed in may write: site.whoami says which (capabilities).
// What each person keeps for themselves belongs in a personal table: the
// same calls on its path answer with the signed-in person's own rows.
