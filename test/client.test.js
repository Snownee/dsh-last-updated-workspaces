/**
 * Behavior tests for the client bundle.
 *
 * `client.js` is a classic browser script that registers a lazy factory, so the
 * test loads it with a stubbed `window` and `localStorage` and drives the real
 * plugin against fake Workspace and Session sources.
 *
 *   node test/client.test.js
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SOURCE = readFileSync(join(ROOT, 'client.js'), 'utf8')

const SORTED = JSON.stringify({ groupBy: 'workspace', orderBy: 'updated' })
const MANUAL = JSON.stringify({ groupBy: 'workspace', orderBy: 'manual' })
const FLAT = JSON.stringify({ groupBy: 'flat', orderBy: 'updated' })

/** Sidebar view key, matching the store's persisted key in this DSH build. */
const VIEW_KEY = 'dsh.workspace.view.v5'

function makeStorage(initial = []) {
  const entries = new Map(initial)
  const storage = {
    /** Number of key() calls, used to check that key resolution is cached. */
    reads: 0,
    get length() { return entries.size },
    key(index) { storage.reads++; return [...entries.keys()][index] ?? null },
    getItem(key) { return entries.has(key) ? entries.get(key) : null },
    setItem(key, value) { entries.set(key, String(value)) },
    removeItem(key) { entries.delete(key) },
  }
  return storage
}

function loadBundle(storage) {
  const registrations = []
  const window = { __ModuleLoader__: { load: registration => registrations.push(registration) } }
  new Function('window', 'localStorage', SOURCE)(window, storage)
  assert.equal(registrations.length, 1, 'the bundle registers exactly one factory')
  return registrations[0]
}

function workspace(id, sessionIds) {
  return {
    workspaceId: id,
    title: id,
    path: `C:/${id}`,
    sessionIds,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  }
}

/** Mirrors WorkspaceController: `insertBefore` lives on the prototype, not the instance. */
class FakeWorkspaceController {
  constructor(list) {
    this.list = list
    this.calls = []
  }

  insertBefore(workspaceId, beforeWorkspaceId) {
    this.calls.push([workspaceId, beforeWorkspaceId])
    return Promise.resolve()
  }
}

function makeSources(items, summaries) {
  const workspaceListeners = new Set()
  const sessionListeners = new Set()
  let workspaceSnapshot = {
    items, archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
  }
  let sessionSnapshot = { ids: Object.keys(summaries), byId: summaries, phase: 'ready' }
  const workspaceList = {
    getSnapshot: () => workspaceSnapshot,
    subscribe: (listener) => {
      workspaceListeners.add(listener)
      return () => workspaceListeners.delete(listener)
    },
    fire() { for (const listener of [...workspaceListeners]) listener() },
  }
  const sessionList = {
    getSnapshot: () => sessionSnapshot,
    subscribe: (listener) => {
      sessionListeners.add(listener)
      return () => sessionListeners.delete(listener)
    },
    setSummaries(next) {
      sessionSnapshot = { ...sessionSnapshot, ids: Object.keys(next), byId: next }
      sessionList.fire()
    },
    fire() { for (const listener of [...sessionListeners]) listener() },
  }
  const workspaces = new FakeWorkspaceController(workspaceList)
  workspaceList.workspaces = workspaces
  return { workspaceList, sessionList, workspaces, workspaceListeners, sessionListeners }
}

function makeCtx(workspaceList, sessionList) {
  const cleanups = []
  return {
    cleanups,
    get(name) {
      if (name === 'workspaces') return workspaceList.workspaces
      if (name === 'sessions') return { list: sessionList }
      return undefined
    },
    effect(callback) { cleanups.push(callback()) },
  }
}

function startApplication(items, summaries, storedStates = []) {
  const sources = makeSources(items, summaries)
  const ctx = makeCtx(sources.workspaceList, sources.sessionList)
  const storage = makeStorage(storedStates)
  const registration = loadBundle(storage)
  const plugin = registration.factory({})
  plugin.apply(ctx)
  return { ...sources, ctx, storage, registration, plugin }
}

function orderOf(workspaceList) {
  return workspaceList.getSnapshot().items.map(item => item.workspaceId)
}

const ITEMS = [workspace('a', ['s-a']), workspace('b', ['s-b'])]
const SUMMARIES = {
  's-a': { id: 's-a', updatedAt: 100 },
  's-b': { id: 's-b', updatedAt: 300 },
}

let passed = 0
const failed = []

async function test(name, run) {
  try {
    await run()
    passed++
    console.log(`ok - ${name}`)
  } catch (error) {
    failed.push({ name, error })
    console.log(`not ok - ${name}`)
  }
}

await test('registers the package id and injects both services', () => {
  const { registration, plugin } = startApplication(ITEMS, SUMMARIES)
  assert.equal(registration.id, '@local/workspace-recency-order')
  assert.deepEqual([...plugin.inject], ['workspaces', 'sessions'])
})

await test('orders newest activity first, ties by registry, silent last', () => {
  const items = [
    workspace('empty', []),
    workspace('old', ['s-old']),
    workspace('new', ['s-new']),
    workspace('tie-a', ['s-tie-a']),
    workspace('tie-b', ['s-tie-b']),
  ]
  const summaries = {
    's-old': { id: 's-old', updatedAt: 100 },
    's-new': { id: 's-new', updatedAt: 300 },
    's-tie-a': { id: 's-tie-a', updatedAt: 200 },
    's-tie-b': { id: 's-tie-b', updatedAt: 200 },
  }
  const { workspaceList } = startApplication(items, summaries)
  assert.deepEqual(orderOf(workspaceList), ['new', 'tie-a', 'tie-b', 'old', 'empty'])
})

await test('ignores subagent sessions', () => {
  const items = [workspace('human', ['s-human']), workspace('robot', ['s-sub'])]
  const summaries = {
    's-human': { id: 's-human', updatedAt: 100 },
    's-sub': { id: 's-sub', updatedAt: 999, origin: 'subagent' },
  }
  const { workspaceList } = startApplication(items, summaries)
  assert.deepEqual(orderOf(workspaceList), ['human', 'robot'])
})

for (const [name, stored] of [['manual ordering', MANUAL], ['flat grouping', FLAT]]) {
  await test(`${name} leaves the snapshot untouched`, () => {
    const { workspaceList } = startApplication(ITEMS, SUMMARIES, [[VIEW_KEY, stored]])
    assert.deepEqual(orderOf(workspaceList), ['a', 'b'])
    assert.equal(workspaceList.getSnapshot(), workspaceList.getSnapshot())
  })
}

await test('caches the wrapped snapshot until an input changes', () => {
  const { workspaceList, sessionList } = startApplication(ITEMS, SUMMARIES)
  const first = workspaceList.getSnapshot()
  assert.deepEqual(orderOf(workspaceList), ['b', 'a'])
  assert.equal(workspaceList.getSnapshot(), first)
  sessionList.setSummaries({ ...SUMMARIES, 's-a': { id: 's-a', updatedAt: 400 } })
  const second = workspaceList.getSnapshot()
  assert.notEqual(second, first)
  assert.deepEqual(orderOf(workspaceList), ['a', 'b'])
})

await test('subscribes to both sources and unsubscribes both', () => {
  const { workspaceList, sessionList, workspaceListeners, sessionListeners } = startApplication(ITEMS, SUMMARIES)
  let calls = 0
  const unsubscribe = workspaceList.subscribe(() => { calls++ })
  assert.equal(workspaceListeners.size, 1)
  assert.equal(sessionListeners.size, 1)
  sessionList.fire()
  assert.equal(calls, 1)
  unsubscribe()
  assert.equal(workspaceListeners.size, 0)
  assert.equal(sessionListeners.size, 0)
})

await test('restores every wrapped method on dispose', () => {
  const sources = makeSources(ITEMS, SUMMARIES)
  const ctx = makeCtx(sources.workspaceList, sources.sessionList)
  const originalGetSnapshot = sources.workspaceList.getSnapshot
  const originalSubscribe = sources.workspaceList.subscribe
  const originalInsertBefore = sources.workspaces.insertBefore
  const plugin = loadBundle(makeStorage()).factory({})
  plugin.apply(ctx)
  assert.notEqual(sources.workspaceList.getSnapshot, originalGetSnapshot)
  assert.notEqual(sources.workspaces.insertBefore, originalInsertBefore)
  for (const cleanup of ctx.cleanups) cleanup()
  assert.equal(sources.workspaceList.getSnapshot, originalGetSnapshot)
  assert.equal(sources.workspaceList.subscribe, originalSubscribe)
  assert.equal(sources.workspaces.insertBefore, originalInsertBefore)
  assert.equal(Object.hasOwn(sources.workspaces, 'insertBefore'), false)
})

for (const [name, entries] of [
  ['stale key inserted first', [
    ['dsh.workspace.view.v4', SORTED],
    [VIEW_KEY, MANUAL],
  ]],
  ['stale key inserted last', [
    [VIEW_KEY, MANUAL],
    ['dsh.workspace.view.v4', SORTED],
  ]],
  ['numeric key order', [
    ['dsh.workspace.view.v9', SORTED],
    ['dsh.workspace.view.v10', MANUAL],
  ]],
]) {
  await test(`newest view key wins (${name})`, () => {
    const { workspaceList } = startApplication(ITEMS, SUMMARIES, entries)
    assert.deepEqual(orderOf(workspaceList), ['a', 'b'])
  })
}

for (const [name, stored] of [['damaged JSON', '{not json'], ['JSON null', 'null'], ['JSON scalar', '"workspace"']]) {
  await test(`${name} falls back to the default view`, () => {
    const { workspaceList } = startApplication(ITEMS, SUMMARIES, [[VIEW_KEY, stored]])
    const errors = []
    const originalError = console.error
    console.error = (...args) => { errors.push(args) }
    try {
      assert.deepEqual(orderOf(workspaceList), ['b', 'a'])
      assert.equal(workspaceList.getSnapshot(), workspaceList.getSnapshot())
    } finally {
      console.error = originalError
    }
    if (name === 'damaged JSON') assert.equal(errors.length, 1, 'the damaged value is reported once')
  })
}

await test('reports an unrecognized view shape once', () => {
  const warnings = []
  const originalWarn = console.warn
  console.warn = (...args) => { warnings.push(args) }
  try {
    const { workspaceList, storage } = startApplication(ITEMS, SUMMARIES, [[VIEW_KEY, JSON.stringify({ layout: 'grouped' })]])
    assert.deepEqual(orderOf(workspaceList), ['a', 'b'])
    storage.setItem(VIEW_KEY, JSON.stringify({ layout: 'split' }))
    assert.deepEqual(orderOf(workspaceList), ['a', 'b'])
    assert.equal(warnings.length, 1, 'the shape change is reported once per page')
  } finally {
    console.warn = originalWarn
  }
})

await test('resolves the view key once per page', () => {
  const { workspaceList, storage } = startApplication(ITEMS, SUMMARIES, [[VIEW_KEY, MANUAL]])
  workspaceList.getSnapshot()
  const reads = storage.reads
  workspaceList.getSnapshot()
  workspaceList.getSnapshot()
  assert.equal(storage.reads, reads)
})

await test('picks up a view persisted after load', () => {
  const { workspaceList, storage } = startApplication(ITEMS, SUMMARIES)
  assert.deepEqual(orderOf(workspaceList), ['b', 'a'])
  storage.setItem(VIEW_KEY, MANUAL)
  assert.deepEqual(orderOf(workspaceList), ['a', 'b'])
})

await test('falls back when the stored view disappears', () => {
  const { workspaceList, storage } = startApplication(ITEMS, SUMMARIES, [[VIEW_KEY, MANUAL]])
  assert.deepEqual(orderOf(workspaceList), ['a', 'b'])
  storage.removeItem(VIEW_KEY)
  assert.deepEqual(orderOf(workspaceList), ['b', 'a'])
})

await test('applies a view switch on the next snapshot', () => {
  const { workspaceList, storage } = startApplication(ITEMS, SUMMARIES, [[VIEW_KEY, SORTED]])
  assert.deepEqual(orderOf(workspaceList), ['b', 'a'])
  storage.setItem(VIEW_KEY, MANUAL)
  assert.deepEqual(orderOf(workspaceList), ['a', 'b'])
  storage.setItem(VIEW_KEY, SORTED)
  assert.deepEqual(orderOf(workspaceList), ['b', 'a'])
})

await test('forwards session changes only while sorting is active', () => {
  const { workspaceList, sessionList, storage } = startApplication(ITEMS, SUMMARIES, [[VIEW_KEY, MANUAL]])
  let calls = 0
  const unsubscribe = workspaceList.subscribe(() => { calls++ })
  sessionList.fire()
  assert.equal(calls, 0)
  workspaceList.fire()
  assert.equal(calls, 1)
  storage.setItem(VIEW_KEY, SORTED)
  sessionList.fire()
  assert.equal(calls, 2)
  storage.setItem(VIEW_KEY, FLAT)
  sessionList.fire()
  assert.equal(calls, 2)
  unsubscribe()
})

await test('blocks workspace reorders while sorted', async () => {
  const { workspaces, storage } = startApplication(ITEMS, SUMMARIES, [[VIEW_KEY, SORTED]])
  const pending = workspaces.insertBefore('a', 'b')
  assert.ok(pending instanceof Promise)
  await pending
  assert.deepEqual(workspaces.calls, [])
  storage.setItem(VIEW_KEY, MANUAL)
  await workspaces.insertBefore('a', 'b')
  assert.deepEqual(workspaces.calls, [['a', 'b']])
  storage.setItem(VIEW_KEY, FLAT)
  await workspaces.insertBefore('b', 'a')
  assert.deepEqual(workspaces.calls, [['a', 'b'], ['b', 'a']])
  storage.setItem(VIEW_KEY, SORTED)
  await workspaces.insertBefore('a', undefined)
  assert.deepEqual(workspaces.calls, [['a', 'b'], ['b', 'a']])
})

console.log(`\n${passed}/${passed + failed.length} passed`)
for (const failure of failed) console.log(`\n${failure.name}\n${failure.error.stack}`)
if (failed.length > 0) process.exitCode = 1
