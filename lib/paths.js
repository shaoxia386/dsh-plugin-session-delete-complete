/**
 * Path derivation for the JSONL session-log layout.
 *
 * `@deepseek-ai/dsh-session-persistence-jsonl` documents that it never deletes
 * session files and that pruning is out-of-band maintenance, and its seam has
 * no path API. These two pure mirrors of `format.ts` (`encodeSegment`,
 * `projectKey`) are therefore the only way to name a session's directory
 * without importing backend internals. Kept in a separate module so they can be
 * checked against a real `~/.dsh/sessions` tree without activating the plugin.
 */

import { join } from 'node:path'
import { homedir } from 'node:os'

/** Session-dir root the stock composition wires (`dshHomePath('sessions')`). */
export function dshHome() {
  const fromEnv = process.env.DSH_HOME
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : join(homedir(), '.dsh')
}

/**
 * Encode one path segment the way `format.ts` `encodeSegment` does:
 * `[A-Za-z0-9._-]` passes verbatim, `.`/`..` and every other UTF-16 code unit
 * become `~XXXX` (uppercase 4-hex).
 * @param {string} raw - the session id.
 * @returns {string} the filesystem-safe segment.
 */
export function encodeSegment(raw) {
  if (typeof raw !== 'string' || raw === '') throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + raw.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

/**
 * Encode a cwd into the backend's project directory name: separator runs
 * (`/`, `\`, `:`) collapse to one `-`, safe characters pass, the rest become
 * `~XXXX`, leading dashes strip, empty reads as `root`, wrapped `--…--`.
 * @param {string} cwd - the header's cwd.
 * @returns {string} the project directory name.
 */
export function projectKey(cwd) {
  if (typeof cwd !== 'string' || cwd === '') throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const ch = cwd[i]
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + cwd.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

/**
 * Directory of one stored session, or undefined when the id is unusable.
 * @param {{ id?: string, cwd?: string }} header - the stored header.
 * @returns {string | undefined} absolute session directory.
 */
export function sessionLogDirOf(header) {
  if (header === null || typeof header !== 'object') return undefined
  if (typeof header.id !== 'string' || header.id === '') return undefined
  try {
    const project = typeof header.cwd === 'string' && header.cwd !== '' ? projectKey(header.cwd) : '_no-cwd'
    return join(dshHome(), 'sessions', project, encodeSegment(header.id))
  } catch {
    return undefined
  }
}
