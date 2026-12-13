// Unit tests for the offline ledger prune (pure planner) plus one CLI run on a copy.
// Run: node _test/ledger-prune.test.mjs
import { promises as fsp } from 'node:fs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { planLedgerPrune, applyLedgerPlan } from '../lib/ledger-prune.js'

const results = []
const check = (name, ok, extra = '') => results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ← ' + extra : ''}`)

const alive = 'session-alive-0001'
const gone = 'session-gone-0002'
const bare = 'a7776306-c997-42e4-a5f8-0ee0802cba3b'

const state = {
  unit: { name: 'workspace', version: 2 },
  global: {
    initialized: true,
    workspaceIds: ['w1'],
    archivedSessionIds: [gone, alive],
    pinnedSessionIds: [bare, alive],
  },
  tables: { workspaces: { w1: { title: '杂项', path: 'D:\\x', sessionIds: [alive, gone, bare] } } },
}
const existing = new Set([alive])

const plan = planLedgerPrune(structuredClone(state), existing, {})
check('plans the missing session id', plan.workspaces.get('w1')?.join(',') === gone, JSON.stringify([...plan.workspaces]))
check('keeps the existing session id', plan.kept.includes(alive))
check('archived set drops only the dangling one', plan.archived.join(',') === gone, plan.archived.join(','))
check('pinned set keeps the bare id by default', plan.pinned.length === 0, plan.pinned.join(','))
check('bare uuid is skipped, not dropped', plan.skipped.join(',') === bare, plan.skipped.join(','))

const withBare = planLedgerPrune(structuredClone(state), existing, { includeBare: true })
check('--include-bare also plans the bare id', withBare.workspaces.get('w1')?.sort().join(',') === [gone, bare].sort().join(','), [...withBare.workspaces.values()].flat().join(','))
check('--include-bare also drops it from pinned', withBare.pinned.join(',') === bare, withBare.pinned.join(','))

const mutated = structuredClone(state)
const receipt = applyLedgerPlan(mutated, plan)
check('apply removes from sessionIds', mutated.tables.workspaces.w1.sessionIds.join(',') === `${alive},${bare}`, mutated.tables.workspaces.w1.sessionIds.join(','))
check('apply removes from archived', mutated.global.archivedSessionIds.join(',') === alive, mutated.global.archivedSessionIds.join(','))
check('apply leaves pinned untouched', mutated.global.pinnedSessionIds.length === 2)
check('apply reports counts', receipt.removedFromWorkspaces === 1 && receipt.removedArchived === 1 && receipt.removedPinned === 0, JSON.stringify(receipt))
check('apply leaves other state untouched', mutated.unit.name === 'workspace' && mutated.global.workspaceIds.length === 1)

// --- CLI run against a copy (never the live file) -------------------------
const home = await fsp.mkdtemp(join(tmpdir(), 'xj-prune-home-'))
const sessionsDir = join(home, 'sessions', '--proj--', alive)
await fsp.mkdir(sessionsDir, { recursive: true })
await fsp.writeFile(join(sessionsDir, 'session.v4.jsonl.zstd'), 'x')
await fsp.mkdir(join(home, 'storages'), { recursive: true })
const copy = join(home, 'storages', 'workspace-copy.json')
await fsp.writeFile(copy, JSON.stringify(state, null, 2))

const script = fileURLToPath(new URL('../prune-ledger.mjs', import.meta.url))
const env = { ...process.env, DSH_HOME: home }
const dry = execFileSync(process.execPath, [script, '--workspace-file', copy, '--json'], { env, encoding: 'utf8' })
const dryPlan = JSON.parse(dry)
check('dry run reports the dangling id once per list', dryPlan.total === 2 && dryPlan.applied === false, String(dryPlan.total))
check('dry run writes nothing', JSON.parse(await fsp.readFile(copy, 'utf8')).tables.workspaces.w1.sessionIds.length === 3)

const appliedOut = JSON.parse(execFileSync(process.execPath, [script, '--workspace-file', copy, '--apply', '--json'], { env, encoding: 'utf8' }))
check('apply reports success and verification', appliedOut.applied === true && appliedOut.verified === true, JSON.stringify(appliedOut))
check('apply made the backup', existsSync(copy + '.bak-xj-ledgerprune'))
const finalState = JSON.parse(await fsp.readFile(copy, 'utf8'))
check('apply removed the dangling id from the copy', !finalState.tables.workspaces.w1.sessionIds.includes(gone), finalState.tables.workspaces.w1.sessionIds.join(','))
check('apply kept the live session and the bare id', finalState.tables.workspaces.w1.sessionIds.join(',') === `${alive},${bare}`, finalState.tables.workspaces.w1.sessionIds.join(','))

await fsp.rm(home, { recursive: true, force: true })
console.log(results.join('\n'))
process.exit(results.some((line) => line.startsWith('FAIL')) ? 1 : 0)
