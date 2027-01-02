/**
 * The delete operation itself, kept free of Cordis so it can be exercised
 * against a stub context (see `_test/delete-service.test.mjs`).
 *
 * Shape borrowed from `dsh-plugin-session-cleaner` (MIT) after reading it:
 * - stop every running target BEFORE any file is touched, and abort the whole
 *   run when one refuses to stop — a live agent writing into a half-deleted log
 *   is the one outcome worth refusing;
 * - detach the workspace bookkeeping only after the files are gone, so the UI
 *   never shows a row whose log already vanished;
 * - share one pipeline for the target and every descendant it owns.
 *
 * Deliberate differences from that plugin:
 * - the cascade follows `origin === 'subagent'` only. A plain fork carries no
 *   `parentSession`, and a side conversation (`origin === 'side'`) is an
 *   independent conversation — neither may be deleted as a side effect;
 * - a live target is closed and then removed (the whole point of this plugin),
 *   instead of refusing the session that is currently open.
 */

import { promises as fsp } from 'node:fs'
import { basename, dirname, join, resolve as resolvePath } from 'node:path'
import { dshHome, encodeSegment, sessionLogDirOf } from './paths.js'
import { readSessionLog } from './session-log.js'

/** Default grace period for a live agent to cancel and drain. */
const DEFAULT_STOP_TIMEOUT_MS = 10_000

/**
 * Grace period, overridable for tests (`DSH_SESSION_DELETE_STOP_MS`).
 * @returns {number} milliseconds.
 */
function stopTimeoutMs() {
  const raw = Number(process.env.DSH_SESSION_DELETE_STOP_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STOP_TIMEOUT_MS
}

/**
 * Read one service without letting a missing key throw.
 * @param {any} ctx - plugin context.
 * @param {string} name - service key.
 * @returns {any} the service, or undefined.
 */
function serviceOf(ctx, name) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether this process holds the session (an agent or a store entry).
 * @param {any} ctx - plugin context.
 * @param {string} sessionId - candidate id.
 * @returns {boolean} true when removing files now would race a live writer.
 */
export function sessionIsLive(ctx, sessionId) {
  for (const key of ['agents', 'sessions']) {
    const registry = serviceOf(ctx, key)
    if (registry !== undefined && registry !== null && typeof registry.get === 'function') {
      const hit = registry.get(sessionId)
      if (hit !== undefined && hit !== null) return true
    }
  }
  return false
}

/**
 * Drop one entry from a Cordis service registry that exposes its entry table
 * and the exact-entry detach verb (both TypeScript-`private` members that erase
 * to plain properties).
 * @param {any} registry - the `agents` or `sessions` service.
 * @param {string} sessionId - entry to drop.
 * @returns {boolean} whether an entry was detached.
 */
function detachEntry(registry, sessionId) {
  if (registry === null || registry === undefined) return false
  if (typeof registry.detachEntered !== 'function') return false
  if (registry.store === null || typeof registry.store !== 'object' || typeof registry.store.get !== 'function') return false
  const entry = registry.store.get(sessionId)
  if (entry === undefined) return false
  registry.detachEntered(entry)
  return true
}

/** @param {number} ms - delay. @returns {Promise<void>} resolves after the delay. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Stop one live session the way the agent loop closes one: cancel the turn,
 * drain it (bounded), dispose the scoped effects, then leave both registries.
 * @param {any} ctx - plugin context.
 * @param {string} sessionId - session to stop.
 * @returns {Promise<{ wasLive: boolean, stopped: boolean, reason?: string }>} outcome.
 */
export async function stopSession(ctx, sessionId) {
  const agents = serviceOf(ctx, 'agents')
  const sessions = serviceOf(ctx, 'sessions')
  const agent = agents !== null && agents !== undefined && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
  const entry = sessions !== null && sessions !== undefined && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
  if (agent === undefined || agent === null) {
    if (entry === undefined) return { wasLive: false, stopped: true }
    return { wasLive: true, stopped: detachEntry(sessions, sessionId) }
  }
  const scope = agent.scope
  if (scope === null || typeof scope !== 'object' || typeof scope.dispose !== 'function') {
    return { wasLive: true, stopped: false, reason: '这个会话没有可释放的句柄' }
  }
  try {
    if (typeof agent.cancel === 'function') agent.cancel({ kind: 'disposed' })
  } catch {
    /* cancellation signalling is best effort; whenIdle below is the real gate */
  }
  let drained = true
  if (typeof agent.whenIdle === 'function') {
    const budget = stopTimeoutMs()
    drained = await Promise.race([
      Promise.resolve().then(() => agent.whenIdle()).then(() => true, () => false),
      sleep(budget).then(() => false),
    ])
  }
  if (!drained) return { wasLive: true, stopped: false, reason: `超过 ${stopTimeoutMs()} ms 仍未停下` }
  try {
    await scope.dispose()
  } catch (error) {
    return { wasLive: true, stopped: false, reason: `释放作用域失败：${error instanceof Error ? error.message : String(error)}` }
  }
  detachEntry(agents, sessionId)
  if (entry !== undefined) detachEntry(sessions, sessionId)
  return { wasLive: true, stopped: !sessionIsLive(ctx, sessionId) }
}

/**
 * Backwards-compatible wrapper used by the tests: stop when live, succeed when
 * the session is already idle.
 * @param {any} ctx - plugin context.
 * @param {string} sessionId - session to close.
 * @returns {Promise<boolean>} whether the session is no longer live.
 */
export async function closeLiveSession(ctx, sessionId) {
  const outcome = await stopSession(ctx, sessionId)
  return outcome.stopped === true
}

/**
 * Sum the durable bytes under one directory.
 * @param {string} dir - absolute directory.
 * @returns {Promise<{ bytes: number, files: number }>} totals.
 */
export async function measure(dir) {
  let bytes = 0
  let files = 0
  let entries
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return { bytes, files }
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      const inner = await measure(path)
      bytes += inner.bytes
      files += inner.files
    } else {
      try {
        const stat = await fsp.stat(path)
        bytes += stat.size
        files += 1
      } catch {
        /* a vanished file contributes nothing */
      }
    }
  }
  return { bytes, files }
}

/**
 * Drop one session's projection cache file. Pure cache: DSH rebuilds it from
 * the log, and once the log is gone it can never be rebuilt.
 * @param {string} sessionId - the removed session.
 * @returns {Promise<boolean>} whether a cache file was actually removed.
 */
async function removeProjectionCache(sessionId) {
  const file = join(dshHome(), 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
  try {
    const stat = await fsp.stat(file)
    if (!stat.isFile()) return false
    await fsp.rm(file, { force: true })
    return true
  } catch {
    return false
  }
}

/**
 * Raw membership ids of one workspace, including those the filtered
 * `sessionIds` getter hides because their log directory is gone.
 * @param {any} workspace - workspace entity.
 * @returns {readonly string[]} ids recorded on the entity.
 */
function rawSessionIds(workspace) {
  const record = workspace?.record
  if (record !== null && typeof record === 'object' && Array.isArray(record.sessionIds)) return record.sessionIds
  return Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []
}

/**
 * Primary directory of one workspace on either DSH generation.
 * DSH 0.3.x stores `Workspace.path`; 0.4.0 removed it and stores directories in
 * the workspace's default environment (`registry.environments.mainDirectory`).
 * @param {any} registry - the workspaceRegistry service.
 * @param {any} workspace - workspace entity.
 * @returns {string} directory path, or '' when unavailable.
 */
function workspaceMainPath(registry, workspace) {
  if (typeof workspace?.path === 'string' && workspace.path !== '') return workspace.path
  const record = workspace?.record
  if (record !== null && typeof record === 'object' && typeof record.path === 'string' && record.path !== '') return record.path
  try {
    const id = workspace?.defaultEnvironmentId
    const environments = registry?.environments
    if (id !== undefined && id !== null && environments !== null && typeof environments === 'object' && typeof environments.mainDirectory === 'function') {
      const path = environments.mainDirectory(id)
      if (typeof path === 'string') return path
    }
  } catch {
    /* an environment that is still resolving or already gone reads as no path */
  }
  return ''
}

/**
 * Drop the bookkeeping of every removed session from every workspace that
 * accounts it, through `Workspace#detachSession` — the entity's own write path,
 * which also prunes candidates that no longer pass the membership check.
 * @param {any} ctx - plugin context.
 * @param {readonly string[]} sessionIds - removed sessions.
 * @returns {Promise<number>} how many workspace entries were detached.
 */
async function detachFromWorkspaces(ctx, sessionIds) {
  const registry = serviceOf(ctx, 'workspaceRegistry')
  if (registry === null || registry === undefined || typeof registry.list !== 'function') return 0
  const wanted = new Set(sessionIds)
  let workspaces
  try {
    workspaces = registry.list()
  } catch {
    return 0
  }
  let detached = 0
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    if (typeof workspace?.detachSession !== 'function') continue
    for (const sessionId of rawSessionIds(workspace)) {
      if (!wanted.has(sessionId)) continue
      try {
        await workspace.detachSession(sessionId)
        detached += 1
      } catch {
        /* a refused detach leaves one string; the next sweep retries */
      }
    }
  }
  return detached
}

/**
 * Descendants of one session reachable through `parentSession`, deepest last.
 * @param {any} persistence - the sessionPersistence service.
 * @param {string} rootId - the session being inspected.
 * @param {ReadonlySet<string>} origins - header.origin values that cascade.
 * @returns {Promise<string[]>} descendant ids, direct children first.
 */
async function collectDescendants(persistence, rootId, origins) {
  if (persistence === null || persistence === undefined || typeof persistence.list !== 'function') return []
  let snapshots
  try {
    snapshots = await persistence.list()
  } catch {
    return []
  }
  const children = new Map()
  for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
    const header = snapshot?.header
    if (header === null || typeof header !== 'object') continue
    if (!origins.has(header.origin)) continue
    if (typeof header.parentSession !== 'string' || typeof header.id !== 'string') continue
    const list = children.get(header.parentSession)
    if (list === undefined) children.set(header.parentSession, [header.id])
    else list.push(header.id)
  }
  const out = []
  const seen = new Set([rootId])
  const queue = [rootId]
  while (queue.length > 0) {
    const current = queue.shift()
    for (const child of children.get(current) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      out.push(child)
      queue.push(child)
    }
  }
  return out
}

/**
 * Subagent descendants of one session, deepest last.
 *
 * Only `origin === 'subagent'` children are followed: a plain fork records no
 * `parentSession`, and a side conversation (`origin === 'side'`) is an
 * independent conversation that must survive its source. This is the legacy
 * (DSH 0.3.x) cascade; DSH 0.4.0's own deletion set also includes `side`.
 * @param {any} persistence - the sessionPersistence service.
 * @param {string} rootId - the session being deleted.
 * @returns {Promise<string[]>} descendant ids, direct children first.
 */
export async function collectSubagentDescendants(persistence, rootId) {
  return collectDescendants(persistence, rootId, new Set(['subagent']))
}

/**
 * Descendants in DSH 0.4.0's official permanent-deletion set: both subagent
 * and side-conversation children, following `parentSession`. Ordinary forks
 * and rewind children stay out (see @deepseek-ai/dsh-workspace/deletion).
 * @param {any} persistence - the sessionPersistence service.
 * @param {string} rootId - the session being deleted.
 * @returns {Promise<string[]>} descendant ids, direct children first.
 */
export async function collectDeletionDescendants(persistence, rootId) {
  return collectDescendants(persistence, rootId, new Set(['subagent', 'side']))
}

/**
 * Whether a native deletion attempt failed because a target is still claimed by
 * an active write handle.
 * @param {unknown} error - failure raised by WorkspaceRegistry.deleteSession.
 * @returns {boolean} true when a live writer still owns a target.
 */
function isActiveWriteHandleError(error) {
  if (error === null || typeof error !== 'object') return false
  if (error.name === 'SessionAlreadyOwnedError') return true
  return typeof error.message === 'string' && error.message.includes('is already owned by an active write handle')
}

/**
 * Live members of one deletion set, including live-only descendants.
 *
 * DSH 0.4's `workspace/session-stop` listeners only cancel a running turn; the
 * live Agent keeps its session's write handle until the session leaves both
 * registries. A live-only child has no stored header yet, so it is walked from
 * the live session headers as well as the ids already predicted from storage.
 * @param {any} ctx - plugin context.
 * @param {string} rootId - requested root.
 * @param {readonly string[]} knownIds - ids already predicted from storage.
 * @returns {string[]} live ids to release before retrying native deletion.
 */
function liveDeletionTargets(ctx, rootId, knownIds) {
  const ids = new Set([rootId, ...knownIds])
  const children = new Map()
  const addHeader = (header) => {
    if (header === null || typeof header !== 'object') return
    if (typeof header.parentSession !== 'string' || typeof header.id !== 'string') return
    if (header.origin !== 'subagent' && header.origin !== 'side') return
    const list = children.get(header.parentSession)
    if (list === undefined) children.set(header.parentSession, [header.id])
    else if (!list.includes(header.id)) list.push(header.id)
  }
  const sessions = serviceOf(ctx, 'sessions')
  if (sessions !== null && sessions !== undefined && typeof sessions.list === 'function') {
    try {
      for (const session of sessions.list()) addHeader(session?.header)
    } catch {
      /* live lookup is best effort; stored ids still cover the transaction */
    }
  }
  const agents = serviceOf(ctx, 'agents')
  if (agents !== null && agents !== undefined && typeof agents.list === 'function') {
    try {
      for (const agent of agents.list()) addHeader(agent?.session?.header)
    } catch {
      /* same */
    }
  }
  const queue = [...ids]
  for (let index = 0; index < queue.length; index += 1) {
    for (const child of children.get(queue[index]) ?? []) {
      if (ids.has(child)) continue
      ids.add(child)
      queue.push(child)
    }
  }
  return [...ids].filter((id) => sessionIsLive(ctx, id))
}

/**
 * Resolve and validate one session's log directory and canonical log file.
 * @param {any} persistence - the sessionPersistence service.
 * @param {string} sessionId - session id.
 * @returns {Promise<{ dir: string, header: any, filePath?: string } | undefined>} location, or undefined when unknown.
 */
async function resolveSessionDir(persistence, sessionId) {
  let snapshot
  try {
    snapshot = await persistence.stat(sessionId)
  } catch (error) {
    throw new Error(`读不到会话记录：${error instanceof Error ? error.message : String(error)}`)
  }
  if (snapshot === undefined || snapshot === null) return undefined
  const header = snapshot.header ?? {}
  const location = snapshot.location
  const logPath = location !== undefined && location !== null && typeof location.path === 'string' ? location.path : undefined
  const candidate = logPath !== undefined ? dirname(logPath) : sessionLogDirOf({ id: sessionId, cwd: header.cwd })
  if (candidate === undefined) throw new Error(`无法定位会话 ${sessionId} 的日志目录`)
  const dir = resolvePath(candidate)
  const expectedRoot = resolvePath(join(dshHome(), 'sessions'))
  const insideRoot = dir === expectedRoot || dir.startsWith(expectedRoot + (process.platform === 'win32' ? '\\' : '/'))
  const ownDir = basename(dir) === encodeSegment(sessionId) || /^session-[0-9a-fA-F-]+$/.test(basename(dir))
  if (!insideRoot || !ownDir) {
    throw new Error(`拒绝删除：${dir} 不是 ${expectedRoot} 下的会话目录`)
  }
  return { dir, header, ...(logPath === undefined ? {} : { filePath: logPath }) }
}

/**
 * The canonical log file of one session directory (`session.v<N>.jsonl[.zstd]`,
 * highest generation first).
 * @param {string} dir - session directory.
 * @returns {Promise<string | undefined>} absolute log path.
 */
async function canonicalLogFile(dir) {
  let entries
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return undefined
  }
  const candidates = entries
    .filter((entry) => entry.isFile() && /^session\.v\d+\.jsonl(\.zstd)?$/.test(entry.name))
    .map((entry) => entry.name)
    .sort()
  return candidates.length === 0 ? undefined : join(dir, candidates[candidates.length - 1])
}

/**
 * Title recorded for one session in the projection cache, without decoding the
 * whole log — a preview list reads one small file per row instead of a log each.
 * @param {string} sessionId - session id.
 * @returns {Promise<string>} the title, or ''.
 */
async function titleFromProjectionCache(sessionId) {
  const file = join(dshHome(), 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
  let text
  try {
    text = await fsp.readFile(file, 'utf8')
  } catch {
    return ''
  }
  const match = /"title"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text)
  if (match === null) return ''
  try {
    return JSON.parse(`"${match[1]}"`)
  } catch {
    return match[1]
  }
}

/**
 * Normalize a path for grouping comparisons.
 * @param {unknown} value - path.
 * @returns {string} a comparable key.
 */
function pathKey(value) {
  if (typeof value !== 'string') return ''
  const normalized = value.replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/**
 * Remove one session's artifacts. The caller has already ensured it is stopped.
 * @param {any} ctx - plugin context.
 * @param {any} persistence - the sessionPersistence service.
 * @param {string} sessionId - session to remove.
 * @returns {Promise<{ bytes: number, files: number, cacheRemoved: boolean }>} what was removed.
 */
async function removeOne(ctx, persistence, sessionId) {
  const located = await resolveSessionDir(persistence, sessionId)
  if (located === undefined) throw new Error(`找不到会话 ${sessionId} 的记录（可能已经被外部删掉了）`)
  const size = await measure(located.dir)
  try {
    await fsp.rm(located.dir, { recursive: true, force: true })
  } catch (error) {
    throw new Error(`删不掉 ${sessionId} 的日志目录（可能仍被占用）：${error instanceof Error ? error.message : String(error)}`)
  }
  const cacheRemoved = await removeProjectionCache(sessionId)
  return { bytes: size.bytes, files: size.files, cacheRemoved }
}

/**
 * Remove the bookkeeping of every recorded session whose log directory is gone.
 * @param {any} ctx - plugin context.
 * @returns {Promise<string[]>} ids detached.
 */
export async function sweepDanglingLedger(ctx) {
  const registry = serviceOf(ctx, 'workspaceRegistry')
  const persistence = serviceOf(ctx, 'sessionPersistence')
  if (registry === null || registry === undefined || typeof registry.list !== 'function') return []
  if (persistence === null || persistence === undefined || typeof persistence.stat !== 'function') return []
  let workspaces
  try {
    workspaces = registry.list()
  } catch {
    return []
  }
  const removed = []
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    if (typeof workspace?.detachSession !== 'function') continue
    for (const sessionId of rawSessionIds(workspace)) {
      if (typeof sessionId !== 'string' || !sessionId.startsWith('session-')) continue
      if (sessionIsLive(ctx, sessionId)) continue
      let snapshot
      try {
        snapshot = await persistence.stat(sessionId)
      } catch {
        continue
      }
      if (snapshot !== undefined && snapshot !== null) continue
      try {
        await workspace.detachSession(sessionId)
        removed.push(sessionId)
      } catch {
        /* a refused detach leaves the string; the next sweep retries */
      }
    }
  }

  // The archive and pin sets keep ids of their own; a dangling one there has no
  // log to restore, so unarchiving/unpinning it only drops a dead reference.
  const cleanupSet = async (ids, verb) => {
    if (!Array.isArray(ids) || typeof registry[verb] !== 'function') return
    for (const sessionId of ids) {
      if (typeof sessionId !== 'string' || sessionId === '') continue
      if (sessionIsLive(ctx, sessionId)) continue
      // A bare id never had a log directory of its own, so a `stat` on it can
      // throw instead of answering undefined: treat it as dangling directly.
      if (!sessionId.startsWith('session-')) {
        try {
          await registry[verb](sessionId)
          removed.push(sessionId)
        } catch {
          /* best effort */
        }
        continue
      }
      let snapshot
      try {
        snapshot = await persistence.stat(sessionId)
      } catch {
        continue
      }
      if (snapshot !== undefined && snapshot !== null) continue
      try {
        await registry[verb](sessionId)
        removed.push(sessionId)
      } catch {
        /* best effort */
      }
    }
  }
  await cleanupSet(registry.archivedSessionIds, 'unarchiveSession')
  await cleanupSet(registry.pinnedSessionIds, 'unpinSession')

  return removed
}

/**
 * Permanent deletion through DSH 0.4.0's built-in WorkspaceRegistry.deleteSession.
 *
 * The kernel now owns the whole transaction: its deletion set follows both
 * `subagent` and `side` children, it stops live sessions through the
 * `workspace/session-stop` event, takes SessionPersistence deletion
 * reservations (cross-process write locks), deletes stored history through
 * `reserveDeletion().delete()`, and drops workspace membership plus archive and
 * pin entries. The plugin only measures the targets beforehand (for the
 * receipt), calls that API, and clears the projection cache files afterwards.
 * @param {any} ctx - plugin context.
 * @param {any} registry - the workspaceRegistry service exposing deleteSession.
 * @param {any} persistence - the sessionPersistence service.
 * @param {string} sessionId - root session to delete.
 * @returns {Promise<object>} receipt compatible with the legacy path.
 */
async function deleteViaRegistry(ctx, registry, persistence, sessionId) {
  const predicted = [sessionId, ...(await collectDeletionDescendants(persistence, sessionId))]
  let bytes = 0
  let files = 0
  let closed = 0
  for (const id of predicted) {
    if (sessionIsLive(ctx, id)) closed += 1
    try {
      const located = await resolveSessionDir(persistence, id)
      if (located === undefined) continue
      const size = await measure(located.dir)
      bytes += size.bytes
      files += size.files
    } catch {
      /* sizing is advisory; the kernel deletion below is the authority */
    }
  }
  let ledgerDetached = 0
  try {
    const wanted = new Set(predicted)
    for (const workspace of Array.isArray(registry.list()) ? registry.list() : []) {
      for (const id of rawSessionIds(workspace)) {
        if (wanted.has(id)) ledgerDetached += 1
      }
    }
  } catch {
    /* receipt only */
  }

  let deletedIds
  try {
    deletedIds = await registry.deleteSession(sessionId)
  } catch (error) {
    if (!isActiveWriteHandleError(error)) {
      throw new Error(`删除失败：${error instanceof Error ? error.message : String(error)}`)
    }
    // DSH 0.4's workspace/session-stop cancels the turn but leaves the live
    // Agent's write handle open (the current session hits this every time).
    // Release the live holders ourselves; session/disposed then makes the JSONL
    // backend close the writer, and the kernel's transaction can take the lock.
    for (const target of liveDeletionTargets(ctx, sessionId, predicted)) {
      const outcome = await stopSession(ctx, target)
      if (outcome.wasLive && outcome.stopped !== true) {
        throw new Error(`删除失败：会话还在运行（${outcome.reason ?? '原因未知'}），未删除任何文件：${target}`)
      }
    }
    // The close drains and flushes asynchronously, so retry until the write
    // claim drops. Each retry is side-effect free while the claim is still held.
    const deadline = Date.now() + 8000
    let delay = 40
    for (;;) {
      try {
        deletedIds = await registry.deleteSession(sessionId)
        break
      } catch (retryError) {
        if (!isActiveWriteHandleError(retryError)) {
          throw new Error(`删除失败：${retryError instanceof Error ? retryError.message : String(retryError)}`)
        }
        if (Date.now() >= deadline) {
          throw new Error(`删除失败：写句柄 8 秒内没有释放（可能另一个 DSH 实例正打开这个会话）：${retryError instanceof Error ? retryError.message : String(retryError)}`)
        }
        await sleep(delay)
        delay = Math.min(delay * 2, 250)
      }
    }
  }
  if (!Array.isArray(deletedIds)) deletedIds = predicted

  let cacheRemoved = 0
  for (const id of deletedIds) {
    if (await removeProjectionCache(id)) cacheRemoved += 1
  }
  const cascaded = Math.max(0, deletedIds.length - 1)
  return {
    deleted: sessionId,
    bytes,
    files,
    ...(cascaded > 0 ? { cascaded } : {}),
    ...(closed > 0 ? { closed } : {}),
    ...(cacheRemoved > 0 ? { cacheRemoved } : {}),
    ...(ledgerDetached > 0 ? { ledgerDetached } : {}),
    deletedIds: [...deletedIds],
  }
}

/**
 * Build the `sessionDelete` service over a live (or stub) context.
 * @param {any} ctx - plugin context with `get(name)`.
 * @returns {{ deleteSession: (sessionId: string) => Promise<object> }} the service.
 */
export function createDeleteService(ctx) {
  /**
   * Permanently remove one stored session and the subagent sessions it owns.
   * Stops every live target first; aborts untouched when one refuses to stop.
   * @param {string} sessionId - the session to remove.
   * @returns {Promise<object>} receipt: bytes, files, cascaded, closed, cacheRemoved, ledgerDetached.
   */
  const deleteSession = async (sessionId) => {
      if (typeof sessionId !== 'string' || sessionId === '') {
        throw new Error('deleteSession requires a sessionId string')
      }
      const persistence = serviceOf(ctx, 'sessionPersistence')
      if (persistence === undefined || persistence === null || typeof persistence.stat !== 'function') {
        throw new Error('这个部署没有会话持久化服务，删不了')
      }
      // DSH 0.4.0+ owns permanent deletion in WorkspaceRegistry. Delegate to
      // that transaction instead of racing it with manual file removal.
      const nativeRegistry = serviceOf(ctx, 'workspaceRegistry')
      if (nativeRegistry !== null && nativeRegistry !== undefined && typeof nativeRegistry.deleteSession === 'function') {
        return await deleteViaRegistry(ctx, nativeRegistry, persistence, sessionId)
      }
      const descendants = await collectSubagentDescendants(persistence, sessionId)
      const targets = [sessionId, ...descendants]

      // Phase 1: stop everything live. Nothing is removed until every target is
      // quiet, so a refusal cannot leave a half-deleted family behind.
      let closed = 0
      for (const target of targets) {
        const outcome = await stopSession(ctx, target)
        if (outcome.wasLive && outcome.stopped !== true) {
          throw new Error(`有会话仍在运行，已中止，未删除任何文件：${target}（${outcome.reason ?? '原因未知'}）`)
        }
        if (outcome.wasLive) closed += 1
      }

      // Phase 2: remove artifacts, deepest first so a parent never outlives its
      // own children in the sidebar.
      let bytes = 0
      let files = 0
      let cacheRemoved = 0
      for (const target of [...descendants].reverse().concat(sessionId)) {
        const removed = await removeOne(ctx, persistence, target)
        bytes += removed.bytes
        files += removed.files
        if (removed.cacheRemoved) cacheRemoved += 1
      }

      // Phase 3: bookkeeping, now that every log is gone.
      const ledgerDetached = await detachFromWorkspaces(ctx, targets)
      const registry = serviceOf(ctx, 'workspaceRegistry')
      for (const target of targets) {
        for (const verb of ['unarchiveSession', 'unpinSession']) {
          try {
            if (registry !== undefined && registry !== null && typeof registry[verb] === 'function') {
              await registry[verb](target)
            }
          } catch {
            /* stale ids are harmless; a registry failure must not fail the delete */
          }
        }
      }

      return {
        deleted: sessionId,
        bytes,
        files,
        ...(descendants.length > 0 ? { cascaded: descendants.length } : {}),
        ...(closed > 0 ? { closed } : {}),
        ...(cacheRemoved > 0 ? { cacheRemoved } : {}),
        ...(ledgerDetached > 0 ? { ledgerDetached } : {}),
      }
  }

  /**
   * Read one session's title and last messages, for the confirm dialog.
   * @param {string} sessionId - session to inspect.
   * @returns {Promise<object>} preview payload.
   */
  const preview = async (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') throw new Error('preview requires a sessionId string')
    const persistence = serviceOf(ctx, 'sessionPersistence')
    if (persistence === undefined || persistence === null || typeof persistence.stat !== 'function') {
      throw new Error('这个部署没有会话持久化服务，预览不了')
    }
    const located = await resolveSessionDir(persistence, sessionId)
    if (located === undefined) throw new Error('找不到这个会话的记录')
    const filePath = located.filePath ?? await canonicalLogFile(located.dir)
    if (filePath === undefined) throw new Error('找不到这个会话的日志文件')
    const size = await measure(located.dir)
    const descendants = await collectSubagentDescendants(persistence, sessionId)
    const registry = serviceOf(ctx, 'workspaceRegistry')
    const native = registry !== null && registry !== undefined && typeof registry.deleteSession === 'function'
    const related = native ? await collectDeletionDescendants(persistence, sessionId) : descendants
    const log = await readSessionLog(filePath)
    const header = located.header ?? {}
    return {
      id: sessionId,
      title: log.title,
      cwd: header.cwd ?? '',
      createdAt: header.createdAt ?? null,
      bytes: size.bytes,
      files: size.files,
      subagents: descendants,
      related,
      native,
      totalMessages: log.totalMessages,
      highlights: log.highlights,
    }
  }

  /**
   * List deletable sessions grouped by workspace, with sizes and subagent counts.
   * Reads one projection-cache file per row instead of every log.
   * @returns {Promise<object>} groups: workspace rows first, then ungrouped.
   */
  const listSessions = async () => {
    const persistence = serviceOf(ctx, 'sessionPersistence')
    if (persistence === undefined || persistence === null || typeof persistence.list !== 'function') {
      throw new Error('这个部署没有会话持久化服务，列不出来')
    }
    let snapshots
    try {
      snapshots = await persistence.list()
    } catch (error) {
      throw new Error(`读不到会话列表：${error instanceof Error ? error.message : String(error)}`)
    }
    const registry = serviceOf(ctx, 'workspaceRegistry')
    let workspaces = []
    try {
      workspaces = typeof registry?.list === 'function' ? registry.list() : []
    } catch {
      workspaces = []
    }
    const native = registry !== null && registry !== undefined && typeof registry.deleteSession === 'function'
    const workspaceRows = (Array.isArray(workspaces) ? workspaces : []).map((workspace) => {
      const path = workspaceMainPath(registry, workspace)
      return {
        workspaceId: String(workspace.id ?? ''),
        title: typeof workspace.title === 'string' ? workspace.title : '',
        path,
        key: pathKey(path),
        memberIds: rawSessionIds(workspace),
      }
    })
    // DSH 0.4.0 groups by durable workspace membership, not by session cwd;
    // the membership map works for both generations.
    const ownerOf = new Map()
    for (const workspace of workspaceRows) {
      for (const id of workspace.memberIds) {
        if (!ownerOf.has(id)) ownerOf.set(id, workspace.workspaceId)
      }
    }
    const relatedOrigins = native ? new Set(['subagent', 'side']) : new Set(['subagent'])
    const subagentsOf = new Map()
    const relatedOf = new Map()
    for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
      const header = snapshot?.header ?? {}
      if (typeof header.parentSession !== 'string') continue
      if (header.origin === 'subagent') {
        subagentsOf.set(header.parentSession, (subagentsOf.get(header.parentSession) ?? 0) + 1)
      }
      if (relatedOrigins.has(header.origin)) {
        relatedOf.set(header.parentSession, (relatedOf.get(header.parentSession) ?? 0) + 1)
      }
    }
    const groups = new Map()
    for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
      const header = snapshot?.header ?? {}
      if (header.origin === 'subagent') continue
      if (typeof header.id !== 'string' || header.id === '') continue
      const dir = snapshot.location?.path !== undefined
        ? dirname(snapshot.location.path)
        : sessionLogDirOf({ id: header.id, cwd: header.cwd })
      if (dir === undefined) continue
      let size = { bytes: 0, files: 0 }
      try {
        size = await measure(dir)
      } catch {
        /* a session whose directory cannot be read still lists, at 0 bytes */
      }
      const title = await titleFromProjectionCache(header.id)
      const ownerId = ownerOf.get(header.id)
      const owner = ownerId === undefined ? undefined : workspaceRows.find((workspace) => workspace.workspaceId === ownerId)
      const groupKey = owner?.workspaceId ?? 'ungrouped'
      if (!groups.has(groupKey)) {
        groups.set(groupKey, {
          workspaceId: owner?.workspaceId ?? null,
          title: owner?.title ?? '未分组',
          path: owner?.path ?? '',
          sessions: [],
          bytes: 0,
        })
      }
      const group = groups.get(groupKey)
      const row = {
        id: header.id,
        title,
        cwd: header.cwd ?? '',
        createdAt: header.createdAt ?? null,
        bytes: size.bytes,
        files: size.files,
        subagents: subagentsOf.get(header.id) ?? 0,
        related: relatedOf.get(header.id) ?? 0,
      }
      group.sessions.push(row)
      group.bytes += row.bytes
    }
    for (const group of groups.values()) {
      group.sessions.sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0))
    }
    const ordered = [...workspaceRows.map((workspace) => groups.get(workspace.workspaceId)).filter(Boolean)]
    if (groups.has('ungrouped')) ordered.push(groups.get('ungrouped'))
    return {
      groups: ordered,
      totalSessions: ordered.reduce((sum, group) => sum + group.sessions.length, 0),
      totalBytes: ordered.reduce((sum, group) => sum + group.bytes, 0),
    }
  }

  /**
   * Delete several sessions, one transaction per session.
   * @param {readonly string[]} sessionIds - targets.
   * @returns {Promise<{ deleted: string[], failed: Array<{id: string, reason: string}>, bytes: number, cascaded: number }>} summary.
   */
  const deleteMany = async (sessionIds) => {
    if (!Array.isArray(sessionIds) || sessionIds.length === 0) throw new Error('deleteMany requires a non-empty sessionIds array')
    const unique = [...new Set(sessionIds.filter((id) => typeof id === 'string' && id !== ''))]
    const deleted = []
    const failed = []
    let bytes = 0
    let cascaded = 0
    for (const id of unique) {
      try {
        const receipt = await deleteSession(id)
        deleted.push(id)
        bytes += receipt.bytes ?? 0
        cascaded += receipt.cascaded ?? 0
      } catch (error) {
        failed.push({ id, reason: error instanceof Error ? error.message : String(error) })
      }
    }
    return { deleted, failed, bytes, cascaded }
  }

  return { deleteSession, deleteMany, preview, listSessions }
}
