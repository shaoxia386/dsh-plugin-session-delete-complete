/**
 * Minimal reader for one stored Session log.
 *
 * The JSONL backend writes a header frame followed by one Zstandard frame per
 * append batch, so a file is a concatenation of frames rather than one stream.
 * Node's zstd API decodes one frame at a time, hence the split-by-magic loop.
 *
 * Only what the preview needs is extracted: the last few user/assistant
 * messages and the Session's own title. Reasoning blocks are dropped on
 * purpose — a preview is for recognising the conversation, not for replaying it.
 */

import { promises as fsp } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'

/** Zstandard frame magic, little-endian `0x28 0xB5 0x2F 0xFD`. */
const FRAME_MAGIC = [0x28, 0xb5, 0x2f, 0xfd]

/**
 * Decode every Zstandard frame concatenated in one buffer.
 * @param {Buffer} buffer - file contents.
 * @returns {string} the concatenated plain text; undecodable frames are skipped.
 */
export function decodeZstdFrames(buffer) {
  const starts = []
  for (let i = 0; i + FRAME_MAGIC.length <= buffer.length; i++) {
    if (buffer[i] === FRAME_MAGIC[0] && buffer[i + 1] === FRAME_MAGIC[1] && buffer[i + 2] === FRAME_MAGIC[2] && buffer[i + 3] === FRAME_MAGIC[3]) {
      starts.push(i)
    }
  }
  if (starts.length === 0) {
    // Uncompressed logs (compression: 'none') are plain newline-delimited text.
    return buffer.toString('utf8')
  }
  let text = ''
  for (let index = 0; index < starts.length; index++) {
    const end = index + 1 < starts.length ? starts[index + 1] : buffer.length
    try {
      text += zstdDecompressSync(buffer.subarray(starts[index], end)).toString('utf8')
    } catch {
      /* a torn or alien frame is skipped, the readable ones still count */
    }
  }
  return text
}

/**
 * Parse newline-delimited JSON events, skipping lines that do not parse.
 * @param {string} text - decoded log text.
 * @returns {any[]} events in file order.
 */
export function parseEvents(text) {
  const events = []
  for (const line of text.split('\n')) {
    if (line === '') continue
    try {
      const parsed = JSON.parse(line)
      if (parsed !== null && typeof parsed === 'object') events.push(parsed)
    } catch {
      /* a torn trailing line after a crash is expected */
    }
  }
  return events
}

/**
 * Join the text blocks of one message payload.
 *
 * DSH injects runtime context as extra text blocks (`<system-reminder>…`,
 * attached reminders). They are noise in a preview: the reader wants what the
 * person typed, so injected blocks are skipped.
 * @param {any} blocks - content block array.
 * @returns {string} visible text.
 */
function textOfBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    if (block.type !== 'text' || typeof block.text !== 'string' || block.text === '') continue
    if (/^\s*(?:<system-reminder>|Time sampled while preparing\b)/i.test(block.text)) continue
    parts.push(block.text)
  }
  return parts.join('\n')
}

/**
 * Cut one message down to a preview-sized string.
 * @param {string} text - raw text.
 * @param {number} limit - maximum characters.
 * @returns {{ text: string, truncated: boolean }} the preview text.
 */
function clamp(text, limit) {
  if (text.length <= limit) return { text, truncated: false }
  return { text: text.slice(0, limit), truncated: true }
}

/**
 * Extract the Session title recorded by the title plugin.
 * @param {any[]} events - parsed events.
 * @returns {string} the latest title, or ''.
 */
export function titleOfEvents(events) {
  let title = ''
  for (const event of events) {
    if (event?.type !== 'session/title') continue
    const data = event.data ?? {}
    const candidate = data.title ?? data.name ?? data.text
    if (typeof candidate === 'string' && candidate !== '') title = candidate
  }
  return title
}

/**
 * Extract the last messages worth showing in a preview.
 * @param {any[]} events - parsed events.
 * @param {{ maxMessages?: number, maxChars?: number }} [options] - preview limits.
 * @returns {{ messages: Array<{role: string, text: string, time?: number, truncated?: boolean, toolOnly?: boolean}>, total: number }} messages.
 */
export function messagesOfEvents(events, options = {}) {
  const maxMessages = options.maxMessages ?? 40
  const maxChars = options.maxChars ?? 1500
  const all = []
  for (const event of events) {
    const type = event?.type
    if (type === 'user/message') {
      const text = textOfBlocks(event.data?.content)
      if (text === '') continue
      all.push({ role: 'user', text, time: event.time })
    } else if (type === 'assistant/message') {
      const blocks = event.data?.message?.content
      const text = textOfBlocks(blocks)
      const hasTools = Array.isArray(blocks) && blocks.some((block) => block?.type === 'tool-call')
      if (text === '' && !hasTools) continue
      all.push({
        role: 'assistant',
        text: text === '' ? '（仅工具调用）' : text,
        time: event.time,
        ...(text === '' ? { toolOnly: true } : {}),
      })
    }
  }
  const sliced = all.slice(-maxMessages).map((message) => {
    const clamped = clamp(message.text, maxChars)
    return { ...message, text: clamped.text, ...(clamped.truncated ? { truncated: true } : {}) }
  })
  return { messages: sliced, total: all.length }
}

/**
 * Build the compact "recognise this conversation" digest: the recent questions
 * and the last real answer. Nothing else — a preview is not a reader.
 * @param {any[]} events - parsed events.
 * @param {{ maxQuestions?: number, questionChars?: number, answerChars?: number }} [options] - digest limits.
 * @returns {{ questions: Array<{text: string, time?: number, truncated?: boolean}>, lastAnswer: {text: string, time?: number, truncated?: boolean} | null }} digest.
 */
export function highlightsOfEvents(events, options = {}) {
  const maxQuestions = options.maxQuestions ?? 8
  const questionChars = options.questionChars ?? 120
  const answerChars = options.answerChars ?? 240
  const questions = []
  let lastAnswer = null
  for (const event of events) {
    if (event?.type === 'user/message') {
      const text = textOfBlocks(event.data?.content)
      if (text === '') continue
      questions.push({ text, time: event.time })
    } else if (event?.type === 'assistant/message') {
      const text = textOfBlocks(event.data?.message?.content)
      if (text === '') continue
      lastAnswer = { text, time: event.time }
    }
  }
  const trimmed = questions.slice(-maxQuestions).map((question) => {
    const clamped = clamp(question.text.replace(/\s+/g, ' ').trim(), questionChars)
    return { ...question, text: clamped.text, ...(clamped.truncated ? { truncated: true } : {}) }
  })
  const answer = lastAnswer === null ? null : (() => {
    const clamped = clamp(lastAnswer.text, answerChars)
    return { ...lastAnswer, text: clamped.text, ...(clamped.truncated ? { truncated: true } : {}) }
  })()
  return { questions: trimmed, lastAnswer: answer }
}

/**
 * Read one stored Session log into a preview.
 * @param {string} filePath - the canonical log file.
 * @param {{ maxMessages?: number, maxChars?: number }} [options] - preview limits.
 * @returns {Promise<{ title: string, messages: any[], totalMessages: number, events: number, highlights: any }>} preview.
 */
export async function readSessionLog(filePath, options = {}) {
  const buffer = await fsp.readFile(filePath)
  const events = parseEvents(decodeZstdFrames(buffer))
  const { messages, total } = messagesOfEvents(events, options)
  return {
    title: titleOfEvents(events),
    messages,
    totalMessages: total,
    events: events.length,
    highlights: highlightsOfEvents(events, options),
  }
}
