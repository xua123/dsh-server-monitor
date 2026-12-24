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


    function openResourcePanel(wsKey, workspacePath, sessionId) {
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
        border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35))',
        background: 'var(--dsw-alias-bg-layer-1, #171b20)',
        boxShadow: '0 24px 80px rgba(0,0,0,.45)',
      })
      const header = document.createElement('div')
      Object.assign(header.style, {
        display: 'flex', alignItems: 'center', gap: '10px', padding: '9px 12px',
        borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.25))',
        color: 'var(--dsw-alias-label-primary, #f1f1f3)',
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
        border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35))',
        borderRadius: '6px',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary, #d8d8dc)',
        font: '11px/1 system-ui, sans-serif',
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
        query.push('scope=workspace', 'ws=' + encodeURIComponent(wsKey.trim()), 'detail=1')
      }
      if (typeof sessionId === 'string' && sessionId.trim() !== '') query.push('session=' + encodeURIComponent(sessionId.trim()))
      else if (typeof workspacePath === 'string' && workspacePath.trim() !== '') query.push('path=' + encodeURIComponent(workspacePath.trim()))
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
          let workspacePath = ''
          let sessionId = ''
          try {
            const workspaces = ctx.get && ctx.get('workspaces')
            const snapshot = workspaces && workspaces.list && typeof workspaces.list.getSnapshot === 'function'
              ? workspaces.list.getSnapshot()
              : null
            const item = snapshot && Array.isArray(snapshot.items)
              ? snapshot.items.find((entry) => entry.workspaceId === workspaceKey)
              : null
            if (item) {
              workspacePath = String(item.path || '')
              const ids = Array.isArray(item.sessionIds) ? item.sessionIds : []
              sessionId = String(ids[ids.length - 1] || '')
            }
          } catch { /* ignore */ }
          openResourcePanel(workspaceKey, workspacePath, sessionId)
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
      document.addEventListener('contextmenu', onPointer, true)
      const cleanup = () => {
        if (scanTimer !== 0) window.clearTimeout(scanTimer)
        scanTimer = 0
        document.removeEventListener('click', onPointer, true)
        document.removeEventListener('pointerdown', onPointer, true)
        document.removeEventListener('contextmenu', onPointer, true)
        removeInjected()
      }
      removeInjected()
      schedule()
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
        return () => {
          if (unsubscribe) unsubscribe()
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
          color: 'var(--dsw-alias-label-tertiary, #8d8d95)', fontSize: '10px', verticalAlign: 'middle',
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
      const [autoTerminal, setAutoTerminal] = React.useState(false)
      const [autoFiles, setAutoFiles] = React.useState(false)
      const [showBrowser, setShowBrowser] = React.useState(false)

      React.useEffect(() => {
        if (!store.open) return
        setPath('')
        setError('')
        setBusy(false)
        setNotice('')
        setShowBrowser(false)
        setAutoTerminal(false)
        setAutoFiles(false)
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
            const conversationVisible = () => {
              try {
                const escaped = String(sessionId).replace(/"/g, '\\"')
                return document.querySelector('[data-conversation-session="' + escaped + '"]') !== null
              } catch {
                return false
              }
            }
            for (let attempt = 0; attempt < 20 && !conversationVisible(); attempt += 1) {
              await new Promise((resolve) => window.setTimeout(resolve, 200))
            }
            if (!conversationVisible()) openSessionRow(sessionId, workspace.workspaceId)
            for (let attempt = 0; attempt < 15 && !conversationVisible(); attempt += 1) {
              await new Promise((resolve) => window.setTimeout(resolve, 200))
            }
            if (!conversationVisible()) return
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
      const label = { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #8d8d95)', marginBottom: '5px', display: 'block' }
      const control = { width: '100%', boxSizing: 'border-box', padding: '7px 8px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border-l2, #3a3a40)', background: 'var(--dsw-alias-bg-layer-1, #161619)', color: 'var(--dsw-alias-label-primary, #f2f2f3)', fontSize: '12px', outline: 'none' }
      const button = { padding: '6px 10px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border-l2, #3a3a40)', background: 'transparent', color: 'var(--dsw-alias-label-primary, #f2f2f3)', fontSize: '11px', cursor: 'pointer', whiteSpace: 'nowrap' }
      const primary = { ...button, borderColor: 'var(--dsw-alias-link, #4c7dff)', background: 'var(--dsw-alias-link, #4c7dff)', color: '#ffffff', fontWeight: 600 }
      return h('div', {
        style: { position: 'fixed', inset: 0, zIndex: 2147483000, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(0,0,0,.42)', padding: '18px', boxSizing: 'border-box' },
        onMouseDown: (event) => { if (event.target === event.currentTarget) store.set(false, null) },
      }, h('div', {
        role: 'dialog', 'aria-modal': 'true', 'aria-label': '新建会话',
        style: { width: 'min(560px, 100%)', maxHeight: 'min(84vh, 680px)', overflow: 'auto', borderRadius: '16px', border: '1px solid var(--dsw-alias-border-l2, #3a3a40)', background: 'var(--dsw-alias-bg-base, #1c1c20)', color: 'var(--dsw-alias-label-primary, #f2f2f3)', boxShadow: '0 24px 80px rgba(0,0,0,.5)', padding: '18px', boxSizing: 'border-box' },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px' } },
          h('div', { style: { fontSize: '14px', fontWeight: 600, flex: '1 1 auto' } }, '新建会话'),
          h('button', { type: 'button', onClick: () => store.set(false, null), style: { ...button, border: 0, background: 'transparent', fontSize: '18px', padding: '0 4px' }, 'aria-label': '关闭' }, '×'),
        ),
        h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #b6b6bd)', paddingBottom: '12px', marginBottom: '14px', borderBottom: '1px solid var(--dsw-alias-border-l2, #3a3a40)' } }, (server && server.host) || '服务器'),
        h('label', { style: label }, '选择该服务器的工作区'),
        h('div', { style: { display: 'flex', gap: '6px', marginBottom: '10px' } },
          h('input', { value: path, readOnly: true, placeholder: '点击浏览选择目录', style: { ...control, flex: '1 1 auto' } }),
          h('button', { type: 'button', style: button, onClick: () => loadDirectory(path || '~') }, '浏览目录'),
          h('button', { type: 'button', style: button, onClick: () => loadDirectory('~') }, '主目录'),
        ),
        showBrowser ? h('div', { style: { marginBottom: '10px', border: '1px solid var(--dsw-alias-border-l2, #3a3a40)', borderRadius: '8px', background: 'var(--dsw-alias-bg-layer-1, #161619)', padding: '7px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '5px', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #8d8d95)' } },
            h('button', { type: 'button', style: { ...button, border: 0, background: 'transparent' }, onClick: () => loadDirectory(parent || '/') }, '↑ 上一级'),
            h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, browsePath || path),
          ),
          h('div', { style: { maxHeight: '210px', overflow: 'auto', display: 'flex', flexDirection: 'column', gap: '2px' } },
            dirs.map((dir) => h('button', {
              key: dir, type: 'button',
              style: { textAlign: 'left', padding: '5px 7px', border: 0, borderRadius: '5px', background: 'transparent', color: 'var(--dsw-alias-label-primary, #f2f2f3)', fontSize: '11px', cursor: 'pointer' },
              onClick: () => loadDirectory((browsePath || '/').replace(/\/$/, '') + '/' + dir),
            }, '📁 ' + dir)),
          ),
          h('div', { style: { marginTop: '5px', fontSize: '10px', color: 'var(--dsw-alias-label-tertiary, #8d8d95)' } }, loading ? '正在读取目录…' : (dirs.length + ' 个目录')),
        ) : null,
        h('div', { style: { marginBottom: '12px', paddingTop: '10px', borderTop: '1px solid var(--dsw-alias-border-l2, #3a3a40)' } },
          h('div', { style: { ...label, marginBottom: '6px' } }, '创建后打开'),
          h('div', { style: { display: 'flex', gap: '16px', flexWrap: 'wrap', fontSize: '11px', color: 'var(--dsw-alias-label-secondary, #b6b6bd)' } },
            h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'default' } },
              h('input', { type: 'checkbox', checked: autoTerminal, onChange: (event) => setAutoTerminal(event.target.checked) }),
              '远程终端'),
            h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'default' } },
              h('input', { type: 'checkbox', checked: autoFiles, onChange: (event) => setAutoFiles(event.target.checked) }),
              '远程文件夹'),
          ),
        ),
        notice ? h('div', { style: { marginBottom: '10px', padding: '9px 10px', borderRadius: '8px', background: 'rgba(76,125,255,.12)', color: 'var(--dsw-alias-link, #9db8ff)', fontSize: '11px', lineHeight: 1.6 } }, notice) : null,
        error ? h('div', { style: { marginBottom: '10px', padding: '7px 8px', borderRadius: '7px', background: 'rgba(220,70,70,.12)', color: 'var(--dsw-alias-state-error-primary, #ff9b9b)', fontSize: '11px', lineHeight: 1.5 } }, error) : null,
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', paddingTop: '12px', marginTop: '4px', borderTop: '1px solid var(--dsw-alias-border-l2, #3a3a40)' } },
          h('button', { type: 'button', style: button, onClick: () => store.set(false, null) }, '取消'),
          h('button', { type: 'button', disabled: busy, style: { ...primary, opacity: busy ? 0.6 : 1 }, onClick: notice ? () => store.set(false, null) : create }, notice ? '关闭' : busy ? '创建中…' : '创建并打开会话'),
        ),
      ))
    }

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

    let cachedLocalShellPath = null
    let localShellPromise = null

    async function resolveLocalShellPath(terminals, sessionId) {
      if (cachedLocalShellPath) return cachedLocalShellPath
      if (typeof terminals.launchShells !== 'function') return ''
      if (localShellPromise === null) {
        localShellPromise = (async () => {
          try {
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
            const resolved = (preferred && preferred.path) ? String(preferred.path) : ''
            if (resolved !== '') cachedLocalShellPath = resolved
            return resolved
          } catch {
            return ''
          } finally {
            localShellPromise = null
          }
        })()
      }
      return localShellPromise
    }

    function openSshTerminal(ctx, sessionId, command, onOpened) {
      const right = ctx.get && ctx.get('sidebarRight')
      const terminals = ctx.get && ctx.get('webTerminals')
      if (!right || !terminals) return Promise.reject(new Error('终端服务不可用'))
      const open = async () => {
        const shellPath = await resolveLocalShellPath(terminals, sessionId)
        const beforeTabs = typeof right.tabsIn === 'function'
          ? new Set(right.tabsIn(sessionId).filter((item) => item.kind === 'terminal').map((item) => item.id))
          : null
        if (shellPath !== '') right.openTabIn(sessionId, 'terminal', { params: { shellPath } })
        else right.openTabIn(sessionId, 'terminal')
        try { if (typeof onOpened === 'function') onOpened() } catch { /* ignore */ }
        return await new Promise((resolve, reject) => {
          let attempts = 0
          let done = false
          let unsubscribe = null
          let timer = 0
          const finish = (fn, value) => {
            if (done) return
            done = true
            if (timer) window.clearTimeout(timer)
            if (unsubscribe) { try { unsubscribe() } catch { /* ignore */ } unsubscribe = null }
            fn(value)
          }
          const findTargetTab = () => {
            const tabs = typeof right.tabsIn === 'function' ? right.tabsIn(sessionId) : []
            const termTabs = tabs.filter((item) => item.kind === 'terminal')
            if (beforeTabs !== null) {
              const fresh = termTabs.find((item) => !beforeTabs.has(item.id))
              if (fresh) return fresh
              if (beforeTabs.size > 0) return null
            }
            return termTabs.pop() || null
          }
          const checkWritable = (view) => {
            if (done || !view) return false
            try {
              const state = view.state && view.state.getSnapshot ? view.state.getSnapshot() : null
              if (state && state.writable === true) {
                view.write(command + '\r')
                finish(resolve, true)
                return true
              }
            } catch { /* retry */ }
            return false
          }
          const tick = () => {
            if (done) return
            attempts += 1
            try {
              const tab = findTargetTab()
              if (tab && typeof terminals.view === 'function') {
                const view = terminals.view(sessionId, tab.id, tab.contentId)
                if (view) {
                  if (unsubscribe === null && view.state && typeof view.state.subscribe === 'function') {
                    // Never call view.refresh() inside subscribe — doing so causes a synchronous feedback loop.
                    unsubscribe = view.state.subscribe(() => { checkWritable(view) })
                  }
                  if (checkWritable(view)) return
                  try { view.refresh() } catch { /* ignore */ }
                }
              }
            } catch { /* retry */ }
            if (attempts < 100) timer = window.setTimeout(tick, 80)
            else finish(reject, new Error('终端启动超时'))
          }
          timer = window.setTimeout(tick, 60)
        })
      }
      return open()
    }

    function formatFileSize(bytes) {
      const size = Number(bytes) || 0
      if (size < 1024) return size + ' B'
      if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB'
      if (size < 1024 * 1024 * 1024) return (size / 1024 / 1024).toFixed(1) + ' MB'
      return (size / 1024 / 1024 / 1024).toFixed(2) + ' GB'
    }

    const launchedRemoteTerminals = new Set()
    const REMOTE_TERMINAL_KIND = 'server-monitor/terminal'

    function RemoteTerminalPane({ ctx, ...props }) {
      const tabInfoHook = props && props.useTabInfo
      const tabInfo = typeof tabInfoHook === 'function' ? tabInfoHook() : null
      const tab = (props && props.tab) || (tabInfo && tabInfo.tab) || null
      const sessionId = String((props && props.sessionId) || (tab && tab.scope && tab.scope.sessionId) || (ctx ? currentSessionId(ctx) : ''))
      const [status, setStatus] = React.useState('正在打开远程终端…')
      React.useEffect(() => {
        let cancelled = false
        const run = async () => {
          const tabId = tab && tab.id ? String(tab.id) : ''
          const launchKey = tabId !== '' ? sessionId + ':' + tabId : ''
          const right = ctx.get && ctx.get('sidebarRight')
          const closeTempTab = () => {
            if (!right) return
            if (typeof right.tabsIn === 'function') {
              try {
                const tempTabs = right.tabsIn(sessionId).filter((item) => item.kind === REMOTE_TERMINAL_KIND)
                for (const item of tempTabs) {
                  if (typeof right.closeIn === 'function') right.closeIn(sessionId, item.id)
                  else if (typeof right.close === 'function') right.close(item.id)
                }
              } catch { /* ignore */ }
              return
            }
            if (!tabId) return
            try {
              if (typeof right.closeIn === 'function') right.closeIn(sessionId, tabId)
              else if (typeof right.close === 'function') right.close(tabId)
            } catch { /* keep tab */ }
          }
          if (launchKey !== '' && launchedRemoteTerminals.has(launchKey)) {
            closeTempTab()
            return
          }
          if (sessionId === '') { setStatus('当前会话未绑定远程服务器'); return }
          if (launchKey !== '') {
            if (launchedRemoteTerminals.size > 100) launchedRemoteTerminals.clear()
            launchedRemoteTerminals.add(launchKey)
          }
          try {
            const resolved = await fetch('/dsh-server-monitor/api/resolve-workspace?session=' + encodeURIComponent(sessionId), { cache: 'no-store' })
            const resolvedBody = await resolved.json()
            const workspace = resolvedBody && resolvedBody.workspace
            if (!workspace || !workspace.id) {
              if (launchKey !== '') launchedRemoteTerminals.delete(launchKey)
              setStatus(workspace && workspace.local === true ? '当前会话是本地工作区，未绑定远程服务器' : '当前会话未绑定远程服务器')
              return
            }
            setStatus('正在打开远程终端…')
            const launcher = await fetch('/dsh-server-monitor/api/hosts/' + encodeURIComponent(workspace.id) + '/terminal-launcher', { cache: 'no-store' })
            const launcherBody = await launcher.json()
            if (!launcherBody || launcherBody.ok !== true || !launcherBody.command) {
              if (launchKey !== '') launchedRemoteTerminals.delete(launchKey)
              setStatus((launcherBody && launcherBody.error) || '无法获取远程服务器')
              return
            }
            // The real terminal is opened first; its callback closes this temporary
            // launcher tab without collapsing the sidebar before the terminal exists.
            await openSshTerminal(ctx, sessionId, String(launcherBody.command), closeTempTab)
          } catch (caught) {
            if (launchKey !== '') launchedRemoteTerminals.delete(launchKey)
            if (!cancelled) setStatus(String(caught && caught.message ? caught.message : caught))
          }
        }
        void run()
        return () => { cancelled = true }
      }, [sessionId])
      return h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', padding: '16px', color: 'var(--dsw-alias-label-secondary, #b6b6bd)', fontSize: '12px', lineHeight: 1.6, textAlign: 'center', background: 'var(--dsw-alias-bg-base, #1b1b20)', boxSizing: 'border-box' } },
        h('div', { style: { maxWidth: '280px' } }, status),
      )
    }

    const REMOTE_FILES_STYLE_ID = 'dsh-rf-row-style'
    function ensureRemoteFilesStyle() {
      if (typeof document === 'undefined' || document.getElementById(REMOTE_FILES_STYLE_ID)) return
      const style = document.createElement('style')
      style.id = REMOTE_FILES_STYLE_ID
      style.textContent = '.dsh-rf-row{border:1px solid transparent}.dsh-rf-row:hover,.dsh-rf-row-active{border-color:rgba(76,125,255,.85);box-shadow:inset 3px 0 0 var(--dsw-alias-link, #4c7dff);background:rgba(76,125,255,.12)!important}'
      ;(document.head || document.documentElement).appendChild(style)
    }

    const EMPTY_REMOTE_FILES_STATE = Object.freeze({
      upload: null,
      download: null,
      downloadBatch: null,
      deleteTask: null,
      pasteTask: null,
      clipboard: null,
      lastPath: '',
      toast: '',
    })

    function isValidRemoteScope(scopeKey) {
      return typeof scopeKey === 'string' && scopeKey !== '' && !scopeKey.startsWith('|')
    }

    const remoteFilesStore = {
      scopes: new Map(),
      ensure(scopeKey) {
        let record = this.scopes.get(scopeKey)
        if (!record) {
          record = {
            state: { ...EMPTY_REMOTE_FILES_STATE },
            timers: Object.create(null),
            listeners: new Set(),
            refreshListeners: new Set(),
          }
          this.scopes.set(scopeKey, record)
        }
        return record
      },
      get(scopeKey) {
        if (!isValidRemoteScope(scopeKey)) return EMPTY_REMOTE_FILES_STATE
        return this.ensure(scopeKey).state
      },
      emit(scopeKey) {
        const record = this.scopes.get(scopeKey)
        if (!record) return
        for (const listener of record.listeners) listener()
      },
      patch(scopeKey, partialOrFn) {
        if (!isValidRemoteScope(scopeKey)) return
        const record = this.ensure(scopeKey)
        const patch = typeof partialOrFn === 'function' ? partialOrFn(record.state) : partialOrFn
        if (!patch || typeof patch !== 'object') return
        record.state = { ...record.state, ...patch }
        this.emit(scopeKey)
      },
      clearTimer(scopeKey, timerKey) {
        if (!isValidRemoteScope(scopeKey)) return
        const record = this.scopes.get(scopeKey)
        if (!record) return
        if (record.timers[timerKey]) {
          window.clearTimeout(record.timers[timerKey])
          record.timers[timerKey] = 0
        }
      },
      setTimer(scopeKey, timerKey, fn, delayMs) {
        if (!isValidRemoteScope(scopeKey)) return
        const record = this.ensure(scopeKey)
        if (record.timers[timerKey]) window.clearTimeout(record.timers[timerKey])
        record.timers[timerKey] = window.setTimeout(() => {
          record.timers[timerKey] = 0
          fn()
        }, delayMs)
      },
      subscribe(scopeKey, listener) {
        if (!isValidRemoteScope(scopeKey)) return () => {}
        const record = this.ensure(scopeKey)
        record.listeners.add(listener)
        return () => record.listeners.delete(listener)
      },
      onRefresh(scopeKey, listener) {
        if (!isValidRemoteScope(scopeKey)) return () => {}
        const record = this.ensure(scopeKey)
        record.refreshListeners.add(listener)
        return () => record.refreshListeners.delete(listener)
      },
      notifyRefresh(scopeKey, dir) {
        if (!isValidRemoteScope(scopeKey)) return
        const record = this.scopes.get(scopeKey)
        if (!record) return
        for (const listener of record.refreshListeners) listener(dir)
      },
    }

    const LAST_PATH_PREFIX = 'dsh-server-monitor:last-path:'

    function rememberedRemotePath(scopeKey) {
      if (!isValidRemoteScope(scopeKey)) return ''
      const inMemory = remoteFilesStore.get(scopeKey).lastPath
      if (typeof inMemory === 'string' && inMemory !== '') return inMemory
      try {
        const stored = window.localStorage.getItem(LAST_PATH_PREFIX + scopeKey)
        if (typeof stored === 'string' && stored !== '') {
          remoteFilesStore.patch(scopeKey, { lastPath: stored })
          return stored
        }
      } catch { /* storage unavailable */ }
      return ''
    }

    function rememberRemotePath(scopeKey, value) {
      if (!isValidRemoteScope(scopeKey)) return
      const pathValue = String(value || '')
      remoteFilesStore.patch(scopeKey, { lastPath: pathValue })
      try {
        if (pathValue === '') window.localStorage.removeItem(LAST_PATH_PREFIX + scopeKey)
        else window.localStorage.setItem(LAST_PATH_PREFIX + scopeKey, pathValue)
      } catch { /* storage unavailable */ }
    }

    function useRemoteFilesStore(scopeKey) {
      const [, force] = React.useState(0)
      React.useEffect(() => remoteFilesStore.subscribe(scopeKey, () => force((value) => value + 1)), [scopeKey])
      return remoteFilesStore.get(scopeKey)
    }

    function RemoteFilesPane({ ctx, ...props }) {
      const tabInfoHook = props && props.useTabInfo
      const tabInfo = typeof tabInfoHook === 'function' ? tabInfoHook() : null
      const tab = (props && props.tab) || (tabInfo && tabInfo.tab) || null
      const params = (tab && tab.navigation && tab.navigation.params) || (tab && tab.params) || {}
      const initialSession = String((props && props.sessionId) || (tab && tab.scope && tab.scope.sessionId) || '')
      const sessionId = initialSession || (ctx ? currentSessionId(ctx) : '')
      const containerId = String(params.containerId || '')
      const containerPrefix = containerId === '' ? '' : 'container://' + containerId + '/'
      const paramHostId = String(params.hostId || '')
      const [hostId, setHostId] = React.useState(paramHostId)
      const [token, setToken] = React.useState('')
      const [initialPath, setInitialPath] = React.useState('')
      const [resolved, setResolved] = React.useState(false)
      const [current, setCurrent] = React.useState('')
      const [entries, setEntries] = React.useState([])
      const [error, setError] = React.useState('')
      const [loading, setLoading] = React.useState(false)
      const [localToast, setLocalToast] = React.useState('')
      const [dragOver, setDragOver] = React.useState(false)
      const [selected, setSelected] = React.useState(() => new Set())
      const [confirmDelete, setConfirmDelete] = React.useState(null)
      const [createDialog, setCreateDialog] = React.useState(null)
      const [viewing, setViewing] = React.useState(null)
      const [contextMenu, setContextMenu] = React.useState(null)
      const [renameDialog, setRenameDialog] = React.useState(null)
      const [pathEditing, setPathEditing] = React.useState(false)
      const [pathDraft, setPathDraft] = React.useState('')
      const [pathHint, setPathHint] = React.useState('')
      const localToastTimer = React.useRef(0)
      const fileInputRef = React.useRef(null)
      const dirInputRef = React.useRef(null)
      const panelRef = React.useRef(null)
      const menuRef = React.useRef(null)
      const draggingDepth = React.useRef(0)
      const loadSeqRef = React.useRef(0)
      const viewSeqRef = React.useRef(0)
      const pathJumpBusyRef = React.useRef(false)
      const fallbackPathRef = React.useRef('')
      const currentRef = React.useRef('')
      const uploadControllersRef = React.useRef(new Map())
      const uploadXhrRef = React.useRef(new Map())
      const downloadControllersRef = React.useRef(new Map())
      const downloadBatchControllersRef = React.useRef(new Map())
      currentRef.current = current
      React.useEffect(() => { ensureRemoteFilesStyle() }, [])
      const scopeKey = hostId + '|' + (containerPrefix || 'host')
      const scopePath = (value) => {
        const text = String(value || '')
        if (containerPrefix === '') return text
        if (text.startsWith(containerPrefix)) return text
        const base = containerPrefix.slice(0, -1)
        if (text.startsWith('container://')) {
          const rest = text.slice('container://'.length)
          const slash = rest.indexOf('/')
          const inner = slash === -1 ? '/' : rest.slice(slash)
          return base + (inner.startsWith('/') ? inner : '/' + inner)
        }
        if (text === '') return base + '/'
        return base + (text.startsWith('/') ? text : '/' + text)
      }
      const rememberedScopedPath = (key) => {
        const remembered = rememberedRemotePath(key)
        if (remembered === '' || containerPrefix === '') return remembered
        if (remembered.startsWith(containerPrefix)) return remembered
        rememberRemotePath(key, '')
        return ''
      }
      const scopeState = useRemoteFilesStore(scopeKey)
      const { download, upload, deleteTask, downloadBatch, pasteTask, clipboard } = scopeState
      const toast = scopeState.toast || localToast
      const clipboardMatches = clipboard !== null && clipboard.hostId === hostId && clipboard.scopeKey === scopeKey && Array.isArray(clipboard.items) && clipboard.items.length > 0
      React.useEffect(() => {
        if (!contextMenu) return undefined
        const onMouseDown = (event) => {
          if (menuRef.current && menuRef.current.contains(event.target)) return
          setContextMenu(null)
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setContextMenu(null)
        }
        document.addEventListener('mousedown', onMouseDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('mousedown', onMouseDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [contextMenu])
      React.useEffect(() => {
        let alive = true
        fetch('/dsh-server-monitor/api/token', { cache: 'no-store' })
          .then((response) => response.json())
          .then((body) => { if (alive && body && body.ok) setToken(String(body.token || '')) })
          .catch(() => { /* upload will show an error */ })
        return () => { alive = false }
      }, [])
      React.useEffect(() => {
        let alive = true
        setViewing(null)
        setSelected(new Set())
        setResolved(false)
        setContextMenu(null)
        setConfirmDelete(null)
        setCreateDialog(null)
        setRenameDialog(null)
        setPathEditing(false)
        setPathHint('')
        if (paramHostId !== '') {
          const remembered = rememberedScopedPath(paramHostId + '|' + (containerPrefix || 'host'))
          const fallback = containerPrefix || (paramHostId === 'local' ? '' : '/')
          fallbackPathRef.current = fallback
          setHostId(paramHostId)
          setInitialPath(remembered || fallback)
          setError('')
          setResolved(true)
          return () => { alive = false }
        }
        if (sessionId === '') {
          setError('当前会话未绑定远程服务器')
          setResolved(true)
          return () => { alive = false }
        }
        fetch('/dsh-server-monitor/api/resolve-workspace?session=' + encodeURIComponent(sessionId), { cache: 'no-store' })
          .then((response) => response.json())
          .then((body) => {
            if (!alive) return
            const workspace = body && body.workspace
            if (workspace && workspace.id) {
              const resolvedHostId = String(workspace.id)
              const remembered = rememberedScopedPath(resolvedHostId + '|' + (containerPrefix || 'host'))
              const remotePath = String(workspace.remotePath || '')
              const fallback = containerPrefix !== ''
                ? containerPrefix
                : (remotePath !== '' ? remotePath : (workspace.local === false ? '/' : ''))
              fallbackPathRef.current = fallback
              setHostId(resolvedHostId)
              setInitialPath(remembered || fallback)
              setError('')
            } else {
              setError(workspace && workspace.local === true ? '当前会话是本地工作区，未绑定远程服务器' : '当前会话未绑定远程服务器')
            }
          })
          .catch((caught) => {
            if (!alive) return
            setError(String(caught && caught.message ? caught.message : caught))
          })
          .finally(() => { if (alive) setResolved(true) })
        return () => { alive = false }
      }, [sessionId, paramHostId, containerPrefix])
      const load = (target, options = {}) => {
        if (hostId === '') return Promise.resolve({ ok: false, status: 0, error: '未绑定主机' })
        const preserveOnError = Boolean(options && options.preserveOnError)
        const seq = loadSeqRef.current + 1
        loadSeqRef.current = seq
        setContextMenu(null)
        setLoading(true)
        if (!preserveOnError) setError('')
        const requested = scopePath(target)
        return fetch('/dsh-server-monitor/api/hosts/' + encodeURIComponent(hostId) + '/files?path=' + encodeURIComponent(requested), { cache: 'no-store' })
          .then((response) => response.json().catch(() => ({})).then((body) => ({ ok: response.ok, status: response.status, body })))
          .then((result) => {
            if (seq !== loadSeqRef.current) return { ok: false, stale: true }
            if (!result.ok || !result.body || result.body.ok !== true) {
              const message = (result.body && result.body.error) || '读取目录失败'
              throw Object.assign(new Error(message), { status: result.status })
            }
            const loadedPath = scopePath(String(result.body.path || ''))
            setCurrent(loadedPath)
            currentRef.current = loadedPath
            if (loadedPath !== '') rememberRemotePath(scopeKey, loadedPath)
            setEntries(Array.isArray(result.body.entries) ? result.body.entries : [])
            setSelected(new Set())
            setError('')
            setPathHint('')
            setPathEditing(false)
            return { ok: true, path: loadedPath }
          })
          .catch((caught) => {
            if (seq !== loadSeqRef.current) return { ok: false, stale: true }
            const message = String(caught && caught.message ? caught.message : caught)
            const status = Number(caught && caught.status) || 0
            if (!preserveOnError) setError(message)
            return { ok: false, status, error: message }
          })
          .finally(() => {
            if (seq === loadSeqRef.current) setLoading(false)
          })
      }
      React.useEffect(() => {
        if (!resolved || hostId === '') return
        const fallback = fallbackPathRef.current || containerPrefix || (hostId === 'local' ? '' : '/')
        const start = initialPath || fallback
        void load(start).then((result) => {
          if (!result || result.stale || result.ok !== false) return
          if (start === '' || start === fallback) return
          const isMissingPath = result.status === 404 || (result.status === 400 && !/timeout|timed out|econn|network|auth|ssh/i.test(String(result.error || '')))
          if (!isMissingPath) return
          rememberRemotePath(scopeKey, '')
          setInitialPath(fallback)
        })
      }, [resolved, hostId, containerPrefix, initialPath])
      React.useEffect(() => {
        if (hostId === '') return undefined
        return remoteFilesStore.onRefresh(scopeKey, (dir) => {
          if (currentRef.current === dir) void load(dir)
        })
      }, [scopeKey, hostId])
      React.useEffect(() => () => {
        if (localToastTimer.current) window.clearTimeout(localToastTimer.current)
        for (const controller of uploadControllersRef.current.values()) controller.abort()
        for (const xhr of uploadXhrRef.current.values()) { try { xhr.abort() } catch { /* ignore */ } }
        for (const controller of downloadControllersRef.current.values()) controller.abort()
        for (const controller of downloadBatchControllersRef.current.values()) controller.abort()
        uploadControllersRef.current.clear()
        uploadXhrRef.current.clear()
        downloadControllersRef.current.clear()
        downloadBatchControllersRef.current.clear()
      }, [])
      const showToast = (message, duration = 3500, targetScope = scopeKey) => {
        if (isValidRemoteScope(targetScope)) {
          remoteFilesStore.patch(targetScope, { toast: message })
          remoteFilesStore.setTimer(targetScope, 'toastTimer', () => remoteFilesStore.patch(targetScope, { toast: '' }), duration)
          return
        }
        if (localToastTimer.current) window.clearTimeout(localToastTimer.current)
        setLocalToast(message)
        localToastTimer.current = window.setTimeout(() => setLocalToast(''), duration)
      }
      const cancelUpload = (targetScope = scopeKey) => {
        const controller = uploadControllersRef.current.get(targetScope)
        if (controller) controller.abort()
        const xhr = uploadXhrRef.current.get(targetScope)
        if (xhr) { try { xhr.abort() } catch { /* ignore */ } }
      }
      const joinUploadPath = (base, name) => {
        const text = String(base || '')
        if (/^[A-Za-z]:[\\/]/.test(text)) {
          const trimmed = text.replace(/[\\/]+$/, '')
          return (/^[A-Za-z]:$/.test(trimmed) ? trimmed + '\\' : trimmed + '\\') + name
        }
        return (text.replace(/[\\/]$/, '') || '') + '/' + name
      }
      const splitUploadRelativePath = (value) => {
        const parts = String(value || '').replace(/^\/+/, '').split('/').filter((part) => part !== '' && part !== '.')
        if (parts.length === 0) return null
        if (parts.some((part) => part === '..' || /[\\\0\r\n]/.test(part))) return null
        return parts
      }
      const collectDroppedEntries = async (dataTransfer) => {
        const items = Array.from((dataTransfer && dataTransfer.items) || [])
        const roots = []
        for (const item of items) {
          if (item.kind !== 'file') continue
          const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null
          if (entry) roots.push(entry)
        }
        if (roots.length === 0) return null
        const output = []
        const readEntry = (entry) => new Promise((resolve, reject) => entry.file(resolve, reject))
        const readChildren = (entry) => new Promise((resolve, reject) => {
          const reader = entry.createReader()
          const all = []
          const next = () => reader.readEntries((batch) => {
            if (!batch || batch.length === 0) { resolve(all); return }
            all.push(...batch)
            next()
          }, reject)
          next()
        })
        const walk = async (entry) => {
          if (entry.isFile) {
            const file = await readEntry(entry)
            const relativePath = String(entry.fullPath || file.name).replace(/^\/+/, '')
            output.push({ file, relativePath })
            return
          }
          if (entry.isDirectory) {
            const children = await readChildren(entry)
            for (const child of children) await walk(child)
          }
        }
        for (const root of roots) await walk(root)
        return output
      }
      const uploadFiles = (fileList) => {
        const entries = Array.from(fileList || [])
          .filter((file) => file && typeof file.name === 'string')
          .map((file) => ({ file, relativePath: typeof file.webkitRelativePath === 'string' && file.webkitRelativePath !== '' ? file.webkitRelativePath : file.name }))
        return uploadEntries(entries)
      }
      const uploadEntries = async (rawEntries) => {
        const entries = Array.isArray(rawEntries) ? rawEntries : []
        const items = []
        let invalidCount = 0
        for (const entry of entries) {
          const file = entry && entry.file
          if (!file || typeof file.name !== 'string') continue
          const paths = splitUploadRelativePath(entry.relativePath || file.name)
          if (!paths) { invalidCount += 1; continue }
          const fileName = paths[paths.length - 1]
          if (fileName === '' || fileName === '.' || fileName === '..' || /[\\/\0\r\n]/.test(fileName)) { invalidCount += 1; continue }
          items.push({ file, dirParts: paths.slice(0, -1), relativePath: paths.join('/') })
        }
        if (items.length === 0) {
          if (invalidCount > 0) showToast('文件名或路径无效')
          return
        }
        if (hostId === '') { showToast('当前会话未绑定远程服务器'); return }
        if (token === '') { showToast('无法获取上传令牌，请刷新页面'); return }
        const activeScope = scopeKey
        const activeHost = hostId
        const activeToken = token
        const currentUpload = remoteFilesStore.get(activeScope).upload
        if (currentUpload && currentUpload.status === 'uploading') { showToast('请等待当前上传完成', 3500, activeScope); return }
        remoteFilesStore.clearTimer(activeScope, 'uploadTimer')
        const targetDir = current
        const controller = new AbortController()
        const signal = controller.signal
        uploadControllersRef.current.set(activeScope, controller)
        const showCancelled = () => {
          const latest = remoteFilesStore.get(activeScope).upload
          const total = items.length
          remoteFilesStore.patch(activeScope, { upload: { name: latest && latest.name ? latest.name : '', percent: 0, index: latest && latest.index ? latest.index : 0, total, status: 'cancelled' } })
          showToast('已取消上传', 3500, activeScope)
          remoteFilesStore.setTimer(activeScope, 'uploadTimer', () => {
            const now = remoteFilesStore.get(activeScope).upload
            if (now && now.status === 'cancelled') remoteFilesStore.patch(activeScope, { upload: null })
          }, 1200)
        }
        try {
          const resolvedDirs = new Map()
          const hasNestedDirs = items.some((item) => item.dirParts.length > 0)
          if (hasNestedDirs) {
            remoteFilesStore.patch(activeScope, { upload: { name: '正在创建文件夹…', percent: 0, index: 0, total: items.length, status: 'uploading' } })
            const dirKeys = new Map()
            for (const item of items) {
              for (let depth = 1; depth <= item.dirParts.length; depth += 1) {
                const parts = item.dirParts.slice(0, depth)
                const key = parts.join('/')
                if (!dirKeys.has(key)) dirKeys.set(key, parts)
              }
            }
            const orderedDirs = Array.from(dirKeys.entries()).sort((a, b) => a[1].length - b[1].length || a[0].localeCompare(b[0]))
            for (const [key, parts] of orderedDirs) {
              if (signal.aborted) { showCancelled(); return }
              const name = parts[parts.length - 1]
              const parentKey = parts.slice(0, -1).join('/')
              const parentPath = parentKey === '' ? targetDir : (resolvedDirs.get(parentKey) || targetDir)
              const childPath = joinUploadPath(parentPath, name)
              const response = await fetch('/dsh-server-monitor/api/hosts/' + encodeURIComponent(activeHost) + '/create', {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-monitor-token': activeToken },
                body: JSON.stringify({ path: parentPath, name, type: 'dir' }),
                signal,
              })
              const body = await response.json().catch(() => ({}))
              if (response.ok && body && body.ok) {
                resolvedDirs.set(key, String(body.path || childPath))
              } else if (response.status === 409) {
                resolvedDirs.set(key, childPath)
              } else {
                throw new Error((body && body.error) || ('创建文件夹失败：HTTP ' + response.status))
              }
            }
          }
          for (let index = 0; index < items.length; index += 1) {
            const item = items[index]
            const uploadDir = item.dirParts.length === 0 ? targetDir : (resolvedDirs.get(item.dirParts.join('/')) || targetDir)
            remoteFilesStore.patch(activeScope, { upload: { name: item.relativePath, percent: 0, index: index + 1, total: items.length, status: 'uploading' } })
            if (signal.aborted) { showCancelled(); return }
            try {
              await new Promise((resolve, reject) => {
                if (signal.aborted) {
                  const error = new Error('上传已取消')
                  error.name = 'AbortError'
                  reject(error)
                  return
                }
                const xhr = new XMLHttpRequest()
                let settled = false
                const finish = (callback, value) => {
                  if (settled) return
                  settled = true
                  if (uploadXhrRef.current.get(activeScope) === xhr) uploadXhrRef.current.delete(activeScope)
                  callback(value)
                }
                uploadXhrRef.current.set(activeScope, xhr)
                xhr.open('POST', '/dsh-server-monitor/api/hosts/' + encodeURIComponent(activeHost) + '/upload?path=' + encodeURIComponent(uploadDir || '') + '&name=' + encodeURIComponent(item.file.name), true)
                xhr.setRequestHeader('x-monitor-token', activeToken)
                xhr.upload.onprogress = (event) => {
                  if (signal.aborted || !event.lengthComputable) return
                  remoteFilesStore.patch(activeScope, { upload: { name: item.relativePath, percent: Math.min(99, Math.round(event.loaded / event.total * 100)), index: index + 1, total: items.length, status: 'uploading' } })
                }
                xhr.onload = () => {
                  let body = null
                  try { body = JSON.parse(xhr.responseText) } catch { /* ignore */ }
                  if (xhr.status >= 200 && xhr.status < 300 && body && body.ok) finish(resolve, body)
                  else finish(reject, new Error((body && body.error) || ('上传失败：HTTP ' + xhr.status)))
                }
                xhr.onerror = () => finish(reject, new Error('网络错误'))
                xhr.onabort = () => {
                  const error = new Error('上传已取消')
                  error.name = 'AbortError'
                  finish(reject, error)
                }
                xhr.send(item.file)
              })
            } catch (caught) {
              if (signal.aborted || isAbortError(caught)) {
                showCancelled()
                return
              }
              remoteFilesStore.patch(activeScope, { upload: null })
              showToast('上传失败：' + String(caught && caught.message ? caught.message : caught), 3500, activeScope)
              return
            }
          }
          if (signal.aborted) { showCancelled(); return }
          remoteFilesStore.patch(activeScope, { upload: { name: '', percent: 100, index: items.length, total: items.length, status: 'done' } })
          showToast('上传完成：' + items.length + ' 个文件' + (invalidCount > 0 ? '，跳过 ' + invalidCount + ' 个无效路径' : ''), 3500, activeScope)
          remoteFilesStore.notifyRefresh(activeScope, targetDir)
          remoteFilesStore.setTimer(activeScope, 'uploadTimer', () => remoteFilesStore.patch(activeScope, { upload: null }), 1200)
        } catch (caught) {
          if (signal.aborted || isAbortError(caught)) {
            showCancelled()
            return
          }
          remoteFilesStore.patch(activeScope, { upload: null })
          showToast('上传失败：' + String(caught && caught.message ? caught.message : caught), 3500, activeScope)
        } finally {
          if (uploadControllersRef.current.get(activeScope) === controller) uploadControllersRef.current.delete(activeScope)
        }
      }
      const pickSaveHandle = async (name) => {
        if (typeof window.showSaveFilePicker !== 'function') return null
        try {
          return await window.showSaveFilePicker({ suggestedName: name })
        } catch (pickerError) {
          if (pickerError && pickerError.name === 'AbortError') return 'cancelled'
          throw new Error('无法选择保存位置：' + String(pickerError && pickerError.message ? pickerError.message : pickerError))
        }
      }
      const isAbortError = (caught) => Boolean(caught && (caught.name === 'AbortError' || caught.code === 20))
      const throwIfAborted = (signal) => {
        if (!signal || !signal.aborted) return
        const error = new Error('下载已取消')
        error.name = 'AbortError'
        throw error
      }
      const downloadToHandle = async (fileHandle, name, path, onProgress, targetHostId = hostId, signal = null) => {
        throwIfAborted(signal)
        const url = '/dsh-server-monitor/api/hosts/' + encodeURIComponent(targetHostId) + '/download?path=' + encodeURIComponent(path)
        let writable = null
        let objectUrl = ''
        try {
          if (fileHandle) {
            writable = await fileHandle.createWritable()
            throwIfAborted(signal)
          }
          const response = await fetch(url, { cache: 'no-store', signal: signal || undefined })
          if (!response.ok) {
            let errMsg = '下载失败：HTTP ' + response.status
            try {
              const errBody = await response.json()
              if (errBody && errBody.error) errMsg = String(errBody.error)
            } catch { /* non-JSON error body */ }
            throw new Error(errMsg)
          }
          const total = Number(response.headers.get('content-length')) || 0
          const reader = response.body && response.body.getReader ? response.body.getReader() : null
          let received = 0
          const report = () => {
            if (onProgress) onProgress(total > 0 ? Math.min(99, Math.round(received / total * 100)) : 0, received)
          }
          if (writable) {
            if (reader) {
              while (true) {
                throwIfAborted(signal)
                const part = await reader.read()
                if (part.done) break
                await writable.write(part.value)
                received += part.value.byteLength
                report()
              }
            } else {
              const blob = await response.blob()
              throwIfAborted(signal)
              await writable.write(blob)
              received = blob.size
              report()
            }
            await writable.close()
            writable = null
          } else {
            // Without the File System Access API, buffer in memory so the fetch can still be aborted.
            const chunks = []
            if (reader) {
              while (true) {
                throwIfAborted(signal)
                const part = await reader.read()
                if (part.done) break
                chunks.push(part.value)
                received += part.value.byteLength
                report()
              }
            } else {
              const blob = await response.blob()
              throwIfAborted(signal)
              chunks.push(blob)
              received = blob.size
              report()
            }
            throwIfAborted(signal)
            if (onProgress) onProgress(100, received)
            objectUrl = URL.createObjectURL(new Blob(chunks, { type: 'application/octet-stream' }))
            const anchor = document.createElement('a')
            anchor.href = objectUrl
            anchor.download = name
            document.body.appendChild(anchor)
            anchor.click()
            anchor.remove()
            return
          }
          if (onProgress) onProgress(100, received)
        } catch (caught) {
          if (writable) { try { await writable.abort() } catch { /* ignore */ } }
          throw caught
        } finally {
          if (objectUrl) {
            window.setTimeout(() => { try { URL.revokeObjectURL(objectUrl) } catch { /* ignore */ } }, 30000)
          }
        }
      }
      const cancelDownload = (targetScope = scopeKey) => {
        const controller = downloadControllersRef.current.get(targetScope)
        if (controller) controller.abort()
      }
      const cancelDownloadBatch = (targetScope = scopeKey) => {
        const controller = downloadBatchControllersRef.current.get(targetScope)
        if (controller) controller.abort()
      }
      const downloadEntry = async (name, path) => {
        const activeScope = scopeKey
        const activeHost = hostId
        const currentDownload = remoteFilesStore.get(activeScope).download
        if (currentDownload && currentDownload.status === 'downloading') { showToast('请等待当前下载完成', 3500, activeScope); return }
        let fileHandle = null
        try { fileHandle = await pickSaveHandle(name) } catch (pickerError) { showToast(pickerError.message, 3500, activeScope); return }
        if (fileHandle === 'cancelled') return
        remoteFilesStore.clearTimer(activeScope, 'downloadTimer')
        const controller = new AbortController()
        downloadControllersRef.current.set(activeScope, controller)
        remoteFilesStore.patch(activeScope, { download: { name, percent: 0, received: 0, status: 'downloading' } })
        try {
          await downloadToHandle(fileHandle, name, path, (percent, received = 0) => {
            if (controller.signal.aborted) return
            remoteFilesStore.patch(activeScope, { download: { name, percent, received, status: 'downloading' } })
          }, activeHost, controller.signal)
          if (controller.signal.aborted) {
            remoteFilesStore.patch(activeScope, { download: { name, percent: 0, received: 0, status: 'cancelled' } })
            showToast('已取消下载：' + name, 3500, activeScope)
            remoteFilesStore.setTimer(activeScope, 'downloadTimer', () => {
              const latest = remoteFilesStore.get(activeScope).download
              if (latest && latest.status === 'cancelled') remoteFilesStore.patch(activeScope, { download: null })
            }, 1200)
            return
          }
          remoteFilesStore.patch(activeScope, { download: { name, percent: 100, received: 0, status: 'done' } })
          showToast('下载完成：' + name, 3500, activeScope)
          remoteFilesStore.setTimer(activeScope, 'downloadTimer', () => remoteFilesStore.patch(activeScope, { download: null }), 1200)
        } catch (caught) {
          if (isAbortError(caught) || controller.signal.aborted) {
            remoteFilesStore.patch(activeScope, { download: { name, percent: 0, received: 0, status: 'cancelled' } })
            showToast('已取消下载：' + name, 3500, activeScope)
            remoteFilesStore.setTimer(activeScope, 'downloadTimer', () => {
              const latest = remoteFilesStore.get(activeScope).download
              if (latest && latest.status === 'cancelled') remoteFilesStore.patch(activeScope, { download: null })
            }, 1200)
          } else {
            remoteFilesStore.patch(activeScope, { download: null })
            showToast('下载失败：' + String(caught && caught.message ? caught.message : caught), 3500, activeScope)
          }
        } finally {
          if (downloadControllersRef.current.get(activeScope) === controller) downloadControllersRef.current.delete(activeScope)
        }
      }
      const pathFor = (entry) => {
        if (/^[A-Za-z]:[\\/]/.test(current)) {
          const base = current.replace(/[\\/]+$/, '')
          return (/^[A-Za-z]:$/.test(base) ? base + '\\' : base + '\\') + entry.name
        }
        return (current.replace(/[\\/]$/, '') || '') + '/' + entry.name
      }
      const closeContextMenu = () => setContextMenu(null)
      const contextMenuPosition = (event, height = 280) => {
        const rect = panelRef.current ? panelRef.current.getBoundingClientRect() : null
        const rawX = rect ? event.clientX - rect.left : 8
        const rawY = rect ? event.clientY - rect.top : 8
        return {
          x: Math.max(4, Math.min(rawX, Math.max(4, (rect ? rect.width : 320) - 224))),
          y: Math.max(4, Math.min(rawY, Math.max(4, (rect ? rect.height : 420) - height))),
        }
      }
      const openRowMenu = (event, entry) => {
        event.preventDefault()
        event.stopPropagation()
        setContextMenu({ ...contextMenuPosition(event), entry })
      }
      const openBlankMenu = (event) => {
        if (!clipboardMatches) return
        event.preventDefault()
        event.stopPropagation()
        setContextMenu({ ...contextMenuPosition(event, 90), entry: null })
      }
      const toUserPath = (value) => {
        const text = String(value || '')
        if (!text.startsWith('container://')) return text
        const rest = text.slice('container://'.length)
        const slash = rest.indexOf('/')
        return slash === -1 ? '/' : rest.slice(slash)
      }
      const copyTextToClipboard = async (text) => {
        try {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(text)
            return true
          }
        } catch { /* fall back to execCommand */ }
        try {
          const textarea = document.createElement('textarea')
          textarea.value = text
          textarea.setAttribute('readonly', '')
          textarea.style.position = 'fixed'
          textarea.style.opacity = '0'
          textarea.style.pointerEvents = 'none'
          document.body.appendChild(textarea)
          textarea.select()
          const ok = document.execCommand('copy')
          textarea.remove()
          return ok
        } catch {
          return false
        }
      }
      const copyEntryAddress = async (entry) => {
        setContextMenu(null)
        const target = toUserPath(pathFor(entry))
        const ok = await copyTextToClipboard(target)
        showToast(ok ? '已复制地址：' + target : '复制地址失败')
      }
      const clipboardItemsFor = (entry) => {
        const picked = selected.has(entry.name) ? entries.filter((item) => selected.has(item.name)) : [entry]
        return picked.map((item) => ({ name: item.name, type: item.type, path: pathFor(item) }))
      }
      const setClipboardFromEntry = (mode, entry) => {
        const items = clipboardItemsFor(entry)
        if (items.length === 0) return
        remoteFilesStore.patch(scopeKey, { clipboard: { mode, hostId, scopeKey, items } })
        setContextMenu(null)
        showToast((mode === 'cut' ? '已剪切 ' : '已复制 ') + items.length + ' 项')
      }
      const pasteToDir = async (targetDir) => {
        const activeScope = scopeKey
        const activeHost = hostId
        const activeToken = token
        const state = remoteFilesStore.get(activeScope)
        const active = state.clipboard
        if (!active || active.hostId !== activeHost || active.scopeKey !== activeScope || active.items.length === 0) {
          showToast('当前目录没有可粘贴内容', 3500, activeScope)
          return
        }
        if (state.pasteTask && state.pasteTask.status === 'running') { showToast('请等待当前粘贴完成', 3500, activeScope); return }
        if (activeToken === '') { showToast('无法获取写入令牌，请刷新页面', 3500, activeScope); return }
        setContextMenu(null)
        const listDir = current
        remoteFilesStore.clearTimer(activeScope, 'pasteTaskTimer')
        remoteFilesStore.patch(activeScope, { pasteTask: { mode: active.mode, count: active.items.length, status: 'running' } })
        try {
          const response = await fetch('/dsh-server-monitor/api/hosts/' + encodeURIComponent(activeHost) + '/paste', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-monitor-token': activeToken },
            body: JSON.stringify({ mode: active.mode, sources: active.items.map((item) => item.path), targetDir }),
          })
          const body = await response.json().catch(() => ({}))
          if (!response.ok || !body.ok) throw new Error(body.error || '粘贴失败')
          const count = Array.isArray(body.results) ? body.results.length : active.items.length
          remoteFilesStore.patch(activeScope, {
            ...(active.mode === 'cut' ? { clipboard: null } : {}),
            pasteTask: { mode: active.mode, count, status: 'done' },
          })
          remoteFilesStore.notifyRefresh(activeScope, listDir)
          showToast((active.mode === 'cut' ? '已移动 ' : '已复制 ') + count + ' 项', 3500, activeScope)
          remoteFilesStore.setTimer(activeScope, 'pasteTaskTimer', () => remoteFilesStore.patch(activeScope, { pasteTask: null }), 1200)
        } catch (caught) {
          remoteFilesStore.patch(activeScope, { pasteTask: null })
          showToast('粘贴失败：' + String(caught && caught.message ? caught.message : caught), 3500, activeScope)
        }
      }
      const beginRename = (entry) => {
        setContextMenu(null)
        setRenameDialog({ path: pathFor(entry), name: entry.name, error: '', busy: false })
      }
      const submitRename = async () => {
        if (!renameDialog || renameDialog.busy) return
        const name = String(renameDialog.name || '')
        if (name.trim() === '') {
          setRenameDialog((previous) => previous ? { ...previous, error: '请输入名称' } : previous)
          return
        }
        if (token === '') {
          setRenameDialog((previous) => previous ? { ...previous, error: '无法获取写入令牌，请刷新页面' } : previous)
          return
        }
        setRenameDialog((previous) => previous ? { ...previous, busy: true, error: '' } : previous)
        const startSeq = loadSeqRef.current
        const listDir = current
        try {
          const response = await fetch('/dsh-server-monitor/api/hosts/' + encodeURIComponent(hostId) + '/rename', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-monitor-token': token },
            body: JSON.stringify({ path: renameDialog.path, newName: name }),
          })
          const body = await response.json().catch(() => ({}))
          if (!response.ok || !body.ok) throw new Error(body.error || '重命名失败')
          setRenameDialog(null)
          if (loadSeqRef.current === startSeq) await load(listDir)
          showToast('已重命名：' + name)
        } catch (caught) {
          setRenameDialog((previous) => previous ? { ...previous, busy: false, error: String(caught && caught.message ? caught.message : caught) } : previous)
        }
      }
      const toggleSelected = (name) => setSelected((previous) => {
        const next = new Set(previous)
        if (next.has(name)) next.delete(name)
        else next.add(name)
        return next
      })
      const beginPathEdit = () => {
        setPathDraft(containerPrefix !== '' ? toUserPath(current) : current)
        setPathHint('')
        setPathEditing(true)
      }
      const submitPathJump = async () => {
        if (pathJumpBusyRef.current) return
        const raw = String(pathDraft || '').trim()
        if (raw === '') {
          setPathEditing(false)
          setPathHint('')
          return
        }
        const normalizedInput = /^[A-Za-z]:$/.test(raw) ? raw + '\\' : raw
        const target = containerPrefix !== '' && !normalizedInput.startsWith('container://')
          ? containerPrefix + (normalizedInput.startsWith('/') ? normalizedInput.slice(1) : normalizedInput)
          : normalizedInput
        pathJumpBusyRef.current = true
        try {
          const result = await load(target, { preserveOnError: true })
          if (!result || result.stale || result.ok) return
          const missing = result.status === 404 || /不存在|没有该路径|no such file|can't cd|enoent/i.test(String(result.error || ''))
          const tip = missing ? ('没有该路径：' + raw) : (result.error || ('无法打开路径：' + raw))
          setPathHint(tip)
          showToast(tip)
        } finally {
          pathJumpBusyRef.current = false
        }
      }
      const downloadSelected = async () => {
        const files = entries
          .filter((entry) => selected.has(entry.name))
          .map((entry) => ({ name: entry.type === 'dir' ? entry.name + '.tar.gz' : entry.name, path: pathFor(entry) }))
        const activeScope = scopeKey
        const activeHost = hostId
        if (files.length === 0) { showToast('请选择要下载的文件或文件夹', 3500, activeScope); return }
        const currentBatch = remoteFilesStore.get(activeScope).downloadBatch
        if (currentBatch && currentBatch.active) { showToast('请等待当前批量下载完成', 3500, activeScope); return }
        remoteFilesStore.clearTimer(activeScope, 'downloadBatchTimer')
        const controller = new AbortController()
        const signal = controller.signal
        downloadBatchControllersRef.current.set(activeScope, controller)
        remoteFilesStore.patch(activeScope, { downloadBatch: { active: true, cancelled: false, items: files.map((file) => ({ ...file, status: 'queued', percent: 0, received: 0 })) } })
        let failures = 0
        const markRemainingCancelled = (fromIndex) => remoteFilesStore.patch(activeScope, (previous) => {
          if (!previous.downloadBatch) return null
          const items = previous.downloadBatch.items.map((item, itemIndex) => {
            if (itemIndex < fromIndex) return item
            if (item.status === 'done' || item.status === 'failed' || item.status === 'cancelled') return item
            return { ...item, status: 'cancelled', percent: 0, received: 0 }
          })
          return { downloadBatch: { ...previous.downloadBatch, items } }
        })
        try {
          for (let index = 0; index < files.length; index += 1) {
            if (signal.aborted) { markRemainingCancelled(index); break }
            const file = files[index]
            const update = (patch) => remoteFilesStore.patch(activeScope, (previous) => {
              if (!previous.downloadBatch) return null
              const items = previous.downloadBatch.items.map((item, itemIndex) => itemIndex === index ? { ...item, ...patch } : item)
              return { downloadBatch: { ...previous.downloadBatch, items } }
            })
            update({ status: 'running' })
            let fileHandle = null
            try { fileHandle = await pickSaveHandle(file.name) } catch (pickerError) {
              if (signal.aborted) { update({ status: 'cancelled', percent: 0, received: 0 }); markRemainingCancelled(index + 1); break }
              failures += 1
              update({ status: 'failed', percent: 100, error: pickerError.message })
              continue
            }
            if (signal.aborted) { update({ status: 'cancelled', percent: 0, received: 0 }); markRemainingCancelled(index + 1); break }
            if (fileHandle === 'cancelled') { update({ status: 'cancelled', percent: 0 }); continue }
            try {
              await downloadToHandle(fileHandle, file.name, file.path, (percent, received = 0) => {
                if (!signal.aborted) update({ percent, received })
              }, activeHost, signal)
              if (signal.aborted) { update({ status: 'cancelled', percent: 0, received: 0 }); markRemainingCancelled(index + 1); break }
              if (!fileHandle && index < files.length - 1) await new Promise((r) => setTimeout(r, 250))
              update({ status: 'done', percent: 100 })
            } catch (caught) {
              if (isAbortError(caught) || signal.aborted) {
                update({ status: 'cancelled', percent: 0, received: 0 })
                markRemainingCancelled(index + 1)
                break
              }
              failures += 1
              update({ status: 'failed', percent: 100, error: String(caught && caught.message ? caught.message : caught) })
            }
          }
        } finally {
          if (downloadBatchControllersRef.current.get(activeScope) === controller) downloadBatchControllersRef.current.delete(activeScope)
        }
        const cancelled = signal.aborted
        remoteFilesStore.patch(activeScope, (previous) => ({ downloadBatch: { ...(previous.downloadBatch || {}), active: false, cancelled } }))
        showToast(cancelled ? '已取消批量下载' : (failures === 0 ? '批量下载完成' : '批量下载完成：' + failures + ' 个失败'), 3500, activeScope)
        remoteFilesStore.setTimer(activeScope, 'downloadBatchTimer', () => remoteFilesStore.patch(activeScope, { downloadBatch: null }), 4500)
      }
      const performDelete = async (items) => {
        const activeScope = scopeKey
        const activeHost = hostId
        const activeToken = token
        const currentDelete = remoteFilesStore.get(activeScope).deleteTask
        if (currentDelete && currentDelete.active) { showToast('请等待当前删除完成', 3500, activeScope); return }
        if (activeToken === '') { showToast('无法获取上传令牌，请刷新页面', 3500, activeScope); return }
        remoteFilesStore.clearTimer(activeScope, 'deleteTaskTimer')
        setConfirmDelete(null)
        const taskItems = items.map((item) => ({ ...item, status: 'queued', percent: 0, error: '' }))
        remoteFilesStore.patch(activeScope, { deleteTask: { active: true, items: taskItems } })
        let failures = 0
        let cursor = 0
        const concurrency = Math.min(4, taskItems.length)
        const worker = async () => {
          while (cursor < taskItems.length) {
            const index = cursor
            cursor += 1
            const item = taskItems[index]
            const update = (patch) => remoteFilesStore.patch(activeScope, (previous) => {
              if (!previous.deleteTask) return null
              const nextItems = previous.deleteTask.items.map((entry, itemIndex) => itemIndex === index ? { ...entry, ...patch } : entry)
              return { deleteTask: { ...previous.deleteTask, items: nextItems } }
            })
            update({ status: 'running', percent: 35 })
            try {
              const response = await fetch('/dsh-server-monitor/api/hosts/' + encodeURIComponent(activeHost) + '/delete', {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-monitor-token': activeToken },
                body: JSON.stringify({ path: item.path }),
              })
              const body = await response.json().catch(() => ({}))
              if (!response.ok || !body.ok) throw new Error(body.error || ('删除失败：HTTP ' + response.status))
              update({ status: 'done', percent: 100 })
              setSelected((previous) => { const next = new Set(previous); next.delete(item.name); return next })
            } catch (caught) {
              failures += 1
              update({ status: 'failed', percent: 100, error: String(caught && caught.message ? caught.message : caught) })
            }
          }
        }
        const listDir = current
        await Promise.all(Array.from({ length: concurrency }, () => worker()))
        remoteFilesStore.patch(activeScope, (previous) => ({ deleteTask: { ...(previous.deleteTask || {}), active: false } }))
        remoteFilesStore.notifyRefresh(activeScope, listDir)
        showToast(failures === 0 ? '删除成功：' + taskItems.length + ' 项' : '删除完成：' + (taskItems.length - failures) + ' 成功，' + failures + ' 失败', 3000, activeScope)
        remoteFilesStore.setTimer(activeScope, 'deleteTaskTimer', () => remoteFilesStore.patch(activeScope, { deleteTask: null }), 3000)
      }
      const openEntry = async (entry) => {
        if (entry.type === 'dir') {
          await load(pathFor(entry))
          return
        }
        if (entry.type === 'link') {
          const targetPath = pathFor(entry)
          const dirRes = await load(targetPath, { preserveOnError: true })
          if (dirRes && dirRes.ok) return
        }
        await openFile(entry)
      }
      const openFile = async (entry) => {
        const filePath = pathFor(entry)
        const seq = viewSeqRef.current + 1
        viewSeqRef.current = seq
        if (/\.(png|jpe?g|gif|webp|bmp|svg|ico|avif)$/i.test(entry.name)) {
          setViewing({ name: entry.name, path: filePath, kind: 'image', loading: false, error: '', text: '', draft: '', editing: false, size: entry.size || 0 })
          return
        }
        setViewing({ name: entry.name, path: filePath, kind: 'text', loading: true, error: '', text: '', draft: '', editing: false, size: entry.size || 0 })
        try {
          const response = await fetch('/dsh-server-monitor/api/hosts/' + encodeURIComponent(hostId) + '/read?path=' + encodeURIComponent(filePath), { cache: 'no-store' })
          const body = await response.json()
          if (seq !== viewSeqRef.current) return
          if (!response.ok || !body.ok) throw new Error(body.error || '读取文件失败')
          setViewing({ name: entry.name, path: String(body.path || filePath), kind: 'text', loading: false, error: '', text: String(body.text || ''), draft: String(body.text || ''), editing: false, size: Number(body.size) || entry.size || 0 })
        } catch (caught) {
          if (seq !== viewSeqRef.current) return
          setViewing((previous) => previous ? { ...previous, loading: false, error: String(caught && caught.message ? caught.message : caught) } : previous)
        }
      }
      const saveViewing = async () => {
        if (!viewing || viewing.kind !== 'text' || viewing.saving) return
        if (token === '') { showToast('无法获取上传令牌，请刷新页面'); return }
        const content = viewing.draft
        setViewing((previous) => previous ? { ...previous, saving: true, error: '' } : previous)
        try {
          const response = await fetch('/dsh-server-monitor/api/hosts/' + encodeURIComponent(hostId) + '/write', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-monitor-token': token },
            body: JSON.stringify({ path: viewing.path, content }),
          })
          const body = await response.json()
          if (!response.ok || !body.ok) throw new Error(body.error || '保存失败')
          const nextSize = Number(body.size)
          setViewing((previous) => previous ? { ...previous, saving: false, text: content, draft: content, editing: false, size: Number.isFinite(nextSize) ? nextSize : previous.size } : previous)
          if (Number.isFinite(nextSize)) {
            setEntries((previous) => previous.map((entry) => entry.name === viewing.name ? { ...entry, size: nextSize } : entry))
          }
          showToast('保存成功：' + viewing.name)
        } catch (caught) {
          setViewing((previous) => previous ? { ...previous, saving: false, error: String(caught && caught.message ? caught.message : caught) } : previous)
        }
      }
      const submitCreate = async () => {
        if (!createDialog || createDialog.busy) return
        const name = String(createDialog.name || '').trim()
        if (name === '') { setCreateDialog((previous) => previous ? { ...previous, error: '请输入名称' } : previous); return }
        if (token === '') { setCreateDialog((previous) => previous ? { ...previous, error: '无法获取写入令牌，请刷新页面' } : previous); return }
        setCreateDialog((previous) => previous ? { ...previous, busy: true, error: '' } : previous)
        const startSeq = loadSeqRef.current
        const listDir = current
        try {
          const response = await fetch('/dsh-server-monitor/api/hosts/' + encodeURIComponent(hostId) + '/create', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-monitor-token': token },
            body: JSON.stringify({ path: listDir, name, type: createDialog.type }),
          })
          const body = await response.json()
          if (!response.ok || !body.ok) throw new Error(body.error || '创建失败')
          setCreateDialog(null)
          if (loadSeqRef.current === startSeq) await load(listDir)
          showToast((createDialog.type === 'dir' ? '已创建文件夹：' : '已创建文件：') + name)
        } catch (caught) {
          setCreateDialog((previous) => previous ? { ...previous, busy: false, error: String(caught && caught.message ? caught.message : caught) } : previous)
        }
      }
      const renderViewer = () => {
        if (!viewing) return null
        const rawUrl = '/dsh-server-monitor/api/hosts/' + encodeURIComponent(hostId) + '/raw?path=' + encodeURIComponent(viewing.path)
        return h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', padding: '8px 10px', borderBottom: '1px solid var(--dsw-alias-border-l2, #3a3a40)', background: 'var(--dsw-alias-bg-layer-1, #17171b)' } },
            h('button', { type: 'button', style: toolButton, onClick: () => { viewSeqRef.current += 1; setViewing(null) } }, '← 返回'),
            h('span', { title: viewing.path, style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-primary, #f2f2f3)' } }, viewing.name),
            h('span', { style: { flex: 'none', color: 'var(--dsw-alias-label-tertiary, #8d8d95)', fontSize: '10px' } }, formatFileSize(viewing.size)),
          ),
          h('div', { style: { flex: '1 1 auto', minHeight: 0, overflow: 'auto', padding: '10px', background: 'var(--dsw-alias-bg-base, #1b1b20)' } },
            viewing.loading ? h('div', { style: { color: 'var(--dsw-alias-label-tertiary, #8d8d95)', textAlign: 'center', paddingTop: '24px' } }, '正在读取文件…') : null,
            viewing.error ? h('div', { style: { color: 'var(--dsw-alias-state-error-primary, #ff9b9b)', padding: '8px', borderRadius: '7px', background: 'rgba(220,70,70,.1)', lineHeight: 1.5 } }, viewing.error) : null,
            !viewing.loading && !viewing.error && viewing.kind === 'image' ? h('img', { src: rawUrl, alt: viewing.name, style: { display: 'block', maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', margin: '0 auto' } }) : null,
            !viewing.loading && !viewing.error && viewing.kind === 'text' && !viewing.editing ? h('pre', { style: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: '11px', lineHeight: 1.55, color: 'var(--dsw-alias-label-primary, #f2f2f3)' } }, viewing.text) : null,
            !viewing.loading && !viewing.error && viewing.kind === 'text' && viewing.editing ? h('textarea', { value: viewing.draft, onChange: (event) => setViewing((previous) => previous ? { ...previous, draft: event.target.value } : previous), spellCheck: false, style: { width: '100%', height: '100%', minHeight: '320px', boxSizing: 'border-box', resize: 'none', border: '1px solid var(--dsw-alias-border-l2, #3a3a40)', borderRadius: '8px', background: 'var(--dsw-alias-bg-layer-1, #17171b)', color: 'var(--dsw-alias-label-primary, #f2f2f3)', padding: '8px', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: '11px', lineHeight: 1.55, outline: 'none' } }) : null,
          ),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', padding: '8px 10px', borderTop: '1px solid var(--dsw-alias-border-l2, #3a3a40)', background: 'var(--dsw-alias-bg-layer-1, #17171b)' } },
            viewing.kind === 'text' && !viewing.loading && !viewing.error && !viewing.editing ? h('button', { type: 'button', style: toolButton, onClick: () => setViewing((previous) => previous ? { ...previous, editing: true } : previous) }, '编辑') : null,
            viewing.kind === 'text' && viewing.editing ? h('button', { type: 'button', style: { ...toolButton, borderColor: 'rgba(76,125,255,.55)', color: 'var(--dsw-alias-link, #9db8ff)' }, disabled: viewing.saving, onClick: () => { void saveViewing() } }, viewing.saving ? '保存中…' : '保存') : null,
            viewing.kind === 'text' && viewing.editing ? h('button', { type: 'button', style: toolButton, onClick: () => setViewing((previous) => previous ? { ...previous, editing: false, draft: previous.text } : previous) }, '取消') : null,
            h('span', { style: { flex: '1 1 auto' } }),
            h('button', { type: 'button', style: toolButton, onClick: () => { void downloadEntry(viewing.name, viewing.path) } }, '下载'),
          ),
        )
      }
      const hasDraggedFiles = (event) => Boolean(event.dataTransfer && Array.from(event.dataTransfer.types || []).includes('Files'))
      const onDragEnter = (event) => { if (!hasDraggedFiles(event)) return; event.preventDefault(); draggingDepth.current += 1; setDragOver(true) }
      const onDragLeave = (event) => { if (!hasDraggedFiles(event)) return; event.preventDefault(); draggingDepth.current = Math.max(0, draggingDepth.current - 1); if (draggingDepth.current === 0) setDragOver(false) }
      const onDragOver = (event) => { if (!hasDraggedFiles(event)) return; event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy' }
      const onDrop = (event) => {
        event.preventDefault()
        draggingDepth.current = 0
        setDragOver(false)
        const dataTransfer = event.dataTransfer
        const fallbackFiles = dataTransfer && dataTransfer.files ? Array.from(dataTransfer.files) : []
        void (async () => {
          try {
            const entries = await collectDroppedEntries(dataTransfer)
            if (entries && entries.length > 0) { await uploadEntries(entries); return }
          } catch { /* fall back to flat file list */ }
          if (fallbackFiles.length > 0) void uploadFiles(fallbackFiles)
        })()
      }
      const toolButton = { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '4px', border: '1px solid var(--dsw-alias-border-l2, #3a3a40)', background: 'var(--dsw-alias-bg-module-platform, #222228)', color: 'var(--dsw-alias-label-primary, #e6e6ea)', borderRadius: '7px', padding: '4px 8px', fontSize: '10.5px', cursor: 'default', whiteSpace: 'nowrap' }
      const menuStyle = { position: 'absolute', zIndex: 35, minWidth: '168px', padding: '4px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, #3a3a40)', background: 'var(--dsw-alias-bg-layer-1, #17171b)', boxShadow: '0 10px 28px rgba(0,0,0,.4)', boxSizing: 'border-box' }
      const menuItemStyle = { display: 'flex', alignItems: 'center', width: '100%', boxSizing: 'border-box', border: 0, borderRadius: '6px', background: 'transparent', color: 'var(--dsw-alias-label-primary, #e6e6ea)', padding: '6px 9px', textAlign: 'left', fontSize: '11px', cursor: 'default', whiteSpace: 'nowrap' }
      const menuButton = (label, action, color) => h('button', {
        type: 'button',
        style: { ...menuItemStyle, ...(color ? { color } : {}) },
        onClick: (event) => { event.stopPropagation(); action() },
      }, label)
      const progressCard = (label, percent, done, received = 0, rightTextOverride = '', onCancel = null) => {
        const streaming = !done && percent === 0 && (received > 0 || rightTextOverride !== '')
        const barWidth = done ? 100 : (streaming ? 60 : percent)
        const rightText = done ? '100%' : (rightTextOverride || (streaming ? formatFileSize(received) : percent + '%'))
        return h('div', { style: { padding: '8px 9px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, #3a3a40)', background: 'var(--dsw-alias-bg-layer-1, #17171b)', boxShadow: '0 4px 14px rgba(0,0,0,.14)' } },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '5px', fontSize: '10.5px' } },
            h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label),
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', flex: 'none' } },
              h('span', { style: { color: 'var(--dsw-alias-label-tertiary, #8d8d95)' } }, rightText),
              onCancel ? h('button', { type: 'button', style: { ...toolButton, padding: '2px 6px', fontSize: '10px' }, onClick: onCancel }, '取消') : null,
            ),
          ),
          h('div', { style: { height: '4px', borderRadius: '99px', background: 'var(--dsw-alias-bg-module-platform, #2a2a30)', overflow: 'hidden' } },
            h('div', { style: { width: barWidth + '%', height: '100%', borderRadius: 'inherit', background: done ? 'var(--dsw-alias-state-success-primary, #35b86b)' : 'var(--dsw-alias-link, #4c7dff)', transition: 'width .15s ease' } }),
          ),
        )
      }
      const taskList = (title, items, onCancel = null) => h('div', { style: { padding: '8px 9px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, #3a3a40)', background: 'var(--dsw-alias-bg-layer-1, #17171b)', boxShadow: '0 4px 14px rgba(0,0,0,.14)' } },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary, #b6b6bd)', marginBottom: '6px' } },
          h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, title),
          onCancel ? h('button', { type: 'button', style: { ...toolButton, padding: '2px 6px', fontSize: '10px' }, onClick: onCancel }, '取消') : null,
        ),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '150px', overflow: 'auto' } },
          items.map((item, index) => {
            const done = item.status === 'done'
            const failed = item.status === 'failed'
            const cancelled = item.status === 'cancelled'
            const percent = done ? 100 : (Number(item.percent) || 0)
            return h('div', { key: item.path + index },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '8px', fontSize: '10px', marginBottom: '3px' } },
                h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.name),
                h('span', { style: { flex: 'none', color: failed ? 'var(--dsw-alias-state-error-primary, #ff9b9b)' : done ? 'var(--dsw-alias-state-success-primary, #8fe0ac)' : 'var(--dsw-alias-label-tertiary, #8d8d95)' } }, failed ? '失败' : cancelled ? '已取消' : done ? '完成' : item.status === 'running' ? (percent === 0 && item.received > 0 ? formatFileSize(item.received) : percent + '%') : '等待中'),
              ),
              h('div', { style: { height: '3px', borderRadius: '99px', background: 'var(--dsw-alias-bg-module-platform, #2a2a30)', overflow: 'hidden' } },
                h('div', { style: { width: percent + '%', height: '100%', borderRadius: 'inherit', background: failed ? 'var(--dsw-alias-state-error-primary, #e05252)' : done ? 'var(--dsw-alias-state-success-primary, #35b86b)' : 'var(--dsw-alias-link, #4c7dff)', transition: 'width .15s ease' } }),
              ),
              item.error ? h('div', { style: { color: 'var(--dsw-alias-state-error-primary, #ff9b9b)', fontSize: '9.5px', marginTop: '2px', lineHeight: 1.4 } }, item.error) : null,
            )
          }),
        ),
      )
      const selectedEntries = entries.filter((entry) => selected.has(entry.name))
      const selectedCount = selectedEntries.length
      const allSelected = entries.length > 0 && selectedEntries.length === entries.length
      const computeParentPath = (value) => {
        const text = String(value || '')
        if (text.startsWith('container://')) {
          const rest = text.slice('container://'.length)
          const slash = rest.indexOf('/')
          const id = slash === -1 ? rest : rest.slice(0, slash)
          const inner = (slash === -1 ? '/' : rest.slice(slash)).replace(/\/+$/, '') || '/'
          if (inner === '/') return 'container://' + id + '/'
          const parentInner = inner.replace(/\/[^/]*$/, '') || '/'
          return 'container://' + id + (parentInner === '/' ? '/' : parentInner)
        }
        if (/^[A-Za-z]:[\\/]/.test(text)) {
          const trimmed = text.replace(/[\\/]+$/, '')
          if (/^[A-Za-z]:$/.test(trimmed)) return trimmed + '\\'
          const up = trimmed.replace(/[\\/][^\\/]*$/, '')
          return /^[A-Za-z]:$/.test(up) ? up + '\\' : up
        }
        const trimmed = text.replace(/\/+$/, '')
        if (trimmed === '' || trimmed === '/') return '/'
        return trimmed.replace(/\/[^/]*$/, '') || '/'
      }
      const parentPath = computeParentPath(current)
      return h('div', {
        ref: panelRef,
        onDragEnter, onDragLeave, onDragOver, onDrop,
        style: { position: 'relative', display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, background: 'var(--dsw-alias-bg-base, #1b1b20)', color: 'var(--dsw-alias-label-primary, #f2f2f3)', fontSize: '11px', boxSizing: 'border-box' },
      },
        h('div', { style: { display: viewing ? 'none' : 'block', padding: '10px 10px 8px', borderBottom: '1px solid var(--dsw-alias-border-l2, #3a3a40)', background: 'var(--dsw-alias-bg-layer-1, #17171b)' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
            h('input', { type: 'checkbox', title: '全选', checked: allSelected, disabled: entries.length === 0, onChange: () => setSelected(allSelected ? new Set() : new Set(entries.map((entry) => entry.name))), style: { margin: 0, accentColor: 'var(--dsw-alias-link, #4c7dff)', cursor: 'default', flex: 'none' } }),
            h('button', { type: 'button', style: toolButton, onClick: () => load(parentPath) }, '↑ 上一级'),
            h('button', { type: 'button', style: toolButton, onClick: () => load(current) }, '刷新'),
            h('button', { type: 'button', style: { ...toolButton, borderColor: 'rgba(76,125,255,.55)', color: 'var(--dsw-alias-link, #9db8ff)' }, onClick: () => fileInputRef.current && fileInputRef.current.click() }, '上传文件'),
            h('button', { type: 'button', style: { ...toolButton, borderColor: 'rgba(76,125,255,.55)', color: 'var(--dsw-alias-link, #9db8ff)' }, onClick: () => dirInputRef.current && dirInputRef.current.click() }, '上传文件夹'),
            h('button', { type: 'button', style: toolButton, onClick: () => setCreateDialog({ type: 'dir', name: '', error: '', busy: false }) }, '新建文件夹'),
            h('button', { type: 'button', style: toolButton, onClick: () => setCreateDialog({ type: 'file', name: '', error: '', busy: false }) }, '新建文件'),
            h('input', { ref: fileInputRef, type: 'file', multiple: true, style: { display: 'none' }, onChange: (event) => { const files = event.target.files; void uploadFiles(files); event.target.value = '' } }),
            h('input', {
              ref: (node) => {
                dirInputRef.current = node
                if (node) {
                  node.setAttribute('webkitdirectory', '')
                  node.setAttribute('directory', '')
                }
              },
              type: 'file',
              multiple: true,
              style: { display: 'none' },
              onChange: (event) => {
                const files = event.target.files
                if (files && files.length) void uploadFiles(files)
                event.target.value = ''
              },
            }),
            h('span', { style: { flex: '1 1 auto' } }),
            h('span', { style: { color: 'var(--dsw-alias-label-tertiary, #8d8d95)', fontSize: '10px' } }, loading ? '读取中…' : entries.length + ' 项'),
          ),
          pathEditing
            ? h('div', { style: { marginTop: '7px', display: 'flex', alignItems: 'center', gap: '5px', padding: '3px 7px', borderRadius: '6px', border: '1px solid rgba(76,125,255,.75)', background: 'var(--dsw-alias-bg-module-platform, #222228)', fontSize: '10.5px' } },
                h('span', { style: { color: 'var(--dsw-alias-link, #9db8ff)', flex: 'none' } }, '⌂'),
                h('input', {
                  autoFocus: true,
                  value: pathDraft,
                  placeholder: '输入路径后按回车跳转',
                  onFocus: (event) => { try { event.target.select() } catch { /* ignore */ } },
                  onChange: (event) => { setPathDraft(event.target.value); if (pathHint) setPathHint('') },
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') { event.preventDefault(); void submitPathJump() }
                    else if (event.key === 'Escape') { event.preventDefault(); setPathEditing(false); setPathHint('') }
                  },
                  onBlur: () => { if (!loading && !pathJumpBusyRef.current) setPathEditing(false) },
                  style: { flex: '1 1 auto', minWidth: 0, border: 0, background: 'transparent', color: 'var(--dsw-alias-label-primary, #f2f2f3)', fontSize: '10.5px', fontFamily: 'inherit', outline: 'none', padding: 0 },
                }),
              )
            : h('div', {
                title: (current || '—') + '（点击输入路径，回车跳转）',
                onClick: beginPathEdit,
                style: { marginTop: '7px', padding: '4px 7px', borderRadius: '6px', border: '1px solid transparent', background: 'var(--dsw-alias-bg-module-platform, #222228)', color: 'var(--dsw-alias-label-secondary, #b6b6bd)', fontSize: '10.5px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: 'text' },
              },
                h('span', { style: { color: 'var(--dsw-alias-link, #9db8ff)', marginRight: '5px' } }, '⌂'), current || '—'),
          pathHint ? h('div', { style: { marginTop: '4px', color: 'var(--dsw-alias-state-error-primary, #ff9b9b)', fontSize: '10px', lineHeight: 1.4 } }, pathHint) : null,
          clipboardMatches ? h('div', { style: { marginTop: '6px', display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', padding: '5px 7px', borderRadius: '6px', background: 'rgba(76,125,255,.1)', color: 'var(--dsw-alias-label-secondary, #b6b6bd)', fontSize: '10.5px' } },
            h('span', {}, (clipboard.mode === 'cut' ? '已剪切 ' : '已复制 ') + clipboard.items.length + ' 项'),
            h('span', { style: { flex: '1 1 auto' } }),
            h('button', { type: 'button', style: { ...toolButton, borderColor: 'rgba(76,125,255,.55)', color: 'var(--dsw-alias-link, #9db8ff)' }, onClick: () => { void pasteToDir(current) } }, '粘贴到此处'),
            h('button', { type: 'button', style: toolButton, onClick: () => remoteFilesStore.patch(scopeKey, { clipboard: null }) }, '取消'),
          ) : null,
          selectedCount > 0 ? h('div', { style: { marginTop: '6px', display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary, #b6b6bd)' } },
            h('span', {}, '已选择 ' + selectedCount + ' 项'),
            h('span', { style: { flex: '1 1 auto' } }),
            h('button', { type: 'button', style: toolButton, onClick: () => { void downloadSelected() } }, '批量下载'),
            h('button', { type: 'button', style: { ...toolButton, borderColor: 'rgba(220,70,70,.45)', color: 'var(--dsw-alias-state-error-primary, #ff9b9b)' }, onClick: () => setConfirmDelete({ items: selectedEntries.map((entry) => ({ name: entry.name, type: entry.type, path: pathFor(entry) })) }) }, '批量删除'),
          ) : null,
        ),
        h('div', {
          onScroll: closeContextMenu,
          onContextMenu: (event) => {
            const target = event.target
            if (target && typeof target.closest === 'function' && target.closest('.dsh-rf-row')) return
            openBlankMenu(event)
          },
          style: { flex: '1 1 auto', minHeight: 0, overflow: 'auto', overscrollBehavior: 'contain', scrollbarGutter: 'stable', padding: viewing ? '0' : '8px 10px', cursor: 'default' },
        },
          viewing ? renderViewer() : h(React.Fragment, null,
            error ? h('div', { style: { color: 'var(--dsw-alias-state-error-primary, #ff9b9b)', marginBottom: '8px', padding: '7px 8px', borderRadius: '7px', background: 'rgba(220,70,70,.1)', lineHeight: 1.5 } }, error) : null,
            !loading && !error && entries.length === 0 ? h('div', { style: { color: 'var(--dsw-alias-label-tertiary, #8d8d95)', padding: '18px 8px', textAlign: 'center' } }, '此目录为空') : null,
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
              entries.map((entry, index) => {
                const childPath = pathFor(entry)
                const cutHere = clipboardMatches && clipboard.mode === 'cut' && clipboard.items.some((item) => item.path === childPath)
                const activeHere = contextMenu !== null && contextMenu.entry !== null && pathFor(contextMenu.entry) === childPath
                const rowStyle = { display: 'flex', alignItems: 'center', gap: '6px', padding: '6px 7px', borderRadius: '6px', background: index % 2 === 0 ? 'transparent' : 'rgba(127,127,127,.045)', contentVisibility: 'auto', containIntrinsicSize: '29px', opacity: cutHere ? 0.5 : 1 }
                const nameContent = h('span', { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flex: '1 1 auto' } },
                  h('span', { style: { width: '18px', textAlign: 'center', flex: 'none' } }, entry.type === 'dir' ? '📁' : entry.type === 'link' ? '🔗' : '📄'),
                  h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, entry.name),
                )
                return h('div', { key: entry.name, className: 'dsh-rf-row' + (activeHere ? ' dsh-rf-row-active' : ''), style: rowStyle, onContextMenu: (event) => openRowMenu(event, entry) },
                  h('input', { type: 'checkbox', checked: selected.has(entry.name), onChange: () => toggleSelected(entry.name), onClick: (event) => event.stopPropagation(), style: { margin: 0, accentColor: 'var(--dsw-alias-link, #4c7dff)', cursor: 'default', flex: 'none' } }),
                  entry.type === 'dir'
                    ? h('button', { type: 'button', style: { display: 'flex', alignItems: 'center', gap: '6px', border: 0, background: 'transparent', color: 'inherit', padding: 0, textAlign: 'left', flex: '1 1 auto', minWidth: 0, cursor: 'default', font: 'inherit' }, onClick: () => { void openEntry(entry) } }, nameContent)
                    : h('button', { type: 'button', style: { display: 'flex', alignItems: 'center', gap: '6px', border: 0, background: 'transparent', color: 'inherit', padding: 0, textAlign: 'left', flex: '1 1 auto', minWidth: 0, cursor: 'default', font: 'inherit' }, onClick: () => { void openEntry(entry) } }, nameContent, h('span', { style: { color: 'var(--dsw-alias-label-tertiary, #8d8d95)', fontSize: '10px', flex: 'none' } }, formatFileSize(entry.size))),
                  h('button', { type: 'button', style: { ...toolButton, padding: '3px 7px' }, onClick: () => downloadEntry(entry.type === 'dir' ? entry.name + '.tar.gz' : entry.name, childPath) }, '下载'),
                  h('button', { type: 'button', style: { ...toolButton, padding: '3px 7px', borderColor: 'rgba(220,70,70,.35)', color: 'var(--dsw-alias-state-error-primary, #ff9b9b)' }, onClick: () => setConfirmDelete({ items: [{ name: entry.name, type: entry.type, path: childPath }] }) }, '删除'),
                )
              }),
            ),
          ),
        ),
        h('div', { style: { padding: '0 10px 10px', display: 'flex', flexDirection: 'column', gap: '6px' } },
          upload ? progressCard(
            upload.status === 'done'
              ? '上传完成：' + upload.total + ' 个文件'
              : upload.status === 'cancelled'
                ? '已取消上传：' + upload.name
                : (upload.total > 1 ? '正在上传 ' + upload.index + '/' + upload.total + '：' + upload.name : '正在上传：' + upload.name),
            upload.percent,
            upload.status === 'done',
            0,
            '',
            upload.status === 'uploading' ? () => cancelUpload() : null,
          ) : null,
          download ? progressCard(
            download.status === 'done' ? '下载完成：' + download.name : download.status === 'cancelled' ? '已取消下载：' + download.name : '正在下载：' + download.name,
            download.percent,
            download.status === 'done',
            download.received || 0,
            '',
            download.status === 'downloading' ? () => cancelDownload() : null,
          ) : null,
          pasteTask ? progressCard(pasteTask.status === 'done' ? ((pasteTask.mode === 'cut' ? '移动完成：' : '复制完成：') + pasteTask.count + ' 项') : ((pasteTask.mode === 'cut' ? '正在移动 ' : '正在复制 ') + pasteTask.count + ' 项…'), pasteTask.status === 'done' ? 100 : 0, pasteTask.status === 'done', 0, '处理中') : null,
          downloadBatch ? taskList(
            downloadBatch.active ? '正在批量下载…' : (downloadBatch.cancelled ? '已取消批量下载' : '批量下载完成'),
            downloadBatch.items,
            downloadBatch.active ? () => cancelDownloadBatch() : null,
          ) : null,
          deleteTask ? taskList(deleteTask.active ? '正在删除…' : '删除完成', deleteTask.items) : null,
          toast ? h('div', { style: { padding: '7px 9px', borderRadius: '7px', background: 'rgba(53,184,107,.14)', color: 'var(--dsw-alias-state-success-primary, #8fe0ac)', fontSize: '10.5px', lineHeight: 1.4 } }, toast) : null,
          h('div', { style: { color: 'var(--dsw-alias-label-tertiary, #8d8d95)', fontSize: '10px', textAlign: 'center' } }, '拖拽文件或文件夹到此处，或点击“上传文件 / 上传文件夹”'),
        ),
        createDialog ? h('div', { style: { position: 'absolute', inset: 0, zIndex: 21, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(0,0,0,.45)', borderRadius: '10px' } },
          h('div', { style: { width: 'min(300px, calc(100% - 24px))', padding: '14px', borderRadius: '11px', border: '1px solid var(--dsw-alias-border-l2, #3a3a40)', background: 'var(--dsw-alias-bg-layer-1, #17171b)', boxShadow: '0 16px 40px rgba(0,0,0,.35)', color: 'var(--dsw-alias-label-primary, #f2f2f3)' } },
            h('div', { style: { fontSize: '13px', fontWeight: 600, marginBottom: '8px' } }, createDialog.type === 'dir' ? '新建文件夹' : '新建文件'),
            h('input', { autoFocus: true, value: createDialog.name, placeholder: createDialog.type === 'dir' ? '文件夹名称' : '文件名，例如 app.py', onChange: (event) => setCreateDialog((previous) => previous ? { ...previous, name: event.target.value, error: '' } : previous), onKeyDown: (event) => { if (event.key === 'Enter') { event.preventDefault(); void submitCreate() } }, style: { width: '100%', boxSizing: 'border-box', padding: '6px 8px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border-l2, #3a3a40)', background: 'var(--dsw-alias-bg-module-platform, #222228)', color: 'var(--dsw-alias-label-primary, #f2f2f3)', fontSize: '11px', outline: 'none' } }),
            createDialog.error ? h('div', { style: { color: 'var(--dsw-alias-state-error-primary, #ff9b9b)', fontSize: '10.5px', marginTop: '7px' } }, createDialog.error) : null,
            h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '6px', marginTop: '10px' } },
              h('button', { type: 'button', style: toolButton, onClick: () => setCreateDialog(null) }, '取消'),
              h('button', { type: 'button', disabled: createDialog.busy, style: { ...toolButton, borderColor: 'rgba(76,125,255,.55)', color: 'var(--dsw-alias-link, #9db8ff)' }, onClick: () => { void submitCreate() } }, createDialog.busy ? '创建中…' : '创建'),
            ),
          ),
        ) : null,
        confirmDelete ? h('div', { style: { position: 'absolute', inset: 0, zIndex: 20, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(0,0,0,.45)', borderRadius: '10px' } },
          h('div', { style: { width: 'min(300px, calc(100% - 24px))', padding: '14px', borderRadius: '11px', border: '1px solid var(--dsw-alias-border-l2, #3a3a40)', background: 'var(--dsw-alias-bg-layer-1, #17171b)', boxShadow: '0 16px 40px rgba(0,0,0,.35)', color: 'var(--dsw-alias-label-primary, #f2f2f3)' } },
            h('div', { style: { fontSize: '13px', fontWeight: 600, marginBottom: '7px' } }, '确认删除'),
            h('div', { style: { fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary, #b6b6bd)', marginBottom: '9px', lineHeight: 1.5 } }, '将删除 ' + confirmDelete.items.length + ' 项，此操作不可恢复。'),
            h('div', { style: { maxHeight: '120px', overflow: 'auto', marginBottom: '10px', fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary, #b6b6bd)' } },
              confirmDelete.items.map((item) => h('div', { key: item.path, style: { padding: '2px 0' } }, '• ' + item.name + (item.type === 'dir' ? '（文件夹）' : '')))),
            h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '6px' } },
              h('button', { type: 'button', style: toolButton, onClick: () => setConfirmDelete(null) }, '取消'),
              h('button', { type: 'button', style: { ...toolButton, borderColor: 'var(--dsw-alias-state-error-primary, #d84a4a)', background: 'var(--dsw-alias-state-error-primary, #d84a4a)', color: '#fff' }, onClick: () => { void performDelete(confirmDelete.items) } }, '确认删除'),
            ),
          ),
        ) : null,
        contextMenu ? h('div', {
          ref: menuRef,
          style: { ...menuStyle, left: contextMenu.x + 'px', top: contextMenu.y + 'px' },
          onMouseDown: (event) => event.stopPropagation(),
          onClick: (event) => event.stopPropagation(),
        },
          contextMenu.entry ? h(React.Fragment, null,
            menuButton('剪切', () => setClipboardFromEntry('cut', contextMenu.entry)),
            menuButton('复制', () => setClipboardFromEntry('copy', contextMenu.entry)),
            clipboardMatches && contextMenu.entry.type === 'dir'
              ? menuButton('粘贴到此文件夹', () => { void pasteToDir(pathFor(contextMenu.entry)) })
              : null,
            menuButton('复制文件地址', () => { void copyEntryAddress(contextMenu.entry) }),
            menuButton('重命名', () => beginRename(contextMenu.entry)),
          ) : clipboardMatches ? menuButton('粘贴到当前目录', () => { void pasteToDir(current) }) : null,
        ) : null,
        renameDialog ? h('div', { style: { position: 'absolute', inset: 0, zIndex: 25, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(0,0,0,.45)', borderRadius: '10px' } },
          h('div', { style: { width: 'min(300px, calc(100% - 24px))', padding: '14px', borderRadius: '11px', border: '1px solid var(--dsw-alias-border-l2, #3a3a40)', background: 'var(--dsw-alias-bg-layer-1, #17171b)', boxShadow: '0 16px 40px rgba(0,0,0,.35)', color: 'var(--dsw-alias-label-primary, #f2f2f3)' } },
            h('div', { style: { fontSize: '13px', fontWeight: 600, marginBottom: '8px' } }, '重命名'),
            h('input', {
              autoFocus: true,
              value: renameDialog.name,
              onChange: (event) => setRenameDialog((previous) => previous ? { ...previous, name: event.target.value, error: '' } : previous),
              onKeyDown: (event) => {
                if (event.key === 'Enter') { event.preventDefault(); void submitRename() }
                if (event.key === 'Escape') { event.preventDefault(); setRenameDialog(null) }
              },
              style: { width: '100%', boxSizing: 'border-box', padding: '6px 8px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border-l2, #3a3a40)', background: 'var(--dsw-alias-bg-module-platform, #222228)', color: 'var(--dsw-alias-label-primary, #f2f2f3)', fontSize: '11px', outline: 'none' },
            }),
            renameDialog.error ? h('div', { style: { color: 'var(--dsw-alias-state-error-primary, #ff9b9b)', fontSize: '10.5px', marginTop: '7px' } }, renameDialog.error) : null,
            h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '6px', marginTop: '10px' } },
              h('button', { type: 'button', style: toolButton, onClick: () => setRenameDialog(null) }, '取消'),
              h('button', { type: 'button', disabled: renameDialog.busy, style: { ...toolButton, borderColor: 'rgba(76,125,255,.55)', color: 'var(--dsw-alias-link, #9db8ff)' }, onClick: () => { void submitRename() } }, renameDialog.busy ? '保存中…' : '确定'),
            ),
          ),
        ) : null,
        dragOver ? h('div', { style: { position: 'absolute', inset: 0, zIndex: 10, display: 'flex', alignItems: 'center', justifyContent: 'center', border: '2px dashed var(--dsw-alias-link, #4c7dff)', borderRadius: '10px', background: 'rgba(76,125,255,.12)', color: 'var(--dsw-alias-link, #b9ccff)', fontSize: '12px', pointerEvents: 'none' } }, '松开鼠标上传文件') : null,
      )
    }

    const REMOTE_FILES_KIND = 'server-monitor/files'
    const REMOTE_CONTAINER_FILES_KIND = 'server-monitor/container-files'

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
          disposers.push(tabs.register({
            id: REMOTE_CONTAINER_FILES_KIND,
            kind: REMOTE_CONTAINER_FILES_KIND,
            title: () => '容器文件夹',
          }))
          disposers.push(slots.register({ name: 'sidebar.right.pane.tab', key: REMOTE_CONTAINER_FILES_KIND }, (props) => h(RemoteFilesPane, { ...(props || {}), ctx })))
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
        if (!data || (data.type !== 'dsh-server-monitor:new-session' && data.type !== 'dsh-server-monitor:list-workspaces' && data.type !== 'dsh-server-monitor:browse-workspace' && data.type !== 'dsh-server-monitor:remote-panel' && data.type !== 'dsh-server-monitor:container-files' && data.type !== 'dsh-server-monitor:container-terminal')) return
        if (data.type === 'dsh-server-monitor:container-terminal') {
          const hostId = String(data.hostId || '').trim()
          const containerId = String(data.containerId || '').trim()
          const sessionId = String(data.session || currentSessionId(ctx))
          if (hostId === '' || containerId === '' || sessionId === '') return
          const terminals = ctx.get && ctx.get('webTerminals')
          if (terminals) void resolveLocalShellPath(terminals, sessionId)
          fetch('/dsh-server-monitor/api/hosts/' + encodeURIComponent(hostId) + '/terminal-launcher?container=' + encodeURIComponent(containerId), { cache: 'no-store' })
            .then((response) => response.json())
            .then((launcher) => {
              if (!launcher || launcher.ok !== true || !launcher.command) throw new Error((launcher && launcher.error) || '容器终端启动失败')
              return openSshTerminal(ctx, sessionId, String(launcher.command))
            })
            .catch(() => { /* keep the dashboard usable */ })
          return
        }
        if (data.type === 'dsh-server-monitor:container-files') {
          const hostId = String(data.hostId || '').trim()
          const containerId = String(data.containerId || '').trim()
          const right = ctx.get && ctx.get('sidebarRight')
          const sessionId = String(data.session || currentSessionId(ctx))
          if (!right || hostId === '' || containerId === '' || sessionId === '') return
          right.openTabIn(sessionId, REMOTE_CONTAINER_FILES_KIND, { params: { hostId, containerId, containerName: String(data.containerName || '') } })
          return
        }
        if (data.type === 'dsh-server-monitor:remote-panel') {
          const hostId = String(data.hostId || '').trim()
          const right = ctx.get && ctx.get('sidebarRight')
          const sessionId = String(data.session || currentSessionId(ctx))
          if (!right || hostId === '' || sessionId === '') return
          const fail = (message) => {
            try { event.source.postMessage({ type: 'dsh-server-monitor:remote-panel-error', error: message }, '*') } catch { /* ignore */ }
          }
          if (data.panel === 'files') {
            right.openTabIn(sessionId, REMOTE_FILES_KIND, { params: { hostId } })
            return
          }
          if (data.panel === 'terminal') {
            fetch('/dsh-server-monitor/api/hosts/' + encodeURIComponent(hostId) + '/terminal-launcher', { cache: 'no-store' })
              .then((response) => response.json())
              .then((launcher) => {
                if (!launcher || launcher.ok !== true) throw new Error((launcher && launcher.error) || '终端启动器失败')
                if (launcher.command) return openSshTerminal(ctx, sessionId, String(launcher.command))
                right.openTabIn(sessionId, 'terminal')
                return true
              })
              .catch((error) => fail(String(error && error.message ? error.message : error)))
          }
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
