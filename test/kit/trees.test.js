import should from 'should'
import { createTestKit, human } from './helpers.js'
import { AlreadyExistsError, NotFoundError, ValidationError, STARTERS } from '../../lib/kit/index.js'

describe('trees', () => {
  it('creates an empty tree with no change', async () => {
    const { kit } = await createTestKit()
    const { tree, changeId, problems } = await kit.createTree({ name: 'hello', description: 'A page', actor: human })
    tree.should.match({ name: 'hello', description: 'A page', title: null, files: 0, changeId: null })
    should(changeId).be.null()
    problems.should.eql([])
  })

  it('starts from a starter as one change, with no problems', async () => {
    const { kit } = await createTestKit()
    const { tree, changeId, problems } = await kit.createTree({ name: 'hello', starter: 'html', actor: human })
    changeId.should.be.a.Number()
    tree.files.should.equal(Object.keys(STARTERS.html.files).length)
    problems.should.eql([])
    const [change] = await kit.getChanges({ treeId: tree.id })
    change.message.should.equal('start from the html starter')
    change.files.map((file) => file.action).should.eql(['created', 'created', 'created', 'created'])
  })

  it('starts an app with its packages pinned in the same change, and no problems', async () => {
    const { kit } = await createTestKit()
    const { tree, changeId, problems } = await kit.createTree({ name: 'portal', starter: 'app', actor: human })
    tree.files.should.equal(5)
    problems.should.deepEqual([])
    const [change] = await kit.getChanges({ treeId: tree.id })
    change.id.should.equal(changeId)
    change.message.should.equal('start from the app starter')
    const map = JSON.parse((await kit.readFile({ treeId: tree.id, path: 'imports.json' })).content)
    Object.keys(map.imports).should.deepEqual([
      '@future-unknown/known-vision', '@future-unknown/known-vision/', '@future-unknown/methodry', '@future-unknown/methodry/'
    ])
    // what the page imports is what the map pins
    const app = (await kit.readFile({ treeId: tree.id, path: 'app.js' })).content
    app.should.match(/from '@future-unknown\/known-vision'/)
    app.should.match(/from '@future-unknown\/methodry'/)
  })

  it('leaves no tree behind when a starter\'s package cannot be resolved', async () => {
    const { kit } = await createTestKit({ resolvePackage: async () => { throw new Error('registry unreachable') } })
    await kit.createTree({ name: 'portal', starter: 'app', actor: human }).should.be.rejectedWith(/registry unreachable/)
    ;(await kit.findTree({ name: 'portal' }) === null).should.equal(true)
    // a starter with no packages asks the registry nothing
    ;(await kit.createTree({ name: 'plain', starter: 'html', actor: human })).tree.files.should.equal(4)
  })

  it('refuses a taken name, a bad name, and an unknown starter', async () => {
    const { kit } = await createTestKit()
    await kit.createTree({ name: 'hello', actor: human })
    await kit.createTree({ name: 'hello', actor: human }).should.be.rejectedWith(AlreadyExistsError)
    await kit.createTree({ name: 'Hello', actor: human }).should.be.rejectedWith(ValidationError)
    await kit.createTree({ name: 'other', starter: 'next', actor: human }).should.be.rejectedWith(ValidationError, { message: /starters are html/ })
  })

  it('lists, finds and updates trees', async () => {
    const { kit } = await createTestKit()
    await kit.createTree({ name: 'zeta', actor: human })
    const { tree } = await kit.createTree({ name: 'alpha', actor: human })
    ;(await kit.listTrees()).map((each) => each.name).should.eql(['alpha', 'zeta'])
    ;(await kit.findTree({ name: 'alpha' })).id.should.equal(tree.id)
    should(await kit.findTree({ name: 'none' })).be.null()
    const updated = await kit.updateTree({ treeId: tree.id, title: 'Alpha', description: 'first' })
    updated.should.match({ title: 'Alpha', description: 'first' })
    ;(await kit.updateTree({ treeId: tree.id, description: null })).should.match({ title: 'Alpha', description: null })
    await kit.updateTree({ treeId: tree.id }).should.be.rejectedWith(ValidationError)
  })

  it('deletes a tree: it leaves every list, nothing reaches it, and its name is free again', async () => {
    const { kit, db } = await createTestKit()
    const { tree } = await kit.createTree({ name: 'alpha', starter: 'html', actor: human })
    ;(await kit.deleteTree({ treeId: tree.id })).name.should.equal('alpha')
    ;(await kit.listTrees()).should.eql([])
    should(await kit.findTree({ name: 'alpha' })).be.null()
    await kit.getTree({ treeId: tree.id }).should.be.rejectedWith(NotFoundError)
    await kit.listFiles({ treeId: tree.id }).should.be.rejectedWith(NotFoundError)
    await kit.deleteTree({ treeId: tree.id }).should.be.rejectedWith(NotFoundError)
    // Its files stay in the store.
    db.prepare('SELECT COUNT(*) AS n FROM code_files WHERE tree_id = ?').get(tree.id).n.should.be.above(0)
    const again = await kit.createTree({ name: 'alpha', actor: human })
    again.tree.id.should.not.equal(tree.id)
  })

  it('keeps its tables apart from anything else in the database', async () => {
    const { db } = await createTestKit()
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((row) => row.name)
    tables.every((name) => name.startsWith('code_')).should.be.true()
    tables.should.containEql('code_migrations')
  })
})
