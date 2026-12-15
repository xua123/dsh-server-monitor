/**
 * dsh-server-monitor — host half.
 *
 * Owns three things:
 *   1. the SSH pool and the two collectors (local / remote),
 *   2. a short-lived snapshot cache so a burst of browser polls does not fan out
 *      into a burst of SSH commands,
 *   3. the small HTTP surface the browser half (and a plain browser tab) uses:
 *        GET  /dsh-server-monitor/api/snapshot[?force=1]
 *        GET  /dsh-server-monitor/api/targets
 *        POST /dsh-server-monitor/api/targets
 *        DEL  /dsh-server-monitor/api/targets/<id>
 *        GET  /dsh-server-monitor/            → the standalone dashboard page
 *
 * The route deliberately lives outside `/plugins` (owned by dsh-client-modules)
 * and `/api` (owned by the API gateway) so it cannot shadow the plugin's own
 * client bundle.
 */
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { collectLocal, collectLocalDetails } from './collect-local.js'
import { collectRemote, collectRemoteDetails, computeCpuDelta } from './collect-remote.js'
import { isSafeDockerRef, runLocalDocker, summarizeDockerInspect } from './docker.js'
import { loadTargets, mergeTargets, resolveWorkspacePath, resolveWorkspaceSession, toPublicTarget } from './machines.js'
import {
  addManualTarget,
  buildTransientTarget,
  deleteManualTarget,
  hiddenTargetKey,
  hideTarget,
  loadHiddenTargets,
  loadHostPrefs,
  loadManualTargets,
  loadSelection,
  loadTargetAliases,
  publicManualTarget,
  saveSelection,
  setHostPrefs,
  setTargetAlias,
  toSshTarget,
  unhideTarget,
  updateManualTarget,
} from './manual-targets.js'
import { SshPool, friendlyError } from './ssh.js'
import { createLimiter, dshHome, sleep, targetKey } from './util.js'

export const name = 'dsh-server-monitor'

const PREFIX = '/dsh-server-monitor'
const execFileAsync = promisify(execFile)

/** Directory listing as `type\tsize\tmtime\tname` lines; GNU find when available. */
export const REMOTE_LIST_GNU = "find . -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\n'"
/** POSIX fallback for BusyBox / BSD hosts (no mtime available portably). */
export const REMOTE_LIST_POSIX = "for n in * .[!.]* ..?*; do { [ -e \"$n\" ] || [ -L \"$n\" ]; } || continue; if [ -L \"$n\" ]; then t=l; elif [ -d \"$n\" ]; then t=d; else t=f; fi; s=0; [ \"$t\" = f ] && s=$(wc -c < \"$n\" 2>/dev/null || echo 0); printf '%s\\t%s\\t0\\t%s\\n' \"$t\" \"$s\" \"$n\"; done"
// Probe `-printf` support first so a partial GNU find failure never falls
// through to the POSIX listing and duplicates entries.
export const REMOTE_LIST_DIR = "if find . -maxdepth 0 -printf '' >/dev/null 2>&1; then " + REMOTE_LIST_GNU + '; else ' + REMOTE_LIST_POSIX + '; fi'

/** Plugin defaults. Override any field from the profile's cordis config. */
const DEFAULTS = {
  /** Suggested browser refresh interval. */
  refreshMs: 60000,
  /** How long one collected snapshot is reused for non-forced requests. */
  cacheMs: 2500,
  /** Retry delay after a failed host, so an offline box is not dialed every poll. */
  errorCacheMs: 15000,
  includeSshConfig: true,
  sshConfigFile: '',
  ignoreHosts: [],
  maxConcurrent: 6,
  commandTimeoutMs: 12000,
  connectTimeoutMs: 8000,
  idleCloseMs: 120000,
  hostKeyPolicy: 'tofu',
  showLocal: true,
  /** Kept for config compatibility; auth failures are always shown as offline cards. */
  hideAuthFailures: false,
  /** How long one browser request waits before returning "collecting" cards. */
  waitMs: 800,
}

function normalizeConfig(raw) {
  const config = { ...DEFAULTS, ...(raw !== null && typeof raw === 'object' ? raw : {}) }
  config.refreshMs = Math.max(1000, Number(config.refreshMs) || DEFAULTS.refreshMs)
  config.cacheMs = Math.max(500, Number(config.cacheMs) || DEFAULTS.cacheMs)
  config.errorCacheMs = Math.max(1000, Number(config.errorCacheMs) || DEFAULTS.errorCacheMs)
  config.maxConcurrent = Math.max(1, Math.min(16, Number(config.maxConcurrent) || DEFAULTS.maxConcurrent))
  config.commandTimeoutMs = Math.max(2000, Number(config.commandTimeoutMs) || DEFAULTS.commandTimeoutMs)
  config.connectTimeoutMs = Math.max(2000, Number(config.connectTimeoutMs) || DEFAULTS.connectTimeoutMs)
  config.idleCloseMs = Math.max(10000, Number(config.idleCloseMs) || DEFAULTS.idleCloseMs)
  config.waitMs = Math.max(500, Math.min(15000, Number(config.waitMs) || DEFAULTS.waitMs))
  config.showLocal = config.showLocal !== false
  config.hideAuthFailures = false
  config.includeSshConfig = config.includeSshConfig !== false
  config.ignoreHosts = Array.isArray(config.ignoreHosts) ? config.ignoreHosts : []
  return config
}

function loadDashboardHtml() {
  try {
    return fs.readFileSync(new URL('../assets/dashboard.html', import.meta.url), 'utf8')
  } catch (error) {
    return `<!doctype html><meta charset="utf-8"><title>资源监控</title>
<body style="font:14px/1.6 system-ui;padding:24px;background:#12151c;color:#e8ecf5">
<h1>资源监控</h1><p>仪表盘页面缺失：${String(error && error.message)}</p></body>`
  }
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(html),
    'x-content-type-options': 'nosniff',
  })
  res.end(html)
}

/**
 * Merge one collector result with its target into the public card shape.
 * Nothing credential-shaped is ever copied here.
 */
function remoteView(target, record) {
  const data = record.data !== null && typeof record.data === 'object' ? record.data : {}
  return {
    ...toPublicTarget(target),
    status: record.error === null ? 'online' : 'offline',
    stale: record.error !== null && record.data !== null,
    error: record.error === null ? null : { code: record.error.code, message: record.error.message },
    lastSuccessAt: record.lastSuccessAt || null,
    hostname: data.hostname || '',
    osName: data.osName || '',
    kernel: data.kernel || '',
    platform: data.platform || 'linux',
    cpu: data.cpu || { usage: null, cores: null, model: '' },
    memory: data.memory || { total: null, used: null, percent: null },
    swap: data.swap || null,
    gpus: Array.isArray(data.gpus) ? data.gpus : [],
    disk: data.disk || { percent: null, mounts: [] },
    load: data.load || null,
    network: data.network || null,
    container: data.container || null,
    processes: data.processes || null,
    uptime: data.uptime ?? null,
    latencyMs: data.latencyMs ?? null,
    sampledAt: data.sampledAt || null,
  }
}

function localView(data, error) {
  if (data === null || data === undefined) {
    return {
      id: 'local',
      kind: 'local',
      source: 'local',
      name: '本机',
      host: '',
      status: 'offline',
      stale: false,
      error: { code: 'INTERNAL', message: error || '本机指标采集失败' },
      lastSuccessAt: null,
      cpu: { usage: null, cores: null, model: '' },
      memory: { total: null, used: null, percent: null },
      swap: null,
      gpus: [],
      disk: { percent: null, mounts: [] },
      load: null,
      uptime: null,
      latencyMs: 0,
      sampledAt: null,
    }
  }
  return {
    id: 'local',
    kind: 'local',
    source: 'local',
    name: data.hostname || '本机',
    host: data.hostname || '',
    status: 'online',
    stale: false,
    error: null,
    lastSuccessAt: data.sampledAt || Date.now(),
    ...data,
  }
}

/**
 * A card for a host whose first collection has not finished yet.
 * The browser shows it as "采集中" instead of pretending the host is offline.
 */
function pendingView(target) {
  return {
    ...toPublicTarget(target),
    status: 'connecting',
    stale: false,
    error: null,
    lastSuccessAt: null,
    hostname: '',
    osName: '',
    kernel: '',
    platform: 'linux',
    cpu: { usage: null, cores: null, model: '' },
    memory: { total: null, used: null, percent: null },
    swap: null,
    gpus: [],
    disk: { percent: null, mounts: [] },
    load: null,
    processes: null,
    uptime: null,
    latencyMs: null,
    sampledAt: null,
  }
}

function pausedView(target) {
  return {
    ...pendingView(target),
    status: 'paused',
    paused: true,
  }
}

const HISTORY_LIMIT = 60

function recordHistory(state, hostId, data) {
  if (!state.history || !data) return
  let ring = state.history.get(hostId)
  if (ring === undefined) {
    ring = []
    state.history.set(hostId, ring)
  }
  const gpus = Array.isArray(data.gpus) ? data.gpus : []
  const gpuUsages = gpus.map((g) => g.usage).filter((v) => Number.isFinite(v))
  const gpuAvg = gpuUsages.length > 0
    ? Math.round((gpuUsages.reduce((a, b) => a + b, 0) / gpuUsages.length) * 10) / 10
    : null
  ring.push({
    at: data.sampledAt || Date.now(),
    cpu: data.cpu && Number.isFinite(data.cpu.usage) ? data.cpu.usage : null,
    mem: data.memory && Number.isFinite(data.memory.percent) ? data.memory.percent : null,
    gpu: gpuAvg,
    rxBps: data.network && Number.isFinite(data.network.rxBps) ? data.network.rxBps : null,
    txBps: data.network && Number.isFinite(data.network.txBps) ? data.network.txBps : null,
  })
  if (ring.length > HISTORY_LIMIT) ring.splice(0, ring.length - HISTORY_LIMIT)
}

function getHistory(state, hostId) {
  if (!state.history) return []
  return state.history.get(hostId) || []
}

/**
 * Collect one host at most once at a time, reusing a fresh cached record.
 *
 * @param {object} target
 * @param {object} config
 * @param {object} state
 * @param {boolean} force
 */
async function collectTarget(target, config, state, force) {
  const key = targetKey(target)
  const cached = state.metrics.get(key)
  const age = cached === undefined ? Number.POSITIVE_INFINITY : Date.now() - cached.at
  const ttl = cached !== undefined && cached.error !== null ? config.errorCacheMs : config.cacheMs
  if (!force && cached !== undefined && age < ttl) return remoteView(target, cached)

  const running = state.inflight.get(key)
  if (running !== undefined) return running

  const hasPrevCpu = Boolean(cached && cached.data && cached.data.cpuRaw)
  const task = (async () => {
    try {
      const data = await collectRemote(state.pool, target, {
        timeoutMs: config.commandTimeoutMs,
        sampleCpu: !hasPrevCpu,
      })
      if (data.cpu && data.cpu.usage === null && data.cpuRaw && hasPrevCpu) {
        data.cpu.usage = computeCpuDelta(cached.data.cpuRaw, data.cpuRaw)
      }
      if (data.network && cached && cached.data && cached.data.network && cached.data.sampledAt) {
        const dt = (data.sampledAt - cached.data.sampledAt) / 1000
        if (dt > 0 && data.network.rxBytes >= cached.data.network.rxBytes && data.network.txBytes >= cached.data.network.txBytes) {
          data.network.rxBps = Math.round((data.network.rxBytes - cached.data.network.rxBytes) / dt)
          data.network.txBps = Math.round((data.network.txBytes - cached.data.network.txBytes) / dt)
        }
      }
      const record = {
        at: Date.now(),
        data,
        error: null,
        lastSuccessAt: data.sampledAt || Date.now(),
      }
      state.metrics.set(key, record)
      recordHistory(state, target.id, data)
      if (typeof state.onHostUpdated === 'function') state.onHostUpdated(target.id)
      return remoteView(target, record)
    } catch (error) {
      const message = friendlyError(error)
      const code = (error && error.code) || 'INTERNAL'
      const record = {
        at: Date.now(),
        // Keep the last good sample so a briefly unreachable host still shows
        // the load it had a moment ago, clearly marked as stale.
        data: cached === undefined ? null : cached.data,
        error: { code, message },
        lastSuccessAt: cached === undefined ? null : cached.lastSuccessAt,
      }
      state.metrics.set(key, record)
      if (typeof state.onHostUpdated === 'function') state.onHostUpdated(target.id)
      return remoteView(target, record)
    }
  })()
  state.inflight.set(key, task)
  const clearInflight = () => {
    if (state.inflight.get(key) === task) state.inflight.delete(key)
  }
  task.then(clearInflight, clearInflight)
  return task
}

/** A host that failed authentication is hidden from the dashboard by default. */
function isAuthFailure(entry) {
  return entry.status === 'offline'
    && entry.error !== null
    && entry.error !== undefined
    && (entry.error.code === 'AUTH' || entry.error.code === 'NO_CREDENTIALS')
}

/**
 * Build one snapshot. Remote hosts are collected through a concurrency-limited
 * pool; per-host failures become card-level errors and never reject the whole
 * snapshot.
 */
async function buildSnapshot(config, state, { force = false, onlyHost = '', cachedOnly = false } = {}) {
  const loaded = loadTargets(config)
  const manualTargets = loadManualTargets().map(toSshTarget)
  const hidden = new Set(loadHiddenTargets().map((entry) => entry.key))
  const merged = mergeTargets(loaded.targets, manualTargets)
  const selection = loadSelection()
  let afterHidden = merged
  let targets = merged
  if (onlyHost !== '') {
    // Workspace tab: show exactly the bound server, even if it is hidden,
    // filtered out by the selection whitelist, or failing authentication.
    const wanted = String(onlyHost).toLowerCase()
    targets = merged.filter((target) => (
      String(target.id || '').toLowerCase() === wanted
      || String(target.host || '').toLowerCase() === wanted
      || String(target.name || '').toLowerCase() === wanted
    ))
  } else {
    afterHidden = hidden.size === 0
      ? merged
      : merged.filter((target) => !hidden.has(hiddenTargetKey(target.host, target.port)))
    // Discovered servers are opt-in when the user chose "only selected"; servers
    // added by hand are always visible because they were explicit.
    const selected = new Set(selection.keys)
    targets = selection.mode === 'selected'
      ? afterHidden.filter((target) => target.manualId !== undefined || selected.has(hiddenTargetKey(target.host, target.port)))
      : afterHidden
  }
  const limiter = createLimiter(config.maxConcurrent)
  const startedAt = Date.now()
  const prefs = loadHostPrefs()
  const pausedIds = new Set(Object.entries(prefs).filter(([, item]) => item.monitorPaused).map(([id]) => id))
  const activeTargets = targets.filter((target) => !pausedIds.has(target.id))

  const localTask = (async () => {
    if (!config.showLocal) return null
    try {
      // cachedOnly (SSE push) reuses the last local sample instead of sampling again.
      if (cachedOnly && state.lastLocal) return localView(state.lastLocal, null)
      const localData = await collectLocal()
      state.lastLocal = localData
      recordHistory(state, 'local', localData)
      return localView(localData, null)
    } catch (error) {
      return localView(null, friendlyError(error))
    }
  })()

  const remoteTasks = cachedOnly ? [] : activeTargets.map((target) => limiter(() => collectTarget(target, config, state, force)))

  // Don't let one dead host hold the whole dashboard hostage: wait a short
  // while, then answer with cards for what we have. Collection continues in the
  // background and the next poll picks the results up (per-target in-flight
  // promises prevent a second SSH attempt for the same host).
  const local = onlyHost !== '' && onlyHost.toLowerCase() !== 'local' ? null : await localTask
  const aliases = loadTargetAliases()
  if (local !== null) {
    if (aliases.local) {
      local.defaultName = local.name
      local.name = aliases.local
    }
    const localPref = prefs.local || {}
    local.pinned = Boolean(localPref.pinned)
    local.tags = Array.isArray(localPref.tags) ? localPref.tags : []
    local.paused = Boolean(localPref.monitorPaused)
    if (local.paused) local.status = 'paused'
    local.history = getHistory(state, 'local').slice()
  }
  const raced = cachedOnly ? null : await Promise.race([
    Promise.all(remoteTasks),
    sleep(config.waitMs).then(() => null),
  ])
  const collected = targets.map((target) => {
    if (pausedIds.has(target.id)) return pausedView(target)
    if (raced !== null) return raced.find((entry) => entry.id === target.id) || pendingView(target)
    const key = targetKey(target)
    const cached = state.metrics.get(key)
    return cached === undefined ? pendingView(target) : remoteView(target, cached)
  })
  collected.forEach((entry) => {
    if (aliases[entry.id]) {
      entry.defaultName = entry.name
      entry.name = aliases[entry.id]
    }
    const pref = prefs[entry.id] || {}
    entry.pinned = Boolean(pref.pinned)
    entry.tags = Array.isArray(pref.tags) ? pref.tags : []
    entry.paused = Boolean(pref.monitorPaused)
    entry.history = getHistory(state, entry.id).slice()
  })
  const allRemotes = collected.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-Hans-CN'))
  // Always keep authentication failures visible as offline cards. Hiding them
  // automatically made restored servers disappear again with no way to find
  // them after the add-server dialog stopped managing hidden entries.
  const hiddenAuth = []
  const remoteList = allRemotes
  const online = remoteList.filter((entry) => entry.status === 'online').length + (local && local.status === 'online' ? 1 : 0)
  const collecting = remoteList.filter((entry) => entry.status === 'connecting').length
  const total = remoteList.length + (local === null ? 0 : 1)

  return {
    ok: true,
    generatedAt: Date.now(),
    tookMs: Date.now() - startedAt,
    refreshMs: config.refreshMs,
    cacheMs: config.cacheMs,
    local,
    remotes: remoteList,
    summary: {
      total,
      online,
      offline: total - online - collecting,
      collecting,
      hiddenAuth: hiddenAuth.length,
      hiddenRemoved: onlyHost !== '' ? 0 : merged.length - afterHidden.length,
      selectionMode: selection.mode,
      selectedCount: selection.keys.length,
    },
    sources: {
      sshConfig: loaded.sources.sshConfig,
      manual: manualTargets.length,
      hidden: hidden.size,
      selectionMode: selection.mode,
      visible: targets.length,
      sshConfigFile: loaded.sources.sshConfigFile,
    },
    home: dshHome(),
  }
}

/**
 * Build the runtime pieces without a Cordis context.
 *
 * Exported so the bundled dev server (`scripts/dev-server.mjs`) and tests use
 * exactly the same collectors, cache and SSH pool as the plugin itself.
 *
 * @param {object} [rawConfig]
 */
export function createMonitor(rawConfig) {
  const config = normalizeConfig(rawConfig)
  const state = {
    config,
    pool: new SshPool({
      idleCloseMs: config.idleCloseMs,
      connectTimeoutMs: config.connectTimeoutMs,
      hostKeyPolicy: config.hostKeyPolicy,
      log: (message) => {
        try {
          console.warn(`[dsh-server-monitor] ${message}`)
        } catch {
          /* logging must never break collection */
        }
      },
    }),
    metrics: new Map(),
    inflight: new Map(),
    history: new Map(),
    sseClients: new Set(),
    hostCache: new Map(),
    detailsCache: new Map(),
    detailsInflight: new Map(),
    batchJobs: new Map(),
    cache: { at: 0, data: null, inflight: null },
    /** Guards POST/DELETE; injected into the dashboard page only. */
    token: crypto.randomBytes(24).toString('hex'),
  }

  let notifyTimer = null
  const emitSseSnapshot = () => {
    if (state.sseClients.size === 0) return
    if (notifyTimer !== null) return
    notifyTimer = setTimeout(async () => {
      notifyTimer = null
      if (state.sseClients.size === 0) return
      const byHost = new Map()
      for (const client of state.sseClients) {
        const key = client.onlyHost || ''
        if (!byHost.has(key)) byHost.set(key, [])
        byHost.get(key).push(client)
      }
      for (const [onlyHost, clients] of byHost) {
        try {
          const snap = await buildSnapshot(config, state, { onlyHost, cachedOnly: true })
          const payload = `event: snapshot\ndata: ${JSON.stringify({ ...snap, stale: false, ageMs: 0 })}\n\n`
          for (const client of clients) {
            try { client.res.write(payload) } catch { /* closed */ }
          }
        } catch {
          /* best effort SSE push */
        }
      }
    }, 120)
    if (typeof notifyTimer.unref === 'function') notifyTimer.unref()
  }
  state.onHostUpdated = () => {
    if (state.sseClients.size > 0) emitSseSnapshot()
  }

  /** Build once at a time; refresh in the background while stale data is shown. */
  const startBuild = (force) => {
    if (state.cache.inflight !== null) return state.cache.inflight
    let task
    task = buildSnapshot(config, state, { force })
      .then((value) => {
        state.cache.data = value
        state.cache.at = Date.now()
        return value
      })
      .finally(() => {
        if (state.cache.inflight === task) state.cache.inflight = null
      })
    state.cache.inflight = task
    return task
  }

  /**
   * Stale-while-revalidate. A dashboard poll gets the previous snapshot
   * immediately and a background build refreshes it, so a slow `npu-smi` /
   * `hy-smi` host never blocks the page for seconds.
   */
  const snapshot = async ({ force = false, onlyHost = '' } = {}) => {
    if (onlyHost !== '') {
      const key = String(onlyHost).toLowerCase()
      const cached = state.hostCache.get(key)
      if (cached !== undefined && !force && Date.now() - cached.at < config.cacheMs) {
        return { ...cached.data, stale: false, ageMs: 0 }
      }
      const value = await buildSnapshot(config, state, { force, onlyHost })
      state.hostCache.set(key, { at: Date.now(), data: value })
      return { ...value, stale: false, ageMs: 0 }
    }
    const now = Date.now()
    if (state.cache.data !== null && !force) {
      const age = now - state.cache.at
      if (age >= config.cacheMs) void startBuild(false).catch(() => {})
      return { ...state.cache.data, stale: age >= config.cacheMs, ageMs: age }
    }
    const fresh = await (state.cache.inflight !== null ? state.cache.inflight : startBuild(force))
    return { ...fresh, stale: false, ageMs: 0 }
  }

  /** On-demand process & accelerator process details for one host (`local` or target.id). */
  const hostDetails = async (hostId, { force = false } = {}) => {
    const id = String(hostId || '').trim()
    if (id === '') throw Object.assign(new Error('缺少主机 ID'), { statusCode: 400 })
    if (loadHostPrefs()[id] && loadHostPrefs()[id].monitorPaused) {
      return { ok: true, hostId: id, paused: true, processes: [], accelerators: [], acceleratorProcesses: [], docker: null }
    }
    const now = Date.now()
    const cached = state.detailsCache.get(id)
    if (!force && cached !== undefined && now - cached.at < 1500) {
      return cached.data
    }
    const running = state.detailsInflight.get(id)
    if (running !== undefined) return running

    const task = (async () => {
      let data
      if (id === 'local') {
        if (!config.showLocal) throw Object.assign(new Error('本机监控已禁用'), { statusCode: 404 })
        data = await collectLocalDetails()
      } else {
        const loaded = loadTargets(config)
        const manualTargets = loadManualTargets().map(toSshTarget)
        const merged = mergeTargets(loaded.targets, manualTargets)
        const target = merged.find((item) => item.id === id)
        if (!target) throw Object.assign(new Error('找不到对应服务器'), { statusCode: 404 })
        data = await collectRemoteDetails(state.pool, target, { timeoutMs: config.commandTimeoutMs })
      }
      const payload = { ok: true, hostId: id, ...data }
      state.detailsCache.set(id, { at: Date.now(), data: payload })
      return payload
    })()

    state.detailsInflight.set(id, task)
    const clearDetails = () => {
      if (state.detailsInflight.get(id) === task) state.detailsInflight.delete(id)
    }
    task.then(clearDetails, clearDetails)
    return task
  }

  const killHostProcess = async (hostId, pidInput, signalInput = 'TERM') => {
    const id = String(hostId || '').trim()
    const pid = Number(pidInput)
    const signal = String(signalInput || 'TERM').toUpperCase()
    if (id === '') throw Object.assign(new Error('缺少主机 ID'), { statusCode: 400 })
    if (!Number.isInteger(pid) || pid <= 0) throw Object.assign(new Error('PID 无效'), { statusCode: 400 })
    if (!['TERM', 'KILL', 'INT'].includes(signal)) {
      throw Object.assign(new Error('不支持的信号'), { statusCode: 400 })
    }
    const details = await hostDetails(id)
    const known = [...(details.processes || []), ...(details.acceleratorProcesses || [])]
    if (!known.some((entry) => Number(entry.pid) === pid)) {
      throw Object.assign(new Error('该 PID 不在当前进程列表中，请先刷新详情'), { statusCode: 400 })
    }
    if (id === 'local') {
      try {
        process.kill(pid, `SIG${signal}`)
        await new Promise((resolve) => setTimeout(resolve, 600))
        try {
          process.kill(pid, 0)
        } catch (probe) {
          if (probe && probe.code === 'ESRCH') {
            state.detailsCache.delete(id)
            return { ok: true, pid, signal }
          }
        }
        throw Object.assign(new Error('进程仍在运行：SIGTERM 未生效，可能权限不足或进程处于不可中断状态'), { statusCode: 400 })
      } catch (error) {
        if (error && error.statusCode) throw error
        throw Object.assign(new Error(killErrorMessage(error && error.message)), { statusCode: 400 })
      }
    }
    const loaded = loadTargets(config)
    const manualTargets = loadManualTargets().map(toSshTarget)
    const target = mergeTargets(loaded.targets, manualTargets).find((item) => item.id === id)
    if (!target) throw Object.assign(new Error('找不到对应服务器'), { statusCode: 404 })
    try {
      const result = await state.pool.exec(
        target,
        `kill -${signal} ${pid} 2>&1; rc=$?; sleep 1; if kill -0 ${pid} 2>/dev/null; then echo "__ALIVE"; exit 42; fi; exit $rc`,
        { timeoutMs: 6000 },
      )
      const exitMatch = String(result.stdout || '').match(/__EXIT:(\d+)/)
      const code = exitMatch === null ? result.code : Number(exitMatch[1])
      if (code === 0) {
        state.detailsCache.delete(id)
        return { ok: true, pid, signal }
      }
      if (String(result.stdout || '').includes('__ALIVE')) {
        throw Object.assign(new Error('进程仍在运行：SIGTERM 未生效，可能权限不足、被容器自动重启或进程处于不可中断状态'), { statusCode: 400 })
      }
      const raw = String(result.stderr || result.stdout || '')
        .replace(/__EXIT:\d+/g, '')
        .replace(/__ALIVE/g, '')
        .trim()
      throw Object.assign(new Error(killErrorMessage(raw)), { statusCode: 400 })
    } catch (error) {
      if (error && error.statusCode) throw error
      throw Object.assign(new Error(killErrorMessage(error && error.message)), { statusCode: 500 })
    }
  }

  const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`
  const runDockerCommand = async (hostId, args, timeoutMs = 30000) => {
    if (hostId === 'local') return runLocalDocker(args)
    const loaded = loadTargets(config)
    const manualTargets = loadManualTargets().map(toSshTarget)
    const target = mergeTargets(loaded.targets, manualTargets).find((item) => item.id === hostId)
    if (!target) throw Object.assign(new Error('找不到对应服务器'), { statusCode: 404 })
    const result = await state.pool.exec(
      target,
      `docker ${args.map(shellQuote).join(' ')} 2>&1; echo "__EXIT:$?"`,
      { timeoutMs },
    )
    const match = String(result.stdout || '').match(/__EXIT:(\d+)/)
    return {
      code: match === null ? result.code : Number(match[1]),
      stdout: String(result.stdout || '').replace(/__EXIT:\d+/g, '').trim(),
      stderr: String(result.stderr || ''),
    }
  }
  const findImageBlockers = async (hostId, imageId) => {
    try {
      const result = await runDockerCommand(hostId, [
        'ps', '-a', '--filter', `ancestor=${imageId}`,
        '--format', '{{.ID}}\t{{.Names}}\t{{.Status}}',
      ])
      if (result.code !== 0) return []
      return result.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
        const [id, name, status] = line.split('\t')
        return { id: String(id || ''), name: String(name || ''), status: String(status || '') }
      })
    } catch {
      return []
    }
  }

  const dockerHostAction = async (hostId, actionInput, kindInput, targetRef) => {
    const id = String(hostId || '').trim()
    const action = String(actionInput || '').trim().toLowerCase()
    const kind = String(kindInput || '').trim().toLowerCase()
    if (id === '') throw Object.assign(new Error('缺少主机 ID'), { statusCode: 400 })
    if (kind === 'image' && action !== 'rmi') throw Object.assign(new Error('镜像只支持删除'), { statusCode: 400 })
    if (kind === 'container' && !['start', 'stop', 'restart', 'rm'].includes(action)) {
      throw Object.assign(new Error('容器只支持启动、停止、重启、删除'), { statusCode: 400 })
    }
    if (kind !== 'image' && kind !== 'container') throw Object.assign(new Error('类型无效'), { statusCode: 400 })
    const cachedDetails = state.detailsCache.get(id)
    const details = cachedDetails ? cachedDetails.data : await hostDetails(id)
    const docker = details.docker || {}
    let resolved = ''
    if (kind === 'image') {
      const image = (docker.images || []).find((entry) => (
        entry.id === targetRef || entry.shortId === targetRef || `${entry.repository}:${entry.tag}` === targetRef
      ))
      if (image === undefined) throw Object.assign(new Error('镜像不在当前列表中，请先刷新详情'), { statusCode: 400 })
      resolved = image.id
    } else {
      const container = [...(docker.running || []), ...(docker.stopped || [])].find((entry) => (
        entry.id === targetRef || entry.shortId === targetRef || entry.name === targetRef
      ))
      if (container === undefined) throw Object.assign(new Error('容器不在当前列表中，请先刷新详情'), { statusCode: 400 })
      resolved = container.id
    }
    if (!isSafeDockerRef(resolved)) throw Object.assign(new Error('Docker ID 无效'), { statusCode: 400 })
    const args = kind === 'image' ? ['rmi', resolved] : [action, resolved]
    const success = () => {
      state.detailsCache.delete(id)
      return { ok: true, action, kind }
    }
    if (id === 'local') {
      const result = await runLocalDocker(args)
      if (result.code !== 0) {
        const blockers = kind === 'image' ? await findImageBlockers(id, resolved) : []
        const suffix = blockers.length ? `；仍被容器使用：${blockers.map((item) => item.name).join('、')}` : ''
        throw Object.assign(new Error(dockerErrorMessage(result.stderr || result.stdout) + suffix), {
          statusCode: 400,
          blockingContainers: blockers,
        })
      }
      return success()
    }
    const loaded = loadTargets(config)
    const manualTargets = loadManualTargets().map(toSshTarget)
    const target = mergeTargets(loaded.targets, manualTargets).find((item) => item.id === id)
    if (!target) throw Object.assign(new Error('找不到对应服务器'), { statusCode: 404 })
    const result = await state.pool.exec(
      target,
      `docker ${args.join(' ')} 2>&1; echo "__EXIT:$?"`,
      { timeoutMs: 45000 },
    )
    const exitMatch = String(result.stdout || '').match(/__EXIT:(\d+)/)
    const code = exitMatch === null ? result.code : Number(exitMatch[1])
    if (code !== 0) {
      const raw = String(result.stderr || result.stdout || '').replace(/__EXIT:\d+/g, '').trim()
      const blockers = kind === 'image' ? await findImageBlockers(id, resolved) : []
      const suffix = blockers.length ? `；仍被容器使用：${blockers.map((item) => item.name).join('、')}` : ''
      throw Object.assign(new Error(dockerErrorMessage(raw) + suffix), {
        statusCode: 400,
        blockingContainers: blockers,
      })
    }
    return success()
  }

  const runDockerBatch = async (hostId, kind, action, targets, onProgress) => {
    const id = String(hostId || '').trim()
    const list = Array.isArray(targets) ? targets.slice(0, 100) : []
    if (id === '') throw Object.assign(new Error('缺少主机 ID'), { statusCode: 400 })
    if (list.length === 0) throw Object.assign(new Error('没有选中目标'), { statusCode: 400 })
    if (kind === 'image' && action !== 'rmi') throw Object.assign(new Error('镜像只支持删除'), { statusCode: 400 })
    if (kind === 'container' && !['start', 'stop', 'restart', 'rm'].includes(action)) {
      throw Object.assign(new Error('容器只支持启动、停止、重启、删除'), { statusCode: 400 })
    }
    if (kind !== 'image' && kind !== 'container') throw Object.assign(new Error('类型无效'), { statusCode: 400 })

    const cachedDetails = state.detailsCache.get(id)
    const details = cachedDetails ? cachedDetails.data : await hostDetails(id)
    const docker = details.docker || {}
    const pool = kind === 'image' ? (docker.images || []) : [...(docker.running || []), ...(docker.stopped || [])]
    const results = []
    let anySuccess = false
    const report = () => {
      if (typeof onProgress === 'function') onProgress(results.slice(), list.length)
    }
    for (const target of list) {
      const found = pool.find((entry) => (
        entry.id === target || entry.shortId === target || entry.name === target
        || (kind === 'image' && `${entry.repository}:${entry.tag}` === target)
      ))
      if (found === undefined) {
        results.push({ target, ok: false, error: '目标不在当前列表中，请先刷新详情' })
        report()
        continue
      }
      if (!isSafeDockerRef(found.id)) {
        results.push({ target, ok: false, error: 'Docker ID 无效' })
        report()
        continue
      }
      if (typeof onProgress === 'function') onProgress(results.slice(), list.length, target)
      const args = kind === 'image' ? ['rmi', found.id] : [action, found.id]
      const result = await runDockerCommand(id, args, kind === 'image' ? 300000 : 60000)
      if (result.code === 0) {
        anySuccess = true
        results.push({ target, ok: true })
        report()
        continue
      }
      const raw = String(result.stderr || result.stdout || '').trim()
      const blockers = kind === 'image' ? await findImageBlockers(id, found.id) : []
      const suffix = blockers.length ? `；仍被容器使用：${blockers.map((item) => item.name).join('、')}` : ''
      results.push({
        target,
        ok: false,
        error: dockerErrorMessage(raw) + suffix,
        blockingContainers: blockers,
      })
      report()
    }
    if (anySuccess) state.detailsCache.delete(id)
    return { ok: results.every((item) => item.ok), results }
  }

  const dockerBatchAction = async (hostId, kind, action, targets) => runDockerBatch(hostId, kind, action, targets)

  const startDockerBatchJob = async (hostId, kind, action, targets) => {
    const list = Array.isArray(targets) ? targets.slice(0, 100) : []
    if (list.length === 0) throw Object.assign(new Error('没有选中目标'), { statusCode: 400 })
    const now = Date.now()
    for (const [key, value] of state.batchJobs) {
      if (now - value.createdAt > 10 * 60 * 1000) state.batchJobs.delete(key)
    }
    const jobId = crypto.randomBytes(8).toString('hex')
    const job = {
      id: jobId,
      total: list.length,
      completed: 0,
      successes: 0,
      failures: 0,
      status: 'running',
      error: '',
      results: [],
      createdAt: now,
    }
    state.batchJobs.set(jobId, job)
    void runDockerBatch(hostId, kind, action, list, (partial, total, current) => {
      job.current = String(current || '')
      job.completed = partial.length
      job.total = total
      job.successes = partial.filter((item) => item.ok).length
      job.failures = job.completed - job.successes
      job.results = partial
    }).then((result) => {
      job.status = 'done'
      job.completed = result.results.length
      job.total = result.results.length
      job.successes = result.results.filter((item) => item.ok).length
      job.failures = job.completed - job.successes
      job.results = result.results
    }).catch((error) => {
      job.status = 'error'
      job.error = String(error && error.message ? error.message : error)
    })
    return { jobId, total: job.total }
  }

  const getDockerBatchJob = (jobId) => {
    const job = state.batchJobs.get(String(jobId || ''))
    if (job === undefined) throw Object.assign(new Error('找不到批量任务'), { statusCode: 404 })
    return {
      ok: true,
      jobId: job.id,
      status: job.status,
      total: job.total,
      completed: job.completed,
      successes: job.successes,
      failures: job.failures,
      current: job.current || '',
      error: job.error,
      results: job.results,
    }
  }

  const splitDockerArgs = (text) => {
    const out = []
    let current = ''
    let quote = ''
    for (const ch of String(text || '')) {
      if (quote !== '') {
        if (ch === quote) quote = ''
        else current += ch
        continue
      }
      if (ch === '"' || ch === "'") { quote = ch; continue }
      if (/\s/.test(ch)) {
        if (current !== '') { out.push(current); current = '' }
        continue
      }
      current += ch
    }
    if (current !== '') out.push(current)
    return out
  }

  const ensureWorkspacePath = (hostId, inputPath) => {
    const raw = String(inputPath || '').trim()
    if (raw === '') throw Object.assign(new Error('工作区路径为空'), { statusCode: 400 })
    if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(raw)) return { path: raw, mapped: false }
    if (!raw.startsWith('/')) return { path: raw, mapped: false }
    const id = String(hostId || '').trim()
    const loaded = loadTargets(config)
    const manualTargets = loadManualTargets().map(toSshTarget)
    const target = mergeTargets(loaded.targets, manualTargets).find((item) => item.id === id)
    if (!target) throw Object.assign(new Error('找不到对应服务器'), { statusCode: 404 })
    const host = target.host || target.id
    const port = Number(target.port) || 22
    const username = target.username || ''
    const safeHost = String(host).replace(/[^A-Za-z0-9_.-]/g, '-')
    const safeUser = String(username).replace(/[^A-Za-z0-9_.-]/g, '-')
    const hostDir = safeHost + '-' + (safeUser || 'user') + '-' + port
    const root = path.join(os.homedir(), '.dsh', 'remote-workspaces')
    const base = path.posix.basename(raw.replace(/\/+$/, '')) || 'workspace'
    let local = path.join(root, hostDir, base)
    let meta = null
    try {
      meta = JSON.parse(fs.readFileSync(path.join(local, '.dsh-remote-meta.json'), 'utf8'))
    } catch { /* no mirror yet */ }
    if (meta && meta.host && meta.remotePath && meta.remotePath !== raw) {
      const suffix = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 8)
      local = path.join(root, hostDir, base + '-' + suffix)
    }
    fs.mkdirSync(local, { recursive: true })
    const record = {
      host,
      port,
      username,
      remotePath: raw,
      ...(target.alias ? { alias: target.alias } : {}),
    }
    fs.writeFileSync(path.join(local, '.dsh-remote-meta.json'), JSON.stringify(record, null, 2) + '\n')
    return { path: local, mapped: true, remotePath: raw, host, port, username }
  }

  const browseHostDirectory = async (hostId, inputPath) => {
    const id = String(hostId || '').trim()
    const raw = String(inputPath || '~').trim() || '~'
    if (id === 'local') {
      const expanded = raw === '~' ? os.homedir() : raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw
      const resolved = path.resolve(expanded)
      const stat = await fs.promises.stat(resolved)
      if (!stat.isDirectory()) throw Object.assign(new Error('不是目录'), { statusCode: 400 })
      const entries = await fs.promises.readdir(resolved, { withFileTypes: true })
      const dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort((a, b) => a.localeCompare(b))
      return { path: resolved, parent: path.dirname(resolved), dirs, home: os.homedir() }
    }
    const loaded = loadTargets(config)
    const manualTargets = loadManualTargets().map(toSshTarget)
    const target = mergeTargets(loaded.targets, manualTargets).find((item) => item.id === id)
    if (!target) throw Object.assign(new Error('找不到对应服务器'), { statusCode: 404 })
    const cdTarget = raw === '~'
      ? '"$HOME"'
      : raw.startsWith('~/')
        ? '"$HOME"/' + shellQuote(raw.slice(2))
        : shellQuote(raw)
    const command = `cd ${cdTarget} && printf '__PWD__%s\\n' "$PWD" && ls -1Ap`
    const result = await state.pool.exec(target, command, { timeoutMs: 15000 })
    if (result.code !== 0) throw Object.assign(new Error(String(result.stderr || result.stdout || '读取目录失败').trim()), { statusCode: 400 })
    const lines = String(result.stdout || '').split(/\r?\n/)
    const pwdLine = lines.find((line) => line.startsWith('__PWD__'))
    const resolved = pwdLine ? pwdLine.slice('__PWD__'.length) : raw
    const dirs = lines
      .filter((line) => line.endsWith('/') && line !== '__PWD__')
      .map((line) => line.slice(0, -1))
      .filter((line) => line !== '' && line !== '.' && line !== '..')
    return { path: resolved, parent: resolved === '/' ? '/' : resolved.replace(/\/[^/]+$/, '') || '/', dirs, home: '~' }
  }

  const runDockerShell = async (hostId, command) => {
    if (hostId === 'local') {
      try {
        const { stdout } = await execFileAsync('bash', ['-lc', command], { timeout: 120000, windowsHide: true, maxBuffer: 1024 * 1024 })
        return { code: 0, output: String(stdout || '') }
      } catch (error) {
        return { code: Number(error && error.code) || 1, output: String((error && error.stderr) || (error && error.message) || '') }
      }
    }
    const loaded = loadTargets(config)
    const manualTargets = loadManualTargets().map(toSshTarget)
    const target = mergeTargets(loaded.targets, manualTargets).find((item) => item.id === hostId)
    if (!target) throw Object.assign(new Error('找不到对应服务器'), { statusCode: 404 })
    const result = await state.pool.exec(target, command, { timeoutMs: 120000 })
    return { code: result.code, output: String(result.stdout || result.stderr || '') }
  }

  const runDockerContainer = async (hostId, imageRef, body) => {
    const id = String(hostId || '').trim()
    const docker = (state.detailsCache.get(id)?.data || await hostDetails(id)).docker || {}
    const image = (docker.images || []).find((entry) => (
      entry.id === imageRef || entry.shortId === imageRef || `${entry.repository}:${entry.tag}` === imageRef
    ))
    if (image === undefined) throw Object.assign(new Error('镜像不在当前列表中，请先刷新详情'), { statusCode: 400 })
    if (body.mode === 'custom') {
      const command = String(body.command || '').trim()
      if (!/^docker\s+run\b/i.test(command)) throw Object.assign(new Error('自定义命令必须以 docker run 开头'), { statusCode: 400 })
      const result = await runDockerShell(id, command)
      if (result.code !== 0) throw Object.assign(new Error(dockerErrorMessage(result.output)), { statusCode: 400 })
      return { ok: true, mode: 'custom', output: result.output }
    }
    const args = ['run', '-d']
    const name = String(body.name || '').trim()
    if (name !== '') {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) throw Object.assign(new Error('容器名称格式不正确'), { statusCode: 400 })
      args.push('--name', name)
    }
    const restart = String(body.restart || 'no')
    if (restart !== 'no' && restart !== '') args.push('--restart', restart)
    const network = String(body.network || '').trim()
    if (network !== '') args.push('--network', network)
    const workdir = String(body.workdir || '').trim()
    if (workdir !== '') args.push('-w', workdir)
    for (const port of String(body.ports || '').split(/[\n,]+/).map((item) => item.trim()).filter(Boolean)) args.push('-p', port)
    for (const volume of String(body.volumes || '').split(/\n+/).map((item) => item.trim()).filter(Boolean)) args.push('-v', volume)
    for (const env of String(body.env || '').split(/\n+/).map((item) => item.trim()).filter(Boolean)) args.push('-e', env)
    args.push(image.id)
    args.push(...splitDockerArgs(body.command))
    const result = await runDockerCommand(id, args, 120000)
    if (result.code !== 0) throw Object.assign(new Error(dockerErrorMessage(result.stderr || result.stdout)), { statusCode: 400 })
    return { ok: true, mode: 'template', output: result.stdout }
  }

  const inspectDockerContainer = async (hostId, targetRef) => {
    const id = String(hostId || '').trim()
    if (id === '') throw Object.assign(new Error('缺少主机 ID'), { statusCode: 400 })
    const cachedDetails = state.detailsCache.get(id)
    const details = cachedDetails ? cachedDetails.data : await hostDetails(id)
    const docker = details.docker || {}
    const container = [...(docker.running || []), ...(docker.stopped || [])].find((entry) => (
      entry.id === targetRef || entry.shortId === targetRef || entry.name === targetRef
    ))
    if (container === undefined) {
      throw Object.assign(new Error('容器不在当前列表中，请先刷新详情'), { statusCode: 400 })
    }
    if (!isSafeDockerRef(container.id)) throw Object.assign(new Error('Docker ID 无效'), { statusCode: 400 })
    let text = ''
    if (id === 'local') {
      const result = await runLocalDocker(['inspect', container.id])
      if (result.code !== 0) throw Object.assign(new Error(dockerErrorMessage(result.stderr || result.stdout)), { statusCode: 400 })
      text = result.stdout
    } else {
      const loaded = loadTargets(config)
      const manualTargets = loadManualTargets().map(toSshTarget)
      const target = mergeTargets(loaded.targets, manualTargets).find((item) => item.id === id)
      if (!target) throw Object.assign(new Error('找不到对应服务器'), { statusCode: 404 })
      const result = await state.pool.exec(target, `docker inspect ${container.id} 2>&1`, { timeoutMs: 15000 })
      if (result.code !== 0) throw Object.assign(new Error(dockerErrorMessage(result.stderr || result.stdout)), { statusCode: 400 })
      text = result.stdout
    }
    try {
      return { ok: true, container: summarizeDockerInspect(text) }
    } catch (error) {
      throw Object.assign(new Error(`容器详情解析失败：${error.message}`), { statusCode: 500 })
    }
  }

  return {
    config,
    state,
    snapshot,
    hostDetails,
    killHostProcess,
    dockerHostAction,
    dockerBatchAction,
    runDockerContainer,
    browseHostDirectory,
    ensureWorkspacePath,
    startDockerBatchJob,
    getDockerBatchJob,
    inspectDockerContainer,
    close: () => {
      if (notifyTimer !== null) {
        clearTimeout(notifyTimer)
        notifyTimer = null
      }
      for (const client of [...state.sseClients]) {
        try { client.close() } catch { /* ignore */ }
      }
      state.sseClients.clear()
      state.pool.closeAll()
    },
  }
}

function killErrorMessage(raw) {
  const text = String(raw == null ? '' : raw).trim()
  if (/operation not permitted|not permitted|permission denied/i.test(text)) {
    return '权限不足：该进程属于其他用户，或需要 root 权限'
  }
  if (/no such process/i.test(text)) return '进程已经退出，或 PID 不存在'
  if (/invalid signal/i.test(text)) return '信号无效'
  if (text === '') return '终止失败：远程命令没有返回原因'
  return `终止失败：${text.split(/\r?\n/)[0]}`
}

function dockerErrorMessage(raw) {
  const text = String(raw == null ? '' : raw).trim()
  if (/permission denied|access denied|got permission denied/i.test(text)) {
    return '权限不足：当前用户没有 Docker 权限，请加入 docker 组或使用 root'
  }
  if (/no such container/i.test(text)) return '容器不存在或已被删除'
  if (/no such image/i.test(text)) return '镜像不存在或已被删除'
  if (/container is running|stop the container before removing|you cannot remove a running container/i.test(text)) {
    return '容器正在运行，请先停止再删除'
  }
  if (/conflict|image is being used|container is using/i.test(text)) return '镜像正在被容器使用，请先停止并删除相关容器'
  if (/is not running/i.test(text)) return '容器当前没有运行'
  if (text === '') return 'Docker 操作失败：没有返回原因'
  return `Docker 操作失败：${text.split(/\r?\n/)[0]}`
}

function readJsonBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (size === 0) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { statusCode: 400 }))
      }
    })
    req.on('error', reject)
  })
}

function tokenMatches(req, token) {
  const given = String(req.headers['x-monitor-token'] || '')
  if (given.length !== token.length) return false
  try {
    return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token))
  } catch {
    return false
  }
}

/**
 * Cordis plugin entry.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} [rawConfig]
 */
export function apply(ctx, rawConfig) {
  const monitor = createMonitor(rawConfig)
  const { config, state, snapshot: getSnapshot, hostDetails: getHostDetails, killHostProcess, dockerHostAction, dockerBatchAction, runDockerContainer, browseHostDirectory, ensureWorkspacePath, startDockerBatchJob, getDockerBatchJob, inspectDockerContainer } = monitor

  ctx.effect(() => () => {
    monitor.close()
  }, 'dsh-server-monitor: close SSH pool')

  const resolveSshConfigFile = () => {
    let file = String(config.sshConfigFile || '').trim()
    if (file === '') file = path.join(os.homedir(), '.ssh', 'config')
    if (file.startsWith('~/')) file = path.join(os.homedir(), file.slice(2))
    return path.resolve(file)
  }

  const expandIncludePattern = (pattern, baseDir) => {
    let value = String(pattern || '').trim()
    if (value === '') return []
    if (value.startsWith('~/')) value = path.join(os.homedir(), value.slice(2))
    else if (!path.isAbsolute(value)) value = path.join(baseDir, value)
    const dir = path.dirname(value)
    const base = path.basename(value)
    if (!base.includes('*')) return [value]
    const escaped = base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
    const re = new RegExp('^' + escaped + '$', 'i')
    try {
      return fs.readdirSync(dir).filter((name) => re.test(name)).map((name) => path.join(dir, name))
    } catch {
      return []
    }
  }

  const collectSshConfigFiles = () => {
    const main = resolveSshConfigFile()
    const seen = new Set()
    const files = []
    const visit = (file) => {
      const resolved = path.resolve(file)
      if (seen.has(resolved) || !fs.existsSync(resolved)) return
      seen.add(resolved)
      files.push(resolved)
      let text = ''
      try {
        text = fs.readFileSync(resolved, 'utf8')
      } catch {
        return
      }
      for (const line of text.split(/\r?\n/)) {
        const match = line.match(/^\s*Include\s+(.+)$/i)
        if (match === null) continue
        for (const pattern of match[1].trim().split(/\s+/)) {
          for (const child of expandIncludePattern(pattern, path.dirname(resolved))) visit(child)
        }
      }
    }
    visit(main)
    if (files.length === 0) files.push(main)
    return files
  }

  const removeHostBlock = (file, alias) => {
    const raw = fs.readFileSync(file, 'utf8')
    const lines = raw.split(/\r?\n/)
    const out = []
    let skip = false
    let removed = false
    for (const line of lines) {
      const hostMatch = line.match(/^\s*Host\s+(.+)$/i)
      if (hostMatch !== null) {
        skip = false
        const aliases = hostMatch[1].trim().split(/\s+/)
        if (aliases.some((item) => item.toLowerCase() === String(alias).toLowerCase())) {
          skip = true
          removed = true
          continue
        }
      }
      if (/^\s*Match\s+/i.test(line)) skip = false
      if (!skip) out.push(line)
    }
    if (!removed) return false
    const backup = file + '.bak-' + Date.now()
    fs.copyFileSync(file, backup)
    fs.writeFileSync(file, out.join('\n'))
    return true
  }

  const purgeHiddenServer = (keyInput) => {
    const key = String(keyInput || '').trim()
    const hidden = loadHiddenTargets().find((entry) => entry.key === key)
    if (hidden === undefined) throw Object.assign(new Error('找不到该隐藏记录'), { statusCode: 404 })
    const target = loadTargets(config).targets.find((entry) => (
      String(entry.host || '').toLowerCase() === hidden.host.toLowerCase()
      && (Number(entry.port) || 22) === hidden.port
    ))
    if (target === undefined || !target.alias) {
      throw Object.assign(new Error('SSH 配置中找不到对应 Host，未修改文件'), { statusCode: 404 })
    }
    const files = collectSshConfigFiles()
    for (const file of files) {
      if (!fs.existsSync(file)) continue
      if (removeHostBlock(file, target.alias)) {
        unhideTarget(key)
        return { file, alias: target.alias }
      }
    }
    throw Object.assign(new Error('SSH 配置中找不到 Host ' + target.alias + '，未修改文件'), { statusCode: 404 })
  }

  const updateSshHostBlock = (alias, next) => {
    for (const file of collectSshConfigFiles()) {
      if (!fs.existsSync(file)) continue
      const raw = fs.readFileSync(file, 'utf8')
      const lines = raw.split(/\r?\n/)
      let start = -1
      let stop = lines.length
      for (let index = 0; index < lines.length; index += 1) {
        const hostMatch = lines[index].match(/^\s*Host\s+(.+)$/i)
        if (hostMatch !== null) {
          if (start < 0) {
            if (hostMatch[1].trim().split(/\s+/).some((item) => item.toLowerCase() === String(alias).toLowerCase())) start = index
          } else {
            stop = index
            break
          }
        }
        if (start >= 0 && /^\s*Match\s+/i.test(lines[index])) {
          stop = index
          break
        }
      }
      if (start < 0) continue
      const body = lines.slice(start, stop)
      const seen = { hostname: false, port: false, user: false }
      for (let index = 1; index < body.length; index += 1) {
        const match = body[index].match(/^\s*(HostName|Port|User)\s+/i)
        if (match === null) continue
        const key = match[1].toLowerCase()
        seen[key] = true
        const value = key === 'hostname' ? next.host : key === 'port' ? String(next.port) : next.username
        const indent = body[index].match(/^\s*/)[0]
        body[index] = indent + match[1] + ' ' + value
      }
      if (!seen.hostname) body.push('  HostName ' + next.host)
      if (!seen.port) body.push('  Port ' + String(next.port))
      if (!seen.user) body.push('  User ' + next.username)
      const out = lines.slice(0, start).concat(body, lines.slice(stop))
      const backup = file + '.bak-' + Date.now()
      fs.copyFileSync(file, backup)
      fs.writeFileSync(file, out.join('\n'))
      return { file, alias, backup, changed: true }
    }
    throw Object.assign(new Error('SSH 配置中找不到 Host ' + alias), { statusCode: 404 })
  }

  const resolveHostTarget = (hostId) => {
    const id = String(hostId || '').trim()
    if (id === 'local') return { id: 'local', kind: 'local', name: '本机', host: '' }
    const loaded = loadTargets(config)
    const manualTargets = loadManualTargets().map(toSshTarget)
    const target = mergeTargets(loaded.targets, manualTargets).find((item) => item.id === id)
    if (!target) throw Object.assign(new Error('找不到对应服务器'), { statusCode: 404 })
    return target
  }

  const quoteShellArg = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'"

  const listHostFiles = async (hostId, inputPath) => {
    const target = resolveHostTarget(hostId)
    const raw = String(inputPath || '').trim() || (target.kind === 'local' ? os.homedir() : '~')
    if (target.kind === 'local') {
      const dir = raw === '~' ? os.homedir() : raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw
      const resolved = path.resolve(dir)
      const names = await fs.promises.readdir(resolved, { withFileTypes: true })
      const entries = await Promise.all(names.map(async (dirent) => {
        const full = path.join(resolved, dirent.name)
        let stat = null
        try { stat = await fs.promises.stat(full) } catch { /* skip */ }
        return {
          name: dirent.name,
          type: dirent.isDirectory() ? 'dir' : dirent.isSymbolicLink() ? 'link' : 'file',
          size: stat ? stat.size : 0,
          mtime: stat ? Math.floor(stat.mtimeMs / 1000) : 0,
        }
      }))
      entries.sort((a, b) => (a.type === 'dir' ? -1 : 1) - (b.type === 'dir' ? -1 : 1) || a.name.localeCompare(b.name))
      return { path: resolved, entries }
    }
    const cdTarget = raw === '~'
      ? '"$HOME"'
      : raw.startsWith('~/')
        ? '"$HOME"/' + quoteShellArg(raw.slice(2))
        : quoteShellArg(raw)
    const command = 'cd -- ' + cdTarget + " && printf '__PWD__%s\\n' \"$PWD\" && " + REMOTE_LIST_DIR
    const result = await state.pool.exec(target, command, { timeoutMs: 15000 })
    if (result.code !== 0) throw Object.assign(new Error(String(result.stderr || '读取目录失败').trim()), { statusCode: 400 })
    const lines = String(result.stdout || '').split(/\r?\n/)
    const pwdLine = lines.find((line) => line.startsWith('__PWD__'))
    const resolved = pwdLine ? pwdLine.slice('__PWD__'.length) : raw
    const entries = []
    for (const line of lines) {
      if (!line || line.startsWith('__PWD__')) continue
      const fields = line.split('\t')
      if (fields.length < 4) continue
      entries.push({
        name: fields.slice(3).join('\t'),
        type: fields[0] === 'd' ? 'dir' : fields[0] === 'l' ? 'link' : 'file',
        size: Number(fields[1]) || 0,
        mtime: Math.floor(Number(fields[2]) || 0),
      })
    }
    entries.sort((a, b) => (a.type === 'dir' ? -1 : 1) - (b.type === 'dir' ? -1 : 1) || a.name.localeCompare(b.name))
    return { path: resolved, entries }
  }

  const terminalLauncher = (hostId) => {
    const target = resolveHostTarget(hostId)
    if (target.kind === 'local') return { path: '', local: true }
    const dir = path.join(dshHome(), 'server-monitor', 'launchers')
    fs.mkdirSync(dir, { recursive: true })
    const safe = String(target.host || 'host').replace(/[^A-Za-z0-9_.-]/g, '-')
    const file = path.join(dir, safe + '-' + (Number(target.port) || 22) + (process.platform === 'win32' ? '.cmd' : '.sh'))
    const args = ['ssh', '-p', String(Number(target.port) || 22), (target.username ? target.username + '@' : '') + target.host]
    const body = process.platform === 'win32'
      ? '@echo off\r\n' + args.map((item) => '"' + String(item).replace(/"/g, '""') + '"').join(' ') + '\r\n'
      : '#!/bin/sh\nexec ' + args.map((item) => quoteShellArg(item)).join(' ') + '\n'
    fs.writeFileSync(file, body, { mode: process.platform === 'win32' ? undefined : 0o700 })
    const commandLine = 'ssh -p ' + (Number(target.port) || 22) + ' ' + (target.username ? target.username + '@' : '') + target.host
    return { path: file, local: false, command: commandLine }
  }

  const updateHostConnection = (hostId, body) => {
    const id = String(hostId || '').trim()
    const loaded = loadTargets(config)
    const manualTargets = loadManualTargets().map(toSshTarget)
    const target = mergeTargets(loaded.targets, manualTargets).find((item) => item.id === id)
    if (!target) throw Object.assign(new Error('找不到对应服务器'), { statusCode: 404 })
    if (target.kind === 'local') throw Object.assign(new Error('本机不需要修改连接地址'), { statusCode: 400 })
    const host = String(body.host || target.host || '').trim()
    const port = Number(body.port) || target.port || 22
    const username = String(body.username || target.username || '').trim()
    const password = String(body.password || '')
    if (host === '' || username === '') throw Object.assign(new Error('地址和用户名不能为空'), { statusCode: 400 })
    let sshConfig = null
    if (target.manualId) {
      updateManualTarget(target.manualId, { host, port, username, ...(password !== '' ? { auth: 'password', password } : {}) })
    } else {
      if (target.alias) sshConfig = updateSshHostBlock(target.alias, { host, port, username })
      if (password !== '') {
        const existing = loadManualTargets().find((item) => item.host === host && Number(item.port) === port)
        if (existing) updateManualTarget(existing.id, { username, auth: 'password', password })
        else addManualTarget({ name: target.name || target.alias || host, host, port, username, auth: 'password', password })
      }
    }
    state.pool.closeAll()
    invalidate()
    return { ok: true, sshConfig, host, port, username }
  }

  const appendSshTarget = (body) => {
    const host = String(body.host || '').trim()
    const port = Number(body.port) || 22
    const username = String(body.username || '').trim()
    if (host === '' || username === '') throw new Error('缺少 SSH 地址或用户名')
    const baseAlias = String(body.name || host).trim().replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '') || host
    const existing = new Set(loadTargets(config).targets.map((item) => String(item.alias || '').toLowerCase()))
    let alias = baseAlias
    let suffix = 2
    while (existing.has(alias.toLowerCase())) {
      alias = baseAlias + '-' + suffix
      suffix += 1
    }
    const file = resolveSshConfigFile()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak-' + Date.now())
    const lines = ['', '# Added by dsh-server-monitor', 'Host ' + alias, '  HostName ' + host, '  Port ' + port, '  User ' + username]
    const keyFile = String(body.keyFile || '').trim()
    if (keyFile !== '') lines.push('  IdentityFile ' + keyFile.replace(/\\/g, '/'))
    let current = ''
    try {
      current = fs.readFileSync(file, 'utf8')
    } catch {
      current = ''
    }
    const next = current.replace(/\s*$/, '') + lines.join('\n') + '\n'
    fs.writeFileSync(file, next)
    return { file, alias }
  }

  const dashboardHtml = loadDashboardHtml()
  const invalidate = () => {
    state.cache.at = 0
    state.cache.data = null
  }

  ctx.inject(['webServer', 'connection'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'prefix',
      path: PREFIX,
      handler: async (req, res) => {
        try {
          const url = new URL(req.url || '/', 'http://127.0.0.1')
          const method = String(req.method || 'GET').toUpperCase()
          const pathname = url.pathname.replace(/\/+$/, '') || '/'
          const isWrite = method === 'POST' || method === 'PUT' || method === 'DELETE'

          if (pathname.startsWith(`${PREFIX}/api/`)) {
            const rejection = typeof webCtx.connection?.requestRejection === 'function'
              ? webCtx.connection.requestRejection(req)
              : undefined
            if (rejection !== undefined) {
              sendJson(res, rejection, { ok: false, error: rejection === 401 ? '未认证的请求' : '不允许的请求来源' })
              return
            }
          }

          if (isWrite && !tokenMatches(req, state.token)) {
            sendJson(res, 403, { ok: false, error: '无效的写入令牌，请刷新页面后重试' })
            return
          }

          if (pathname === `${PREFIX}/api/resolve-workspace`) {
            if (method !== 'GET') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const sessionId = url.searchParams.get('session') || ''
            const workspacePath = url.searchParams.get('path') || ''
            let workspace = null
            try {
              workspace = resolveWorkspaceSession(sessionId)
              if (workspace === null && workspacePath !== '') workspace = resolveWorkspacePath(workspacePath)
            } catch {
              workspace = null
            }
            sendJson(res, 200, { ok: true, workspace })
            return
          }

          if (pathname === `${PREFIX}/api/events`) {
            if (method !== 'GET') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const onlyHost = url.searchParams.get('host') || ''
            res.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-cache, no-store',
              connection: 'keep-alive',
              'x-accel-buffering': 'no',
            })
            const ping = setInterval(() => {
              try { res.write(': ping\n\n') } catch { /* closed */ }
            }, 25000)
            if (typeof ping.unref === 'function') ping.unref()
            const client = {
              onlyHost,
              res,
              close: () => {
                clearInterval(ping)
                state.sseClients.delete(client)
                try { res.end() } catch { /* ignore */ }
              },
            }
            state.sseClients.add(client)
            req.on('close', () => client.close())
            res.on('close', () => client.close())
            try {
              const initial = await getSnapshot({ force: false, onlyHost })
              res.write(`event: snapshot\ndata: ${JSON.stringify(initial)}\n\n`)
            } catch {
              /* snapshot errors are handled on next push */
            }
            return
          }

          if (pathname === `${PREFIX}/api/snapshot`) {
            if (method !== 'GET' && method !== 'HEAD') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true'
            const onlyHost = url.searchParams.get('host') || ''
            const snapshot = await getSnapshot({ force, onlyHost })
            if (method === 'HEAD') {
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
              res.end()
              return
            }
            sendJson(res, 200, snapshot)
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/terminal-launcher')) {
            if (method !== 'GET') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/terminal-launcher'.length)
            try {
              sendJson(res, 200, { ok: true, ...terminalLauncher(decodeURIComponent(rawId)) })
            } catch (error) {
              sendJson(res, error.statusCode || 400, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/files')) {
            if (method !== 'GET') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/files'.length)
            try {
              sendJson(res, 200, { ok: true, ...(await listHostFiles(decodeURIComponent(rawId), url.searchParams.get('path') || '')) })
            } catch (error) {
              sendJson(res, error.statusCode || 400, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/download')) {
            if (method !== 'GET') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/download'.length)
            const target = resolveHostTarget(decodeURIComponent(rawId))
            const remotePath = String(url.searchParams.get('path') || '')
            if (remotePath === '') {
              sendJson(res, 400, { ok: false, error: '缺少下载路径' })
              return
            }
            const name = path.basename(remotePath) || 'download'
            if (target.kind === 'local') {
              let stat
              try {
                stat = await fs.promises.stat(remotePath)
              } catch {
                sendJson(res, 404, { ok: false, error: '文件不存在或无法访问' })
                return
              }
              if (!stat.isFile()) {
                sendJson(res, 400, { ok: false, error: '仅支持下载普通文件' })
                return
              }
              res.writeHead(200, {
                'content-type': 'application/octet-stream',
                'content-length': String(stat.size),
                'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(name),
                'cache-control': 'no-store',
              })
              fs.createReadStream(remotePath).on('error', () => { try { res.destroy() } catch { /* ignore */ } }).pipe(res)
            } else {
              const qPath = quoteShellArg(remotePath)
              const probe = await state.pool.exec(
                target,
                `if [ ! -e ${qPath} ]; then echo "ERR:404"; elif [ ! -f ${qPath} ]; then echo "ERR:400"; elif [ ! -r ${qPath} ]; then echo "ERR:403"; else size=$(stat -c %s ${qPath} 2>/dev/null || wc -c < ${qPath} 2>/dev/null); echo "OK:$size"; fi`,
                { timeoutMs: 10000 },
              )
              const line = String(probe.stdout || '').trim().split(/\r?\n/)[0] || ''
              if (line === 'ERR:404') {
                sendJson(res, 404, { ok: false, error: '远程文件不存在' })
                return
              }
              if (line === 'ERR:400') {
                sendJson(res, 400, { ok: false, error: '仅支持下载普通文件' })
                return
              }
              if (line === 'ERR:403') {
                sendJson(res, 403, { ok: false, error: '没有读取该文件的权限' })
                return
              }
              const sizeMatch = line.match(/^OK:(\d+)$/)
              const headers = {
                'content-type': 'application/octet-stream',
                'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(name),
                'cache-control': 'no-store',
              }
              if (sizeMatch !== null) headers['content-length'] = sizeMatch[1]
              res.writeHead(200, headers)
              state.pool.execStream(target, 'cat -- ' + qPath)
                .then((stream) => { stream.on('error', () => res.destroy()); stream.pipe(res) })
                .catch(() => res.destroy())
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/connection')) {
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/connection'.length)
            const body = await readJsonBody(req)
            try {
              sendJson(res, 200, updateHostConnection(decodeURIComponent(rawId), body))
            } catch (error) {
              sendJson(res, error.statusCode || 400, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/workspace-path')) {
            if (method !== 'GET') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/workspace-path'.length)
            try {
              sendJson(res, 200, { ok: true, ...ensureWorkspacePath(decodeURIComponent(rawId), url.searchParams.get('path') || '') })
            } catch (error) {
              sendJson(res, error.statusCode || 400, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/browse')) {
            if (method !== 'GET') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/browse'.length)
            try {
              sendJson(res, 200, { ok: true, ...(await browseHostDirectory(decodeURIComponent(rawId), url.searchParams.get('path') || '~')) })
            } catch (error) {
              sendJson(res, error.statusCode || 400, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/docker/run')) {
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/docker/run'.length)
            const body = await readJsonBody(req)
            try {
              const result = await runDockerContainer(decodeURIComponent(rawId), body.image, body)
              invalidate()
              sendJson(res, 200, result)
            } catch (error) {
              sendJson(res, error.statusCode || 400, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.includes('/docker/batch/')) {
            if (method !== 'GET') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const marker = '/docker/batch/'
            const index = pathname.indexOf(marker)
            const jobId = pathname.slice(index + marker.length)
            try {
              sendJson(res, 200, getDockerBatchJob(decodeURIComponent(jobId)))
            } catch (error) {
              sendJson(res, error.statusCode || 400, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/docker/batch')) {
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/docker/batch'.length)
            const body = await readJsonBody(req)
            try {
              const hostId = decodeURIComponent(rawId)
              if (body.async === true) {
                const job = await startDockerBatchJob(hostId, body.kind, body.action, body.targets)
                sendJson(res, 202, { ok: true, ...job })
              } else {
                const result = await dockerBatchAction(hostId, body.kind, body.action, body.targets)
                sendJson(res, 200, result)
              }
            } catch (error) {
              sendJson(res, error.statusCode || 400, {
                ok: false,
                error: String(error && error.message ? error.message : error),
                blockingContainers: error.blockingContainers || [],
              })
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/docker/inspect')) {
            if (method !== 'GET') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/docker/inspect'.length)
            const target = url.searchParams.get('target') || ''
            try {
              sendJson(res, 200, await inspectDockerContainer(decodeURIComponent(rawId), target))
            } catch (error) {
              sendJson(res, error.statusCode || 400, {
                ok: false,
                error: String(error && error.message ? error.message : error),
              })
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/docker')) {
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/docker'.length)
            const body = await readJsonBody(req)
            try {
              const result = await dockerHostAction(
                decodeURIComponent(rawId),
                body.action,
                body.kind,
                body.target,
              )
              sendJson(res, 200, result)
            } catch (error) {
              sendJson(res, error.statusCode || 400, {
                ok: false,
                error: String(error && error.message ? error.message : error),
                blockingContainers: error.blockingContainers || [],
              })
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/monitor')) {
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/monitor'.length)
            const hostId = decodeURIComponent(rawId)
            const body = await readJsonBody(req)
            const pref = setHostPrefs(hostId, { monitorPaused: Boolean(body.paused) })
            state.cache.at = 0
            state.cache.data = null
            state.hostCache.clear()
            state.detailsCache.delete(hostId)
            sendJson(res, 200, { ok: true, id: hostId, paused: pref.monitorPaused })
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/kill')) {
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/kill'.length)
            const body = await readJsonBody(req)
            try {
              const result = await killHostProcess(decodeURIComponent(rawId), body.pid, body.signal || 'TERM')
              sendJson(res, 200, result)
            } catch (error) {
              sendJson(res, error.statusCode || 400, {
                ok: false,
                error: String(error && error.message ? error.message : error),
              })
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/details')) {
            if (method !== 'GET') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/details'.length)
            const hostId = decodeURIComponent(rawId)
            const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true'
            const details = await getHostDetails(hostId, { force })
            sendJson(res, 200, details)
            return
          }

          if (pathname === `${PREFIX}/api/selection`) {
            if (method === 'GET' || method === 'HEAD') {
              const selection = loadSelection()
              const hiddenKeys = new Set(loadHiddenTargets().map((entry) => entry.key))
              const discovery = loadTargets(config)
              const manual = loadManualTargets().map(toSshTarget)
              const candidates = mergeTargets(discovery.targets, manual)
                .filter((target) => target.manualId === undefined)
                .filter((target) => !hiddenKeys.has(hiddenTargetKey(target.host, target.port)))
                .map((target) => ({
                  ...toPublicTarget(target),
                  key: hiddenTargetKey(target.host, target.port),
                }))
                .sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-Hans-CN'))
              if (method === 'HEAD') {
                res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
                res.end()
                return
              }
              sendJson(res, 200, { ok: true, selection, candidates })
              return
            }
            if (method === 'POST') {
              const body = await readJsonBody(req)
              try {
                const selection = saveSelection({ mode: body.mode, keys: body.keys })
                invalidate()
                sendJson(res, 200, { ok: true, selection })
              } catch (error) {
                sendJson(res, 400, { ok: false, error: String(error && error.message ? error.message : error) })
              }
              return
            }
            sendJson(res, 405, { ok: false, error: 'method not allowed' })
            return
          }

          if (pathname === `${PREFIX}/api/hidden`) {
            if (method === 'GET' || method === 'HEAD') {
              const targets = loadHiddenTargets()
              if (method === 'HEAD') {
                res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
                res.end()
                return
              }
              sendJson(res, 200, { ok: true, targets })
              return
            }
            if (method === 'POST') {
              const body = await readJsonBody(req)
              try {
                const target = hideTarget(body.host, body.port)
                invalidate()
                sendJson(res, 201, { ok: true, target })
              } catch (error) {
                sendJson(res, 400, { ok: false, error: String(error && error.message ? error.message : error) })
              }
              return
            }
            sendJson(res, 405, { ok: false, error: 'method not allowed' })
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hidden/`) && pathname.endsWith('/purge')) {
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawKey = pathname.slice(`${PREFIX}/api/hidden/`.length, -'/purge'.length)
            try {
              const result = purgeHiddenServer(decodeURIComponent(rawKey))
              invalidate()
              sendJson(res, 200, { ok: true, ...result })
            } catch (error) {
              sendJson(res, error.statusCode || 400, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hidden/`)) {
            if (method !== 'DELETE') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const key = decodeURIComponent(pathname.slice(`${PREFIX}/api/hidden/`.length))
            try {
              unhideTarget(key)
              invalidate()
              sendJson(res, 200, { ok: true })
            } catch (error) {
              sendJson(res, 404, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }

          if (pathname === `${PREFIX}/api/aliases`) {
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const body = await readJsonBody(req)
            try {
              const alias = setTargetAlias(body.id, body.name)
              invalidate()
              sendJson(res, 200, { ok: true, alias })
            } catch (error) {
              sendJson(res, 400, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }

          if (pathname === `${PREFIX}/api/prefs`) {
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const body = await readJsonBody(req)
            try {
              const pref = setHostPrefs(body.id, { pinned: body.pinned, tags: body.tags })
              invalidate()
              sendJson(res, 200, { ok: true, pref })
            } catch (error) {
              sendJson(res, 400, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }

          if (pathname === `${PREFIX}/api/targets/test`) {
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const body = await readJsonBody(req)
            try {
              const target = buildTransientTarget(body)
              const snap = await collectRemote(state.pool, target, { timeoutMs: config.commandTimeoutMs })
              sendJson(res, 200, {
                ok: true,
                result: {
                  hostname: snap.hostname,
                  osName: snap.osName,
                  cores: snap.cpu && snap.cpu.cores,
                  latencyMs: snap.latencyMs,
                  gpus: (snap.gpus || []).map((g) => `${String(g.type || 'gpu').toUpperCase()} ${g.name}`),
                },
              })
            } catch (error) {
              sendJson(res, 400, { ok: false, error: friendlyError(error) })
            }
            return
          }

          if (pathname === `${PREFIX}/api/targets`) {
            if (method === 'GET' || method === 'HEAD') {
              const targets = loadManualTargets().map(publicManualTarget)
              if (method === 'HEAD') {
                res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
                res.end()
                return
              }
              sendJson(res, 200, { ok: true, targets })
              return
            }
            if (method === 'POST') {
              const body = await readJsonBody(req)
              try {
                const target = addManualTarget(body)
                let sshConfig = null
                let sshConfigError = ''
                if (!body.id) {
                  try {
                    sshConfig = appendSshTarget(body)
                  } catch (error) {
                    sshConfigError = String(error && error.message ? error.message : error)
                  }
                }
                invalidate()
                sendJson(res, 201, { ok: true, target, sshConfig, sshConfigError })
              } catch (error) {
                sendJson(res, 400, { ok: false, error: String(error && error.message ? error.message : error) })
              }
              return
            }
            sendJson(res, 405, { ok: false, error: 'method not allowed' })
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/targets/`)) {
            const id = decodeURIComponent(pathname.slice(`${PREFIX}/api/targets/`.length))
            if (method === 'PUT') {
              const body = await readJsonBody(req)
              try {
                const target = updateManualTarget(id, body)
                state.pool.closeAll()
                invalidate()
                sendJson(res, 200, { ok: true, target })
              } catch (error) {
                sendJson(res, 400, { ok: false, error: String(error && error.message ? error.message : error) })
              }
              return
            }
            if (method !== 'DELETE') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            try {
              deleteManualTarget(id)
              invalidate()
              sendJson(res, 200, { ok: true })
            } catch (error) {
              sendJson(res, 404, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }

          if (pathname === PREFIX || pathname === `${PREFIX}/index.html`) {
            if (method !== 'GET' && method !== 'HEAD') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            if (method === 'HEAD') {
              res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
              res.end()
              return
            }
            sendHtml(res, 200, dashboardHtml.replaceAll('__MONITOR_TOKEN__', state.token))
            return
          }

          sendJson(res, 404, { ok: false, error: 'not found' })
        } catch (error) {
          const status = Number(error && error.statusCode) || 500
          try {
            sendJson(res, status, { ok: false, error: friendlyError(error), code: (error && error.code) || 'INTERNAL' })
          } catch {
            res.destroy()
          }
        }
      },
    }), 'dsh-server-monitor: http routes')
  })

  // Expose a tiny read-only service so a future command or tool can ask for the
  // same snapshot without duplicating the collectors.
  try {
    ctx.provide('serverMonitor', {
      snapshot: (options) => getSnapshot(options),
      invalidate: () => {
        state.cache.at = 0
        state.cache.data = null
        state.metrics.clear()
      },
      config: () => ({ ...config }),
    })
  } catch {
    /* an older Cordis without ctx.provide simply loses the optional service */
  }
}
