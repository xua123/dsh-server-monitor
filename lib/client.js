/**
 * dsh-server-monitor — browser half.
 *
 * The dashboard itself is a plain HTML page served by the host half, because a
 * resource monitor needs no React state to be useful. This half seats that page
 * in two places that belong to the product shell:
 *
 *   • `sidebar.panellist` — an icon in the LEFT sidebar, and
 *   • `main` — the global panel that icon selects (not a conversation tab).
 *
 * Bundle convention: `window.__ModuleLoader__.load({ id, factory })` where the
 * factory is a CommonJS-style module body. `require('react')` resolves against
 * the web shell's frozen module table, so nothing here is bundled twice.
 */
window.__ModuleLoader__.load({
  id: 'dsh-server-monitor',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    const FRAME_SRC = '/dsh-server-monitor/'
    const VIEW_ID = 'dsh-server-monitor'

    function isDark() {
      try {
        if (document.body && document.body.hasAttribute('data-ds-dark-theme')) return true
        const root = document.documentElement
        if (root && (root.getAttribute('data-theme') === 'dark' || root.classList.contains('dark'))) return true
      } catch {
        /* a missing document during SSR must not break the component */
      }
      return false
    }

    function extractWorkspaceInfo(props) {
      if (!props || typeof props !== 'object') return { host: '', wsKey: '' }
      const hostCandidates = [
        props.host,
        props.hostname,
        props.ip,
        props.remoteHost,
        props.sshHost,
        props.machine && props.machine.host,
        props.machine && props.machine.id,
        props.workspace && props.workspace.host,
        props.workspace && props.workspace.remoteHost,
        props.workspace && props.workspace.machineId,
        props.workspace && props.workspace.machine && props.workspace.machine.host,
        props.conversation && props.conversation.workspace && props.conversation.workspace.host,
        props.conversation && props.conversation.machine && props.conversation.machine.host,
      ]
      let host = ''
      for (const item of hostCandidates) {
        if (typeof item === 'string' && item.trim() !== '') {
          host = item.trim()
          break
        }
      }
      if (!host) {
        const pathCand = (props.workspace && props.workspace.path) || props.workspacePath || props.cwd || ''
        if (typeof pathCand === 'string' && /^[A-Za-z]:[\\/]/.test(pathCand.trim())) {
          host = 'local'
        }
      }
      const keyCandidates = [
        props.workspaceId,
        props.conversationId,
        props.workspace && (props.workspace.id || props.workspace.path),
        props.conversation && props.conversation.id,
      ]
      let wsKey = ''
      for (const k of keyCandidates) {
        if (typeof k === 'string' && k.trim() !== '') {
          wsKey = k.trim()
          break
        }
      }
      const pathCandidates = [
        props.workspace && props.workspace.path,
        props.workspace && props.workspace.cwd,
        props.workspacePath,
        props.cwd,
        props.session && props.session.cwd,
        props.conversation && props.conversation.cwd,
      ]
      let wsPath = ''
      for (const item of pathCandidates) {
        if (typeof item === 'string' && item.trim() !== '') {
          wsPath = item.trim()
          break
        }
      }
      const sessionCandidates = [
        props.sessionId,
        props.session && props.session.id,
        props.session && props.session.sessionId,
        props.conversation && props.conversation.id,
        props.conversation && props.conversation.sessionId,
      ]
      let session = ''
      for (const item of sessionCandidates) {
        if (typeof item === 'string' && item.trim() !== '') {
          session = item.trim()
          break
        }
      }
      return { host, wsKey, path: wsPath, session }
    }

    function MonitorFrame(props) {
      const [dark, setDark] = React.useState(isDark)
      const isWorkspace = Boolean(props && props.__workspaceScope)
      const wsInfo = isWorkspace ? extractWorkspaceInfo(props) : { host: '', wsKey: '', path: '', session: '' }

      React.useEffect(() => {
        if (typeof MutationObserver !== 'function') return undefined
        const sync = () => setDark(isDark())
        const observer = new MutationObserver(sync)
        if (document.body) {
          observer.observe(document.body, {
            attributes: true,
            attributeFilter: ['data-ds-dark-theme', 'class', 'data-theme'],
          })
        }
        observer.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['data-theme', 'class'],
        })
        sync()
        return () => observer.disconnect()
      }, [])

      const qs = [`theme=${dark ? 'dark' : 'light'}`]
      if (isWorkspace) qs.push('scope=workspace')
      if (wsInfo.host) qs.push(`host=${encodeURIComponent(wsInfo.host)}`)
      if (wsInfo.wsKey) qs.push(`ws=${encodeURIComponent(wsInfo.wsKey)}`)
      if (wsInfo.path) qs.push(`path=${encodeURIComponent(wsInfo.path)}`)
      if (wsInfo.session) qs.push(`session=${encodeURIComponent(wsInfo.session)}`)
      const src = `${FRAME_SRC}?${qs.join('&')}`
      return h(
        'div',
        {
          style: {
            width: '100%',
            height: '100%',
            minHeight: '520px',
            display: 'flex',
            overflow: 'hidden',
          },
        },
        h('iframe', {
          src,
          title: '资源监控',
          style: {
            flex: '1 1 auto',
            width: '100%',
            height: '100%',
            border: '0',
            display: 'block',
            background: 'transparent',
            colorScheme: dark ? 'dark' : 'light',
          },
        }),
      )
    }

    /** Left-sidebar icon: a small server rack. */
    function ServerIcon(props) {
      const size = props && typeof props.size === 'number' ? props.size : 18
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('rect', { x: 3, y: 4, width: 18, height: 6, rx: 1.6 }),
        h('rect', { x: 3, y: 14, width: 18, height: 6, rx: 1.6 }),
        h('path', { d: 'M7 7h.01M7 17h.01' }),
      )
    }


    function openResourcePanel(wsKey) {
      const old = document.getElementById('dsh-server-monitor-panel')
      if (old) old.remove()
      const overlay = document.createElement('div')
      overlay.id = 'dsh-server-monitor-panel'
      Object.assign(overlay.style, {
        position: 'fixed', inset: '0', zIndex: '2147483000',
        background: 'rgba(0,0,0,.22)', display: 'flex', justifyContent: 'flex-end',
        padding: '18px', boxSizing: 'border-box',
      })
      const panel = document.createElement('div')
      Object.assign(panel.style, {
        width: 'min(920px, calc(100vw - 36px))', height: '100%', display: 'flex',
        flexDirection: 'column', overflow: 'hidden', borderRadius: '14px',
        border: '1px solid rgba(127,127,127,.35)', background: 'rgba(22,22,25,.97)',
        boxShadow: '0 24px 80px rgba(0,0,0,.45)',
      })
      const header = document.createElement('div')
      Object.assign(header.style, {
        display: 'flex', alignItems: 'center', gap: '10px', padding: '9px 12px',
        borderBottom: '1px solid rgba(127,127,127,.25)', color: '#f1f1f3',
        font: '12px/1.2 system-ui, sans-serif',
      })
      const title = document.createElement('span')
      title.textContent = '资源监控'
      title.style.fontWeight = '600'
      const spacer = document.createElement('span')
      spacer.style.flex = '1'
      const close = document.createElement('button')
      close.type = 'button'
      close.textContent = '关闭'
      Object.assign(close.style, {
        border: '1px solid rgba(127,127,127,.35)', borderRadius: '6px',
        background: 'transparent', color: '#d8d8dc', font: '11px/1 system-ui, sans-serif',
        padding: '6px 9px', cursor: 'pointer',
      })
      header.append(title, spacer, close)
      const frame = document.createElement('iframe')
      frame.title = '资源监控'
      Object.assign(frame.style, {
        flex: '1 1 auto', width: '100%', border: '0', display: 'block',
        background: 'transparent', colorScheme: isDark() ? 'dark' : 'light',
      })
      const query = ['theme=' + (isDark() ? 'dark' : 'light')]
      if (typeof wsKey === 'string' && wsKey.trim() !== '') {
        query.push('scope=workspace', 'ws=' + encodeURIComponent(wsKey.trim()))
      }
      frame.src = FRAME_SRC + '?' + query.join('&')
      panel.append(header, frame)
      overlay.appendChild(panel)
      const dismiss = () => {
        overlay.remove()
        document.removeEventListener('keydown', onKey)
      }
      const onKey = (event) => { if (event.key === 'Escape') dismiss() }
      overlay.addEventListener('click', (event) => { if (event.target === overlay) dismiss() })
      close.addEventListener('click', dismiss)
      document.addEventListener('keydown', onKey)
      document.body.appendChild(overlay)
    }

    function installWorkspaceMenuEntry(ctx) {
      if (typeof document === 'undefined') return () => {}
      let workspaceKey = ''
      let scanTimer = 0
      let observer = null
      let pollTimer = 0
      const removeInjected = () => {
        for (const node of Array.from(document.querySelectorAll('[data-dsh-monitor-workspace-menu]'))) node.remove()
      }
      const isRename = (text) => text === '重命名' || /^rename$/i.test(text)
      const isDelete = (text) => text.includes('删除工作区') || /delete workspace/i.test(text)
      const deepest = (scope, predicate) => {
        let best = null
        for (const element of Array.from(scope.querySelectorAll('*'))) {
          const text = (element.textContent || '').trim()
          if (text !== '' && predicate(text)) best = element
        }
        return best
      }
      const findMenu = () => {
        for (const menu of Array.from(document.querySelectorAll('[role="menu"]'))) {
          const text = menu.textContent || ''
          if (isDelete(text) && /重命名|rename/i.test(text)) return menu
        }
        return null
      }
      const inject = (menu) => {
        if (menu.querySelector('[data-dsh-monitor-workspace-menu]') !== null) return true
        const rename = deepest(menu, isRename)
        const del = deepest(menu, isDelete)
        if (!rename || !del) return false
        let list = rename.parentElement
        while (list && !list.contains(del)) list = list.parentElement
        if (!list) return false
        let item = rename
        while (item.parentElement && item.parentElement !== list) item = item.parentElement
        let deleteItem = del
        while (deleteItem.parentElement && deleteItem.parentElement !== list) deleteItem = deleteItem.parentElement
        const row = item.cloneNode(true)
        row.setAttribute('data-dsh-monitor-workspace-menu', '')
        const label = deepest(row, isRename)
        if (label && label.children.length === 0) label.textContent = '资源监控'
        else row.textContent = '资源监控'
        row.addEventListener('click', (event) => {
          event.preventDefault()
          event.stopPropagation()
          try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) } catch { /* ignore */ }
          openResourcePanel(workspaceKey)
        }, true)
        list.insertBefore(row, deleteItem)
        return true
      }
      const scan = () => {
        try {
          const menu = findMenu()
          if (menu) inject(menu)
        } catch { /* ignore */ }
      }
      const schedule = () => {
        if (scanTimer !== 0) return
        scanTimer = window.setTimeout(() => { scanTimer = 0; scan() }, 60)
      }
      const onPointer = (event) => {
        schedule()
        try {
          const row = event.target && typeof event.target.closest === 'function'
            ? event.target.closest('[data-row-key^="workspace:"]')
            : null
          if (row) workspaceKey = String(row.getAttribute('data-row-key') || '').slice('workspace:'.length)
        } catch { /* ignore */ }
      }
      document.addEventListener('click', onPointer, true)
      document.addEventListener('pointerdown', onPointer, true)
      observer = new MutationObserver(schedule)
      observer.observe(document.body, { childList: true, subtree: true })
      pollTimer = window.setInterval(() => {
        if (document.querySelector('[role="menu"]') !== null) scan()
      }, 500)
      const cleanup = () => {
        if (pollTimer !== 0) window.clearInterval(pollTimer)
        pollTimer = 0
        if (observer) observer.disconnect()
        observer = null
        if (scanTimer !== 0) window.clearTimeout(scanTimer)
        scanTimer = 0
        document.removeEventListener('click', onPointer, true)
        document.removeEventListener('pointerdown', onPointer, true)
        removeInjected()
      }
      removeInjected()
      if (ctx && typeof ctx.effect === 'function') ctx.effect(() => cleanup)
      return cleanup
    }

    function openSessionRow(sessionId, workspaceId) {
      let attempts = 0
      let expanded = false
      const tryOpen = () => {
        attempts += 1
        try {
          const row = document.querySelector('[data-row-key="session:' + String(sessionId).replace(/"/g, '\\"') + '"]')
          if (row) {
            row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }))
            return
          }
          if (workspaceId && !expanded) {
            const group = document.querySelector('[data-row-key="workspace:' + String(workspaceId).replace(/"/g, '\\"') + '"]')
            if (group) {
              if (group.getAttribute('aria-expanded') === 'false') {
                group.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }))
                expanded = true
              }
            }
          }
        } catch { /* ignore */ }
        if (attempts < 150) window.setTimeout(tryOpen, 200)
      }
      window.setTimeout(tryOpen, 120)
    }

    function clickWorkspaceNewSession(workspaceId) {
      return new Promise((resolve) => {
        let attempts = 0
        const tryClick = () => {
          attempts += 1
          try {
            const group = document.querySelector('[data-row-key="workspace:' + String(workspaceId).replace(/"/g, '\\"') + '"]')
            if (group) {
              const button = Array.from(group.querySelectorAll('button')).find((candidate) => {
                const label = candidate.getAttribute('aria-label') || candidate.getAttribute('title') || ''
                return label.includes('新建会话') || /new session/i.test(label)
              })
              if (button) {
                button.click()
                resolve(true)
                return
              }
            }
          } catch { /* ignore */ }
          if (attempts < 100) window.setTimeout(tryClick, 200)
          else resolve(false)
        }
        window.setTimeout(tryClick, 100)
      })
    }

    const newSessionStore = {
      open: false,
      server: null,
      seq: 0,
      listeners: new Set(),
      set(open, server) {
        this.open = open
        this.server = server || null
        this.seq += 1
        for (const listener of this.listeners) listener(this.seq)
      },
      subscribe(listener) {
        this.listeners.add(listener)
        return () => this.listeners.delete(listener)
      },
    }

    function nativeNewSessionOpen(server) {
      newSessionStore.set(true, server)
    }

    function useNewSessionStore() {
      const [, force] = React.useState(0)
      React.useEffect(() => newSessionStore.subscribe(() => force((value) => value + 1)), [])
      return newSessionStore
    }

    function SessionPathChip({ ctx }) {
      const sessions = ctx.get('sessions')
      const [, force] = React.useState(0)
      React.useEffect(() => {
        const unsubscribe = sessions && sessions.list && typeof sessions.list.subscribe === 'function'
          ? sessions.list.subscribe(() => force((value) => value + 1))
          : undefined
        const timer = window.setInterval(() => force((value) => value + 1), 1000)
        return () => {
          if (unsubscribe) unsubscribe()
          window.clearInterval(timer)
        }
      }, [sessions])
      let cwd = ''
      try {
        const rows = sessions && sessions.list ? sessions.list.getSnapshot().byId : {}
        let sessionId = ''
        try {
          const node = document.querySelector('[data-conversation-session]')
          sessionId = String((node && node.getAttribute('data-conversation-session')) || '')
        } catch { /* ignore */ }
        const current = (sessionId !== '' && rows[sessionId]) || Object.values(rows || {}).find((row) => Number(row && row.retainedBy && row.retainedBy.mainView) > 0)
        cwd = String((current && current.cwd) || '')
      } catch { /* ignore */ }
      if (cwd === '') return null
      return h('span', {
        title: cwd,
        style: {
          display: 'inline-block', maxWidth: '300px', overflow: 'hidden', textOverflow: 'ellipsis',
          whiteSpace: 'nowrap', padding: '2px 7px', marginRight: '6px', borderRadius: '6px',
          border: '1px solid var(--dsw-alias-border-l2, #3a3a40)',
          color: 'var(--dsw-alias-text-3, #8d8d95)', fontSize: '10px', verticalAlign: 'middle',
        },
      }, cwd)
    }

    function NativeNewSessionDialog({ ctx }) {
      const store = useNewSessionStore()
      const server = store.server
      const [path, setPath] = React.useState('')
      const [dirs, setDirs] = React.useState([])
      const [parent, setParent] = React.useState('')
      const [browsePath, setBrowsePath] = React.useState('')
      const [loading, setLoading] = React.useState(false)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [showBrowser, setShowBrowser] = React.useState(false)

      React.useEffect(() => {
        if (!store.open) return
        setPath('')
        setError('')
        setBusy(false)
        setShowBrowser(false)
        void loadDirectory('~')
      }, [store.open, store.seq])

      React.useEffect(() => {
        if (!store.open) return undefined
        const onKey = (event) => { if (event.key === 'Escape') store.set(false, null) }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [store.open])

      async function loadDirectory(target) {
        if (!server || !server.id) return
        setLoading(true)
        setError('')
        try {
          const response = await fetch('/dsh-server-monitor/api/hosts/' + encodeURIComponent(server.id) + '/browse?path=' + encodeURIComponent(target || '~'), { cache: 'no-store', headers: { accept: 'application/json' } })
          const body = await response.json()
          if (!response.ok || !body.ok) throw new Error(body.error || '读取目录失败')
          setPath(body.path)
          setBrowsePath(body.path)
          setParent(body.parent || '')
          setDirs(Array.isArray(body.dirs) ? body.dirs : [])
          setShowBrowser(true)
        } catch (caught) {
          setError(String(caught && caught.message ? caught.message : caught))
        } finally {
          setLoading(false)
        }
      }

      async function create() {
        const target = String(path || '').trim()
        if (target === '') { setError('请选择工作区目录'); return }
        let workspacePath = target
        if (target.startsWith('/') && server && server.id) {
          try {
            const mapped = await fetch('/dsh-server-monitor/api/hosts/' + encodeURIComponent(server.id) + '/workspace-path?path=' + encodeURIComponent(target), { cache: 'no-store', headers: { accept: 'application/json' } })
            const mappedBody = await mapped.json()
            if (!mapped.ok || !mappedBody.ok || !mappedBody.path) throw new Error((mappedBody && mappedBody.error) || '无法映射远程路径')
            workspacePath = mappedBody.path
          } catch (caught) {
            setError(String(caught && caught.message ? caught.message : caught))
            return
          }
        }
        const workspaces = ctx.get('workspaces')
        const sessions = ctx.get('sessions')
        if (!workspaces || !sessions) { setError('当前 DSH 版本不支持创建会话'); return }
        setBusy(true)
        setError('')
        try {
          let existingWorkspace = null
          try {
            const wanted = workspacePath.toLowerCase()
            existingWorkspace = workspaces.list.getSnapshot().items.find((item) => String(item.path || '').toLowerCase() === wanted) || null
          } catch { /* ignore */ }
          const workspace = await workspaces.create({ path: workspacePath })
          const basename = String(workspacePath.split(/[\\/]/).filter(Boolean).pop() || '')
          const serverName = (server && (server.name || server.host)) || ''
          const currentTitle = String((existingWorkspace && existingWorkspace.title) || '')
          const shouldRename = existingWorkspace === null || currentTitle === '' || currentTitle === basename
          if (shouldRename && typeof workspaces.rename === 'function' && serverName !== '') {
            let title = serverName
            try {
              const taken = new Set(workspaces.list.getSnapshot().items.filter((item) => item.workspaceId !== workspace.workspaceId).map((item) => String(item.title || '').toLowerCase()))
              let suffix = 2
              while (taken.has(title.toLowerCase())) {
                title = serverName + ' (' + suffix + ')'
                suffix += 1
              }
            } catch { /* ignore */ }
            try { await workspaces.rename(workspace.workspaceId, title) } catch { /* keep current title */ }
          }
          const before = new Set(Array.isArray(workspace.sessionIds) ? workspace.sessionIds : [])
          const opened = await clickWorkspaceNewSession(workspace.workspaceId)
          if (!opened) throw new Error('找不到该工作区的“新建会话”按钮')
          store.set(false, null)
          await new Promise((resolve) => window.setTimeout(resolve, 1000))
          let sessionId = ''
          try {
            const activeRow = document.querySelector('[data-row-key^="session:"][aria-selected="true"]')
            if (activeRow) {
              const key = String(activeRow.getAttribute('data-row-key') || '')
              if (key.startsWith('session:')) sessionId = key.slice('session:'.length)
            }
          } catch { /* ignore */ }
          if (sessionId === '') {
            try {
              const current = workspaces.list.getSnapshot().items.find((item) => item.workspaceId === workspace.workspaceId)
              sessionId = ((current && current.sessionIds) || []).find((id) => !before.has(id)) || ''
            } catch { /* ignore */ }
          }
          if (sessionId === '') return
          let workspaceTitle = ''
          try {
            const current = workspaces.list.getSnapshot().items.find((item) => item.workspaceId === workspace.workspaceId)
            workspaceTitle = String((current && current.title) || '')
          } catch { /* ignore */ }
          const baseName = workspaceTitle || basename || '新会话'
          let finalName = baseName
          try {
            const titles = new Set(Object.values(sessions.list.getSnapshot().byId || {}).map((row) => String(row.title || '').toLowerCase()))
            let suffix = 2
            while (titles.has(finalName.toLowerCase())) {
              finalName = baseName + ' (' + suffix + ')'
              suffix += 1
            }
          } catch { /* title uniqueness is best effort */ }
          try {
            await sessions.using(sessionId, { source: 'dsh-server-monitor' }, () => undefined)
          } catch { /* opening the session is best effort */ }
          try {
            if (typeof sessions.refresh === 'function') await sessions.refresh()
          } catch { /* list refresh is best effort */ }
          await new Promise((resolve) => window.setTimeout(resolve, 900))
          for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
              if (sessions.manager && typeof sessions.manager.rename === 'function') {
                const renamed = await sessions.manager.rename(sessionId, finalName)
                if (renamed && renamed.ok === false) throw new Error((renamed.error && renamed.error.message) || 'rename failed')
              } else {
                await sessions.using(sessionId, { source: 'dsh-server-monitor' }, (reference) => reference.binding.session.rename(finalName))
              }
              break
            } catch {
              await new Promise((resolve) => window.setTimeout(resolve, 300))
            }
          }
        } catch (caught) {
          setError(String(caught && caught.message ? caught.message : caught))
        } finally {
          setBusy(false)
        }
      }

      if (!store.open) return null
      const label = { fontSize: '11px', color: 'var(--dsw-alias-text-3, #8d8d95)', marginBottom: '5px', display: 'block' }
      const control = { width: '100%', boxSizing: 'border-box', padding: '7px 8px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border-l2, #3a3a40)', background: 'var(--dsw-alias-bg-l1, #161619)', color: 'var(--dsw-alias-text-1, #f2f2f3)', fontSize: '12px', outline: 'none' }
      const button = { padding: '6px 10px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border-l2, #3a3a40)', background: 'transparent', color: 'var(--dsw-alias-text-1, #f2f2f3)', fontSize: '11px', cursor: 'pointer', whiteSpace: 'nowrap' }
      const primary = { ...button, borderColor: '#4c7dff', background: '#4c7dff', color: '#ffffff', fontWeight: 600 }
      return h('div', {
        style: { position: 'fixed', inset: 0, zIndex: 2147483000, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(0,0,0,.42)', padding: '18px', boxSizing: 'border-box' },
        onMouseDown: (event) => { if (event.target === event.currentTarget) store.set(false, null) },
      }, h('div', {
        role: 'dialog', 'aria-modal': 'true', 'aria-label': '新建会话',
        style: { width: 'min(560px, 100%)', maxHeight: 'min(84vh, 680px)', overflow: 'auto', borderRadius: '16px', border: '1px solid var(--dsw-alias-border-l2, #3a3a40)', background: 'var(--dsw-alias-bg-base, #1c1c20)', color: 'var(--dsw-alias-text-1, #f2f2f3)', boxShadow: '0 24px 80px rgba(0,0,0,.5)', padding: '18px', boxSizing: 'border-box' },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px' } },
          h('div', { style: { fontSize: '14px', fontWeight: 600, flex: '1 1 auto' } }, '新建会话'),
          h('button', { type: 'button', onClick: () => store.set(false, null), style: { ...button, border: 0, background: 'transparent', fontSize: '18px', padding: '0 4px' }, 'aria-label': '关闭' }, '×'),
        ),
        h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-text-2, #b6b6bd)', paddingBottom: '12px', marginBottom: '14px', borderBottom: '1px solid var(--dsw-alias-border-l2, #3a3a40)' } }, (server && server.host) || '服务器'),
        h('label', { style: label }, '选择该服务器的工作区'),
        h('div', { style: { display: 'flex', gap: '6px', marginBottom: '10px' } },
          h('input', { value: path, readOnly: true, placeholder: '点击浏览选择目录', style: { ...control, flex: '1 1 auto' } }),
          h('button', { type: 'button', style: button, onClick: () => loadDirectory(path || '~') }, '浏览目录'),
          h('button', { type: 'button', style: button, onClick: () => loadDirectory('~') }, '主目录'),
        ),
        showBrowser ? h('div', { style: { marginBottom: '10px', border: '1px solid var(--dsw-alias-border-l2, #3a3a40)', borderRadius: '8px', background: 'var(--dsw-alias-bg-l1, #161619)', padding: '7px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '5px', fontSize: '11px', color: 'var(--dsw-alias-text-3, #8d8d95)' } },
            h('button', { type: 'button', style: { ...button, border: 0, background: 'transparent' }, onClick: () => loadDirectory(parent || '/') }, '↑ 上一级'),
            h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, browsePath || path),
          ),
          h('div', { style: { maxHeight: '210px', overflow: 'auto', display: 'flex', flexDirection: 'column', gap: '2px' } },
            dirs.map((dir) => h('button', {
              key: dir, type: 'button',
              style: { textAlign: 'left', padding: '5px 7px', border: 0, borderRadius: '5px', background: 'transparent', color: 'var(--dsw-alias-text-1, #f2f2f3)', fontSize: '11px', cursor: 'pointer' },
              onClick: () => loadDirectory((browsePath || '/').replace(/\/$/, '') + '/' + dir),
            }, '📁 ' + dir)),
          ),
          h('div', { style: { marginTop: '5px', fontSize: '10px', color: 'var(--dsw-alias-text-3, #8d8d95)' } }, loading ? '正在读取目录…' : (dirs.length + ' 个目录')),
        ) : null,
        error ? h('div', { style: { marginBottom: '10px', padding: '7px 8px', borderRadius: '7px', background: 'rgba(220,70,70,.12)', color: '#ff9b9b', fontSize: '11px', lineHeight: 1.5 } }, error) : null,
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', paddingTop: '12px', marginTop: '4px', borderTop: '1px solid var(--dsw-alias-border-l2, #3a3a40)' } },
          h('button', { type: 'button', style: button, onClick: () => store.set(false, null) }, '取消'),
          h('button', { type: 'button', disabled: busy, style: { ...primary, opacity: busy ? 0.6 : 1 }, onClick: create }, busy ? '创建中…' : '创建并启动'),
        ),
      ))
    }

    function installNewSessionBridge(ctx, isOverlayReady) {
      if (typeof window === 'undefined') return () => {}
      const handler = (event) => {
        const data = event && event.data
        if (data && data.type === 'dsh-server-monitor:open-new-session') {
          if (typeof isOverlayReady === 'function' && !isOverlayReady()) {
            try {
              event.source.postMessage({ type: 'dsh-server-monitor:new-session-unavailable', error: '当前 DSH 版本不支持原生新建会话弹窗，请升级 DSH 后重试' }, '*')
            } catch { /* ignore */ }
            return
          }
          nativeNewSessionOpen(data.server || {})
          return
        }
        if (!data || (data.type !== 'dsh-server-monitor:new-session' && data.type !== 'dsh-server-monitor:list-workspaces' && data.type !== 'dsh-server-monitor:browse-workspace')) return
        const requestId = String(data.requestId || '')
        const reply = (payload, type = 'dsh-server-monitor:new-session-result') => {
          try {
            event.source.postMessage({ type, requestId, ...payload }, '*')
          } catch { /* the frame may have gone away */ }
        }
        const workspaces = ctx.get && ctx.get('workspaces')
        const sessions = ctx.get && ctx.get('sessions')
        if (data.type === 'dsh-server-monitor:list-workspaces') {
          if (!workspaces || !workspaces.list || typeof workspaces.list.getSnapshot !== 'function') {
            reply({ ok: false, error: '当前 DSH 版本不支持读取工作区' })
            return
          }
          const snapshot = workspaces.list.getSnapshot()
          const items = Array.isArray(snapshot && snapshot.items) ? snapshot.items : []
          reply({ ok: true, workspaces: items.map((item) => ({ workspaceId: item.workspaceId, title: item.title, path: item.path })) }, 'dsh-server-monitor:list-workspaces-result')
          return
        }
        if (data.type === 'dsh-server-monitor:browse-workspace') {
          const picker = ctx.remote && ctx.remote.directoryPicker
          if (!picker || typeof picker.pick !== 'function') {
            reply({ ok: false, error: '当前 DSH 版本不支持目录选择' }, 'dsh-server-monitor:browse-result')
            return
          }
          Promise.resolve()
            .then(() => picker.pick())
            .then((value) => reply({ ok: true, path: String(value || '') }, 'dsh-server-monitor:browse-result'))
            .catch((error) => reply({ ok: false, error: String(error && error.message ? error.message : error) }, 'dsh-server-monitor:browse-result'))
          return
        }
        if (!workspaces || !sessions || typeof workspaces.create !== 'function' || typeof sessions.create !== 'function') {
          reply({ ok: false, error: '当前 DSH 版本不支持从监控面板创建会话' })
          return
        }
        const path = String(data.path || '').trim()
        const name = String(data.name || '').trim()
        if (path === '') {
          reply({ ok: false, error: '请填写工作区目录' })
          return
        }
        let workspaceId = ''
        Promise.resolve()
          .then(() => workspaces.create({ path }))
          .then((workspace) => {
            workspaceId = workspace.workspaceId
            return sessions.create({ workspaceId })
          })
          .then(async (sessionId) => {
            if (name !== '') {
              try {
                await sessions.using(sessionId, { source: 'dsh-server-monitor' }, (reference) => reference.binding.session.rename(name))
              } catch { /* title rename is best effort */ }
            }
            openSessionRow(sessionId)
            reply({ ok: true, sessionId, workspaceId })
          })
          .catch((error) => {
            reply({ ok: false, error: String(error && error.message ? error.message : error) })
          })
      }
      window.addEventListener('message', handler)
      return () => window.removeEventListener('message', handler)
    }

    function apply(ctx) {
      const slots = ctx.slots
      if (!slots || typeof slots.register !== 'function') return
      try { installWorkspaceMenuEntry(ctx) } catch { /* optional */ }
      let overlayReady = false
      try { ctx.effect(() => installNewSessionBridge(ctx, () => overlayReady)) } catch { /* optional */ }
      try {
        if (slots.inject) slots.inject('shell.overlay', () => slots.register(
          { name: 'shell.overlay', id: 'dsh-server-monitor-new-session', order: 80 },
          () => h(NativeNewSessionDialog, { ctx }),
        ))
        overlayReady = true
      } catch { /* shell.overlay is optional */ }
      try {
        slots.inject('conversation.session.header.utilities', () => slots.register(
          { name: 'conversation.session.header.utilities', id: 'dsh-server-monitor-session-path', order: 30 },
          () => h(SessionPathChip, { ctx }),
        ))
      } catch { /* session header utilities are optional */ }

      // Global panel body: selecting the left-sidebar entry renders this.
      try {
        slots.inject('main', () => slots.register(
          { name: 'main', key: VIEW_ID },
          MonitorFrame,
        ))
      } catch {
        /* older shell without a keyed main slot */
      }

      // Left sidebar entry.
      try {
        slots.inject('sidebar.panellist', () => slots.register(
          {
            name: 'sidebar.panellist',
            id: VIEW_ID,
            order: 40,
            label: () => '服务器资源',
          },
          ServerIcon,
        ))
      } catch {
        /* sidebar.panellist is optional */
      }

      function WorkspaceMonitorFrame(props) {
        return h(MonitorFrame, { ...(props || {}), __workspaceScope: true })
      }
      // Conversation / workspace top tab (next to 对话 / 轨迹 / 上下文 / 编队).
      try {
        slots.inject('conversation.view', () => slots.register(
          { name: 'conversation.view', id: VIEW_ID, order: 46, label: () => '资源监控' },
          WorkspaceMonitorFrame,
        ))
      } catch {
        /* older shell without conversation.view */
      }
    }

    return { name: 'dsh-server-monitor', inject: ['slots', 'workspaces', 'sessions', 'remote'], apply }
  },
})
