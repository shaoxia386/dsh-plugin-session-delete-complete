// Exercise the real delete path against a stub context and a temp DSH_HOME.
// Run: node _test/delete-service.test.mjs
import { promises as fsp } from 'node:fs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const home = await fsp.mkdtemp(join(tmpdir(), 'xj-sd-home-'))
process.env.DSH_HOME = home
process.env.DSH_SESSION_DELETE_STOP_MS = '60'

const { createDeleteService, closeLiveSession, collectSubagentDescendants, sweepDanglingLedger } = await import('../lib/delete-service.js')

const results = []
const check = (name, ok, extra = '') => results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ← ' + extra : ''}`)
const parent = 'session-aaaaaaaa-0000-4000-8000-000000000001'
const child = 'session-bbbbbbbb-0000-4000-8000-000000000002'
const grandchild = 'session-cccccccc-0000-4000-8000-000000000003'
const side = 'session-dddddddd-0000-4000-8000-000000000004'
const other = 'session-eeeeeeee-0000-4000-8000-000000000005'

const sessionsRoot = join(home, 'sessions', '--probe--')
const cacheDir = join(home, 'storages', 'session_projcache', 'sessions')

/** Create one session dir (and its projection cache) on the fake disk. */
async function seed(sessionId) {
  const dir = join(sessionsRoot, sessionId)
  await fsp.mkdir(dir, { recursive: true })
  await fsp.writeFile(join(dir, 'session.v4.jsonl.zstd'), Buffer.alloc(1024))
  await fsp.mkdir(cacheDir, { recursive: true })
  await fsp.writeFile(join(cacheDir, `${sessionId}.json`), '{}')
  return dir
}
const cacheOf = (sessionId) => join(cacheDir, `${sessionId}.json`)

/**
 * Persistence stub: `stat` for one id, `list` for the cascade.
 * @param {Array<{id: string, origin?: string, parentSession?: string, persisted?: boolean}>} entries - fixture rows.
 */
function persistenceStub(entries) {
  const header = (entry) => ({
    id: entry.id,
    cwd: 'D:\\probe',
    ...(entry.origin === undefined ? {} : { origin: entry.origin }),
    ...(entry.parentSession === undefined ? {} : { parentSession: entry.parentSession }),
  })
  return {
    async stat(sessionId) {
      const entry = entries.find((row) => row.id === sessionId)
      if (entry === undefined) return undefined
      return { header: header(entry), location: { kind: 'jsonl', path: join(sessionsRoot, sessionId, 'session.v4.jsonl.zstd') } }
    },
    async list() {
      return entries
        .filter((entry) => entry.persisted !== false && existsSync(join(sessionsRoot, entry.id)))
        .map((entry) => ({ header: header(entry) }))
    },
  }
}

/** A registry whose entry table a detach can reach. */
function makeRegistry(entries) {
  const store = new Map(entries.map((entry) => [entry.id, entry]))
  const detached = []
  return {
    store,
    detached,
    get: (key) => store.get(key),
    detachEntered: (entry) => {
      detached.push(entry)
      store.delete(entry.id)
    },
  }
}

/**
 * Context stub.
 * @param {{persistence?: any, registry?: any, live?: 'agent'|'entry'|'stuck'|'opaque'|null}} options - fixture shape.
 */
function stubCtx({ persistence, registry = null, live = null } = {}) {
  const log = []
  let agents
  if (live === 'agent' || live === 'stuck') {
    const entry = {
      id: parent,
      cancel: (cause) => log.push(`cancel:${cause.kind}`),
      whenIdle: live === 'stuck' ? () => new Promise(() => {}) : async () => { log.push('whenIdle') },
      scope: { dispose: async () => { log.push('scope.dispose') } },
      status: 'running',
    }
    agents = makeRegistry([entry])
  } else if (live === 'opaque') {
    agents = { get: (key) => (key === parent ? { id: parent } : undefined) }
  } else {
    agents = { get: () => undefined }
  }
  const sessions = live === 'entry' ? makeRegistry([{ id: parent }]) : { get: () => undefined }
  return {
    log,
    agents,
    sessions,
    get(name) {
      if (name === 'sessionPersistence') return persistence
      if (name === 'agents') return agents
      if (name === 'sessions') return sessions
      if (name === 'workspaceRegistry') return registry
      return undefined
    },
  }
}

/**
 * Registry stub with the workspace membership plus the two set verbs.
 * @param {{refuseCleanup?: boolean, refuseDetach?: boolean}} options - fixture shape.
 */
function registryStub({ refuseCleanup = false, refuseDetach = false } = {}) {
  const calls = []
  const membership = { ids: [parent, child, grandchild, side, other], detached: [] }
  const workspace = {
    id: 'w-杂项',
    get sessionIds() { return membership.ids.slice() },
    get record() { return { path: 'D:\\probe', sessionIds: membership.ids.slice(), title: '杂项' } },
    async detachSession(sessionId) {
      if (refuseDetach) throw new Error('workspace: detach refused')
      calls.push(`detach:${sessionId}`)
      membership.detached.push(sessionId)
      membership.ids = membership.ids.filter((entry) => entry !== sessionId)
    },
    async attachSession(sessionId) { membership.ids = [sessionId, ...membership.ids] },
  }
  return {
    calls,
    membership,
    list: () => [workspace],
    async unarchiveSession(sessionId) {
      calls.push(`unarchive:${sessionId}`)
      if (refuseCleanup) throw new Error('workspace: registry unavailable')
    },
    async unpinSession(sessionId) { calls.push(`unpin:${sessionId}`) },
  }
}

/** Seed the standard family: parent → child → grandchild (subagents) + side conversation + unrelated. */
async function seedFamily() {
  await seed(parent)
  await seed(child)
  await seed(grandchild)
  await seed(side)
  await seed(other)
  return persistenceStub([
    { id: parent },
    { id: child, origin: 'subagent', parentSession: parent },
    { id: grandchild, origin: 'subagent', parentSession: child },
    { id: side, origin: 'side', parentSession: parent },
    { id: other },
  ])
}

/**
 * DSH 0.4 native fixture whose root session is live (agent + session entry):
 * deleteSession throws SessionAlreadyOwnedError until the live entry is gone.
 * @param {any} persistenceRef - the persistence stub to expose.
 * @param {{stuck?: boolean}} options - when stuck, the agent never becomes idle.
 * @returns {{ctx: any, log: string[], calls: () => number}} fixture.
 */
function liveNativeFixture(persistenceRef, { stuck = false } = {}) {
  const log = []
  const agent = {
    id: parent,
    status: 'running',
    cancel: (cause) => log.push(`cancel:${cause.kind}`),
    whenIdle: stuck ? () => new Promise(() => {}) : async () => { log.push('whenIdle') },
    scope: { dispose: async () => { log.push('scope.dispose') } },
    session: { header: { id: parent } },
  }
  const agentStore = new Map([[parent, agent]])
  const agents = {
    store: agentStore,
    get: (id) => agentStore.get(id),
    list: () => [...agentStore.values()],
    detachEntered: (entry) => { log.push('agents.detach'); agentStore.delete(entry.id) },
  }
  const sessionStore = new Map([[parent, { id: parent, header: { id: parent } }]])
  const sessions = {
    store: sessionStore,
    get: (id) => sessionStore.get(id),
    list: () => [...sessionStore.values()],
    detachEntered: (entry) => { log.push('sessions.detach'); sessionStore.delete(entry.id) },
  }
  let nativeCalls = 0
  const nativeRegistry = registryStub()
  nativeRegistry.deleteSession = async (id) => {
    nativeCalls += 1
    log.push(`native:${nativeCalls}`)
    if (sessionStore.get(parent) !== undefined) {
      const error = new Error(`session "${id}" is already owned by an active write handle`)
      error.name = 'SessionAlreadyOwnedError'
      throw error
    }
    const ids = [parent, child, grandchild, side]
    for (const target of ids) await fsp.rm(join(sessionsRoot, target), { recursive: true, force: true })
    return ids
  }
  const ctx = {
    log,
    agents,
    sessions,
    get(name) {
      if (name === 'sessionPersistence') return persistenceRef
      if (name === 'agents') return agents
      if (name === 'sessions') return sessions
      if (name === 'workspaceRegistry') return nativeRegistry
      return undefined
    },
  }
  return { ctx, log, calls: () => nativeCalls }
}

// 1. cascade planning: subagent descendants only, side conversation excluded
let persistence = await seedFamily()
const descendants = await collectSubagentDescendants(persistence, parent)
check('cascade finds child and grandchild', descendants.join(',') === `${child},${grandchild}`, descendants.join(','))
check('cascade excludes the side conversation', !descendants.includes(side), descendants.join(','))
check('cascade excludes unrelated sessions', !descendants.includes(other))

// 2. happy path: parent + 2 subagents removed, side + other untouched
let registry = registryStub()
let receipt = await createDeleteService(stubCtx({ persistence, registry })).deleteSession(parent)
check('parent log removed', !existsSync(join(sessionsRoot, parent)))
check('child log removed', !existsSync(join(sessionsRoot, child)))
check('grandchild log removed', !existsSync(join(sessionsRoot, grandchild)))
check('side conversation log kept', existsSync(join(sessionsRoot, side)))
check('unrelated session log kept', existsSync(join(sessionsRoot, other)))
check('caches of the removed family gone', !existsSync(cacheOf(parent)) && !existsSync(cacheOf(child)) && !existsSync(cacheOf(grandchild)))
check('side conversation cache kept', existsSync(cacheOf(side)))
check('receipt reports the cascade', receipt.cascaded === 2, JSON.stringify(receipt))
check('receipt reports bytes of the whole family', receipt.bytes === 3 * 1024, JSON.stringify(receipt))
check('receipt reports cache removals', receipt.cacheRemoved === 3, JSON.stringify(receipt))
check('ledger detach covers the family only', registry.membership.detached.sort().join(',') === [child, grandchild, parent].sort().join(','), registry.membership.detached.join(','))
check('side conversation stays accounted', registry.membership.ids.includes(side), registry.membership.ids.join(','))

// 3. live agent: stopped first, reported, then removed
persistence = await seedFamily()
registry = registryStub()
let ctx = stubCtx({ persistence, registry, live: 'agent' })
receipt = await createDeleteService(ctx).deleteSession(parent)
check('live agent is cancelled and drained', ctx.log.join(',') === 'cancel:disposed,whenIdle,scope.dispose', ctx.log.join(','))
check('live agent is detached from the registries', ctx.agents.detached.length === 1, String(ctx.agents.detached.length))
check('live delete reports one close', receipt.closed === 1, JSON.stringify(receipt))
check('live delete removed the family', !existsSync(join(sessionsRoot, parent)) && !existsSync(join(sessionsRoot, child)))

// 4. a target that refuses to stop aborts the whole run, touching nothing
persistence = await seedFamily()
registry = registryStub()
ctx = stubCtx({ persistence, registry, live: 'stuck' })
let aborted = ''
try { await createDeleteService(ctx).deleteSession(parent) } catch (error) { aborted = String(error.message) }
check('stop timeout aborts the run', aborted.includes('已中止'), aborted)
check('aborted run left every log intact', [parent, child, grandchild, side].every((id) => existsSync(join(sessionsRoot, id))))
check('aborted run left every cache intact', [parent, child].every((id) => existsSync(cacheOf(id))))
check('aborted run touched no registry verb', registry.calls.length === 0, registry.calls.join(','))

// 5. live but unclosable: refused before any file is touched
persistence = await seedFamily()
registry = registryStub()
ctx = stubCtx({ persistence, registry, live: 'opaque' })
let refused = ''
try { await createDeleteService(ctx).deleteSession(parent) } catch (error) { refused = String(error.message) }
check('unclosable live session refused', refused.includes('已中止'), refused)
check('refused close left the logs intact', existsSync(join(sessionsRoot, parent)))

// 6. detach refused: files still go, ledger string stays
persistence = await seedFamily()
registry = registryStub({ refuseDetach: true })
receipt = await createDeleteService(stubCtx({ persistence, registry })).deleteSession(parent)
check('detach refusal does not block the delete', !existsSync(join(sessionsRoot, parent)) && !existsSync(join(sessionsRoot, child)))
check('detach refusal leaves the ledger untouched', registry.membership.ids.includes(parent), registry.membership.ids.join(','))
check('detach refusal is not reported', receipt.ledgerDetached === undefined, JSON.stringify(receipt))

// 7. registry cleanup failure does not undo the delete
persistence = await seedFamily()
registry = registryStub({ refuseCleanup: true })
receipt = await createDeleteService(stubCtx({ persistence, registry })).deleteSession(parent)
check('cleanup failure does not block the delete', !existsSync(join(sessionsRoot, parent)), JSON.stringify(receipt))

// 8. unknown session
persistence = await seedFamily()
let unknown = ''
try { await createDeleteService(stubCtx({ persistence })).deleteSession('session-ffffffff-0000-4000-8000-000000000006') } catch (error) { unknown = String(error.message) }
check('unknown session refused', unknown.includes('找不到'), unknown)

// 9. a location outside the sessions root is refused
const outsidePersistence = { async stat() { return { header: { id: parent, cwd: 'D:\\probe' }, location: { kind: 'jsonl', path: 'C:\\Windows\\System32\\drivers\\etc\\hosts' } } }, async list() { return [] } }
let outsideMsg = ''
try { await createDeleteService(stubCtx({ persistence: outsidePersistence })).deleteSession(parent) } catch (error) { outsideMsg = String(error.message) }
check('outside-root location refused', outsideMsg.includes('拒绝删除'), outsideMsg)

// 10. closeLiveSession on an idle id is a no-op success
check('closeLiveSession is a no-op when idle', (await closeLiveSession(stubCtx({ persistence }), other)) === true)

// 11. startup sweep drops dangling bookkeeping from membership, archive and pin sets
{
  const gone = 'session-99999999-0000-4000-8000-000000000009'
  const bare = 'a7776306-c997-42e4-a5f8-0ee0802cba3b'
  const sweepRegistry = {
    removed: [],
    archivedSessionIds: [bare, parent],
    pinnedSessionIds: [gone],
    list: () => [{
      id: 'w-sweep',
      title: 'sweep',
      path: 'D:\\probe',
      get sessionIds() { return [gone, parent] },
      get record() { return { path: 'D:\\probe', sessionIds: [gone, parent], title: 'sweep' } },
      async detachSession(id) { sweepRegistry.removed.push(`detach:${id}`); this.record.sessionIds = this.record.sessionIds.filter((x) => x !== id) },
      async attachSession() {},
    }],
    async unarchiveSession(id) { sweepRegistry.removed.push(`unarchive:${id}`); sweepRegistry.archivedSessionIds = sweepRegistry.archivedSessionIds.filter((x) => x !== id) },
    async unpinSession(id) { sweepRegistry.removed.push(`unpin:${id}`); sweepRegistry.pinnedSessionIds = sweepRegistry.pinnedSessionIds.filter((x) => x !== id) },
  }
  const sweepPersistence = {
    async stat(id) { return id === parent ? { header: { id } } : undefined },
    async list() { return [] },
  }
  const swept = await sweepDanglingLedger(stubCtx({ persistence: sweepPersistence, registry: sweepRegistry }))
  check('sweep detaches the dangling membership id', sweepRegistry.removed.includes(`detach:${gone}`), sweepRegistry.removed.join(','))
  check('sweep keeps the live session bookkeeping', !sweepRegistry.removed.includes(`detach:${parent}`), sweepRegistry.removed.join(','))
  check('sweep drops the dangling bare archive id', sweepRegistry.removed.includes(`unarchive:${bare}`), sweepRegistry.removed.join(','))
  check('sweep drops the dangling pinned id', sweepRegistry.removed.includes(`unpin:${gone}`), sweepRegistry.removed.join(','))
  check('sweep keeps the archived session that still exists', sweepRegistry.archivedSessionIds.includes(parent), sweepRegistry.archivedSessionIds.join(','))
  check('sweep reports what it removed', swept.length === 3, `${swept.length}: ${swept.join(',')}`)
}

// 12. DSH 0.4.0 native deletion: delegate the whole transaction to workspaceRegistry.deleteSession
{
  persistence = await seedFamily()
  const calls = []
  const membership = { ids: [parent, child, grandchild, side, other], detached: [] }
  const nativeRegistry = {
    calls,
    membership,
    environments: { mainDirectory: (id) => (id === 'env-1' ? 'D:\\probe' : '') },
    list: () => [{
      id: 'w-native',
      title: '杂项',
      defaultEnvironmentId: 'env-1',
      get sessionIds() { return membership.ids.slice() },
      get record() { return { sessionIds: membership.ids.slice(), title: '杂项' } },
      async detachSession(id) { membership.detached.push(id); membership.ids = membership.ids.filter((x) => x !== id) },
    }],
    async unarchiveSession() {},
    async unpinSession() {},
    async deleteSession(sessionId) {
      calls.push(`deleteSession:${sessionId}`)
      // DSH 0.4.0's official deletion set: subagent and side descendants.
      const ids = [sessionId, child, grandchild, side]
      for (const id of ids) {
        await fsp.rm(join(sessionsRoot, id), { recursive: true, force: true })
        membership.ids = membership.ids.filter((x) => x !== id)
      }
      return ids
    },
  }
  const nativeCtx = stubCtx({ persistence, registry: nativeRegistry })
  const nativeService = createDeleteService(nativeCtx)
  const nativePreview = await nativeService.preview(parent)
  check('native preview marks itself native', nativePreview.native === true, JSON.stringify({ native: nativePreview.native }))
  check('native preview lists all related conversations including side', nativePreview.related.join(',') === `${child},${side},${grandchild}`, nativePreview.related.join(','))
  const nativeReceipt = await nativeService.deleteSession(parent)
  check('native delete delegates to workspaceRegistry.deleteSession', calls.join(',') === `deleteSession:${parent}`, calls.join(','))
  check('native delete removes the official deletion set', [parent, child, grandchild, side].every((id) => !existsSync(join(sessionsRoot, id))))
  check('native delete leaves unrelated session intact', existsSync(join(sessionsRoot, other)))
  check('native receipt reports the official cascade', nativeReceipt.cascaded === 3, JSON.stringify(nativeReceipt))
  check('native receipt reports bytes of all related logs', nativeReceipt.bytes === 4 * 1024, JSON.stringify(nativeReceipt))
  check('native receipt reports cache removals', nativeReceipt.cacheRemoved === 4, JSON.stringify(nativeReceipt))
  check('native receipt lists deleted ids root first', nativeReceipt.deletedIds.join(',') === `${parent},${child},${grandchild},${side}`, JSON.stringify(nativeReceipt.deletedIds))
  check('native path did not use the legacy private detach', nativeCtx.agents.detached === undefined)
}

// 13. DSH 0.4.0 listing: directory comes from the default environment, grouping from workspace membership
{
  persistence = await seedFamily()
  const membership = { ids: [parent, child, side, other] }
  const nativeRegistry = {
    environments: { mainDirectory: (id) => (id === 'env-1' ? 'D:\\probe' : '') },
    list: () => [{
      id: 'w-native',
      title: '杂项',
      defaultEnvironmentId: 'env-1',
      get sessionIds() { return membership.ids.slice() },
      get record() { return { sessionIds: membership.ids.slice(), title: '杂项' } },
      async detachSession() {},
    }],
    async unarchiveSession() {},
    async unpinSession() {},
    async deleteSession() { return [] },
  }
  const listing = await createDeleteService(stubCtx({ persistence, registry: nativeRegistry })).listSessions()
  const group = listing.groups.find((entry) => entry.workspaceId === 'w-native')
  check('0.4 listing reads directory from environments.mainDirectory', group?.path === 'D:\\probe', JSON.stringify(group && { path: group.path }))
  check('0.4 listing groups by workspace membership, not session cwd', group?.sessions.some((row) => row.id === parent) && group?.sessions.some((row) => row.id === other), group?.sessions.map((row) => row.id).join(','))
  check('0.4 listing hides subagent rows', group?.sessions.every((row) => row.id !== child), group?.sessions.map((row) => row.id).join(','))
  check('0.4 listing counts side conversations as related', group?.sessions.find((row) => row.id === parent)?.related === 2, JSON.stringify(group?.sessions.find((row) => row.id === parent)))
}

// 14. DSH 0.4.0 native path with a live current session: the kernel stop only cancels,
// the plugin releases the writer itself and retries until the transaction can take the lock
{
  persistence = await seedFamily()
  const fixture = liveNativeFixture(persistence)
  const receiptLive = await createDeleteService(fixture.ctx).deleteSession(parent)
  check('native live: first attempt hits the open writer, then succeeds after release', fixture.calls() === 2 && fixture.log.join(',') === 'native:1,cancel:disposed,whenIdle,scope.dispose,agents.detach,sessions.detach,native:2', fixture.log.join(','))
  check('native live: files are removed by the retried native transaction', [parent, child, grandchild, side].every((id) => !existsSync(join(sessionsRoot, id))) && existsSync(join(sessionsRoot, other)))
  check('native live: receipt reports the closed session and the official cascade', receiptLive.closed === 1 && receiptLive.cascaded === 3, JSON.stringify(receiptLive))
}

// 15. DSH 0.4.0 native path: a live session that will not drain aborts before any retry
{
  persistence = await seedFamily()
  const fixture = liveNativeFixture(persistence, { stuck: true })
  let stillRunning = ''
  try { await createDeleteService(fixture.ctx).deleteSession(parent) } catch (error) { stillRunning = String(error.message) }
  check('native live stuck: refused as still running', stillRunning.includes('还在运行') && fixture.calls() === 1, stillRunning)
  check('native live stuck: no files removed', [parent, child, grandchild, side].every((id) => existsSync(join(sessionsRoot, id))))
}

await fsp.rm(home, { recursive: true, force: true })
console.log(results.join('\n'))
process.exit(results.some((line) => line.startsWith('FAIL')) ? 1 : 0)
