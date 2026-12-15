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
      if (isWorkspace) qs.push('scope=workspace', 'detail=1')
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
      const cleanup = () => {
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
      const [notice, setNotice] = React.useState('')
      const [autoTerminal, setAutoTerminal] = React.useState(() => {
        try { return window.localStorage.getItem('dsh-server-monitor:auto-terminal') !== '0' } catch { return true }
      })
      const [autoFiles, setAutoFiles] = React.useState(() => {
        try { return window.localStorage.getItem('dsh-server-monitor:auto-files') !== '0' } catch { return true }
      })
      const [showBrowser, setShowBrowser] = React.useState(false)

      React.useEffect(() => {
        if (!store.open) return
        setPath('')
        setError('')
        setBusy(false)
        setNotice('')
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
          let mirrored = false
          try {
            const machinesResponse = await fetch('/dsh-remote/machines', { cache: 'no-store', headers: { accept: 'application/json' } })
            if (machinesResponse.ok) {
              const machinesBody = await machinesResponse.json()
              const machines = Array.isArray(machinesBody && machinesBody.machines) ? machinesBody.machines : []
              const wantedHost = String(server.host || '').toLowerCase()
              const wantedName = String(server.name || '').toLowerCase()
              const machine = machines.find((item) => {
                const id = String(item.id || '')
                const host = String(item.host || '').toLowerCase()
                const name = String(item.name || '').toLowerCase()
                return (server.machineId && id === String(server.machineId))
                  || (wantedHost !== '' && host === wantedHost)
                  || (wantedName !== '' && (name === wantedName || host === wantedName))
              })
              if (machine) {
                const mirrorResponse = await fetch('/dsh-remote/mirror', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json', accept: 'application/json' },
                  body: JSON.stringify({ path: target, machineId: machine.id, registerWorkspace: true }),
                })
                const mirrorBody = await mirrorResponse.json()
                if (mirrorResponse.ok && mirrorBody && mirrorBody.ok && mirrorBody.localMirror) {
                  workspacePath = String(mirrorBody.localMirror)
                  mirrored = true
                }
              }
            }
          } catch { /* dsh-remote unavailable; fall back to local mapping */ }
          if (!mirrored) {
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
          void (async () => {
            let sessionId = ''
            for (let attempt = 0; attempt < 25; attempt += 1) {
              await new Promise((resolve) => window.setTimeout(resolve, 200))
              try {
                const current = workspaces.list.getSnapshot().items.find((item) => item.workspaceId === workspace.workspaceId)
                sessionId = ((current && current.sessionIds) || []).find((id) => !before.has(id)) || ''
              } catch { /* retry */ }
              if (sessionId !== '') break
            }
            if (sessionId === '') return
            const right = ctx.get && ctx.get('sidebarRight')
            if (!right) return
            await new Promise((resolve) => window.setTimeout(resolve, 400))
            if (autoFiles) {
              try { right.openTabIn(sessionId, REMOTE_FILES_KIND, { params: { hostId: server.id } }) } catch { /* ignore */ }
            }
            if (autoTerminal) {
              try {
                const response = await fetch('/dsh-server-monitor/api/hosts/' + encodeURIComponent(server.id) + '/terminal-launcher', { cache: 'no-store' })
                const body = await response.json()
                if (body && body.ok && body.command) await openSshTerminal(ctx, sessionId, String(body.command))
              } catch { /* ignore */ }
            }
          })()
          return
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
        h('div', { style: { marginBottom: '12px', paddingTop: '10px', borderTop: '1px solid var(--dsw-alias-border-l2, #3a3a40)' } },
          h('div', { style: { ...label, marginBottom: '6px' } }, '创建后打开'),
          h('div', { style: { display: 'flex', gap: '16px', flexWrap: 'wrap', fontSize: '11px', color: 'var(--dsw-alias-text-2, #b6b6bd)' } },
            h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'default' } },
              h('input', { type: 'checkbox', checked: autoTerminal, onChange: (event) => { const next = event.target.checked; setAutoTerminal(next); try { window.localStorage.setItem('dsh-server-monitor:auto-terminal', next ? '1' : '0') } catch { /* ignore */ } } }),
              '远程终端'),
            h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'default' } },
              h('input', { type: 'checkbox', checked: autoFiles, onChange: (event) => { const next = event.target.checked; setAutoFiles(next); try { window.localStorage.setItem('dsh-server-monitor:auto-files', next ? '1' : '0') } catch { /* ignore */ } } }),
              '远程文件夹'),
          ),
        ),
        notice ? h('div', { style: { marginBottom: '10px', padding: '9px 10px', borderRadius: '8px', background: 'rgba(76,125,255,.12)', color: '#9db8ff', fontSize: '11px', lineHeight: 1.6 } }, notice) : null,
        error ? h('div', { style: { marginBottom: '10px', padding: '7px 8px', borderRadius: '7px', background: 'rgba(220,70,70,.12)', color: '#ff9b9b', fontSize: '11px', lineHeight: 1.5 } }, error) : null,
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', paddingTop: '12px', marginTop: '4px', borderTop: '1px solid var(--dsw-alias-border-l2, #3a3a40)' } },
          h('button', { type: 'button', style: button, onClick: () => store.set(false, null) }, '取消'),
          h('button', { type: 'button', disabled: busy, style: { ...primary, opacity: busy ? 0.6 : 1 }, onClick: notice ? () => store.set(false, null) : create }, notice ? '关闭' : busy ? '创建中…' : '创建并打开会话'),
        ),
      ))
    }

    const RIGHT_TERMINAL_KEY = 'dsh-server-monitor:right-terminal'
    const RIGHT_FILES_KEY = 'dsh-server-monitor:right-files'

    function currentSessionId(ctx) {
      try {
        const node = document.querySelector('[data-conversation-session]')
        const fromDom = String((node && node.getAttribute('data-conversation-session')) || '')
        if (fromDom !== '') return fromDom
        const sessions = ctx && ctx.get && ctx.get('sessions')
        const rows = sessions && sessions.list ? sessions.list.getSnapshot().byId : {}
        const current = Object.values(rows || {}).find((row) => Number(row && row.retainedBy && row.retainedBy.mainView) > 0)
        if (current && current.id) return String(current.id)
        const selected = document.querySelector('[data-row-key^="session:"][aria-selected="true"]')
        const key = selected ? String(selected.getAttribute('data-row-key') || '') : ''
        return key.startsWith('session:') ? key.slice('session:'.length) : ''
      } catch {
        return ''
      }
    }

    function openFilesPanel(ctx, targetSessionId) {
      const right = ctx.get && ctx.get('sidebarRight')
      if (!right) return false
      const sessionId = String(targetSessionId || currentSessionId())
      try {
        if (typeof right.openTabIn === 'function' && sessionId !== '') right.openTabIn(sessionId, 'dsh-remote/explorer')
        else if (typeof right.openTab === 'function') right.openTab('dsh-remote/explorer')
        return true
      } catch { return false }
    }

    function openTerminalPanel(ctx, targetSessionId) {
      const right = ctx.get && ctx.get('sidebarRight')
      if (!right) return false
      const terminals = ctx.get && ctx.get('webTerminals')
      const sessionId = String(targetSessionId || currentSessionId())
      if (terminals && typeof terminals.launchShells === 'function' && sessionId !== '') {
        const controller = new AbortController()
        Promise.resolve(terminals.launchShells(sessionId, controller.signal)).then((choices) => {
          const shells = (choices && choices.shells) || []
          const isRemoteShell = (shell) => shell.name === 'remote ssh' || /(^|[\\/])remote ssh(?:\.cmd)?$/i.test(shell.path || '')
          let cwd = ''
          try {
            const sessionsService = ctx.get && ctx.get('sessions')
            const row = sessionsService && sessionsService.list ? sessionsService.list.getSnapshot().byId[sessionId] : null
            cwd = String((row && row.cwd) || '')
          } catch { /* ignore */ }
          const remoteSession = /[\\/]remote-workspaces[\\/]/i.test(cwd)
          const shell = remoteSession
            ? shells.find(isRemoteShell) || shells[0]
            : shells.find((item) => !isRemoteShell(item) && item.path === (choices && choices.selectedShell))
              || shells.find((item) => !isRemoteShell(item))
              || shells[0]
          if (shell && typeof right.openTabIn === 'function') right.openTabIn(sessionId, 'terminal', { params: { shellPath: shell.path } })
          else if (shell && typeof right.openTab === 'function') right.openTab('terminal', { params: { shellPath: shell.path } })
          else if (typeof right.openTabIn === 'function') right.openTabIn(sessionId, 'terminal')
          else if (typeof right.openTab === 'function') right.openTab('terminal')
        }).catch(() => {
          try {
            if (typeof right.openTabIn === 'function') right.openTabIn(sessionId, 'terminal')
            else if (typeof right.openTab === 'function') right.openTab('terminal')
          } catch { /* ignore */ }
        })
        return true
      }
      try {
        if (typeof right.openTabIn === 'function' && sessionId !== '') right.openTabIn(sessionId, 'terminal')
        else right.openTab('terminal')
        return true
      } catch { return false }
    }

    function applyRightPanels(ctx, targetSessionId) {
      let terminal = false
      let files = false
      try {
        terminal = window.localStorage.getItem(RIGHT_TERMINAL_KEY) === '1'
        files = window.localStorage.getItem(RIGHT_FILES_KEY) === '1'
      } catch { /* ignore */ }
      if (files) openFilesPanel(ctx, targetSessionId)
      if (terminal) openTerminalPanel(ctx, targetSessionId)
    }

    function installRightPanelBridge(ctx) {
      if (typeof window === 'undefined') return () => {}
      const handler = (event) => {
        const data = event && event.data
        if (!data || data.type !== 'dsh-server-monitor:right-panel') return
        const key = data.panel === 'terminal' ? RIGHT_TERMINAL_KEY : data.panel === 'files' ? RIGHT_FILES_KEY : ''
        if (key === '') return
        try {
          if (data.enabled === true) window.localStorage.setItem(key, '1')
          else window.localStorage.removeItem(key)
        } catch { /* ignore */ }
        if (data.panel === 'terminal') {
          if (data.enabled === true) openTerminalPanel(ctx)
        } else if (data.enabled === true) {
          openFilesPanel(ctx)
        }
      }
      window.addEventListener('message', handler)
      return () => window.removeEventListener('message', handler)
    }

    function openSshTerminal(ctx, sessionId, command) {
      const right = ctx.get && ctx.get('sidebarRight')
      const terminals = ctx.get && ctx.get('webTerminals')
      if (!right || !terminals) return Promise.reject(new Error('终端服务不可用'))
      const open = async () => {
        let shellPath = ''
        try {
          if (typeof terminals.launchShells === 'function') {
            const controller = new AbortController()
            const choices = await terminals.launchShells(sessionId, controller.signal)
            const shells = (choices && choices.shells) || []
            const usable = shells.filter((shell) => {
              const text = (String(shell.path || '') + ' ' + String(shell.name || '')).toLowerCase()
              return !text.includes('wsl') && !text.includes('remote ssh')
            })
            const preferred = usable.find((shell) => /cmd\.exe$/i.test(shell.path || '') || /^cmd$/i.test(shell.name || ''))
              || usable.find((shell) => /powershell|pwsh/i.test(String(shell.name || '') + ' ' + String(shell.path || '')))
              || usable[0]
            if (preferred && preferred.path) shellPath = preferred.path
          }
        } catch { /* use DSH default */ }
        if (shellPath !== '') right.openTabIn(sessionId, 'terminal', { params: { shellPath } })
        else right.openTabIn(sessionId, 'terminal')
        return await new Promise((resolve, reject) => {
          let attempts = 0
          const tick = () => {
            attempts += 1
            try {
              const tabs = typeof right.tabsIn === 'function' ? right.tabsIn(sessionId) : []
              const tab = tabs.filter((item) => item.kind === 'terminal').pop()
              if (tab && typeof terminals.view === 'function') {
                const view = terminals.view(sessionId, tab.id, tab.contentId)
                if (view) {
                  try { view.refresh() } catch { /* ignore */ }
                  const state = view.state && view.state.getSnapshot ? view.state.getSnapshot() : null
                  if (state && state.writable === true) {
                    view.write(command + '\r')
                    resolve(true)
                    return
                  }
                }
              }
            } catch { /* retry */ }
            if (attempts < 40) window.setTimeout(tick, 200)
            else reject(new Error('终端启动超时'))
          }
          window.setTimeout(tick, 300)
        })
      }
      return open()
    }

    function RemoteTerminalPane({ ctx, tab }) {
      const sessionId = String((tab && tab.scope && tab.scope.sessionId) || (ctx ? currentSessionId(ctx) : ''))
      const [status, setStatus] = React.useState('正在打开远程终端…')
      React.useEffect(() => {
        let cancelled = false
        const run = async () => {
          if (sessionId === '') { setStatus('当前会话未绑定远程服务器'); return }
          try {
            const resolved = await fetch('/dsh-server-monitor/api/resolve-workspace?session=' + encodeURIComponent(sessionId), { cache: 'no-store' })
            const resolvedBody = await resolved.json()
            const workspace = resolvedBody && resolvedBody.workspace
            if (!workspace || !workspace.id) {
              setStatus(workspace && workspace.local === true ? '当前会话是本地工作区，未绑定远程服务器' : '当前会话未绑定远程服务器')
              return
            }
            const launcher = await fetch('/dsh-server-monitor/api/hosts/' + encodeURIComponent(workspace.id) + '/terminal-launcher', { cache: 'no-store' })
            const launcherBody = await launcher.json()
            if (!launcherBody || launcherBody.ok !== true || !launcherBody.command) {
              setStatus((launcherBody && launcherBody.error) || '无法获取远程服务器')
              return
            }
            await openSshTerminal(ctx, sessionId, String(launcherBody.command))
            if (cancelled) return
            const right = ctx.get && ctx.get('sidebarRight')
            const tabId = tab && tab.id
            if (tabId) {
              try {
                if (right && typeof right.closeIn === 'function') right.closeIn(sessionId, tabId)
                else if (right && typeof right.close === 'function') right.close(tabId)
              } catch { /* keep tab */ }
            }
          } catch (caught) {
            if (!cancelled) setStatus(String(caught && caught.message ? caught.message : caught))
          }
        }
        void run()
        return () => { cancelled = true }
      }, [sessionId])
      return h('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '10px', minHeight: '220px', color: 'var(--dsw-alias-text-2, #b6b6bd)', fontSize: '12px' } },
        h('div', {}, status),
      )
    }

    function RemoteFilesPane({ ctx, ...props }) {
      const tab = props && props.tab
      const initialSession = String((tab && tab.scope && tab.scope.sessionId) || '')
      const sessionId = initialSession || (ctx ? currentSessionId(ctx) : '')
      const [hostId, setHostId] = React.useState(String((tab && tab.params && tab.params.hostId) || ''))
      const [current, setCurrent] = React.useState('')
      const [entries, setEntries] = React.useState([])
      const [error, setError] = React.useState('')
      const [loading, setLoading] = React.useState(false)
      const [download, setDownload] = React.useState(null)
      const [toast, setToast] = React.useState('')
      const toastTimer = React.useRef(0)
      React.useEffect(() => {
        if (hostId !== '') return
        if (sessionId === '') { setError('当前会话未绑定远程服务器'); return }
        fetch('/dsh-server-monitor/api/resolve-workspace?session=' + encodeURIComponent(sessionId), { cache: 'no-store' })
          .then((response) => response.json())
          .then((body) => {
            if (body && body.ok && body.workspace && body.workspace.id) setHostId(String(body.workspace.id))
            else setError(body && body.workspace && body.workspace.local === true ? '当前会话是本地工作区，未绑定远程服务器' : '当前会话未绑定远程服务器')
          })
          .catch((caught) => setError(String(caught && caught.message ? caught.message : caught)))
      }, [hostId, sessionId])
      const load = (target) => {
        if (hostId === '') return
        setLoading(true)
        setError('')
        fetch('/dsh-server-monitor/api/hosts/' + encodeURIComponent(hostId) + '/files?path=' + encodeURIComponent(target || ''), { cache: 'no-store' })
          .then((response) => response.json().then((body) => ({ ok: response.ok, body })))
          .then((result) => {
            if (!result.ok || !result.body || result.body.ok !== true) throw new Error((result.body && result.body.error) || '读取目录失败')
            setCurrent(String(result.body.path || ''))
            setEntries(Array.isArray(result.body.entries) ? result.body.entries : [])
          })
          .catch((caught) => setError(String(caught && caught.message ? caught.message : caught)))
          .finally(() => setLoading(false))
      }
      React.useEffect(() => { load('') }, [hostId])
      React.useEffect(() => () => { if (toastTimer.current) window.clearTimeout(toastTimer.current) }, [])
      const showToast = (message) => {
        if (toastTimer.current) window.clearTimeout(toastTimer.current)
        setToast(message)
        toastTimer.current = window.setTimeout(() => setToast(''), 3500)
      }
      const downloadEntry = async (name, path) => {
        if (download && download.status === 'downloading') { showToast('请等待当前下载完成'); return }
        let fileHandle = null
        if (typeof window.showSaveFilePicker === 'function') {
          try {
            fileHandle = await window.showSaveFilePicker({ suggestedName: name })
          } catch (pickerError) {
            if (pickerError && pickerError.name === 'AbortError') return
            showToast('无法选择保存位置：' + String(pickerError && pickerError.message ? pickerError.message : pickerError))
            return
          }
        }
        const url = '/dsh-server-monitor/api/hosts/' + encodeURIComponent(hostId) + '/download?path=' + encodeURIComponent(path)
        setDownload({ name, percent: 0, status: 'downloading' })
        let writable = null
        try {
          if (fileHandle) writable = await fileHandle.createWritable()
          const response = await fetch(url, { cache: 'no-store' })
          if (!response.ok) throw new Error('下载失败：HTTP ' + response.status)
          const total = Number(response.headers.get('content-length')) || 0
          const reader = response.body && response.body.getReader ? response.body.getReader() : null
          if (reader) {
            const chunks = []
            let received = 0
            while (true) {
              const part = await reader.read()
              if (part.done) break
              if (writable) await writable.write(part.value)
              else chunks.push(part.value)
              received += part.value.byteLength
              setDownload({ name, percent: total > 0 ? Math.min(99, Math.round(received / total * 100)) : 0, status: 'downloading' })
            }
            if (writable) {
              await writable.close()
              writable = null
            } else {
              const blob = new Blob(chunks)
              const objectUrl = URL.createObjectURL(blob)
              const anchor = document.createElement('a')
              anchor.href = objectUrl
              anchor.download = name
              document.body.appendChild(anchor)
              anchor.click()
              anchor.remove()
              window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
            }
          } else {
            const blob = await response.blob()
            if (writable) {
              await writable.write(blob)
              await writable.close()
              writable = null
            } else {
              const objectUrl = URL.createObjectURL(blob)
              const anchor = document.createElement('a')
              anchor.href = objectUrl
              anchor.download = name
              anchor.click()
              URL.revokeObjectURL(objectUrl)
            }
          }
          setDownload({ name, percent: 100, status: 'done' })
          showToast('下载完成：' + name)
          window.setTimeout(() => setDownload(null), 1200)
        } catch (caught) {
          if (writable) { try { await writable.abort() } catch { /* ignore */ } }
          setDownload(null)
          showToast('下载失败：' + String(caught && caught.message ? caught.message : caught))
        }
      }
      const button = { border: '1px solid var(--dsw-alias-border-l2, #3a3a40)', background: 'transparent', color: 'var(--dsw-alias-text-2, #b6b6bd)', borderRadius: '6px', padding: '3px 7px', fontSize: '10px', cursor: 'default' }
      const parentPath = current.replace(/[\\/][^\\/]*$/, '') || '/'
      return h('div', { style: { padding: '10px', color: 'var(--dsw-alias-text-1, #f2f2f3)', fontSize: '11px', height: '100%', minHeight: 0, overflow: 'auto', overscrollBehavior: 'contain', scrollbarGutter: 'stable', cursor: 'default', boxSizing: 'border-box' } },
        h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', marginBottom: '8px' } },
          h('button', { type: 'button', style: button, onClick: () => load(parentPath) }, '↑ 上一级'),
          h('button', { type: 'button', style: button, onClick: () => load(current) }, '刷新'),
          h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--dsw-alias-text-3, #8d8d95)' } }, current || '—'),
        ),
        loading ? h('div', { style: { color: 'var(--dsw-alias-text-3, #8d8d95)' } }, '正在读取…') : null,
        error ? h('div', { style: { color: '#ff9b9b', marginBottom: '8px' } }, error) : null,
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
          entries.map((entry) => {
            const childPath = (current.replace(/[\\/]$/, '') || '') + '/' + entry.name
            const href = '/dsh-server-monitor/api/hosts/' + encodeURIComponent(hostId) + '/download?path=' + encodeURIComponent(childPath)
            return h('div', { key: entry.name, style: { display: 'flex', alignItems: 'center', gap: '6px', padding: '3px 5px', borderRadius: '5px', contentVisibility: 'auto', containIntrinsicSize: '24px' } },
              entry.type === 'dir'
                ? h('button', { type: 'button', style: { ...button, border: 0, background: 'transparent', padding: 0, textAlign: 'left', flex: '1 1 auto', color: 'inherit' }, onClick: () => load(childPath) }, '📁 ' + entry.name)
                : h('span', { style: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis' } }, '📄 ' + entry.name),
              entry.type !== 'dir' ? h('button', { type: 'button', style: { ...button, textDecoration: 'none' }, onClick: () => downloadEntry(entry.name, childPath) }, '下载') : null,
            )
          }),
        ),
        download ? h('div', { style: { position: 'sticky', bottom: '0', marginTop: '8px', padding: '8px 9px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, #3a3a40)', background: 'var(--dsw-alias-bg-l1, #17171b)', boxShadow: '0 -4px 14px rgba(0,0,0,.18)' } },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '8px', marginBottom: '5px', fontSize: '10.5px' } },
            h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, download.status === 'done' ? '下载完成：' + download.name : '正在下载：' + download.name),
            h('span', { style: { color: 'var(--dsw-alias-text-3, #8d8d95)' } }, download.status === 'done' ? '100%' : download.percent + '%'),
          ),
          h('div', { style: { height: '4px', borderRadius: '99px', background: 'var(--dsw-alias-bg-layer-2, #2a2a30)', overflow: 'hidden' } },
            h('div', { style: { width: (download.status === 'done' ? 100 : download.percent) + '%', height: '100%', background: download.status === 'done' ? '#35b86b' : '#4c7dff', transition: 'width .15s ease' } }),
          ),
        ) : null,
        toast ? h('div', { style: { position: 'sticky', bottom: '0', marginTop: '8px', padding: '7px 9px', borderRadius: '7px', background: 'rgba(53,184,107,.14)', color: '#8fe0ac', fontSize: '10.5px' } }, toast) : null,
      )
    }

    const REMOTE_FILES_KIND = 'server-monitor/files'

    function installRemoteFilesTab(ctx) {
      if (typeof window === 'undefined') return () => {}
      if (typeof ctx.inject !== 'function') return () => {}
      return ctx.effect(() => {
        const disposers = []
        ctx.inject(['sidebarRightTabs', 'slots'], (inner) => {
          const tabs = inner.get('sidebarRightTabs')
          const slots = inner.get('slots')
          if (!tabs || typeof tabs.register !== 'function' || !slots) return
          disposers.push(tabs.register({
            id: REMOTE_FILES_KIND,
            kind: REMOTE_FILES_KIND,
            title: () => '远程文件夹',
            guide: [{ order: 0, title: () => '远程文件夹' }],
          }))
          disposers.push(slots.register({ name: 'sidebar.right.pane.tab', key: REMOTE_FILES_KIND }, (props) => h(RemoteFilesPane, { ...(props || {}), ctx })))
          const terminalKind = 'server-monitor/terminal'
          disposers.push(tabs.register({
            id: terminalKind,
            kind: terminalKind,
            title: () => '远程终端',
            guide: [{ order: 1, title: () => '远程终端' }],
          }))
          disposers.push(slots.register({ name: 'sidebar.right.pane.tab', key: terminalKind }, (props) => h(RemoteTerminalPane, { ...(props || {}), ctx })))
        })
        return () => {
          for (const dispose of disposers.reverse()) {
            try { dispose() } catch { /* ignore */ }
          }
        }
      }, 'dsh-server-monitor.remote-files-tab')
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
        if (!data || (data.type !== 'dsh-server-monitor:new-session' && data.type !== 'dsh-server-monitor:list-workspaces' && data.type !== 'dsh-server-monitor:browse-workspace' && data.type !== 'dsh-server-monitor:remote-panel')) return
        if (data.type === 'dsh-server-monitor:remote-panel') {
          const hostId = String(data.hostId || '').trim()
          const right = ctx.get && ctx.get('sidebarRight')
          const sessionId = String(data.session || currentSessionId(ctx))
          if (!right || hostId === '' || sessionId === '') return
          const fail = (message) => {
            try { event.source.postMessage({ type: 'dsh-server-monitor:remote-panel-error', error: message }, '*') } catch { /* ignore */ }
          }
          fetch('/dsh-server-monitor/api/resolve-workspace?session=' + encodeURIComponent(sessionId), { cache: 'no-store' })
            .then((response) => response.json())
            .then((body) => {
              const workspace = body && body.workspace
              if (!workspace || !workspace.id) {
                fail(workspace && workspace.local === true ? '当前会话是本地工作区，未绑定远程服务器' : '当前会话未绑定远程服务器')
                return
              }
              if (String(workspace.id) !== hostId) {
                fail('当前会话绑定的服务器与所选服务器不一致')
                return
              }
              if (data.panel === 'files') {
                right.openTabIn(sessionId, REMOTE_FILES_KIND, { params: { hostId } })
                return
              }
              if (data.panel === 'terminal') {
                fetch('/dsh-server-monitor/api/hosts/' + encodeURIComponent(hostId) + '/terminal-launcher', { cache: 'no-store' })
                  .then((response) => response.json())
                  .then((launcher) => {
                    if (!launcher || launcher.ok !== true) throw new Error(launcher && launcher.error || '终端启动器失败')
                    if (launcher.command) return openSshTerminal(ctx, sessionId, String(launcher.command))
                    right.openTabIn(sessionId, 'terminal')
                    return true
                  })
                  .catch((error) => fail(String(error && error.message ? error.message : error)))
              }
            })
            .catch((error) => fail(String(error && error.message ? error.message : error)))
          return
        }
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
      try { installRemoteFilesTab(ctx) } catch { /* optional */ }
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

    return { name: 'dsh-server-monitor', inject: ['slots', 'workspaces', 'sessions', 'remote', 'sidebarRight'], apply }
  },
})
