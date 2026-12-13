/**
 * Pure planning for the offline ledger prune: given a parsed `workspace.json`
 * and the set of session directory names that actually exist, decide which
 * bookkeeping ids to drop.
 *
 * Kept pure so it can be unit-tested without touching the live storage file.
 */

/**
 * @typedef {object} LedgerPlan
 * @property {Map<string, string[]>} workspaces - workspace id → ids to drop from `sessionIds`.
 * @property {string[]} archived - ids to drop from `archivedSessionIds`.
 * @property {string[]} pinned - ids to drop from `pinnedSessionIds`.
 * @property {string[]} skipped - dangling ids deliberately kept (bare UUIDs).
 * @property {string[]} kept - ids that still have a directory.
 */

/**
 * Plan the removal of dangling session bookkeeping.
 *
 * A "dangling" id is recorded in the registry but has no session directory on
 * disk. DSH keeps such candidates on purpose ("目录缺失的候选保留归属"), so no
 * runtime write removes them; this offline pass does.
 *
 * Bare UUID ids (no `session-` prefix) are subagent-style entries that never had
 * a log directory of their own. They are skipped unless `includeBare` is set,
 * because removing them is not what "the session was deleted" means.
 *
 * @param {any} state - parsed `workspace.json`.
 * @param {ReadonlySet<string>} existing - session directory names present on disk.
 * @param {{ includeBare?: boolean }} [options] - pruning policy.
 * @returns {LedgerPlan} what to drop, without mutating `state`.
 */
export function planLedgerPrune(state, existing, options = {}) {
  const includeBare = options.includeBare === true
  const workspaces = new Map()
  const archived = []
  const pinned = []
  const skipped = []
  const kept = []
  if (state === null || typeof state !== 'object') return { workspaces, archived, pinned, skipped, kept }

  /** @param {unknown} id - candidate session id. */
  const isDangling = (id) => typeof id === 'string' && id !== '' && !existing.has(id)
  /** @param {unknown} id - candidate session id. */
  const isPrunable = (id) => isDangling(id) && (includeBare || id.startsWith('session-'))

  const tables = state.tables ?? {}
  const rows = tables.workspaces ?? {}
  for (const [workspaceId, workspace] of Object.entries(rows)) {
    const ids = Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []
    const drop = []
    for (const id of ids) {
      if (existing.has(id)) {
        kept.push(id)
        continue
      }
      if (!isPrunable(id)) {
        if (typeof id === 'string' && id !== '') skipped.push(id)
        kept.push(id)
        continue
      }
      drop.push(id)
    }
    if (drop.length > 0) workspaces.set(workspaceId, drop)
  }

  const global = state.global ?? {}
  for (const id of Array.isArray(global.archivedSessionIds) ? global.archivedSessionIds : []) {
    if (isPrunable(id)) archived.push(id)
  }
  for (const id of Array.isArray(global.pinnedSessionIds) ? global.pinnedSessionIds : []) {
    if (isPrunable(id)) pinned.push(id)
  }

  return { workspaces, archived, pinned, skipped, kept }
}

/**
 * Apply one plan in place, returning a short receipt.
 * @param {any} state - parsed `workspace.json`; mutated.
 * @param {LedgerPlan} plan - result of {@link planLedgerPrune}.
 * @returns {{ removedFromWorkspaces: number, removedArchived: number, removedPinned: number }} counts.
 */
export function applyLedgerPlan(state, plan) {
  let removedFromWorkspaces = 0
  const tables = state.tables ?? {}
  const rows = tables.workspaces ?? {}
  for (const [workspaceId, drop] of plan.workspaces) {
    const workspace = rows[workspaceId]
    if (workspace === undefined || !Array.isArray(workspace.sessionIds)) continue
    const dropSet = new Set(drop)
    const next = workspace.sessionIds.filter((id) => {
      const remove = dropSet.has(id)
      if (remove) removedFromWorkspaces += 1
      return !remove
    })
    workspace.sessionIds = next
  }
  const global = state.global ?? {}
  if (Array.isArray(global.archivedSessionIds)) {
    const dropSet = new Set(plan.archived)
    global.archivedSessionIds = global.archivedSessionIds.filter((id) => !dropSet.has(id))
  }
  if (Array.isArray(global.pinnedSessionIds)) {
    const dropSet = new Set(plan.pinned)
    global.pinnedSessionIds = global.pinnedSessionIds.filter((id) => !dropSet.has(id))
  }
  return {
    removedFromWorkspaces,
    removedArchived: plan.archived.length,
    removedPinned: plan.pinned.length,
  }
}
