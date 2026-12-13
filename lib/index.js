/**
 * dsh-plugin-session-delete — host half.
 *
 * DSH 0.3.0 dropped the built-in "delete session" action: the session menu only
 * offers archive/unarchive, and `@deepseek-ai/dsh-session-persistence-jsonl`
 * states plainly that it "does not delete session files" and that pruning is
 * out-of-band backend maintenance. This bundle performs exactly that
 * out-of-band maintenance: remove one session's log directory, then drop its
 * archive/pin ids so the sidebar stops offering it.
 *
 * The operation lives in ./delete-service.js (unit-testable with a stub
 * context); this module only mounts it and publishes the RPC descriptor.
 */

import { createDeleteService, sweepDanglingLedger } from './delete-service.js'

const PACKAGE = 'dsh-plugin-session-delete-complete'
const SERVICE_KEY = 'sessionDelete'
const NAMESPACE = 'sessionDelete'

/**
 * Build one strict JSON parameter descriptor the gateway validates before the
 * service sees the payload.
 * @param {string} wire - payload key forwarded positionally.
 * @param {string} subject - `<namespace>/<method>` for the type symbol.
 * @returns {object} a typert parameter descriptor.
 */
function jsonParam(wire, subject) {
  return {
    name: wire,
    wire,
    source: 'json',
    acceptsUndefined: false,
    codec: {
      mode: 'strict',
      typeSymbol: `${PACKAGE}/${subject}/${wire}:text`,
      create: () => ({
        parse(value) {
          if (typeof value !== 'string' || value.trim() === '') {
            throw new Error(`${wire} must be a non-empty string`)
          }
          return value
        },
      }),
    },
  }
}

/**
 * Build one strict JSON array-of-strings parameter descriptor.
 * @param {string} wire - payload key forwarded positionally.
 * @param {string} subject - `<namespace>/<method>` for the type symbol.
 * @returns {object} a typert parameter descriptor.
 */
function jsonArrayParam(wire, subject) {
  return {
    name: wire,
    wire,
    source: 'json',
    acceptsUndefined: false,
    codec: {
      mode: 'strict',
      typeSymbol: `${PACKAGE}/${subject}/${wire}:string[]`,
      create: () => ({
        parse(value) {
          if (!Array.isArray(value) || value.length === 0) {
            throw new Error(`${wire} must be a non-empty array of session ids`)
          }
          if (value.some((entry) => typeof entry !== 'string' || entry === '')) {
            throw new Error(`${wire} must contain only non-empty strings`)
          }
          return value
        },
      }),
    },
  }
}

/**
 * Mount the delete service and its single RPC endpoint.
 * @param {any} ctx - plugin context.
 */
export function apply(ctx) {
  const service = createDeleteService(ctx)
  // The gateway dispatches a Remote call only onto a Service that carries a
  // `typertRemote` binding naming itself, its service key and its namespace;
  // without it the call fails with `gateway/binding-invalid`.
  Object.defineProperty(service, 'typertRemote', {
    value: Object.freeze({ service, serviceKey: SERVICE_KEY, namespace: NAMESPACE }),
    enumerable: false,
  })

  ctx.effect(() => {
    if (typeof ctx.provide === 'function') ctx.provide(SERVICE_KEY, service)
    else if (typeof ctx.set === 'function') ctx.set(SERVICE_KEY, service)
    else throw new Error('this host exposes neither ctx.provide() nor ctx.set()')
    return () => {}
  }, 'session-delete: provide sessionDelete service')

  // Sessions deleted by an older build (or by hand) leave one bookkeeping string
  // each, and DSH never prunes them on its own. Sweep once, shortly after mount
  // when the registry and the persistence seam are both live.
  ctx.effect(() => {
    const timer = setTimeout(() => {
      void sweepDanglingLedger(ctx).then((removed) => {
        if (removed.length > 0) ctx.logger?.info?.(`session-delete: 清理了 ${removed.length} 条失效记账`)
      }).catch(() => {})
    }, 5000)
    return () => clearTimeout(timer)
  }, 'session-delete: dangling ledger sweep')

  ctx.inject(['typert'], (surfaceCtx) => {
    const typert = surfaceCtx.get('typert')
    if (typert === undefined || typert === null || typeof typert.register !== 'function') {
      surfaceCtx.logger?.warn?.('session-delete: ctx.typert has no register(); the delete endpoint stays unserved')
      return
    }
    surfaceCtx.effect(() => typert.register({
      package: PACKAGE,
      face: 'host',
      schemas: [],
      model: { services: [], events: [], objects: [] },
      invocations: [
        {
          id: `${PACKAGE}/session/delete`,
          service: SERVICE_KEY,
          namespace: NAMESPACE,
          method: 'deleteSession',
          invocation: { kind: 'direct' },
          parameters: [jsonParam('sessionId', `${NAMESPACE}/deleteSession`)],
          result: { mode: 'src-json' },
        },
        {
          id: `${PACKAGE}/session/preview`,
          service: SERVICE_KEY,
          namespace: NAMESPACE,
          method: 'preview',
          invocation: { kind: 'direct' },
          parameters: [jsonParam('sessionId', `${NAMESPACE}/preview`)],
          result: { mode: 'src-json' },
        },
        {
          id: `${PACKAGE}/session/list`,
          service: SERVICE_KEY,
          namespace: NAMESPACE,
          method: 'listSessions',
          invocation: { kind: 'direct' },
          parameters: [],
          result: { mode: 'src-json' },
        },
        {
          id: `${PACKAGE}/session/deleteMany`,
          service: SERVICE_KEY,
          namespace: NAMESPACE,
          method: 'deleteMany',
          invocation: { kind: 'direct' },
          parameters: [jsonArrayParam('sessionIds', `${NAMESPACE}/deleteMany`)],
          result: { mode: 'src-json' },
        },
      ],
    }), 'session-delete: typert descriptors')
  })
}

export const inject = []
