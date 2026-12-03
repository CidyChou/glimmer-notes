import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createAgentToken, revokeAgentToken } from '../lib/agentTokens.mjs'
import { ValidationError, validateIdea, validateStoredState } from '../lib/schema.mjs'
import { mergeStates } from '../lib/store.mjs'
import { spaceIdForKey } from '../lib/spaces.mjs'
import { createApiServer } from '../server.mjs'
import { parseDue, run } from '../scripts/ideas-cli.mjs'

const execFileAsync = promisify(execFile)
const CLI_PATH = fileURLToPath(new URL('../scripts/ideas-cli.mjs', import.meta.url))

function legacyIdea(overrides = {}) {
  return {
    id: 'idea-legacy',
    text: 'Old idea',
    createdAt: 100,
    updatedAt: 100,
    colorSlot: 0,
    projectId: 'project-default',
    tagIds: [],
    pinned: false,
    priority: 'inbox',
    archivedAt: null,
    ...overrides
  }
}

async function withServer(fn) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'glimmer-agent-'))
  const server = await createApiServer({ dataDir: directory, sessionSecret: 'test-session-secret', sessionTtlSeconds: 60 })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const login = async (key) => {
    const response = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key })
    })
    return (await response.json()).token
  }
  const call = async (token, method, route, body, headers = {}) => {
    const response = await fetch(`${baseUrl}${route}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    return { status: response.status, body: await response.json().catch(() => null), headers: response.headers }
  }
  try {
    await fn({ directory, baseUrl, login, call })
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    await rm(directory, { recursive: true, force: true })
  }
}

test('schema: old ideas get v4 defaults, bad values are rejected, store files migrate to v4', () => {
  const migrated = validateIdea(legacyIdea())
  assert.equal(migrated.kind, 'idea')
  assert.equal(migrated.status, 'todo')
  assert.equal(migrated.dueAt, null)
  assert.equal(migrated.completedAt, null)
  assert.equal(migrated.createdBy, 'user')
  assert.equal(migrated.updatedBy, 'user')
  assert.equal(Object.keys(migrated).includes('kind'), true)
  assert.equal(JSON.parse(JSON.stringify(migrated)).kind, 'idea')

  assert.throws(() => validateIdea(legacyIdea({ kind: 'epic' })), ValidationError)
  assert.throws(() => validateIdea(legacyIdea({ status: 'blocked' })), ValidationError)
  assert.throws(() => validateIdea(legacyIdea({ createdBy: 'robot' })), ValidationError)
  assert.throws(() => validateIdea(legacyIdea({ dueAt: -5 })), ValidationError)

  const state = validateStoredState({ schemaVersion: 3, ideas: [legacyIdea()], projects: [], tags: [], tombstones: [] })
  assert.equal(state.schemaVersion, 4)
  assert.equal(state.ideas[0].kind, 'idea')
})

test('sync: an older client that omits v4 fields does not erase todo state', () => {
  const server = {
    ideas: [legacyIdea({ kind: 'todo', status: 'doing', dueAt: 5000, createdBy: 'agent', updatedBy: 'agent', updatedAt: 200 })],
    projects: [], tags: [], tombstones: []
  }
  const oldClient = { ideas: [legacyIdea({ text: 'Edited in old app', updatedAt: 300 })], projects: [], tags: [], tombstones: [] }
  const merged = mergeStates(server, oldClient).ideas[0]
  assert.equal(merged.text, 'Edited in old app')
  assert.equal(merged.kind, 'todo')
  assert.equal(merged.status, 'doing')
  assert.equal(merged.dueAt, 5000)
  assert.equal(merged.createdBy, 'agent')
  assert.equal(merged.updatedBy, 'user')

  // A new client that sends the fields explicitly wins as usual.
  const newClient = { ideas: [legacyIdea({ kind: 'idea', status: 'todo', updatedAt: 400 })], projects: [], tags: [], tombstones: [] }
  assert.equal(mergeStates(server, newClient).ideas[0].kind, 'idea')
})

test('REST: create, read, patch, filter and delete ideas; sync clients see every change', async () => {
  await withServer(async ({ login, call }) => {
    const token = await login('rest-space')

    const unauthorized = await call('nope', 'GET', '/api/ideas')
    assert.equal(unauthorized.status, 401)

    const project = await call(token, 'POST', '/api/projects', { name: 'Poke TD' })
    assert.equal(project.status, 201)

    const created = await call(token, 'POST', '/api/ideas', {
      text: '冰史莱姆', projectId: project.body.id, kind: 'todo', priority: 'important', dueAt: '2026-12-10'
    }, { 'X-Glimmer-Actor': 'agent' })
    assert.equal(created.status, 201)
    assert.equal(created.body.createdBy, 'agent')
    assert.equal(created.body.kind, 'todo')
    assert.equal(created.body.status, 'todo')
    assert.equal(created.body.projectId, project.body.id)
    assert.equal(created.body.dueAt, Date.parse('2026-12-10'))
    const id = created.body.id

    const plain = await call(token, 'POST', '/api/ideas', { text: 'plain idea' })
    assert.equal(plain.body.createdBy, 'user')
    assert.equal(plain.body.projectId, 'project-default')
    assert.equal(plain.body.kind, 'idea')

    assert.equal((await call(token, 'POST', '/api/ideas', { text: '   ' })).status, 400)
    assert.equal((await call(token, 'POST', '/api/ideas', { text: 'x', projectId: 'missing' })).status, 400)
    assert.equal((await call(token, 'POST', '/api/ideas', { text: 'x', kind: 'epic' })).status, 400)
    assert.equal((await call(token, 'POST', '/api/ideas', { id, text: 'dup' })).status, 409)

    const got = await call(token, 'GET', `/api/ideas/${id}`)
    assert.equal(got.body.text, '冰史莱姆')
    assert.equal((await call(token, 'GET', '/api/ideas/missing')).status, 404)

    // Filters.
    assert.equal((await call(token, 'GET', '/api/ideas')).body.total, 2)
    assert.deepEqual((await call(token, 'GET', `/api/ideas?projectId=${project.body.id}`)).body.ideas.map((i) => i.id), [id])
    assert.deepEqual((await call(token, 'GET', '/api/ideas?kind=todo')).body.ideas.map((i) => i.id), [id])
    assert.equal((await call(token, 'GET', '/api/ideas?priority=important')).body.total, 1)
    assert.equal((await call(token, 'GET', '/api/ideas?q=史莱姆')).body.total, 1)
    assert.equal((await call(token, 'GET', '/api/ideas?q=PLAIN')).body.total, 1)
    assert.equal((await call(token, 'GET', '/api/ideas?dueBefore=2026-12-31')).body.total, 1)
    assert.equal((await call(token, 'GET', '/api/ideas?kind=bogus')).status, 400)

    // Patch: done sets completedAt, reopening clears it, updatedAt strictly grows.
    const done = await call(token, 'PATCH', `/api/ideas/${id}`, { status: 'done' }, { 'X-Glimmer-Actor': 'agent' })
    assert.equal(done.status, 200)
    assert.equal(done.body.status, 'done')
    assert.equal(typeof done.body.completedAt, 'number')
    assert.ok(done.body.updatedAt > created.body.updatedAt)
    assert.equal(done.body.updatedBy, 'agent')
    assert.equal((await call(token, 'GET', '/api/ideas?status=done')).body.total, 1)
    const reopened = await call(token, 'PATCH', `/api/ideas/${id}`, { status: 'doing', dueAt: null, text: '冰史莱姆 v2' })
    assert.equal(reopened.body.completedAt, null)
    assert.equal(reopened.body.dueAt, null)
    assert.equal(reopened.body.updatedBy, 'user')
    assert.equal((await call(token, 'PATCH', `/api/ideas/${id}`, { priority: 'urgent!' })).status, 400)
    assert.equal((await call(token, 'PATCH', '/api/ideas/missing', { text: 'x' })).status, 404)

    // Archive hides from the default list.
    await call(token, 'PATCH', `/api/ideas/${plain.body.id}`, { archived: true })
    assert.equal((await call(token, 'GET', '/api/ideas')).body.total, 1)
    assert.equal((await call(token, 'GET', '/api/ideas?includeArchived=true')).body.total, 2)

    // Sync clients see the writes, including the new fields.
    const synced = await call(token, 'GET', '/api/sync')
    const syncedIdea = synced.body.ideas.find((i) => i.id === id)
    assert.equal(syncedIdea.text, '冰史莱姆 v2')
    assert.equal(syncedIdea.status, 'doing')

    // Delete leaves a tombstone; a stale sync client cannot resurrect the idea.
    const deleted = await call(token, 'DELETE', `/api/ideas/${id}`)
    assert.equal(deleted.status, 200)
    assert.equal((await call(token, 'GET', `/api/ideas/${id}`)).status, 404)
    const afterDelete = await call(token, 'GET', '/api/sync')
    assert.ok(afterDelete.body.tombstones.some((item) => item.id === id))
    const stale = await call(token, 'POST', '/api/sync', { ideas: [syncedIdea], tombstones: [] })
    assert.equal(stale.body.ideas.some((i) => i.id === id), false)
    assert.equal((await call(token, 'DELETE', `/api/ideas/${id}`)).status, 404)
  })
})

test('REST: a sync-written idea can be patched over REST and the app copy updates', async () => {
  await withServer(async ({ login, call }) => {
    const token = await login('sync-first')
    await call(token, 'POST', '/api/sync', { ideas: [legacyIdea()], tombstones: [] })
    const patched = await call(token, 'PATCH', '/api/ideas/idea-legacy', { kind: 'todo', priority: 'urgent' })
    assert.equal(patched.body.kind, 'todo')
    assert.ok(patched.body.updatedAt > 100)
    const sync = await call(token, 'GET', '/api/sync')
    assert.equal(sync.body.ideas[0].priority, 'urgent')
    assert.equal(sync.body.schemaVersion, 4)
  })
})

test('REST: projects and tags', async () => {
  await withServer(async ({ login, call }) => {
    const token = await login('projects')
    const initial = await call(token, 'GET', '/api/projects')
    assert.equal(initial.body.projects.length, 1)
    assert.equal(initial.body.projects[0].id, 'project-default')

    const created = await call(token, 'POST', '/api/projects', { name: '拾光笔记', colorSlot: 3 })
    assert.equal(created.status, 201)
    assert.equal(created.body.colorSlot, 3)
    assert.equal((await call(token, 'POST', '/api/projects', { name: '拾光笔记' })).status, 409)
    assert.equal((await call(token, 'POST', '/api/projects', { name: 'x'.repeat(40) })).status, 400)

    const renamed = await call(token, 'PATCH', `/api/projects/${created.body.id}`, { name: '拾光' })
    assert.equal(renamed.body.name, '拾光')
    assert.ok(renamed.body.updatedAt > created.body.updatedAt)
    assert.equal((await call(token, 'PATCH', '/api/projects/project-default', { name: 'x' })).status, 400)
    assert.equal((await call(token, 'PATCH', '/api/projects/none', { name: 'x' })).status, 404)

    // The app sees the project through /api/sync.
    assert.equal((await call(token, 'GET', '/api/sync')).body.projects[0].name, '拾光')

    await call(token, 'POST', '/api/sync', {
      ideas: [], tombstones: [],
      tags: [{ id: 'tag-a', name: '专注', colorSlot: 0, createdAt: 1, updatedAt: 1 }]
    })
    assert.deepEqual((await call(token, 'GET', '/api/tags')).body.tags.map((t) => t.id), ['tag-a'])
    assert.equal((await call(token, 'POST', '/api/ideas', { text: 'tagged', tagIds: ['tag-a'] })).body.tagIds[0], 'tag-a')
    assert.equal((await call(token, 'POST', '/api/ideas', { text: 'tagged', tagIds: ['nope'] })).status, 400)
  })
})

test('REST: spaces stay isolated and CORS allows PATCH/DELETE', async () => {
  await withServer(async ({ baseUrl, login, call }) => {
    const a = await login('space-a')
    const b = await login('space-b')
    await call(a, 'POST', '/api/ideas', { text: 'only in A' })
    assert.equal((await call(b, 'GET', '/api/ideas')).body.total, 0)
    const idA = (await call(a, 'GET', '/api/ideas')).body.ideas[0].id
    assert.equal((await call(b, 'GET', `/api/ideas/${idA}`)).status, 404)
    assert.equal((await call(b, 'PATCH', `/api/ideas/${idA}`, { text: 'hijack' })).status, 404)
    assert.equal((await call(b, 'DELETE', `/api/ideas/${idA}`)).status, 404)

    const preflight = await fetch(`${baseUrl}/api/ideas/x`, { method: 'OPTIONS', headers: { Origin: 'http://x.example' } })
    assert.equal(preflight.status, 204)
    const methods = preflight.headers.get('access-control-allow-methods')
    assert.ok(methods.includes('PATCH') && methods.includes('DELETE'))
    assert.ok(preflight.headers.get('access-control-allow-headers').includes('X-Glimmer-Actor'))
  })
})

test('agent tokens: hashed at rest, bound to a space, always act as agent, revocable, no /api/sync', async () => {
  await withServer(async ({ directory, login, call }) => {
    const sessionA = await login('token-space')
    const sessionB = await login('other-token-space')
    const { token, id: tokenId } = await createAgentToken(directory, spaceIdForKey('token-space'), 'pike')
    assert.ok(token.startsWith('gna_'))

    const onDisk = await readFile(path.join(directory, 'agent-tokens.json'), 'utf8')
    assert.equal(onDisk.includes(token), false)
    assert.equal(onDisk.includes('token-space'), false)

    // A session client (the app) writes first; the agent token reads the same space.
    await call(sessionA, 'POST', '/api/ideas', { text: 'from the app' })
    const list = await call(token, 'GET', '/api/ideas')
    assert.equal(list.status, 200)
    assert.equal(list.body.total, 1)
    assert.equal((await call(sessionB, 'GET', '/api/ideas')).body.total, 0)

    // Server picks up the token file without restarting; actor is forced to agent even if a header says user.
    const created = await call(token, 'POST', '/api/ideas', { text: 'from pike' }, { 'X-Glimmer-Actor': 'user' })
    assert.equal(created.body.createdBy, 'agent')
    assert.equal((await call(token, 'GET', '/api/auth/session')).body.tokenType, 'agent')
    assert.equal((await call(token, 'GET', '/api/sync')).status, 403)
    assert.equal((await call(token, 'POST', '/api/sync', { ideas: [], tombstones: [] })).status, 403)
    assert.equal((await call(`${token}x`, 'GET', '/api/ideas')).status, 401)
    assert.equal((await call('gna_unknown', 'GET', '/api/ideas')).status, 401)

    assert.equal(await revokeAgentToken(directory, tokenId), true)
    assert.equal((await call(token, 'GET', '/api/ideas')).status, 401)
  })
})

test('CLI: add/list/get/update/done/archive/delete/projects against a live server', async () => {
  await withServer(async ({ directory, baseUrl }) => {
    const { token } = await createAgentToken(directory, spaceIdForKey('cli-space'), 'cli')
    const env = { GLIMMER_API_BASE: baseUrl, GLIMMER_TOKEN: token }
    const exec = async (...argv) => {
      const out = []
      const err = []
      const code = await run(argv, env, { out: (line) => out.push(line), err: (line) => err.push(line) })
      return { code, out: out.join('\n'), err: err.join('\n') }
    }

    assert.equal((await exec('projects', 'add', 'Poke TD')).code, 0)
    assert.equal((await exec('projects', 'add', 'Poke TD')).code, 1)
    const projects = JSON.parse((await exec('projects', 'list', '--json')).out).projects
    assert.deepEqual(projects.map((p) => p.name), ['默认项目', 'Poke TD'])

    const added = JSON.parse((await exec('add', '冰史莱姆', '打死后冰住塔', '--project', 'poke td', '--kind', 'todo', '--priority', 'important', '--due', '2026-12-31', '--json')).out)
    assert.equal(added.text, '冰史莱姆 打死后冰住塔')
    assert.equal(added.createdBy, 'agent')
    assert.equal(added.kind, 'todo')
    assert.equal(added.dueAt, parseDue('2026-12-31'))

    const unknownProject = await exec('add', 'x', '--project', 'nope')
    assert.equal(unknownProject.code, 1)
    assert.match(unknownProject.err, /Unknown project/)

    const listing = await exec('list', '--project', 'Poke TD')
    assert.match(listing.out, /冰史莱姆/)
    assert.match(listing.out, /#Poke TD/)
    assert.match(listing.out, /todo:todo/)

    const prefix = added.id.slice(0, 10)
    assert.match((await exec('get', prefix)).out, /text|冰史莱姆/)
    const updated = JSON.parse((await exec('update', prefix, '--priority', 'urgent', '--due', 'none', '--pin', '--json')).out)
    assert.equal(updated.priority, 'urgent')
    assert.equal(updated.dueAt, null)
    assert.equal(updated.pinned, true)
    assert.equal(updated.updatedBy, 'agent')
    assert.equal((await exec('update', prefix)).code, 1)

    const done = JSON.parse((await exec('done', added.id, '--json')).out)
    assert.equal(done.status, 'done')
    assert.equal(typeof done.completedAt, 'number')
    assert.equal(JSON.parse((await exec('list', '--status', 'done', '--json')).out).total, 1)

    const idea = JSON.parse((await exec('add', 'plain thought', '--json')).out)
    const promoted = JSON.parse((await exec('done', idea.id, '--json')).out)
    assert.equal(promoted.kind, 'todo')

    await exec('archive', added.id)
    assert.equal(JSON.parse((await exec('list', '--json')).out).total, 1)
    assert.equal(JSON.parse((await exec('list', '--archived', '--json')).out).total, 2)
    await exec('archive', added.id, '--undo')
    assert.equal(JSON.parse((await exec('list', '--json')).out).total, 2)

    assert.equal((await exec('delete', added.id)).code, 1)
    assert.equal((await exec('delete', added.id, '--yes')).code, 0)
    assert.equal(JSON.parse((await exec('list', '--json')).out).total, 1)
    assert.equal((await exec('get', added.id)).code, 1)
    assert.equal((await exec('bogus')).code, 1)
    assert.equal((await exec('tags')).code, 0)
  })
})

test('CLI: logs in with GLIMMER_SPACE_KEY, validates config, parses dates', async () => {
  await withServer(async ({ baseUrl }) => {
    const out = []
    const code = await run(['add', 'via key login', '--json'], { GLIMMER_API_BASE: baseUrl, GLIMMER_SPACE_KEY: 'cli-key-space' }, { out: (l) => out.push(l), err: () => {} })
    assert.equal(code, 0)
    const created = JSON.parse(out[0])
    assert.equal(created.createdBy, 'agent')
    assert.equal(created.updatedBy, 'agent')
  })
  const errors = []
  assert.equal(await run(['list'], {}, { out: () => {}, err: (l) => errors.push(l) }), 1)
  assert.match(errors[0], /GLIMMER_API_BASE/)

  const now = new Date(2026, 11, 3, 10, 0, 0)
  assert.equal(parseDue('today', now), new Date(2026, 11, 3, 23, 59, 59, 999).getTime())
  assert.equal(parseDue('tomorrow', now), new Date(2026, 11, 4, 23, 59, 59, 999).getTime())
  assert.equal(parseDue('+3d', now), new Date(2026, 11, 6, 23, 59, 59, 999).getTime())
  assert.equal(parseDue('none', now), null)
  assert.equal(parseDue(undefined, now), undefined)
  assert.throws(() => parseDue('whenever'))
})

test('CLI process: help exits 0 and missing config exits non-zero without a stack trace', async () => {
  const help = await execFileAsync(process.execPath, [CLI_PATH, 'help'])
  assert.match(help.stdout, /glimmer ideas CLI/)
  await assert.rejects(
    execFileAsync(process.execPath, [CLI_PATH, 'list'], { env: { PATH: process.env.PATH } }),
    (error) => error.code === 1 && /GLIMMER_API_BASE/.test(error.stderr) && !/at .*\.mjs/.test(error.stderr)
  )
})
