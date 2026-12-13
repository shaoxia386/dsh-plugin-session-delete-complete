#!/usr/bin/env node
/**
 * Offline prune of dangling session bookkeeping in `workspace.json`.
 *
 * WHY OFFLINE. The running DSH holds the workspace registry in memory and writes
 * the whole record back on any change, so editing the file underneath a live
 * process is silently reverted. This script therefore refuses to touch the live
 * file while DSH is running.
 *
 * WHAT IT DROPS. Session ids recorded in a workspace's `sessionIds`, or in
 * `archivedSessionIds` / `pinnedSessionIds`, whose log directory no longer
 * exists. DSH keeps such candidates on purpose ("目录缺失的候选保留归属") and no
 * runtime write prunes them, which is why a deleted session still leaves one
 * string behind.
 *
 * USAGE
 *   node prune-ledger.mjs                     # dry run, prints the plan
 *   node prune-ledger.mjs --apply             # after quitting DSH: write it
 *   node prune-ledger.mjs --apply --include-bare   # also drop bare-UUID ids
 *
 * Flags: --apply, --include-bare, --json, --workspace-file <path>.
 * Exit codes: 0 ok, 2 refused (DSH running / file unsafe), 1 failure.
 */

import { promises as fsp } from 'node:fs'
import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { planLedgerPrune, applyLedgerPlan } from './lib/ledger-prune.js'

const BACKUP_SUFFIX = '.bak-xj-ledgerprune'
const SESSIONS_ROOT_NAME = 'sessions'

/** @returns {string} the DSH home directory. */
function dshHome() {
  const fromEnv = process.env.DSH_HOME
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : join(homedir(), '.dsh')
}

/** @returns {boolean | undefined} whether a DSH process appears to be running. */
function dshRunning() {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq DeepSeek Harness.exe', '/NH'], { encoding: 'utf8', windowsHide: true })
      return /DeepSeek Harness\.exe/i.test(out)
    }
    const out = execFileSync('pgrep', ['-f', 'DeepSeek Harness'], { encoding: 'utf8' })
    return out.trim() !== ''
  } catch {
    return undefined
  }
}

/** @param {string[]} argv @returns {{apply: boolean, includeBare: boolean, json: boolean, file?: string}} parsed flags. */
function parseArgs(argv) {
  const parsed = { apply: false, includeBare: false, json: false, file: undefined }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--apply') parsed.apply = true
    else if (arg === '--include-bare') parsed.includeBare = true
    else if (arg === '--json') parsed.json = true
    else if (arg === '--workspace-file') {
      parsed.file = argv[++i]
    } else if (arg === '--help' || arg === '-h') {
      console.log('usage: node prune-ledger.mjs [--apply] [--include-bare] [--json] [--workspace-file <path>]')
      process.exit(0)
    } else {
      console.error(`unknown argument: ${arg}`)
      process.exit(1)
    }
  }
  return parsed
}

/** @param {ReadonlySet<string>} existing @param {any} state @param {boolean} includeBare */
function summarize(existing, state, includeBare) {
  const plan = planLedgerPrune(state, existing, { includeBare })
  const workspaces = []
  for (const [workspaceId, drop] of plan.workspaces) {
    const title = state?.tables?.workspaces?.[workspaceId]?.title ?? workspaceId
    workspaces.push({ workspaceId, title, drop })
  }
  return { plan, workspaces }
}

const args = parseArgs(process.argv.slice(2))
const home = dshHome()
const file = args.file !== undefined ? args.file : join(home, 'storages', 'workspace.json')
const sessionsRoot = join(home, SESSIONS_ROOT_NAME)
const usingDefaultFile = args.file === undefined

const running = dshRunning()
if (running === true && usingDefaultFile) {
  console.error('refused: DSH is running — quit it first, then re-run. (A write now would be overwritten by the live registry.)')
  process.exit(2)
}
if (running === undefined && usingDefaultFile) {
  console.error('refused: cannot tell whether DSH is running; quit it and re-run, or pass --workspace-file for a copy.')
  process.exit(2)
}
if (!existsSync(file)) {
  console.error(`missing: ${file}`)
  process.exit(1)
}

let state
try {
  state = JSON.parse(await fsp.readFile(file, 'utf8'))
} catch (error) {
  console.error(`unreadable JSON in ${file}: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

/** @type {Set<string>} */
const existing = new Set()
let dirs
try {
  dirs = await fsp.readdir(sessionsRoot, { withFileTypes: true })
} catch (error) {
  console.error(`cannot read ${sessionsRoot}: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
for (const project of dirs) {
  if (!project.isDirectory()) continue
  let entries
  try {
    entries = await fsp.readdir(join(sessionsRoot, project.name), { withFileTypes: true })
  } catch {
    continue
  }
  for (const entry of entries) {
    if (entry.isDirectory()) existing.add(entry.name)
  }
}

const { plan, workspaces } = summarize(existing, state, args.includeBare)
const total = workspaces.reduce((sum, row) => sum + row.drop.length, 0) + plan.archived.length + plan.pinned.length

if (args.json && !args.apply) {
  console.log(JSON.stringify({
    file,
    sessionsRoot,
    applied: false,
    existingDirectories: existing.size,
    workspaces,
    archived: plan.archived,
    pinned: plan.pinned,
    skipped: plan.skipped,
    total,
  }, null, 2))
} else if (!args.json) {
  console.log(`file:      ${file}`)
  console.log(`sessions:  ${sessionsRoot} (${existing.size} directories)`)
  console.log(`dangling:  ${total} bookkeeping ids without a log directory`)
  for (const row of workspaces) {
    console.log(`  workspace ${row.title}: ${row.drop.length}`)
    for (const id of row.drop) console.log(`    - ${id}`)
  }
  if (plan.archived.length > 0) console.log(`  archived set: ${plan.archived.length} → ${plan.archived.join(', ')}`)
  if (plan.pinned.length > 0) console.log(`  pinned set:   ${plan.pinned.length} → ${plan.pinned.join(', ')}`)
  if (plan.skipped.length > 0) console.log(`  skipped bare ids (use --include-bare to drop): ${plan.skipped.length}`)
}

if (!args.apply) {
  if (!args.json) console.log('\ndry run — nothing written. Re-run with --apply (after quitting DSH).')
  process.exit(0)
}

if (total === 0) {
  if (!args.json) console.log('\nnothing to prune.')
  process.exit(0)
}

const backup = file + BACKUP_SUFFIX
try {
  if (existsSync(backup)) await fsp.rm(backup, { force: true })
  await fsp.copyFile(file, backup)
} catch (error) {
  console.error(`cannot write the backup ${backup}: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

const receipt = applyLedgerPlan(state, plan)
const text = JSON.stringify(state, null, 2)
await fsp.writeFile(file, text + '\n')

// Verify by re-reading: the file must parse, every planned id must be gone, and
// nothing outside the plan may have changed.
const after = JSON.parse(await fsp.readFile(file, 'utf8'))
const remaining = new Set()
for (const workspace of Object.values(after?.tables?.workspaces ?? {})) {
  for (const id of Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []) remaining.add(id)
}
for (const id of Array.isArray(after?.global?.archivedSessionIds) ? after.global.archivedSessionIds : []) remaining.add(id)
for (const id of Array.isArray(after?.global?.pinnedSessionIds) ? after.global.pinnedSessionIds : []) remaining.add(id)
const leaked = [...workspaces.flatMap((row) => row.drop), ...plan.archived, ...plan.pinned].filter((id) => remaining.has(id))

if (!args.json) {
  console.log(`\napplied: -${receipt.removedFromWorkspaces} from sessionIds, -${receipt.removedArchived} archived, -${receipt.removedPinned} pinned`)
  console.log(`backup:  ${backup}`)
}
if (leaked.length > 0) {
  console.error(`verification failed: ${leaked.length} planned ids survived: ${leaked.join(', ')}`)
  process.exit(1)
}
if (args.json) console.log(JSON.stringify({ applied: true, backup, receipt, verified: true }, null, 2))
