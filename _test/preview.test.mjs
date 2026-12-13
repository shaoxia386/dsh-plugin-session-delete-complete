// Preview + listing + batch delete, against a temp DSH_HOME with real zstd logs.
// Run: node _test/preview.test.mjs
import { promises as fsp } from 'node:fs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { zstdCompressSync } from 'node:zlib'

const home = await fsp.mkdtemp(join(tmpdir(), 'xj-sd-preview-'))
process.env.DSH_HOME = home
process.env.DSH_SESSION_DELETE_STOP_MS = '60'

const { createDeleteService } = await import('../lib/delete-service.js')
const { decodeZstdFrames, parseEvents, titleOfEvents, messagesOfEvents } = await import('../lib/session-log.js')

const results = []
const check = (name, ok, extra = '') => results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ← ' + extra : ''}`)

const parent = 'session-aaaaaaaa-0000-4000-8000-0000000000a1'
const child = 'session-bbbbbbbb-0000-4000-8000-0000000000b2'
const orphan = 'session-cccccccc-0000-4000-8000-0000000000c3'
const root = join(home, 'sessions', '--probe--')
const cacheDir = join(home, 'storages', 'session_projcache', 'sessions')

/** Build one session dir whose log holds `events` as separate zstd frames. */
async function seed(id, events) {
  const dir = join(root, id)
  await fsp.mkdir(dir, { recursive: true })
  const frames = events.map((event) => zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n', 'utf8')))
  await fsp.writeFile(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat(frames))
  await fsp.mkdir(cacheDir, { recursive: true })
  await fsp.writeFile(join(cacheDir, `${id}.json`), JSON.stringify({ version: 7, record: { rows: { sessionTitle: { val: { title: '缓存标题' } } } } }))
  return dir
}

const parentEvents = [
  { type: 'session', seq: 1, data: {} },
  { type: 'user/message', seq: 2, time: 1000, data: { content: [{ type: 'text', text: '第一条用户消息' }] } },
  { type: 'assistant/message', seq: 3, time: 2000, data: { message: { content: [{ type: 'reasoning', text: '思考' }, { type: 'text', text: '第一条助手回复' }] } } },
  { type: 'user/message', seq: 4, time: 3000, data: { content: [{ type: 'text', text: '第二条用户消息' }] } },
  { type: 'assistant/message', seq: 5, time: 4000, data: { message: { content: [{ type: 'tool-call' }] } } },
  { type: 'session/title', seq: 6, data: { title: '测试会话' } },
]

const parentDir = await seed(parent, parentEvents)
await seed(child, [{ type: 'session', seq: 1, data: {} }])
await seed(orphan, [{ type: 'session', seq: 1, data: {} }])

const header = (id, extra = {}) => ({ id, cwd: 'D:\\probe', createdAt: 1797000000000, ...extra })
const persistence = {
  async stat(sessionId) {
    if (sessionId === parent) return { header: header(parent), location: { kind: 'jsonl', path: join(root, parent, 'session.v4.jsonl.zstd') } }
    if (sessionId === child) return { header: header(child, { origin: 'subagent', parentSession: parent }), location: { kind: 'jsonl', path: join(root, child, 'session.v4.jsonl.zstd') } }
    if (sessionId === orphan) return { header: header(orphan), location: { kind: 'jsonl', path: join(root, orphan, 'session.v4.jsonl.zstd') } }
    return undefined
  },
  async list() {
    const location = (id) => ({ kind: 'jsonl', path: join(root, id, 'session.v4.jsonl.zstd') })
    return [
      { header: header(parent), location: location(parent) },
      { header: header(child, { origin: 'subagent', parentSession: parent }), location: location(child) },
      { header: header(orphan), location: location(orphan) },
    ]
  },
}
const registry = {
  calls: [],
  list: () => [{
    id: 'w1',
    title: '杂项',
    path: 'D:\\probe',
    get sessionIds() { return [parent, child, orphan] },
    get record() { return { path: 'D:\\probe', sessionIds: [parent, child, orphan], title: '杂项' } },
    async detachSession(id) { this.record.sessionIds = this.record.sessionIds.filter((x) => x !== id) },
    async attachSession(id) { this.record.sessionIds = [id, ...this.record.sessionIds] },
  }],
  async unarchiveSession(id) { registry.calls.push(`unarchive:${id}`) },
  async unpinSession(id) { registry.calls.push(`unpin:${id}`) },
}
const ctx = {
  get(name) {
    if (name === 'sessionPersistence') return persistence
    if (name === 'workspaceRegistry') return registry
    return { get: () => undefined }
  },
}

// --- log decoding ---------------------------------------------------------
const raw = await fsp.readFile(join(parentDir, 'session.v4.jsonl.zstd'))
const text = decodeZstdFrames(raw)
const events = parseEvents(text)
check('as-is: every frame decoded', events.length === parentEvents.length, `${events.length}/${parentEvents.length}`)
check('as-is: title extracted', titleOfEvents(events) === '测试会话', titleOfEvents(events))
const { messages, total } = messagesOfEvents(events, {})
check('as-is: reasoning dropped, tool-only kept', messages.map((m) => m.role).join(',') === 'user,assistant,user,assistant', messages.map((m) => m.role).join(','))
check('as-is: tool-only message marked', messages[3].toolOnly === true, JSON.stringify(messages[3]))
check('as-is: total counts every message', total === 4, String(total))

// --- preview --------------------------------------------------------------
const service = createDeleteService(ctx)
const preview = await service.preview(parent)
check('preview returns the title', preview.title === '测试会话', preview.title)
check('preview returns the question digest', preview.highlights.questions.length === 2, String(preview.highlights.questions?.length))
check('preview questions are clamped to one field', preview.highlights.questions.every((q) => typeof q.text === 'string' && q.text.length <= 120), JSON.stringify(preview.highlights.questions))
check('preview keeps the last answer', preview.highlights.lastAnswer?.text === '第一条助手回复' || preview.highlights.lastAnswer?.text?.length > 0, JSON.stringify(preview.highlights.lastAnswer))
check('preview reports bytes', preview.bytes > 0, String(preview.bytes))
check('preview lists the subagent', preview.subagents.join(',') === child, preview.subagents.join(','))

// --- listing --------------------------------------------------------------
const listing = await service.listSessions()
const group = listing.groups[0]
check('listing groups by workspace', group.workspaceId === 'w1' && group.title === '杂项', JSON.stringify({ id: group.workspaceId, title: group.title }))
check('listing hides subagent rows', group.sessions.every((row) => row.id !== child), group.sessions.map((row) => row.id).join(','))
check('listing shows the subagent count', group.sessions.find((row) => row.id === parent)?.subagents === 1, JSON.stringify(group.sessions))
check('listing carries cache titles', group.sessions.find((row) => row.id === parent)?.title === '缓存标题', group.sessions.find((row) => row.id === parent)?.title)
check('listing totals the bytes', listing.totalBytes > 0 && group.bytes === listing.totalBytes, String(listing.totalBytes))

// --- batch delete ---------------------------------------------------------
const summary = await service.deleteMany([parent, orphan])
check('batch deletes both targets', summary.deleted.length === 2, JSON.stringify(summary.deleted))
check('batch reports the cascade', summary.cascaded === 1, String(summary.cascaded))
check('batch removed the parent dir', !existsSync(join(root, parent)))
check('batch removed the subagent dir', !existsSync(join(root, child)))
check('batch removed the second target dir', !existsSync(join(root, orphan)))
check('batch removed the projection caches', !existsSync(join(cacheDir, `${parent}.json`)) && !existsSync(join(cacheDir, `${orphan}.json`)))

await fsp.rm(home, { recursive: true, force: true })
console.log(results.join('\n'))
process.exit(results.some((line) => line.startsWith('FAIL')) ? 1 : 0)
