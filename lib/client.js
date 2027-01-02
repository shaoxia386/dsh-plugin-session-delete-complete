/**
 * dsh-plugin-session-delete — browser half.
 *
 * Three surfaces, all over the same Host service:
 * - Session context menu: **删除会话** — opens a preview of the conversation,
 *   then deletes it (and its subagent sessions) after confirmation.
 * - Workspace context menu: **清理会话…** — lists that workspace's sessions with
 *   sizes and subagent counts, so a batch can be ticked and removed.
 * - Both report what happened through a toast.
 *
 * Feature-detected throughout: a host without `contextMenus` / `connection`
 * reports instead of breaking the sidebar.
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-session-delete-complete',
  factory: (require) => {
    const module = { exports: {} }
    const React = require('react')

    let primitives = null
    try {
      primitives = require('@deepseek-ai/dsh-client-ui-primitives/client')
    } catch {
      primitives = null
    }

    const h = React.createElement
    const ENDPOINTS = {
      delete: 'sessionDelete/deleteSession',
      preview: 'sessionDelete/preview',
      list: 'sessionDelete/listSessions',
      deleteMany: 'sessionDelete/deleteMany',
    }
    const ITEM_LABEL = '删除会话'
    const CLEANUP_LABEL = '清理会话…'
    const ICON_KEY = 'session-delete.action'
    const STYLE_ID = 'xj-session-delete-style'

    /* ----------------------------- formatting --------------------------- */

    /** @param {unknown} error @returns {string} a readable failure message. */
    function messageOf(error) {
      if (error === null || error === undefined) return '未知错误'
      if (typeof error === 'string') return error
      if (typeof error.message === 'string' && error.message !== '') return error.message
      return String(error)
    }

    /** @param {number} bytes @returns {string} a short human size. */
    function sizeText(bytes) {
      if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '0 B'
      if (bytes < 1024) return `${bytes} B`
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
      if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
      return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
    }

    /** @param {number | null} time @returns {string} local date-time or ''. */
    function timeText(time) {
      if (typeof time !== 'number' || !Number.isFinite(time)) return ''
      try {
        return new Date(time).toLocaleString()
      } catch {
        return ''
      }
    }

    /* ------------------------------- styles ----------------------------- */

    /** Install/refresh the shared style sheet (overwritten so HMR cannot keep stale rules). */
    function ensureStyles() {
      if (typeof document === 'undefined') return
      let style = document.getElementById(STYLE_ID)
      if (style === null) {
        style = document.createElement('style')
        style.id = STYLE_ID
        document.head.appendChild(style)
      }
      style.textContent = [
        '.xj-sd-toast{position:fixed;left:50%;bottom:44px;transform:translateX(-50%);z-index:100002;',
        'max-width:min(560px,calc(100vw - 32px));box-sizing:border-box;padding:10px 14px;border-radius:9px;',
        'font-size:13px;line-height:1.5;white-space:pre-wrap;word-break:break-word;cursor:pointer;',
        'box-shadow:0 10px 30px rgba(0,0,0,.22);background:#fff;',
        'color:#1f2328;border:1px solid rgba(0,0,0,.15)}',
        '.xj-sd-toast.error{border-color:#ef4444}',
        '.xj-sd-toast.success{border-color:#16a34a}',
        '.xj-sd-toast.leaving{opacity:0;transition:opacity .18s}',
        '.xj-sd-overlay{position:fixed;inset:0;z-index:100001;display:flex;align-items:center;justify-content:center;',
        'background:rgba(0,0,0,.38);animation:xj-sd-in .12s ease-out;padding:16px}',
        '.xj-sd-panel{position:relative;box-sizing:border-box;padding:18px 18px 14px;border-radius:12px;',
        'width:min(430px,calc(100vw - 32px));font-size:13px;line-height:1.55;',
        'background:#fff;color:#1f2328;',
        'box-shadow:0 18px 48px rgba(0,0,0,.22),0 4px 12px rgba(0,0,0,.1)}',
        '.xj-sd-panel.wide{width:min(840px,calc(100vw - 32px));max-height:min(86vh,820px);display:flex;flex-direction:column}',
        '.xj-sd-panel h3{margin:0 0 6px;padding-right:26px;font-size:14px;font-weight:600;color:#1f2328}',
        '.xj-sd-sub{color:#57606a;font-size:12px;line-height:1.5}',
        '.xj-sd-body{overflow:auto;margin:12px 0 0;padding-right:2px;flex:1 1 auto;min-height:0}',
        '.xj-sd-msg{border-left:3px solid rgba(0,0,0,.15);padding:6px 10px;margin:0 0 8px;',
        'font-size:12.5px;line-height:1.55;white-space:pre-wrap;word-break:break-word}',
        '.xj-sd-msg.user{border-left-color:#3b82f6}',
        '.xj-sd-k{font-size:11px;color:#57606a;margin:12px 0 4px}',
        '.xj-sd-q{font-size:12.5px;line-height:1.8;color:#1f2328;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
        '.xj-sd-a{font-size:12.5px;line-height:1.55;color:#1f2328;white-space:pre-wrap;display:-webkit-box;-webkit-line-clamp:3;',
        '-webkit-box-orient:vertical;overflow:hidden}',
        '.xj-sd-role{display:block;font-size:11px;color:#57606a;margin-bottom:2px}',
        '.xj-sd-row{display:flex;align-items:center;gap:10px;padding:7px 4px;border-bottom:.5px solid rgba(0,0,0,.1)}',
        '.xj-sd-row:last-child{border-bottom:0}',
        '.xj-sd-row input[type=checkbox],.xj-sd-list-hint input[type=checkbox]{flex:0 0 auto;width:15px;height:15px;margin:0;',
        'appearance:none;-webkit-appearance:none;box-sizing:border-box;position:relative;cursor:pointer;border-radius:4px;',
        'border:1.5px solid rgba(0,0,0,.35);background:transparent}',
        '.xj-sd-row input[type=checkbox]:checked,.xj-sd-list-hint input[type=checkbox]:checked{',
        'background:#d1242f;border-color:transparent}',
        '.xj-sd-row input[type=checkbox]:checked::after,.xj-sd-list-hint input[type=checkbox]:checked::after{',
        'content:"";position:absolute;left:4px;top:1px;width:5px;height:9px;border:solid #fff;border-width:0 2px 2px 0;transform:rotate(45deg)}',
        '.xj-sd-row-main{flex:1 1 auto;min-width:0}',
        '.xj-sd-row-title{display:block;color:#1f2328;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.xj-sd-row-meta{color:#57606a;font-size:11px}',
        '.xj-sd-badge{flex:0 0 auto;font-size:11px;padding:1px 6px;border-radius:999px;',
        'background:rgba(0,0,0,.06);color:#57606a}',
        '.xj-sd-list-hint{display:flex;align-items:center;gap:8px;font-size:12px;',
        'color:#57606a;padding:2px 4px 8px}',
        '.xj-sd-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:16px;flex:0 0 auto}',
        '.xj-sd-actions button{font:inherit;font-size:12px;padding:6px 14px;border-radius:7px;cursor:pointer;border:1px solid transparent}',
        '.xj-sd-actions button.cancel{background:#fff;border-color:rgba(0,0,0,.22);color:#1f2328}',
        '.xj-sd-actions button.danger{background:#d1242f;color:#fff}',
        '.xj-sd-actions button[disabled]{opacity:.45;cursor:default}',
        '.xj-sd-close{position:absolute;top:8px;right:8px;width:26px;height:26px;padding:0;border:0;border-radius:7px;',
        'display:flex;align-items:center;justify-content:center;background:transparent;cursor:pointer;',
        'color:#57606a;font:inherit;font-size:17px;line-height:1}',
        '.xj-sd-close:hover{background:rgba(0,0,0,.06)}',
        '@keyframes xj-sd-in{from{opacity:0;transform:translateY(-4px) scale(.985)}to{opacity:1;transform:none}}',
      ].join('')
    }

    /* ------------------------------- toast ------------------------------- */

    let activeToast = null

    /**
     * Show one transient toast.
     * @param {'success'|'error'|'info'} kind - visual tone.
     * @param {string} text - message.
     */
    function toast(kind, text) {
      if (typeof document === 'undefined') return
      ensureStyles()
      const previous = activeToast
      if (previous !== null && previous.el.isConnected) {
        previous.el.className = `xj-sd-toast ${kind}`
        previous.el.textContent = text
        if (previous.timer !== null) clearTimeout(previous.timer)
        previous.timer = setTimeout(() => retire(previous), 4200)
        return
      }
      const el = document.createElement('div')
      el.className = `xj-sd-toast ${kind}`
      el.textContent = text
      document.body.appendChild(el)
      const state = { el, timer: null }
      el.addEventListener('click', () => retire(state))
      state.timer = setTimeout(() => retire(state), 4200)
      activeToast = state

      /** @param {{el: HTMLElement, timer: any}} entry - the toast to remove. */
      function retire(entry) {
        if (entry.timer !== null) clearTimeout(entry.timer)
        entry.el.classList.add('leaving')
        setTimeout(() => {
          if (entry.el.parentNode !== null) entry.el.parentNode.removeChild(entry.el)
        }, 200)
        if (activeToast === entry) activeToast = null
      }
    }

    /* ------------------------------- modal ------------------------------ */

    /**
     * One modal shell with a close button, scrollable body and an action row.
     * @param {{title: string, subtitle?: string, wide?: boolean}} options - shell content.
     * @returns {{panel: HTMLElement, body: HTMLElement, actions: HTMLElement, close: () => void, setSubtitle: (text: string) => void}} handles.
     */
    function openShell(options) {
      ensureStyles()
      const previouslyFocused = document.activeElement
      const overlay = document.createElement('div')
      overlay.className = 'xj-sd-overlay'
      const panel = document.createElement('div')
      panel.className = options.wide === true ? 'xj-sd-panel wide' : 'xj-sd-panel'
      panel.setAttribute('role', 'dialog')
      panel.setAttribute('aria-modal', 'true')
      const heading = document.createElement('h3')
      heading.textContent = options.title
      const closeBtn = document.createElement('button')
      closeBtn.type = 'button'
      closeBtn.className = 'xj-sd-close'
      closeBtn.textContent = '×'
      closeBtn.title = '关闭'
      closeBtn.setAttribute('aria-label', '关闭')
      closeBtn.style.cssText = 'position:absolute;top:8px;right:8px;width:26px;height:26px;padding:0;border:0;border-radius:7px;background:transparent;color:#57606a;font-size:17px;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center'
      const subtitle = document.createElement('div')
      subtitle.className = 'xj-sd-sub'
      if (options.subtitle !== undefined) subtitle.textContent = options.subtitle
      const body = document.createElement('div')
      body.className = 'xj-sd-body'
      const actions = document.createElement('div')
      actions.className = 'xj-sd-actions'
      panel.appendChild(heading)
      panel.appendChild(closeBtn)
      panel.appendChild(subtitle)
      panel.appendChild(body)
      panel.appendChild(actions)
      overlay.appendChild(panel)
      document.body.appendChild(overlay)

      let closed = false
      /** Close the shell and restore focus. @param {boolean} [silent] - skip nothing, kept for parity. */
      function close(silent) {
        if (closed) return
        closed = true
        document.removeEventListener('keydown', onKey, true)
        if (overlay.parentNode !== null) overlay.parentNode.removeChild(overlay)
        try {
          if (previouslyFocused !== null && typeof previouslyFocused.focus === 'function') previouslyFocused.focus()
        } catch {
          /* focus restore is cosmetic */
        }
        void silent
      }
      /** @param {KeyboardEvent} event - key press while open. */
      function onKey(event) {
        if (event.key === 'Escape') {
          event.preventDefault()
          close()
        }
      }
      closeBtn.addEventListener('click', () => close())
      overlay.addEventListener('mousedown', (event) => {
        if (event.target === overlay) close()
      })
      document.addEventListener('keydown', onKey, true)

      const button = (label, className, onClick, disabled) => {
        const element = document.createElement('button')
        element.type = 'button'
        element.className = className
        element.textContent = label
        if (disabled === true) element.disabled = true
        element.addEventListener('click', onClick)
        actions.appendChild(element)
        return element
      }
      return { panel, body, actions, close, setSubtitle: (text) => { subtitle.textContent = text }, button }
    }

    /* ------------------------------ RPC helpers ------------------------- */

    /**
     * Unwrap one RPC result envelope, throwing its message on failure.
     * @param {any} result - envelope from the gateway.
     * @returns {any} the value.
     */
    function valueOf(result) {
      if (result !== null && typeof result === 'object' && result.ok === true) return result.value
      const failure = messageOf(result !== null && typeof result === 'object' ? result.error : result)
      throw new Error(failure)
    }

    /**
     * Ask the sidebar store to drop removed sessions.
     * @param {any} ctx - client context.
     * @param {readonly string[]} sessionIds - removed ids.
     */
    function forgetRows(ctx, sessionIds) {
      let sessions
      try {
        sessions = ctx.get && ctx.get('sessions')
      } catch {
        sessions = null
      }
      if (sessions === null || sessions === undefined) return
      for (const id of sessionIds) {
        try {
          if (typeof sessions.handleSessionRemoved === 'function') sessions.handleSessionRemoved(id)
        } catch {
          /* the row may linger until the next refresh */
        }
      }
      try {
        if (typeof sessions.refresh === 'function') {
          const pending = sessions.refresh()
          if (pending !== null && typeof pending === 'object' && typeof pending.catch === 'function') pending.catch(() => {})
        }
      } catch {
        /* same */
      }
    }

    /**
     * Read the client's persisted main-view selection.
     * @returns {string | undefined} the session currently shown, when readable.
     */
    function selectedSessionId() {
      try {
        if (typeof localStorage === 'undefined') return undefined
        const raw = localStorage.getItem('dsh.sessions.current')
        if (raw === null) return undefined
        const value = JSON.parse(raw)
        return typeof value?.sessionId === 'string' ? value.sessionId : undefined
      } catch {
        return undefined
      }
    }

    /**
     * After removing the conversation that is open in the main view, move that
     * view to a fresh session; otherwise the page keeps a deleted conversation
     * on screen until the user picks another row or reloads.
     * @param {any} ctx - client context.
     * @param {readonly string[]} ids - removed session ids.
     */
    function leaveIfCurrent(ctx, ids) {
      const current = selectedSessionId()
      if (current === undefined || !ids.includes(current)) return
      let workspace
      try {
        workspace = ctx.get && ctx.get('uiWorkspace')
      } catch {
        workspace = null
      }
      if (workspace !== null && workspace !== undefined && typeof workspace.startSession === 'function') {
        try {
          workspace.startSession()
          return
        } catch {
          /* fall through to clearing the saved selection */
        }
      }
      try {
        if (typeof localStorage !== 'undefined') localStorage.removeItem('dsh.sessions.current')
      } catch {
        /* best effort */
      }
    }

    /* ------------------------------ deletion ---------------------------- */

    /**
     * Delete one session and report the outcome.
     * @param {any} ctx - client context.
     * @param {any} call - RPC invoker.
     * @param {string} sessionId - target.
     * @param {string} label - display label for messages.
     * @returns {Promise<boolean>} whether it was removed.
     */
    async function deleteOne(ctx, call, sessionId, label) {
      try {
        toast('info', `正在删除${label}…`)
        const value = valueOf(await call(ENDPOINTS.delete, { sessionId }))
        const notes = []
        if (typeof value.cascaded === 'number' && value.cascaded > 0) notes.push(`含 ${value.cascaded} 个关联会话`)
        if (typeof value.closed === 'number' && value.closed > 0) notes.push(`先停止 ${value.closed} 个运行中的会话`)
        toast('success', `已删除${label}${notes.length > 0 ? `（${notes.join('，')}）` : ''}，释放 ${sizeText(value.bytes)}`)
        forgetRows(ctx, [sessionId])
        leaveIfCurrent(ctx, [sessionId])
        return true
      } catch (error) {
        toast('error', `删除${label}失败：${messageOf(error)}`)
        return false
      }
    }

    /* ------------------------------ preview ----------------------------- */

    /**
     * Render the compact digest: a labelled block of one-line questions, then
     * the last answer clamped to three lines. A preview exists to recognise the
     * conversation, so nothing longer is shown.
     * @param {HTMLElement} body - modal body.
     * @param {{questions?: any[], lastAnswer?: any}} highlights - digest from the host.
     */
    function renderDigest(body, highlights) {
      const questions = Array.isArray(highlights?.questions) ? highlights.questions : []
      if (questions.length > 0) {
        const label = document.createElement('div')
        label.className = 'xj-sd-k'
        label.textContent = `最近的提问（${questions.length}）`
        body.appendChild(label)
        for (const question of questions) {
          const line = document.createElement('div')
          line.className = 'xj-sd-q'
          line.textContent = `· ${question.text}`
          line.title = question.text
          body.appendChild(line)
        }
      }
      const answer = highlights?.lastAnswer
      if (answer !== undefined && answer !== null && typeof answer.text === 'string' && answer.text !== '') {
        const label = document.createElement('div')
        label.className = 'xj-sd-k'
        label.textContent = '最后一段回复'
        body.appendChild(label)
        const text = document.createElement('div')
        text.className = 'xj-sd-a'
        text.textContent = answer.text
        body.appendChild(text)
      }
      if (questions.length === 0 && (answer === undefined || answer === null)) {
        const empty = document.createElement('div')
        empty.className = 'xj-sd-sub'
        empty.textContent = '（这个会话没有可显示的内容）'
        body.appendChild(empty)
      }
    }

    /**
     * Show a session's digest, then delete it on confirmation.
     * @param {any} ctx - client context.
     * @param {any} call - RPC invoker.
     * @param {string} sessionId - target.
     * @param {string} title - fallback title from the row.
     */
    async function previewThenDelete(ctx, call, sessionId, title) {
      let preview
      try {
        preview = valueOf(await call(ENDPOINTS.preview, { sessionId }))
      } catch (error) {
        toast('error', `读不到会话内容：${messageOf(error)}`)
        return
      }
      const name = preview.title !== '' ? preview.title : title
      const label = name !== '' ? `「${name}」` : '该会话'
      const related = Array.isArray(preview.related) ? preview.related.length : (Array.isArray(preview.subagents) ? preview.subagents.length : 0)
      const shell = openShell({
        title: '删除会话',
        subtitle: `${label} · ${sizeText(preview.bytes)} · ${preview.totalMessages} 条消息`
          + (related > 0 ? ` · 含 ${related} 个关联会话` : ''),
      })
      renderDigest(shell.body, preview.highlights)
      const note = document.createElement('div')
      note.className = 'xj-sd-sub'
      note.style.marginTop = '12px'
      note.textContent = preview.native === true
        ? '预览只列提问与最后一段回复。删除不可撤销；运行中的会话会先被停止，子代理会话与侧对话等关联会话会一并删除，普通分叉不受影响。'
        : '预览只列提问与最后一段回复。删除不可撤销；运行中的会话会先被停止，子代理会话一并删除，侧对话与分叉不受影响。'
      shell.panel.insertBefore(note, shell.actions)

      shell.button('取消', 'cancel', () => shell.close())
      const confirm = shell.button('确认删除', 'danger', () => {
        confirm.disabled = true
        shell.close()
        void deleteOne(ctx, call, sessionId, label)
      })
      void confirm
    }

    /* ------------------------------ cleanup ----------------------------- */

    /**
     * Build one tickable session row.
     * @param {any} row - session row from the host.
     * @param {(checked: boolean) => void} onChange - selection callback.
     * @returns {{ root: HTMLElement, checkbox: HTMLInputElement, row: any }} the row.
     */
    function sessionRow(row, onChange) {
      const root = document.createElement('label')
      root.className = 'xj-sd-row'
      const checkbox = document.createElement('input')
      checkbox.type = 'checkbox'
      checkbox.addEventListener('change', () => onChange(checkbox.checked))
      const main = document.createElement('div')
      main.className = 'xj-sd-row-main'
      const title = document.createElement('span')
      title.className = 'xj-sd-row-title'
      const named = typeof row.title === 'string' && row.title !== ''
      title.textContent = named ? row.title : `未命名 · ${row.id.slice(-8)}`
      title.title = named ? row.title : row.id
      const meta = document.createElement('span')
      meta.className = 'xj-sd-row-meta'
      const created = timeText(row.createdAt)
      meta.textContent = `${sizeText(row.bytes)}${created === '' ? '' : ` · ${created}`}`
      main.appendChild(title)
      main.appendChild(meta)
      root.appendChild(checkbox)
      root.appendChild(main)
      const related = typeof row.related === 'number' ? row.related : row.subagents
      if (typeof related === 'number' && related > 0) {
        const badge = document.createElement('span')
        badge.className = 'xj-sd-badge'
        badge.textContent = `+${related} 关联`
        root.appendChild(badge)
      }
      return { root, checkbox, row }
    }

    /**
     * Open the batch cleanup panel for one workspace.
     * @param {any} ctx - client context.
     * @param {any} call - RPC invoker.
     * @param {string} workspaceId - workspace to list.
     * @param {string} workspaceTitle - display title.
     */
    async function openCleanup(ctx, call, workspaceId, workspaceTitle) {
      let listing
      try {
        listing = valueOf(await call(ENDPOINTS.list, {}))
      } catch (error) {
        toast('error', `读不到会话列表：${messageOf(error)}`)
        return
      }
      const group = (Array.isArray(listing.groups) ? listing.groups : []).find((entry) => String(entry.workspaceId) === String(workspaceId))
      const rows = group === undefined ? [] : group.sessions
      const shell = openShell({
        title: `清理会话 · ${workspaceTitle}`,
        subtitle: `${rows.length} 个会话 · 合计 ${sizeText(group?.bytes ?? 0)}`,
        wide: true,
      })
      if (rows.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'xj-sd-sub'
        empty.textContent = '这个工作区没有可删除的会话。'
        shell.body.appendChild(empty)
        shell.button('关闭', 'cancel', () => shell.close())
        return
      }
      const hint = document.createElement('label')
      hint.className = 'xj-sd-list-hint'
      const all = document.createElement('input')
      all.type = 'checkbox'
      all.addEventListener('change', () => {
        for (const entry of built) {
          entry.checkbox.checked = all.checked
          selected.set(entry.row.id, all.checked)
        }
        sync()
      })
      hint.appendChild(all)
      hint.appendChild(document.createTextNode('全选'))
      shell.body.appendChild(hint)

      const selected = new Map()
      const built = rows.map((row) => {
        const entry = sessionRow(row, (checked) => {
          if (checked) selected.set(row.id, true)
          else selected.delete(row.id)
          sync()
        })
        shell.body.appendChild(entry.root)
        return entry
      })

      shell.button('取消', 'cancel', () => shell.close())
      const run = shell.button('删除所选', 'danger', () => {
        const ids = [...selected.keys()]
        if (ids.length === 0) return
        run.disabled = true
        shell.close()
        toast('info', `正在删除 ${ids.length} 个会话…`)
        void call(ENDPOINTS.deleteMany, { sessionIds: ids }).then((result) => {
          const value = valueOf(result)
          const removed = Array.isArray(value.deleted) ? value.deleted : []
          const failed = Array.isArray(value.failed) ? value.failed : []
          if (removed.length > 0) toast('success', `已删除 ${removed.length} 个会话，释放 ${sizeText(value.bytes)}`)
          if (failed.length > 0) toast('error', `${failed.length} 个没删掉：${messageOf(failed[0].reason)}`)
          forgetRows(ctx, removed)
          leaveIfCurrent(ctx, removed)
        }, (error) => toast('error', `批量删除失败：${messageOf(error)}`))
      }, true)

      /** Refresh the action row against the current selection. */
      function sync() {
        run.disabled = selected.size === 0
        run.textContent = selected.size === 0 ? '删除所选' : `删除所选（${selected.size}）`
        all.checked = selected.size === built.length && built.length > 0
      }
      sync()
    }

    /* ------------------------------ mounting ---------------------------- */

    /**
     * Register the icon and both menu contributions on a context whose
     * `contextMenus` service is live.
     * @param {any} ctx - client context.
     * @param {any} call - RPC invoker.
     */
    function registerMenus(ctx, call) {
      if (ctx.slots !== undefined && ctx.slots !== null && typeof ctx.slots.register === 'function' && primitives !== null && typeof primitives.IconTrashOutlineRegular !== 'undefined') {
        const Icon = primitives.IconTrashOutlineRegular
        try {
          ctx.effect(() => ctx.slots.inject('contextMenu.icon', () => ctx.slots.register(
            { name: 'contextMenu.icon', key: ICON_KEY },
            (props) => h(Icon, props),
          )), 'session-delete: menu icon')
        } catch {
          /* an icon-less row is still usable */
        }
      }

      ctx.effect(() => ctx.contextMenus.register({
        id: 'session.delete',
        target: 'session',
        order: 650,
        resolve: (target) => {
          const sessionId = typeof target.sessionId === 'string' ? target.sessionId : ''
          if (sessionId === '') return []
          const title = typeof target.displayTitle === 'string' ? target.displayTitle : ''
          return [{
            id: 'delete',
            label: ITEM_LABEL,
            icon: { key: ICON_KEY },
            danger: true,
            separatorBefore: true,
            failureLabel: '删除失败',
            run: () => previewThenDelete(ctx, call, sessionId, title),
          }]
        },
      }), 'session-delete: session context menu')

      ctx.effect(() => ctx.contextMenus.register({
        id: 'workspace.cleanup',
        target: 'workspace',
        order: 700,
        resolve: (target) => {
          const workspaceId = typeof target.workspaceId === 'string' ? target.workspaceId : ''
          if (workspaceId === '') return []
          const title = typeof target.displayTitle === 'string' ? target.displayTitle : ''
          return [{
            id: 'cleanup',
            label: CLEANUP_LABEL,
            icon: { key: ICON_KEY },
            separatorBefore: true,
            failureLabel: '打开清理面板失败',
            run: () => openCleanup(ctx, call, workspaceId, title),
          }]
        },
      }), 'session-delete: workspace cleanup menu')
    }

    /**
     * Wait for `contextMenus` when the declared inject has not resolved yet,
     * and report an unsupported host instead of throwing.
     * @param {any} ctx - client context.
     */
    function apply(ctx) {
      // Lazy: resolve the connection at call time, so a page that installs the
      // transport after this plugin mounts still works.
      const call = (method, args) => {
        const rpc = ctx.connection !== undefined && ctx.connection !== null ? ctx.connection.rpc : undefined
        if (rpc === undefined || rpc === null || typeof rpc.call !== 'function') {
          return Promise.reject(new Error('页面没有可用的 connection.rpc（连接层未就绪，稍等再试或刷新页面）'))
        }
        return rpc.call('/api', method, { args })
      }
      if (ctx.contextMenus !== undefined && ctx.contextMenus !== null && typeof ctx.contextMenus.register === 'function') {
        registerMenus(ctx, call)
        return
      }
      if (typeof ctx.inject === 'function') {
        ctx.inject(['contextMenus'], (surfaceCtx) => registerMenus(surfaceCtx, call))
        return
      }
      ctx.logger?.warn?.('session-delete: this page exposes no ctx.contextMenus; the menu rows cannot be added')
    }

    module.exports = { apply, inject: ['slots', 'contextMenus', 'connection'] }
    return module.exports
  },
  meta: () => ({ stylesheets: {} }),
})
