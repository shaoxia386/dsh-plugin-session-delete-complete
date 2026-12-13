// Self-check for the plugin's pure path helpers + the rm call shape it uses.
// Run: node _test/paths.test.mjs   (delete this file after the check)
import { promises as fsp } from 'node:fs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { encodeSegment, projectKey, sessionLogDirOf } from '../lib/paths.js'

const results = []
const check = (name, ok, extra = '') => results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ← ' + extra : ''}`)

check('projectKey D:\\alist', projectKey('D:\\alist') === '--D-alist--', projectKey('D:\\alist'))
check('projectKey D:\\alist\\工程', projectKey('D:\\alist\\工程') === '--D-alist-~5DE5~7A0B--', projectKey('D:\\alist\\工程'))

const id = 'session-10dcc773-c2b0-4a17-a1d3-be8f61d68de4'
check('encodeSegment passthrough', encodeSegment(id) === id, encodeSegment(id))
check('encodeSegment dots', encodeSegment('.') === '~002E' && encodeSegment('..') === '~002E~002E')
check('encodeSegment unicode', encodeSegment('会话') === '~4F1A~8BDD', encodeSegment('会话'))

const dir = sessionLogDirOf({ id, cwd: 'D:\\alist' })
check('sessionLogDirOf exists on disk', typeof dir === 'string' && existsSync(dir), dir)

const real = join('C:\\Users\\renbi\\.dsh\\sessions', '--D-alist--', id)
check('known session dir exists', existsSync(real), real)
check('sessionLogDirOf matches known dir', typeof dir === 'string' && dir.toLowerCase() === real.toLowerCase(), dir)

// rm of a copied directory must behave like the host call (recursive+force).
const scratch = join(tmpdir(), 'xj-session-delete-check-' + Date.now())
await fsp.cp(real, scratch, { recursive: true })
const before = existsSync(scratch)
await fsp.rm(scratch, { recursive: true, force: true })
check('recursive rm removes a copied session dir', before && !existsSync(scratch))

console.log(results.join('\n'))
const failed = results.filter((line) => line.startsWith('FAIL')).length
process.exit(failed === 0 ? 0 : 1)
