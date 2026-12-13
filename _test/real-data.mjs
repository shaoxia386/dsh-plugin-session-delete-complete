// Real-data validation: decode actual Session logs, compare the digest against
// the projection cache, and exercise preview()/listSessions() over real files.
// Run: node _test/real-data.mjs
import { promises as fsp } from 'node:fs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const home = process.env.DSH_HOME ?? 'C:\\Users\\renbi\\.dsh'
const sessionsRoot = join(home, 'sessions')
const cacheDir = join(home, 'storages', 'session_projcache', 'sessions')

const { readSessionLog, decodeZstdFrames } = await import('../lib/session-log.js')
const { createDeleteService } = await import('../lib/delete-service.js')

const results = []
const check = (name, ok, extra = '') => results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ← ' + extra : ''}`)

/** Find every session directory on disk. */
const found = []
for (const project of await fsp.readdir(sessionsRoot, { withFileTypes: true })) {
  if (!project.isDirectory()) continue
  for (const entry of await fsp.readdir(join(sessionsRoot, project.name), { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith('session-')) {
      found.push({ id: entry.name, dir: join(sessionsRoot, project.name, entry.name), cwd: join(sessionsRoot, project.name) })
    }
  }
}
check('disk scan finds sessions', found.length > 100, `${found.length} dirs`)

/** Read the title the projection cache stores. */
async function cachedTitle(id) {
  try {
    const text = await fsp.readFile(join(cacheDir, `${id}.json`), 'utf8')
    const match = /"title"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text)
    if (match === null) return ''
    try { return JSON.parse(`"${match[1]}"`) } catch { return match[1] }
  } catch {
    return ''
  }
}

/** First frame's header values, for a cwd/createdAt without decoding everything. */
async function headerOf(file) {
  const raw = await fsp.readFile(file)
  const text = decodeZstdFrames(raw)
  const first = text.split('\n').find((line) => line !== '')
  try {
    const event = JSON.parse(first)
    return { cwd: event?.data?.identity?.cwd ?? event?.data?.cwd, createdAt: event?.data?.identity?.createdAt }
  } catch {
    return {}
  }
}

/** Pick a spread: the current session, the biggest, and the smallest. */
const sizes = []
for (const session of found) {
  const files = await fsp.readdir(session.dir)
  const log = files.find((name) => /^session\.v\d+\.jsonl(\.zstd)?$/.test(name))
  if (log === undefined) continue
  const stat = await fsp.stat(join(session.dir, log))
  sizes.push({ ...session, file: join(session.dir, log), bytes: stat.size })
}
sizes.sort((left, right) => right.bytes - left.bytes)
const picks = [sizes[0], sizes[Math.floor(sizes.length / 2)], sizes[sizes.length - 1]].filter(Boolean)
check('picked a spread of real logs', picks.length === 3, picks.map((p) => `${p.id}:${p.bytes}`).join(' '))

let titleMatches = 0
let digestOk = 0
for (const pick of picks) {
  const log = await readSessionLog(pick.file, {})
  const cached = await cachedTitle(pick.id)
  if (cached === '' || log.title === cached) titleMatches += 1
  const questions = Array.isArray(log.highlights?.questions) ? log.highlights.questions : []
  const bounded = questions.every((question) => typeof question.text === 'string' && question.text.length <= 120)
  if (bounded && Number.isInteger(log.totalMessages) && log.totalMessages >= questions.length) digestOk += 1
  results.push(`INFO  ${pick.id}: events=${log.events} messages=${log.totalMessages} questions=${questions.length} title=${JSON.stringify(log.title)}`)
}
check('decoded titles agree with the projection cache', titleMatches === picks.length, `${titleMatches}/${picks.length}`)
check('digests respect the shape limits', digestOk === picks.length, `${digestOk}/${picks.length}`)

// preview() over real files, through a stub context that mirrors the seam
const byId = new Map(sizes.map((session) => [session.id, session]))
const persistence = {
  async stat(sessionId) {
    const hit = byId.get(sessionId)
    if (hit === undefined) return undefined
    const header = await headerOf(hit.file)
    return { header: { id: sessionId, ...header }, location: { kind: 'jsonl', path: hit.file } }
  },
  async list() {
    const out = []
    for (const session of sizes) {
      const header = await headerOf(session.file)
      out.push({ header: { id: session.id, ...header }, location: { kind: 'jsonl', path: session.file } })
    }
    return out
  },
}
const registry = {
  list: () => [{
    id: 'w-hybrid',
    title: '杂项',
    path: 'D:\\alist\\杂项',
    get sessionIds() { return [] },
    get record() { return { path: 'D:\\alist\\杂项', sessionIds: [], title: '杂项' } },
    async detachSession() {},
    async attachSession() {},
  }],
  async unarchiveSession() {},
  async unpinSession() {},
}
const ctx = { get: (name) => (name === 'sessionPersistence' ? persistence : name === 'workspaceRegistry' ? registry : { get: () => undefined }) }
const service = createDeleteService(ctx)

const preview = await service.preview(picks[0].id)
check('preview over a real log returns a digest', typeof preview.highlights?.lastAnswer?.text === 'string' || Array.isArray(preview.highlights?.questions), JSON.stringify(preview.highlights).slice(0, 120))
check('preview bytes match the on-disk log', preview.bytes >= picks[0].bytes, `${preview.bytes} vs ${picks[0].bytes}`)
check('preview payload stays small', JSON.stringify(preview).length < 4000, `${JSON.stringify(preview).length} bytes of JSON`)

const listing = await service.listSessions()
check('listing reads every real session', listing.totalSessions === sizes.length, `${listing.totalSessions}/${sizes.length}`)
check('listing reports real bytes', listing.totalBytes > 0, String(listing.totalBytes))
check('listing rows carry ids and sizes', listing.groups.every((group) => group.sessions.every((row) => typeof row.id === 'string' && typeof row.bytes === 'number')))

console.log(results.join('\n'))
process.exit(results.some((line) => line.startsWith('FAIL')) ? 1 : 0)
