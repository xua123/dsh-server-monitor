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
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import { collectLocal, collectLocalDetails } from './collect-local.js'
import { collectRemote, collectRemoteDetails, computeCpuDelta, detectAccelHint } from './collect-remote.js'
import { dockerImageCommandRef, isSafeDockerRef, runLocalDocker, summarizeDockerInspect } from './docker.js'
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
import { TERMINAL_SHELL_COMMAND, bridgeArgs, formatBridgeCommand, resolveNodeExecutable } from './terminal-bridge.js'
import {
  copyNameFor,
  isPathInsideOrEqual,
  sftpBrowseDirs,
  sftpCreateEntry,
  sftpDeleteFast,
  sftpListDir,
  sftpOpenDownloadStream,
  sftpReadTextFile,
  sftpRenameEntry,
  sftpStatPath,
  sftpUploadStream,
  sftpWriteTextFile,
} from './sftp-ops.js'
import { createLimiter, dshHome, isDialableHost, normalizeHost, sleep, targetKey } from './util.js'

export const name = 'dsh-server-monitor'

const PREFIX = '/dsh-server-monitor'
const execFileAsync = promisify(execFile)

/** Directory listing as `type\tsize\tmtime\tname` lines; GNU find when available. */
export const REMOTE_LIST_GNU = "find . -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\n'"
/** POSIX fallback for BusyBox / BSD hosts: use O(1) stat instead of scanning files with wc -c. */
export const REMOTE_LIST_POSIX = "for n in * .[!.]* ..?*; do { [ -e \"$n\" ] || [ -L \"$n\" ]; } || continue; if [ -L \"$n\" ]; then t=l; elif [ -d \"$n\" ]; then t=d; else t=f; fi; s=0; [ \"$t\" = f ] && s=$(stat -c %s \"$n\" 2>/dev/null || stat -f %z \"$n\" 2>/dev/null || wc -c < \"$n\" 2>/dev/null || echo 0); printf '%s\\t%s\\t0\\t%s\\n' \"$t\" \"$s\" \"$n\"; done"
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

const GZIP_THRESHOLD_BYTES = 16 * 1024

function sendJson(res, status, value, req = null) {
  const body = JSON.stringify(value)
  const rawBytes = Buffer.byteLength(body)
  const acceptEnc = req && req.headers ? String(req.headers['accept-encoding'] || '') : ''
  if (rawBytes >= GZIP_THRESHOLD_BYTES && /\bgzip\b/i.test(acceptEnc)) {
    const compressed = zlib.gzipSync(body, { level: 1 })
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-encoding': 'gzip',
      vary: 'Accept-Encoding',
      'cache-control': 'no-store',
      'content-length': compressed.length,
      'x-content-type-options': 'nosniff',
    })
    res.end(compressed)
    return
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': rawBytes,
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
  const gpuUsages = gpus.map((g) => g.utilization).filter((v) => Number.isFinite(v))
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
  const ACCEL_HINT_TTL_MS = 10 * 60 * 1000
  const accelHint = !force && cached && Array.isArray(cached.accelHint) && (Date.now() - (cached.accelHintAt || 0) < ACCEL_HINT_TTL_MS)
    ? cached.accelHint
    : null
  const staticMeta = cached && cached.data && cached.data.hostname
    ? {
        hostname: cached.data.hostname,
        osName: cached.data.osName,
        kernel: cached.data.kernel,
        cores: cached.data.cpu ? cached.data.cpu.cores : null,
        cpuModel: cached.data.cpu ? cached.data.cpu.model : '',
        container: cached.data.container,
      }
    : null
  const task = (async () => {
    try {
      const data = await collectRemote(state.pool, target, {
        timeoutMs: config.commandTimeoutMs,
        sampleCpu: !hasPrevCpu,
        staticMeta,
        accelHint,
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
      const nextHint = accelHint !== null ? accelHint : detectAccelHint(data.gpus)
      const nextHintAt = accelHint !== null ? (cached.accelHintAt || Date.now()) : Date.now()
      const record = {
        at: Date.now(),
        data,
        error: null,
        lastSuccessAt: data.sampledAt || Date.now(),
        accelHint: nextHint,
        accelHintAt: nextHintAt,
      }
      state.metrics.set(key, record)
      if (typeof state.pool.warmSftp === 'function') state.pool.warmSftp(target)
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
    if (pausedIds.has('local')) {
      return pausedView({ id: 'local', kind: 'local', source: 'local', name: '本机', host: os.hostname() })
    }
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
  const pausedCount = remoteList.filter((entry) => entry.status === 'paused').length + (local && local.status === 'paused' ? 1 : 0)
  const total = remoteList.length + (local === null ? 0 : 1)

  if (onlyHost === '' && !cachedOnly) {
    const validIds = new Set(merged.map((t) => t.id))
    validIds.add('local')
    const validKeys = new Set(merged.map((t) => targetKey(t)))
    if (state.history) {
      for (const id of state.history.keys()) {
        if (!validIds.has(id)) state.history.delete(id)
      }
    }
    if (state.detailsCache) {
      for (const id of state.detailsCache.keys()) {
        if (!validIds.has(id)) state.detailsCache.delete(id)
      }
    }
    if (state.metrics) {
      for (const key of state.metrics.keys()) {
        if (!validKeys.has(key)) state.metrics.delete(key)
      }
    }
  }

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
      offline: Math.max(0, total - online - collecting - pausedCount),
      collecting,
      paused: pausedCount,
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
const CONTAINER_PREFIX = 'container://'
const CONTAINER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

function containerPath(containerId, remotePath) {
  const normalized = path.posix.normalize(String(remotePath || '/'))
  const suffix = normalized === '/' ? '/' : normalized.replace(/^\/+/, '/')
  return CONTAINER_PREFIX + String(containerId) + suffix
}

function parseContainerPath(inputPath) {
  const raw = String(inputPath || '')
  if (!raw.startsWith(CONTAINER_PREFIX)) return null
  const rest = raw.slice(CONTAINER_PREFIX.length)
  const slash = rest.indexOf('/')
  const containerId = (slash === -1 ? rest : rest.slice(0, slash)).trim()
  if (!CONTAINER_ID_RE.test(containerId)) {
    throw Object.assign(new Error('容器 ID 或名称无效'), { statusCode: 400 })
  }
  const rawPath = slash === -1 ? '/' : rest.slice(slash)
  const normalized = path.posix.normalize(rawPath || '/')
  return {
    containerId,
    path: normalized.startsWith('/') ? normalized : '/' + normalized,
    prefix: containerPath(containerId, normalized || '/'),
  }
}

function remotePathForWorkspace(workspacePath) {
  const local = String(workspacePath || '').trim()
  if (local === '') return ''
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(local, '.dsh-remote-meta.json'), 'utf8'))
    return meta && typeof meta.remotePath === 'string' ? meta.remotePath : ''
  } catch {
    return ''
  }
}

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
        const metricRec = state.metrics.get(targetKey(target))
        const accelHint = !force && metricRec && Array.isArray(metricRec.accelHint) ? metricRec.accelHint : null
        data = await collectRemoteDetails(state.pool, target, { timeoutMs: config.commandTimeoutMs, accelHint })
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
        throw Object.assign(new Error(`进程仍在运行：${signal} 未生效，可能权限不足或进程处于不可中断状态`), { statusCode: 400 })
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
        throw Object.assign(new Error(`进程仍在运行：${signal} 未生效，可能权限不足、被容器自动重启或进程处于不可中断状态`), { statusCode: 400 })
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

  const freshDetails = async (id) => {
    const cachedDetails = state.detailsCache.get(id)
    if (cachedDetails && Date.now() - cachedDetails.at < 30000) return cachedDetails.data
    return hostDetails(id)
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
    const details = await freshDetails(id)
    const docker = details.docker || {}
    let resolved = ''
    let commandRef = ''
    if (kind === 'image') {
      const image = (docker.images || []).find((entry) => (
        entry.id === targetRef || entry.shortId === targetRef || `${entry.repository}:${entry.tag}` === targetRef
      ))
      if (image === undefined) throw Object.assign(new Error('镜像不在当前列表中，请先刷新详情'), { statusCode: 400 })
      resolved = image.id
      commandRef = dockerImageCommandRef(image)
    } else {
      const container = [...(docker.running || []), ...(docker.stopped || [])].find((entry) => (
        entry.id === targetRef || entry.shortId === targetRef || entry.name === targetRef
      ))
      if (container === undefined) throw Object.assign(new Error('容器不在当前列表中，请先刷新详情'), { statusCode: 400 })
      resolved = container.id
      commandRef = container.id
    }
    if (!isSafeDockerRef(resolved) || !isSafeDockerRef(commandRef)) throw Object.assign(new Error('Docker ID 无效'), { statusCode: 400 })
    const args = kind === 'image' ? ['rmi', commandRef] : [action, commandRef]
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

    const details = await freshDetails(id)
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
      const commandRef = kind === 'image' ? dockerImageCommandRef(found) : found.id
      if (!isSafeDockerRef(found.id) || !isSafeDockerRef(commandRef)) {
        results.push({ target, ok: false, error: 'Docker ID 无效' })
        report()
        continue
      }
      if (typeof onProgress === 'function') onProgress(results.slice(), list.length, target)
      const args = kind === 'image' ? ['rmi', commandRef] : [action, found.id]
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
    const rawBase = path.posix.basename(raw.replace(/\/+$/, '')) || 'workspace'
    let base = rawBase.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '') || 'workspace'
    if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(base)) base = '_' + base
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
    const sftpResult = await state.pool.withSftp(target, (sftp, entry) => sftpBrowseDirs(sftp, entry, raw))
    if (sftpResult !== null) return sftpResult
    const cdTarget = raw === '~'
      ? '"$HOME"'
      : raw.startsWith('~/')
        ? '"$HOME"/' + shellQuote(raw.slice(2))
        : shellQuote(raw)
    const command = `cd -- ${cdTarget} && printf '__PWD__%s\\n' "$PWD" && ls -1Ap`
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
      if (process.platform === 'win32') {
        const trimmed = String(command || '').trim()
        const parts = splitDockerArgs(trimmed.replace(/^docker\s+/i, ''))
        const res = await runLocalDocker(parts)
        return { code: res.code, output: String(res.stdout || res.stderr || '') }
      }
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
    const docker = (await freshDetails(id)).docker || {}
    const image = (docker.images || []).find((entry) => (
      entry.id === imageRef || entry.shortId === imageRef || `${entry.repository}:${entry.tag}` === imageRef
    ))
    if (image === undefined) throw Object.assign(new Error('镜像不在当前列表中，请先刷新详情'), { statusCode: 400 })
    if (body.mode === 'custom') {
      const command = String(body.command || '').trim()
      if (!/^docker\s+run\b/i.test(command)) throw Object.assign(new Error('自定义命令必须以 docker run 开头'), { statusCode: 400 })
      const result = await runDockerShell(id, command)
      if (result.code !== 0) throw Object.assign(new Error(dockerErrorMessage(result.output)), { statusCode: 400 })
      state.detailsCache.delete(id)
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
    state.detailsCache.delete(id)
    return { ok: true, mode: 'template', output: result.stdout }
  }

  const inspectDockerContainer = async (hostId, targetRef) => {
    const id = String(hostId || '').trim()
    if (id === '') throw Object.assign(new Error('缺少主机 ID'), { statusCode: 400 })
    const details = await freshDetails(id)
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
          for (const child of expandIncludePattern(pattern, path.join(os.homedir(), '.ssh'))) visit(child)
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
      const hostMatch = line.match(/^(\s*Host\s+)(.+)$/i)
      if (hostMatch !== null) {
        skip = false
        const aliases = hostMatch[2].trim().split(/\s+/)
        const idx = aliases.findIndex((item) => item.toLowerCase() === String(alias).toLowerCase())
        if (idx >= 0) {
          removed = true
          const remaining = aliases.filter((_, i) => i !== idx)
          if (remaining.length > 0) {
            out.push(hostMatch[1] + remaining.join(' '))
            continue
          }
          skip = true
          if (out.length > 0 && out[out.length - 1].trim() === '# Added by dsh-server-monitor') {
            out.pop()
          }
          continue
        }
      }
      if (/^\s*Match\s+/i.test(line)) skip = false
      if (!skip) out.push(line)
    }
    if (!removed) return null
    const backup = file + '.bak-' + Date.now()
    fs.copyFileSync(file, backup)
    fs.writeFileSync(file, out.join('\n'))
    return { removed: true, backup }
  }

  const removeManagedSshHost = (host, port, username) => {
    const targetHost = String(host || '').trim().toLowerCase()
    const targetPort = Number(port) || 22
    const targetUser = String(username || '').trim()
    for (const file of collectSshConfigFiles()) {
      if (!fs.existsSync(file)) continue
      const raw = fs.readFileSync(file, 'utf8')
      const lines = raw.split(/\r?\n/)
      let changed = false
      const out = []
      let i = 0
      while (i < lines.length) {
        if (lines[i].trim() === '# Added by dsh-server-monitor' && i + 1 < lines.length && /^\s*Host\s+/i.test(lines[i + 1])) {
          let j = i + 2
          let blkHost = ''
          let blkPort = 22
          let blkUser = ''
          while (j < lines.length && !/^\s*(Host|Match)\s+/i.test(lines[j]) && lines[j].trim() !== '# Added by dsh-server-monitor') {
            const hm = lines[j].match(/^\s*HostName\s+(.+)$/i)
            const pm = lines[j].match(/^\s*Port\s+(\d+)/i)
            const um = lines[j].match(/^\s*User\s+(.+)$/i)
            if (hm) blkHost = hm[1].trim().toLowerCase()
            if (pm) blkPort = Number(pm[1]) || 22
            if (um) blkUser = um[1].trim()
            j += 1
          }
          if (blkHost === targetHost && blkPort === targetPort && (targetUser === '' || blkUser === targetUser)) {
            changed = true
            i = j
            continue
          }
        }
        out.push(lines[i])
        i += 1
      }
      if (changed) {
        try {
          fs.copyFileSync(file, file + '.bak-' + Date.now())
          fs.writeFileSync(file, out.join('\n'))
        } catch { /* best effort */ }
        break
      }
    }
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
      const removed = removeHostBlock(file, target.alias)
      if (removed) {
        unhideTarget(key)
        return { file, alias: target.alias, backup: removed.backup }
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

  let targetMapCache = { at: 0, map: null }
  const resolveHostTarget = (hostId) => {
    const id = String(hostId || '').trim()
    if (id === 'local') {
      if (!config.showLocal) throw Object.assign(new Error('本机监控已禁用'), { statusCode: 404 })
      return { id: 'local', kind: 'local', name: '本机', host: '' }
    }
    const now = Date.now()
    if (targetMapCache.map === null || now - targetMapCache.at > 2000) {
      const loaded = loadTargets(config)
      const manualTargets = loadManualTargets().map(toSshTarget)
      const map = new Map()
      for (const item of mergeTargets(loaded.targets, manualTargets)) map.set(item.id, item)
      targetMapCache = { at: now, map }
    }
    const target = targetMapCache.map.get(id)
    if (!target) throw Object.assign(new Error('找不到对应服务器'), { statusCode: 404 })
    return target
  }

  const quoteShellArg = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'"
  const MAX_TEXT_BYTES = 5 * 1024 * 1024
  const CONTENT_TYPES = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.avif': 'image/avif',
    '.json': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.py': 'text/plain; charset=utf-8',
    '.js': 'text/plain; charset=utf-8',
    '.ts': 'text/plain; charset=utf-8',
    '.html': 'text/plain; charset=utf-8',
    '.css': 'text/plain; charset=utf-8',
    '.yaml': 'text/plain; charset=utf-8',
    '.yml': 'text/plain; charset=utf-8',
  }
  const contentTypeFor = (name) => CONTENT_TYPES[path.extname(String(name || '')).toLowerCase()] || 'application/octet-stream'

  const containerRootCache = new Map()
  const CONTAINER_ROOT_TTL_MS = 60 * 1000
  const MAX_CONTAINER_ROOT_CACHE = 200
  const containerRootKey = (target, containerId) => `${targetKey(target)}:${containerId}`
  const dropContainerRoot = (target, containerId) => {
    containerRootCache.delete(containerRootKey(target, containerId))
  }
  const setContainerRootCache = (key, rootPrefix) => {
    const now = Date.now()
    for (const [entryKey, entryValue] of containerRootCache) {
      if (now - entryValue.at >= CONTAINER_ROOT_TTL_MS) containerRootCache.delete(entryKey)
    }
    while (containerRootCache.size >= MAX_CONTAINER_ROOT_CACHE) {
      const oldest = containerRootCache.keys().next().value
      if (oldest === undefined) break
      containerRootCache.delete(oldest)
    }
    containerRootCache.set(key, { rootPrefix, at: now })
  }
  const mapContainerProcPath = (rootPrefix, innerPath) => (
    innerPath === '/' ? rootPrefix : path.posix.join(rootPrefix, String(innerPath || '/').replace(/^\/+/, ''))
  )
  /**
   * Resolve `/proc/<pid>/root` for a running remote container so file I/O can
   * bypass `docker exec` and run directly over the pooled SFTP channel.
   * Returns `null` when unavailable (local host, non-root SSH user, stopped container).
   */
  const resolveContainerRoot = async (target, containerId) => {
    if (target.kind === 'local') return null
    const key = containerRootKey(target, containerId)
    const now = Date.now()
    const cached = containerRootCache.get(key)
    if (cached !== undefined && now - cached.at < CONTAINER_ROOT_TTL_MS) {
      return cached.rootPrefix
    }
    try {
      const qId = quoteShellArg(containerId)
      const cmd = `p=$(docker inspect -f '{{.State.Running}}:{{.State.Pid}}' ${qId} 2>/dev/null); case "$p" in true:[1-9]*) pid=\${p#true:}; [ -d "/proc/$pid/root" ] && [ -r "/proc/$pid/root" ] && echo "OK:$pid" || echo "NO" ;; *) echo "NO" ;; esac`
      const res = await state.pool.exec(target, cmd, { timeoutMs: 8000 })
      const line = String(res.stdout || '').trim().split(/\r?\n/)[0] || ''
      const match = line.match(/^OK:(\d+)$/)
      const rootPrefix = match ? `/proc/${match[1]}/root` : null
      setContainerRootCache(key, rootPrefix)
      return rootPrefix
    } catch {
      setContainerRootCache(key, null)
      return null
    }
  }

  const containerExec = async (target, containerId, command, options = {}) => {
    const timeoutMs = options.timeoutMs || 15000
    const maxBytes = options.maxBytes || 1024 * 1024
    if (target.kind === 'local') {
      try {
        const { stdout, stderr } = await execFileAsync('docker', ['exec', containerId, 'sh', '-c', command], {
          timeout: timeoutMs,
          maxBuffer: maxBytes,
          windowsHide: true,
        })
        return { code: 0, stdout: String(stdout || ''), stderr: String(stderr || ''), ms: 0 }
      } catch (error) {
        return { code: Number(error && error.code) || 1, stdout: String((error && error.stdout) || ''), stderr: String((error && error.stderr) || (error && error.message) || ''), ms: 0 }
      }
    }
    return state.pool.exec(target, 'docker exec ' + quoteShellArg(containerId) + ' sh -c ' + quoteShellArg(command), { timeoutMs, maxBytes })
  }

  const openContainerUpload = async (target, containerId, command) => {
    if (target.kind === 'local') {
      const child = spawn('docker', ['exec', '-i', containerId, 'sh', '-c', command], {
        stdio: ['pipe', 'ignore', 'pipe'],
        windowsHide: true,
      })
      return { stream: child.stdin, child, stderr: child.stderr }
    }
    const stream = await state.pool.execStream(target, 'docker exec -i ' + quoteShellArg(containerId) + ' sh -c ' + quoteShellArg(command))
    return { stream, child: null, stderr: stream.stderr }
  }

  const openContainerDownload = async (target, containerId, command) => {
    if (target.kind === 'local') {
      const child = spawn('docker', ['exec', containerId, 'sh', '-c', command], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      return { stream: child.stdout, child, stderr: child.stderr }
    }
    const stream = await state.pool.execStream(target, 'docker exec ' + quoteShellArg(containerId) + ' sh -c ' + quoteShellArg(command))
    return { stream, child: null, stderr: stream.stderr }
  }

  const uploadContainerFile = async (target, containerId, dirPath, cleanName, source, maxBytes, preserveMode, timeoutMs = 0) => {
    const dir = path.posix.normalize(String(dirPath || '/'))
    const destination = path.posix.join(dir === '/' ? '/' : dir, cleanName)
    const temporary = path.posix.join(dir === '/' ? '/' : dir, '.' + cleanName + '.upload-' + crypto.randomBytes(4).toString('hex'))
    const handle = await openContainerUpload(target, containerId, 'cat > ' + quoteShellArg(temporary))
    let stderr = ''
    let size = 0
    let cleanedUp = false
    const cleanup = () => {
      if (cleanedUp) return
      cleanedUp = true
      containerExec(target, containerId, 'rm -f -- ' + quoteShellArg(temporary), { timeoutMs: 5000 }).catch(() => {})
    }
    try {
      await new Promise((resolve, reject) => {
        let settled = false
        let timer = null
        const fail = (error) => {
          if (settled) return
          settled = true
          if (timer !== null) clearTimeout(timer)
          try { source.unpipe(handle.stream) } catch { /* ignore */ }
          try { if (!handle.child && typeof handle.stream.signal === 'function') handle.stream.signal('TERM') } catch { /* ignore */ }
          try { if (!handle.child && typeof handle.stream.close === 'function') handle.stream.close() } catch { /* ignore */ }
          try { handle.stream.destroy() } catch { /* ignore */ }
          try { if (handle.child) handle.child.kill() } catch { /* ignore */ }
          cleanup()
          reject(error)
        }
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            fail(Object.assign(new Error('保存容器文件超时'), { statusCode: 504 }))
          }, timeoutMs)
        }
        handle.stderr.on('data', (chunk) => { if (stderr.length < 16 * 1024) stderr += String(chunk) })
        // Always guard stdin/channel errors (e.g. EPIPE when docker exec exits early).
        handle.stream.once('error', fail)
        if (handle.child) {
          handle.child.once('error', fail)
          handle.child.once('close', (code) => {
            if (settled) return
            if (timer !== null) clearTimeout(timer)
            if (code === 0) { settled = true; resolve() }
            else fail(Object.assign(new Error(String(stderr || ('上传失败，退出码 ' + code)).trim()), { statusCode: 400 }))
          })
        } else {
          handle.stream.once('close', (code) => {
            if (settled) return
            if (timer !== null) clearTimeout(timer)
            if (code === 0) { settled = true; resolve() }
            else fail(Object.assign(new Error(String(stderr || ('上传失败，退出码 ' + code)).trim()), { statusCode: 400 }))
          })
        }
        source.once('aborted', () => fail(Object.assign(new Error('上传已取消'), { statusCode: 499 })))
        source.once('error', fail)
        source.on('data', (chunk) => {
          size += chunk.length
          if (size > maxBytes) fail(Object.assign(new Error('文件过大，最大支持 2GB'), { statusCode: 413 }))
        })
        if (source.aborted || source.destroyed) {
          fail(Object.assign(new Error('上传已取消'), { statusCode: 499 }))
          return
        }
        source.pipe(handle.stream)
      })
      if (source.aborted) throw Object.assign(new Error('上传已取消'), { statusCode: 499 })
      let moveCommand = ''
      if (preserveMode) {
        moveCommand = `target=${quoteShellArg(destination)}; tmp=${quoteShellArg(temporary)}; if [ -e "$target" ]; then mode=$(stat -c %a -- "$target" 2>/dev/null || stat -f %Lp "$target" 2>/dev/null || true); if [ -n "$mode" ]; then chmod "$mode" "$tmp" 2>/dev/null || true; fi; fi; mv -f -- "$tmp" "$target"`
      } else {
        moveCommand = 'mv -f -- ' + quoteShellArg(temporary) + ' ' + quoteShellArg(destination)
      }
      const moved = await containerExec(target, containerId, moveCommand, { timeoutMs: 15000 })
      if (moved.code !== 0) {
        cleanup()
        throw Object.assign(new Error(String(moved.stderr || '保存容器文件失败').trim()), { statusCode: 400 })
      }
      return { path: containerPath(containerId, destination), name: cleanName, size }
    } catch (error) {
      cleanup()
      throw error
    }
  }

  const buildPosixArchiveCommand = (inputPath, isContainer) => {
    const raw = String(inputPath || '').trim() || '/'
    const targetExpr = isContainer ? quoteShellArg(raw) : remoteCdTarget(raw)
    const resolveExpr = isContainer
      ? `p=${targetExpr}`
      : `p=$(cd -- ${targetExpr} 2>/dev/null && pwd); if [ -z "$p" ]; then p=${targetExpr}; fi`
    return `${resolveExpr}; if [ ! -e "$p" ]; then printf 'ERR:404\\n'; elif [ ! -d "$p" ]; then printf 'ERR:400\\n'; elif [ ! -r "$p" ]; then printf 'ERR:403\\n'; elif ! command -v tar >/dev/null 2>&1; then printf 'ERR:NOTAR\\n'; else if [ "$p" = "/" ]; then parent="/"; item="."; else parent=$(dirname -- "$p"); item="./$(basename -- "$p")"; fi; if command -v gzip >/dev/null 2>&1; then printf 'GZ\\n'; exec tar -czf - -C "$parent" "$item"; else printf 'RAW\\n'; exec tar -cf - -C "$parent" "$item"; fi; fi`
  }

  const archiveFilenameFor = (inputPath, isLocal) => {
    const raw = String(inputPath || '').trim()
    const trimmed = isLocal ? raw.replace(/[\\/]+$/, '') : raw.replace(/\/+$/, '')
    const base = isLocal ? path.basename(trimmed) : path.posix.basename(trimmed)
    const safe = (!base || base === '/' || base === '.' || /^[A-Za-z]:$/.test(base)) ? 'root' : base
    return safe + '.tar.gz'
  }

  const serveContainerDockerCpArchive = async (res, target, containerId, innerPath, archiveName) => {
    let stream
    let child = null
    let stderrStream = null
    if (target.kind === 'local') {
      child = spawn('docker', ['cp', containerId + ':' + innerPath, '-'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      stream = child.stdout
      stderrStream = child.stderr
    } else {
      stream = await state.pool.execStream(target, 'docker cp ' + quoteShellArg(containerId + ':' + innerPath) + ' -')
      stderrStream = stream.stderr
    }
    let stderr = ''
    if (stderrStream) {
      stderrStream.on('data', (chunk) => { if (stderr.length < 4096) stderr += String(chunk) })
    }
    let gzip = null
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      try { stream.destroy() } catch { /* ignore */ }
      try { if (gzip) gzip.destroy() } catch { /* ignore */ }
      try { if (child) child.kill() } catch { /* ignore */ }
    }
    if (res.destroyed) { cleanup(); return }
    await new Promise((resolve) => {
      let started = false
      const finish = () => resolve()
      const onFirstChunk = (chunk) => {
        started = true
        stream.off('data', onFirstChunk)
        if (res.destroyed) { cleanup(); finish(); return }
        try {
          res.writeHead(200, {
            'content-type': 'application/gzip',
            'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(archiveName),
            'cache-control': 'no-store',
          })
        } catch {
          cleanup(); finish(); return
        }
        gzip = zlib.createGzip()
        res.once('close', cleanup)
        stream.once('error', () => { cleanup(); try { res.destroy() } catch { /* ignore */ } })
        gzip.once('error', () => { cleanup(); try { res.destroy() } catch { /* ignore */ } })
        gzip.once('close', cleanup)
        gzip.pipe(res)
        gzip.write(chunk)
        stream.pipe(gzip)
        finish()
      }
      stream.on('data', onFirstChunk)
      stream.once('error', () => {
        if (!started) {
          cleanup()
          if (!res.headersSent) sendJson(res, 400, { ok: false, error: String(stderr || '打包容器目录失败').trim() })
          finish()
        }
      })
      stream.once('end', () => {
        if (!started) {
          cleanup()
          if (!res.headersSent) sendJson(res, 400, { ok: false, error: String(stderr || '打包容器目录失败').trim() })
          finish()
        }
      })
    })
  }

  const serveTarStreamWithProtocol = async (res, opened, archiveName, onNoTar) => {
    let gzip = null
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      try { opened.stream.destroy() } catch { /* ignore */ }
      try { if (gzip) gzip.destroy() } catch { /* ignore */ }
      try { if (opened.child) opened.child.kill() } catch { /* ignore */ }
    }
    if (res.destroyed) { cleanup(); return }
    let stderr = ''
    if (opened.stderr) {
      opened.stderr.on('data', (chunk) => { if (stderr.length < 4096) stderr += String(chunk) })
    }
    let fallbackNoTar = false
    await new Promise((resolve) => {
      let headerDone = false
      let headerBuf = Buffer.alloc(0)
      const finish = () => resolve()
      const onData = (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        headerBuf = headerBuf.length === 0 ? buf : Buffer.concat([headerBuf, buf])
        const nl = headerBuf.indexOf(10)
        if (nl < 0) {
          if (headerBuf.length > 256) {
            opened.stream.off('data', onData)
            cleanup()
            if (!res.headersSent) sendJson(res, 400, { ok: false, error: '无法解析目录打包响应' })
            finish()
          }
          return
        }
        headerDone = true
        opened.stream.off('data', onData)
        const line = headerBuf.subarray(0, nl).toString('utf8').replace(/\r$/, '').trim()
        const rest = headerBuf.subarray(nl + 1)
        headerBuf = null
        if (line === 'ERR:404') { cleanup(); sendJson(res, 404, { ok: false, error: '目录不存在' }); finish(); return }
        if (line === 'ERR:400') { cleanup(); sendJson(res, 400, { ok: false, error: '目标不是目录' }); finish(); return }
        if (line === 'ERR:403') { cleanup(); sendJson(res, 403, { ok: false, error: '没有读取该目录的权限' }); finish(); return }
        if (line === 'ERR:NOTAR') {
          cleanup()
          if (typeof onNoTar === 'function') fallbackNoTar = true
          else sendJson(res, 500, { ok: false, error: '目标环境缺少 tar 命令，无法打包下载目录' })
          finish()
          return
        }
        if (line !== 'GZ' && line !== 'RAW') {
          cleanup()
          sendJson(res, 400, { ok: false, error: String(stderr || '打包目录失败').trim() })
          finish()
          return
        }
        if (res.destroyed) { cleanup(); finish(); return }
        try {
          res.writeHead(200, {
            'content-type': 'application/gzip',
            'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(archiveName),
            'cache-control': 'no-store',
          })
        } catch {
          cleanup(); finish(); return
        }
        res.once('close', cleanup)
        opened.stream.once('error', () => { cleanup(); try { res.destroy() } catch { /* ignore */ } })
        if (line === 'GZ') {
          opened.stream.once('close', cleanup)
          if (rest.length > 0) res.write(rest)
          opened.stream.pipe(res)
        } else {
          gzip = zlib.createGzip()
          gzip.once('error', () => { cleanup(); try { res.destroy() } catch { /* ignore */ } })
          gzip.once('close', cleanup)
          gzip.pipe(res)
          if (rest.length > 0) gzip.write(rest)
          opened.stream.pipe(gzip)
        }
        finish()
      }
      opened.stream.on('data', onData)
      opened.stream.once('error', () => {
        if (!headerDone) {
          cleanup()
          if (!res.headersSent) sendJson(res, 400, { ok: false, error: String(stderr || '打包目录失败').trim() })
          finish()
        }
      })
      opened.stream.once('end', () => {
        if (!headerDone) {
          cleanup()
          if (!res.headersSent) sendJson(res, 400, { ok: false, error: String(stderr || '打包目录失败').trim() })
          finish()
        }
      })
    })
    if (fallbackNoTar) await onNoTar()
  }

  const serveDirectoryArchive = async (res, target, inputPath, containerId = '') => {
    const isLocalHost = target.kind === 'local' && containerId === ''
    const archiveName = archiveFilenameFor(inputPath, isLocalHost)
    if (isLocalHost) {
      const resolved = path.resolve(inputPath)
      const isRoot = isLocalRootPath(resolved)
      const parentDir = isRoot ? resolved : path.dirname(resolved)
      const itemArg = isRoot ? '.' : path.basename(resolved)
      const child = spawn('tar', ['-czf', '-', '-C', parentDir, itemArg], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let stderr = ''
      child.stderr.on('data', (chunk) => { if (stderr.length < 4096) stderr += String(chunk) })
      let cleaned = false
      const cleanup = () => {
        if (cleaned) return
        cleaned = true
        try { child.stdout.destroy() } catch { /* ignore */ }
        try { child.kill() } catch { /* ignore */ }
      }
      if (res.destroyed) { cleanup(); return }
      await new Promise((resolve) => {
        let started = false
        const finish = () => resolve()
        const onFirstChunk = (chunk) => {
          started = true
          child.stdout.off('data', onFirstChunk)
          if (res.destroyed) { cleanup(); finish(); return }
          try {
            res.writeHead(200, {
              'content-type': 'application/gzip',
              'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(archiveName),
              'cache-control': 'no-store',
            })
          } catch {
            cleanup(); finish(); return
          }
          res.once('close', cleanup)
          child.stdout.once('close', cleanup)
          child.stdout.once('error', () => { cleanup(); try { res.destroy() } catch { /* ignore */ } })
          res.write(chunk)
          child.stdout.pipe(res)
          finish()
        }
        child.stdout.on('data', onFirstChunk)
        child.once('error', (error) => {
          if (!started) {
            cleanup()
            if (!res.headersSent) sendJson(res, 500, { ok: false, error: '无法启动 tar 打包目录：' + String(error && error.message ? error.message : error) })
            finish()
          }
        })
        child.once('close', (code) => {
          if (!started) {
            cleanup()
            if (!res.headersSent) sendJson(res, 400, { ok: false, error: String(stderr || ('打包目录失败，退出码 ' + code)).trim() })
            finish()
          }
        })
      })
      return
    }
    if (containerId !== '') {
      const opened = await openContainerDownload(target, containerId, buildPosixArchiveCommand(inputPath, true))
      await serveTarStreamWithProtocol(
        res,
        opened,
        archiveName,
        () => serveContainerDockerCpArchive(res, target, containerId, inputPath, archiveName),
      )
      return
    }
    const stream = await state.pool.execStream(target, buildPosixArchiveCommand(inputPath, false))
    await serveTarStreamWithProtocol(res, { stream, child: null, stderr: stream.stderr }, archiveName, null)
  }

  const serveContainerFile = async (res, target, container, attachment) => {
    const name = path.posix.basename(container.path) || 'file'
    const rootPrefix = await resolveContainerRoot(target, container.containerId)
    if (rootPrefix !== null) {
      const acquired = await state.pool.acquireSftp(target)
      if (acquired !== null) {
        let downloadStream = null
        try {
          const mapped = mapContainerProcPath(rootPrefix, container.path)
          const opened = await sftpOpenDownloadStream(acquired.sftp, acquired.entry, mapped)
          downloadStream = opened.stream
          if (res.destroyed) {
            try { downloadStream.destroy() } catch { /* ignore */ }
            acquired.release()
            return
          }
          const headers = {
            'content-type': attachment ? 'application/octet-stream' : contentTypeFor(name),
            'content-disposition': attachment ? "attachment; filename*=UTF-8''" + encodeURIComponent(name) : 'inline',
            'cache-control': 'no-store',
          }
          if (opened.size !== null) headers['content-length'] = String(opened.size)
          res.writeHead(200, headers)
          const cleanup = () => {
            try { downloadStream.destroy() } catch { /* ignore */ }
            acquired.release()
          }
          res.once('close', cleanup)
          downloadStream.once('close', acquired.release)
          downloadStream.once('error', () => { cleanup(); try { res.destroy() } catch { /* ignore */ } })
          downloadStream.pipe(res)
          return
        } catch (error) {
          if (downloadStream) { try { downloadStream.destroy() } catch { /* ignore */ } }
          acquired.release()
          if (error && error.isDirectory) {
            if (attachment) {
              await serveDirectoryArchive(res, target, container.path, container.containerId)
              return
            }
            sendJson(res, 400, { ok: false, error: '仅支持预览普通文件' })
            return
          }
          if (error && error.statusCode !== 403 && error.statusCode !== 404) {
            sendJson(res, error.statusCode || 400, { ok: false, error: String(error.message || error) })
            return
          }
          dropContainerRoot(target, container.containerId)
        }
      }
    }
    const pathExpr = quoteShellArg(container.path)
    // Single docker exec: emit a tiny header line (`OK:<size>\n`, `DIR\n`, or `ERR:<code>\n`)
    // immediately followed by the raw file stream, cutting TTFB in half.
    const cmd = `if [ ! -e ${pathExpr} ]; then printf 'ERR:404\\n'; elif [ -d ${pathExpr} ]; then printf 'DIR\\n'; elif [ ! -f ${pathExpr} ]; then printf 'ERR:400\\n'; elif [ ! -r ${pathExpr} ]; then printf 'ERR:403\\n'; else s=$(stat -c %s ${pathExpr} 2>/dev/null || stat -f %z ${pathExpr} 2>/dev/null || wc -c < ${pathExpr} 2>/dev/null); printf 'OK:%s\\n' "$s"; cat -- ${pathExpr}; fi`
    const opened = await openContainerDownload(target, container.containerId, cmd)
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      try { opened.stream.destroy() } catch { /* ignore */ }
      try { if (opened.child) opened.child.kill() } catch { /* ignore */ }
    }
    if (res.destroyed) { cleanup(); return }

    let stderr = ''
    if (opened.stderr) {
      opened.stderr.on('data', (chunk) => { if (stderr.length < 4096) stderr += String(chunk) })
    }

    let isDirectory = false
    await new Promise((resolve) => {
      let headerDone = false
      let headerBuf = Buffer.alloc(0)
      const finish = () => resolve()

      const onData = (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        headerBuf = headerBuf.length === 0 ? buf : Buffer.concat([headerBuf, buf])
        const nl = headerBuf.indexOf(10)
        if (nl < 0) {
          if (headerBuf.length > 256) {
            opened.stream.off('data', onData)
            cleanup()
            if (!res.headersSent) sendJson(res, 400, { ok: false, error: '无法解析容器文件响应' })
            finish()
          }
          return
        }
        headerDone = true
        opened.stream.off('data', onData)
        const line = headerBuf.subarray(0, nl).toString('utf8').replace(/\r$/, '').trim()
        const rest = headerBuf.subarray(nl + 1)
        headerBuf = null
        if (line === 'DIR') {
          cleanup()
          if (attachment) isDirectory = true
          else sendJson(res, 400, { ok: false, error: '仅支持容器内普通文件' })
          finish()
          return
        }
        if (line === 'ERR:404') { cleanup(); sendJson(res, 404, { ok: false, error: '容器文件不存在' }); finish(); return }
        if (line === 'ERR:400') { cleanup(); sendJson(res, 400, { ok: false, error: '仅支持容器内普通文件' }); finish(); return }
        if (line === 'ERR:403') { cleanup(); sendJson(res, 403, { ok: false, error: '没有读取该容器文件的权限' }); finish(); return }
        const sizeMatch = line.match(/^OK:(\d+)$/)
        if (sizeMatch === null) {
          cleanup()
          sendJson(res, 400, { ok: false, error: String(stderr || '无法读取容器文件').trim() })
          finish()
          return
        }
        if (res.destroyed) { cleanup(); finish(); return }
        const headers = {
          'content-type': attachment ? 'application/octet-stream' : contentTypeFor(name),
          'content-disposition': attachment ? "attachment; filename*=UTF-8''" + encodeURIComponent(name) : 'inline',
          'cache-control': 'no-store',
          'content-length': sizeMatch[1],
        }
        try { res.writeHead(200, headers) } catch { cleanup(); finish(); return }
        res.once('close', cleanup)
        opened.stream.once('close', cleanup)
        opened.stream.once('error', () => { cleanup(); try { res.destroy() } catch { /* ignore */ } })
        if (rest.length > 0) res.write(rest)
        opened.stream.pipe(res)
        finish()
      }

      opened.stream.on('data', onData)
      opened.stream.once('error', () => {
        if (!headerDone) {
          cleanup()
          if (!res.headersSent) sendJson(res, 400, { ok: false, error: String(stderr || '读取容器文件失败').trim() })
          finish()
        }
      })
      opened.stream.once('end', () => {
        if (!headerDone) {
          cleanup()
          if (!res.headersSent) sendJson(res, 400, { ok: false, error: String(stderr || '无法读取容器文件').trim() })
          finish()
        }
      })
    })
    if (isDirectory) await serveDirectoryArchive(res, target, container.path, container.containerId)
  }

  const remoteCdTarget = (raw) => raw === '~'
    ? '"$HOME"'
    : raw.startsWith('~/')
      ? '"$HOME"/' + quoteShellArg(raw.slice(2))
      : quoteShellArg(raw)

  const listHostFiles = async (hostId, inputPath) => {
    const target = resolveHostTarget(hostId)
    const raw = String(inputPath || '').trim() || (target.kind === 'local' ? os.homedir() : '~')
    const container = parseContainerPath(raw)
    if (container) {
      const rootPrefix = await resolveContainerRoot(target, container.containerId)
      if (rootPrefix !== null) {
        try {
          const mapped = mapContainerProcPath(rootPrefix, container.path)
          const sftpResult = await state.pool.withSftp(target, (sftp, entry) => sftpListDir(sftp, entry, mapped))
          if (sftpResult !== null) {
            return { path: containerPath(container.containerId, container.path), entries: sftpResult.entries }
          }
        } catch {
          dropContainerRoot(target, container.containerId)
        }
      }
      const command = 'cd -- ' + quoteShellArg(container.path) + " && printf '__PWD__%s\\n' \"$PWD\" && " + REMOTE_LIST_DIR
      const result = await containerExec(target, container.containerId, command, { timeoutMs: 15000 })
      if (result.code !== 0) throw Object.assign(new Error(String(result.stderr || '读取容器目录失败').trim()), { statusCode: 400 })
      const lines = String(result.stdout || '').split(/\r?\n/)
      const pwdLine = lines.find((line) => line.startsWith('__PWD__'))
      const resolved = pwdLine ? pwdLine.slice('__PWD__'.length) : container.path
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
      return { path: containerPath(container.containerId, resolved), entries }
    }
    if (target.kind === 'local') {
      const dir = raw === '~' ? os.homedir() : raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw
      const resolved = path.resolve(dir)
      let names
      try {
        names = await fs.promises.readdir(resolved, { withFileTypes: true })
      } catch (error) {
        if (error && error.code === 'ENOENT') throw Object.assign(new Error('没有该路径'), { statusCode: 404 })
        if (error && error.code === 'ENOTDIR') throw Object.assign(new Error('该路径不是目录'), { statusCode: 400 })
        if (error && (error.code === 'EACCES' || error.code === 'EPERM')) throw Object.assign(new Error('没有访问该路径的权限'), { statusCode: 403 })
        throw error
      }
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
    const sftpResult = await state.pool.withSftp(target, (sftp, entry) => sftpListDir(sftp, entry, raw))
    if (sftpResult !== null) return sftpResult
    const command = 'cd -- ' + remoteCdTarget(raw) + " && printf '__PWD__%s\\n' \"$PWD\" && " + REMOTE_LIST_DIR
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

  const uploadHostFile = async (hostId, inputPath, inputName, req) => {
    const target = resolveHostTarget(hostId)
    const cleanName = String(inputName || '').trim()
    if (cleanName === '' || cleanName === '.' || cleanName === '..' || /[\\/\0\r\n]/.test(cleanName)) {
      throw Object.assign(new Error('文件名无效'), { statusCode: 400 })
    }
    const rawDir = String(inputPath || '').trim()
    const contentLength = Number(req.headers['content-length']) || 0
    if (contentLength > 2 * 1024 * 1024 * 1024) {
      throw Object.assign(new Error('文件过大，最大支持 2GB'), { statusCode: 413 })
    }
    const maxUploadBytes = 2 * 1024 * 1024 * 1024
    const container = parseContainerPath(rawDir)
    if (container) {
      const rootPrefix = await resolveContainerRoot(target, container.containerId)
      if (rootPrefix !== null) {
        try {
          const mappedDir = mapContainerProcPath(rootPrefix, container.path)
          const sftpResult = await state.pool.withSftp(
            target,
            (sftp, entry) => sftpUploadStream(sftp, entry, mappedDir, cleanName, req, maxUploadBytes),
          )
          if (sftpResult !== null) {
            const dest = path.posix.join(container.path === '/' ? '/' : container.path, cleanName)
            return { path: containerPath(container.containerId, dest), name: cleanName, size: sftpResult.size }
          }
        } catch (error) {
          dropContainerRoot(target, container.containerId)
          if (error && (error.statusCode === 413 || error.statusCode === 499 || error.streamConsumed || req.readableEnded)) {
            throw error
          }
        }
      }
      return uploadContainerFile(target, container.containerId, container.path, cleanName, req, maxUploadBytes, false)
    }
    if (target.kind === 'local') {
      const resolved = rawDir === '' ? os.homedir() : localPathFromInput(rawDir)
      const stat = await fs.promises.stat(resolved)
      if (!stat.isDirectory()) throw Object.assign(new Error('目标不是目录'), { statusCode: 400 })
      const destination = path.join(resolved, cleanName)
      const temporary = path.join(resolved, '.' + cleanName + '.upload-' + crypto.randomBytes(4).toString('hex'))
      let size = 0
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(temporary)
        let settled = false
        const fail = (error) => {
          if (settled) return
          settled = true
          try { req.unpipe(out) } catch { /* ignore */ }
          try { out.destroy() } catch { /* ignore */ }
          fs.promises.unlink(temporary).catch(() => {})
          reject(error)
        }
        const onData = (chunk) => {
          size += chunk.length
          if (size > 2 * 1024 * 1024 * 1024) fail(Object.assign(new Error('文件过大，最大支持 2GB'), { statusCode: 413 }))
        }
        req.on('data', onData)
        req.once('aborted', () => fail(Object.assign(new Error('上传已取消'), { statusCode: 499 })))
        req.once('error', fail)
        out.once('error', fail)
        out.once('finish', () => { if (!settled) { settled = true; resolve() } })
        if (req.aborted || req.destroyed) {
          fail(Object.assign(new Error('上传已取消'), { statusCode: 499 }))
          return
        }
        req.pipe(out)
      })
      await fs.promises.rename(temporary, destination).catch(async (error) => {
        if (error && (error.code === 'EEXIST' || error.code === 'EPERM')) {
          await fs.promises.rm(destination, { force: true })
          await fs.promises.rename(temporary, destination)
          return
        }
        throw error
      })
      return { path: destination, name: cleanName, size }
    }
    const dir = rawDir === '' ? '~' : rawDir
    const sftpResult = await state.pool.withSftp(
      target,
      (sftp, entry) => sftpUploadStream(sftp, entry, dir, cleanName, req, maxUploadBytes),
    )
    if (sftpResult !== null) return sftpResult
    const remoteDest = (dir.replace(/\/+$/, '') || '') + '/' + cleanName
    const temporary = '.' + cleanName + '.upload-' + crypto.randomBytes(4).toString('hex')
    const cleanupTemp = () => {
      state.pool.exec(target, 'cd -- ' + remoteCdTarget(dir) + ' && rm -f -- ' + quoteShellArg(temporary), { timeoutMs: 5000 }).catch(() => {})
    }
    const command = 'cd -- ' + remoteCdTarget(dir) + ' && cat > ' + quoteShellArg(temporary)
    const stream = await state.pool.execStream(target, command)
    let stderr = ''
    let size = 0
    await new Promise((resolve, reject) => {
      let settled = false
      const fail = (error) => {
        if (settled) return
        settled = true
        try { req.unpipe(stream) } catch { /* ignore */ }
        try { stream.signal('TERM') } catch { /* ignore */ }
        try { stream.close() } catch { /* ignore */ }
        cleanupTemp()
        reject(error)
      }
      stream.stderr.on('data', (chunk) => { if (stderr.length < 16 * 1024) stderr += String(chunk) })
      stream.once('error', fail)
      stream.once('close', (code) => {
        if (settled) return
        if (code === 0) { settled = true; resolve() }
        else fail(Object.assign(new Error(String(stderr || ('上传失败，退出码 ' + code)).trim()), { statusCode: 400 }))
      })
      req.once('aborted', () => fail(Object.assign(new Error('上传已取消'), { statusCode: 499 })))
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > maxUploadBytes) {
          fail(Object.assign(new Error('文件过大，最大支持 2GB'), { statusCode: 413 }))
        }
      })
      if (req.aborted || req.destroyed) {
        fail(Object.assign(new Error('上传已取消'), { statusCode: 499 }))
        return
      }
      req.pipe(stream)
    })
    if (req.aborted) {
      cleanupTemp()
      throw Object.assign(new Error('上传已取消'), { statusCode: 499 })
    }
    const move = await state.pool.exec(
      target,
      'cd -- ' + remoteCdTarget(dir) + ' && mv -f -- ' + quoteShellArg(temporary) + ' ' + quoteShellArg(cleanName),
      { timeoutMs: 15000 },
    )
    if (move.code !== 0) {
      cleanupTemp()
      throw Object.assign(new Error(String(move.stderr || '保存上传文件失败').trim()), { statusCode: 400 })
    }
    return { path: remoteDest, name: cleanName, size }
  }

  const deleteHostPath = async (hostId, inputPath) => {
    const target = resolveHostTarget(hostId)
    const raw = String(inputPath ?? '')
    if (raw.trim() === '' || raw === '~' || raw === '/' || /^[A-Za-z]:[\\/]?$/.test(raw)) {
      throw Object.assign(new Error('不能删除根目录或空路径'), { statusCode: 400 })
    }
    const container = parseContainerPath(raw)
    if (container) {
      if (container.path === '/') throw Object.assign(new Error('不能删除容器根目录'), { statusCode: 400 })
      const rootPrefix = await resolveContainerRoot(target, container.containerId)
      if (rootPrefix !== null) {
        try {
          const mapped = mapContainerProcPath(rootPrefix, container.path)
          const sftpDel = await state.pool.withSftp(target, (sftp, entry) => sftpDeleteFast(sftp, entry, mapped))
          if (sftpDel !== null && sftpDel.handled) {
            return { path: container.prefix, name: path.posix.basename(container.path) }
          }
        } catch {
          dropContainerRoot(target, container.containerId)
        }
      }
      const result = await containerExec(target, container.containerId, 'rm -rf -- ' + quoteShellArg(container.path), { timeoutMs: 60000 })
      if (result.code !== 0) throw Object.assign(new Error(String(result.stderr || '删除容器文件失败').trim()), { statusCode: 400 })
      return { path: container.prefix, name: path.posix.basename(container.path) }
    }
    if (target.kind === 'local') {
      const resolved = localPathFromInput(raw)
      if (resolved === path.parse(resolved).root) {
        throw Object.assign(new Error('不能删除根目录'), { statusCode: 400 })
      }
      const stat = await fs.promises.lstat(resolved)
      await fs.promises.rm(resolved, { recursive: stat.isDirectory() || stat.isSymbolicLink(), force: true })
      return { path: resolved, name: path.basename(resolved) }
    }
    const sftpDel = await state.pool.withSftp(target, (sftp, entry) => sftpDeleteFast(sftp, entry, raw))
    if (sftpDel !== null && sftpDel.handled) {
      return { path: sftpDel.path, name: sftpDel.name }
    }
    const result = await state.pool.exec(target, 'rm -rf -- ' + remoteCdTarget(raw), { timeoutMs: 60000 })
    if (result.code !== 0) {
      throw Object.assign(new Error(String(result.stderr || '删除失败').trim()), { statusCode: 400 })
    }
    return { path: raw, name: path.posix.basename(raw.replace(/\/+$/, '')) }
  }

  const readHostFile = async (hostId, inputPath) => {
    const target = resolveHostTarget(hostId)
    const raw = String(inputPath ?? '')
    if (raw.trim() === '') throw Object.assign(new Error('缺少文件路径'), { statusCode: 400 })
    const container = parseContainerPath(raw)
    if (container) {
      const rootPrefix = await resolveContainerRoot(target, container.containerId)
      if (rootPrefix !== null) {
        try {
          const mapped = mapContainerProcPath(rootPrefix, container.path)
          const sftpResult = await state.pool.withSftp(
            target,
            (sftp, entry) => sftpReadTextFile(sftp, entry, mapped, MAX_TEXT_BYTES, 20000),
          )
          if (sftpResult !== null) {
            return { path: container.prefix, name: path.posix.basename(container.path), size: sftpResult.size, text: sftpResult.text }
          }
        } catch (error) {
          if (error && error.statusCode !== 403 && error.statusCode !== 404) throw error
          dropContainerRoot(target, container.containerId)
        }
      }
      const pathExpr = quoteShellArg(container.path)
      // Single docker exec: stat size, probe first 8KB for NUL bytes, and emit body.
      const readCmd = `if [ ! -e ${pathExpr} ]; then printf 'ERR:404\\n'; elif [ ! -f ${pathExpr} ]; then printf 'ERR:400\\n'; else s=$(stat -c %s ${pathExpr} 2>/dev/null || stat -f %z ${pathExpr} 2>/dev/null || wc -c < ${pathExpr} 2>/dev/null); if [ -z "$s" ]; then printf 'ERR:SIZE\\n'; elif [ "$s" -gt ${MAX_TEXT_BYTES} ]; then printf 'ERR:413\\n'; else a=$(head -c 8192 -- ${pathExpr} 2>/dev/null | wc -c | tr -d ' '); b=$(head -c 8192 -- ${pathExpr} 2>/dev/null | tr -d '\\0' | wc -c | tr -d ' '); if [ "$a" -ne "$b" ]; then printf 'ERR:400BIN\\n'; else printf 'OK:%s\\n' "$s"; cat -- ${pathExpr}; fi; fi; fi`
      const result = await containerExec(target, container.containerId, readCmd, { timeoutMs: 20000, maxBytes: MAX_TEXT_BYTES + 64 })
      const rawOut = String(result.stdout || '')
      const nl = rawOut.indexOf('\n')
      const header = (nl >= 0 ? rawOut.slice(0, nl) : rawOut).replace(/\r$/, '').trim()
      if (header === 'ERR:404') throw Object.assign(new Error('容器文件不存在'), { statusCode: 404 })
      if (header === 'ERR:400') throw Object.assign(new Error('不是普通文件'), { statusCode: 400 })
      if (header === 'ERR:413') throw Object.assign(new Error('文件过大，无法在面板中查看'), { statusCode: 413 })
      if (header === 'ERR:400BIN') throw Object.assign(new Error('二进制文件，无法以文本方式查看'), { statusCode: 400 })
      const sizeMatch = header.match(/^OK:(\d+)$/)
      if (sizeMatch === null) throw Object.assign(new Error(String(result.stderr || '读取容器文件失败').trim()), { statusCode: 400 })
      const size = Number(sizeMatch[1])
      if (size > MAX_TEXT_BYTES) throw Object.assign(new Error('文件过大，无法在面板中查看'), { statusCode: 413 })
      const text = nl >= 0 ? rawOut.slice(nl + 1) : ''
      if (text.includes('\0')) throw Object.assign(new Error('二进制文件，无法以文本方式查看'), { statusCode: 400 })
      return { path: container.prefix, name: path.posix.basename(container.path), size, text }
    }
    if (target.kind === 'local') {
      const resolved = localPathFromInput(raw)
      const stat = await fs.promises.stat(resolved)
      if (!stat.isFile()) throw Object.assign(new Error('不是普通文件'), { statusCode: 400 })
      if (stat.size > MAX_TEXT_BYTES) throw Object.assign(new Error('文件过大，无法在面板中查看'), { statusCode: 413 })
      const buffer = await fs.promises.readFile(resolved)
      if (buffer.includes(0)) throw Object.assign(new Error('二进制文件，无法以文本方式查看'), { statusCode: 400 })
      return { path: resolved, name: path.basename(resolved), size: stat.size, text: buffer.toString('utf8') }
    }
    const sftpResult = await state.pool.withSftp(
      target,
      (sftp, entry) => sftpReadTextFile(sftp, entry, raw, MAX_TEXT_BYTES, 20000),
    )
    if (sftpResult !== null) return sftpResult
    const pathExpr = remoteCdTarget(raw)
    const probeCmd = `if [ ! -e ${pathExpr} ]; then echo "ERR:404"; elif [ ! -f ${pathExpr} ]; then echo "ERR:400"; else s=$(stat -c %s ${pathExpr} 2>/dev/null || stat -f %z ${pathExpr} 2>/dev/null || wc -c < ${pathExpr} 2>/dev/null); a=$(head -c 8192 -- ${pathExpr} 2>/dev/null | wc -c | tr -d ' '); b=$(head -c 8192 -- ${pathExpr} 2>/dev/null | tr -d '\\0' | wc -c | tr -d ' '); if [ "$a" -ne "$b" ]; then echo "ERR:400BIN"; else echo "OK:$s"; fi; fi`
    const sizeResult = await state.pool.exec(target, probeCmd, { timeoutMs: 15000 })
    const probeLine = String(sizeResult.stdout || '').trim().split(/\r?\n/)[0] || ''
    if (probeLine === 'ERR:404') throw Object.assign(new Error('远程文件不存在'), { statusCode: 404 })
    if (probeLine === 'ERR:400') throw Object.assign(new Error('不是普通文件'), { statusCode: 400 })
    if (probeLine === 'ERR:400BIN') throw Object.assign(new Error('二进制文件，无法以文本方式查看'), { statusCode: 400 })
    const sizeMatch = probeLine.match(/^OK:(\d+)$/)
    if (sizeMatch === null) throw Object.assign(new Error(String(sizeResult.stderr || '无法读取文件大小').trim()), { statusCode: 400 })
    const size = Number(sizeMatch[1])
    if (size > MAX_TEXT_BYTES) throw Object.assign(new Error('文件过大，无法在面板中查看'), { statusCode: 413 })
    const result = await state.pool.exec(target, 'cat -- ' + pathExpr, { timeoutMs: 20000, maxBytes: MAX_TEXT_BYTES + 1 })
    if (result.code !== 0) throw Object.assign(new Error(String(result.stderr || '读取文件失败').trim()), { statusCode: 400 })
    const text = String(result.stdout || '')
    if (text.includes('\0')) throw Object.assign(new Error('二进制文件，无法以文本方式查看'), { statusCode: 400 })
    return { path: raw, name: path.posix.basename(raw.replace(/\/+$/, '')), size, text }
  }

  const writeHostFile = async (hostId, inputPath, content) => {
    const target = resolveHostTarget(hostId)
    const raw = String(inputPath ?? '')
    const text = String(content === undefined || content === null ? '' : content)
    if (raw.trim() === '') throw Object.assign(new Error('缺少文件路径'), { statusCode: 400 })
    if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) throw Object.assign(new Error('文件过大'), { statusCode: 413 })
    const container = parseContainerPath(raw)
    if (container) {
      if (container.path === '/') throw Object.assign(new Error('不能写入容器根目录'), { statusCode: 400 })
      const rootPrefix = await resolveContainerRoot(target, container.containerId)
      if (rootPrefix !== null) {
        try {
          const mapped = mapContainerProcPath(rootPrefix, container.path)
          const sftpResult = await state.pool.withSftp(
            target,
            (sftp, entry) => sftpWriteTextFile(sftp, entry, mapped, text, 20000),
          )
          if (sftpResult !== null) {
            return { path: container.prefix, name: path.posix.basename(container.path), size: sftpResult.size }
          }
        } catch (error) {
          if (error && error.statusCode !== 403 && error.statusCode !== 404) throw error
          dropContainerRoot(target, container.containerId)
        }
      }
      return uploadContainerFile(
        target,
        container.containerId,
        path.posix.dirname(container.path),
        path.posix.basename(container.path),
        Readable.from([Buffer.from(text, 'utf8')]),
        MAX_TEXT_BYTES,
        true,
        20000,
      )
    }
    if (target.kind === 'local') {
      const resolved = localPathFromInput(raw)
      try {
        const stat = await fs.promises.stat(resolved)
        if (!stat.isFile()) throw Object.assign(new Error('不是普通文件'), { statusCode: 400 })
      } catch (error) {
        if (!error || error.code !== 'ENOENT') throw error
        await fs.promises.mkdir(path.dirname(resolved), { recursive: true })
      }
      await fs.promises.writeFile(resolved, text, 'utf8')
      return { path: resolved, name: path.basename(resolved), size: Buffer.byteLength(text, 'utf8') }
    }
    const sftpResult = await state.pool.withSftp(
      target,
      (sftp, entry) => sftpWriteTextFile(sftp, entry, raw, text, 20000),
    )
    if (sftpResult !== null) return sftpResult
    const pathExpr = remoteCdTarget(raw)
    const tmpSuffix = '.save-' + crypto.randomBytes(4).toString('hex')
    const tmpExpr = remoteCdTarget(raw + tmpSuffix)
    const cleanupTemp = () => {
      state.pool.exec(target, 'rm -f -- ' + tmpExpr, { timeoutMs: 5000 }).catch(() => {})
    }
    const writeCmd = 'cat > ' + tmpExpr
    const stream = await state.pool.execStream(target, writeCmd)
    let stderr = ''
    await new Promise((resolve, reject) => {
      let settled = false
      const fail = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try { stream.signal('TERM') } catch { /* ignore */ }
        try { stream.close() } catch { /* ignore */ }
        cleanupTemp()
        reject(error)
      }
      const timer = setTimeout(() => {
        fail(Object.assign(new Error('保存文件超时'), { statusCode: 504 }))
      }, 20000)
      stream.stderr.on('data', (chunk) => { if (stderr.length < 16 * 1024) stderr += String(chunk) })
      stream.once('error', fail)
      stream.once('close', (code) => {
        if (settled) return
        clearTimeout(timer)
        if (code === 0) { settled = true; resolve() }
        else fail(Object.assign(new Error(String(stderr || ('保存失败，退出码 ' + code)).trim()), { statusCode: 400 }))
      })
      stream.end(Buffer.from(text, 'utf8'))
    })
    const moveCmd = `target=${pathExpr}; tmp=${tmpExpr}; if [ -e "$target" ]; then mode=$(stat -c %a -- "$target" 2>/dev/null || stat -f %Lp "$target" 2>/dev/null || true); if [ -n "$mode" ]; then chmod "$mode" "$tmp" 2>/dev/null || true; fi; fi; mv -f -- "$tmp" "$target"`
    const move = await state.pool.exec(target, moveCmd, { timeoutMs: 15000 })
    if (move.code !== 0) {
      cleanupTemp()
      throw Object.assign(new Error(String(move.stderr || '保存文件失败').trim()), { statusCode: 400 })
    }
    return { path: raw, name: path.posix.basename(raw.replace(/\/+$/, '')), size: Buffer.byteLength(text, 'utf8') }
  }

  const createHostEntry = async (hostId, inputPath, inputName, inputType) => {
    const target = resolveHostTarget(hostId)
    const cleanName = String(inputName || '').trim()
    if (cleanName === '' || cleanName === '.' || cleanName === '..' || /[\\/\0\r\n]/.test(cleanName)) {
      throw Object.assign(new Error('名称无效'), { statusCode: 400 })
    }
    const type = inputType === 'dir' ? 'dir' : 'file'
    const rawDir = String(inputPath || '').trim()
    const container = parseContainerPath(rawDir)
    if (container) {
      const destination = path.posix.join(container.path === '/' ? '/' : container.path, cleanName)
      const rootPrefix = await resolveContainerRoot(target, container.containerId)
      if (rootPrefix !== null) {
        try {
          const mappedDir = mapContainerProcPath(rootPrefix, container.path)
          const sftpResult = await state.pool.withSftp(
            target,
            (sftp, entry) => sftpCreateEntry(sftp, entry, mappedDir, cleanName, type),
          )
          if (sftpResult !== null) {
            return { path: containerPath(container.containerId, destination), name: cleanName, type }
          }
        } catch (error) {
          if (error && error.statusCode === 409) throw error
          dropContainerRoot(target, container.containerId)
        }
      }
      const destinationArg = quoteShellArg(destination)
      const createCommand = type === 'dir' ? 'mkdir -- ' + destinationArg : ': > ' + destinationArg
      const result = await containerExec(
        target,
        container.containerId,
        `if [ -e ${destinationArg} ]; then echo "目标已存在" >&2; exit 17; fi && ${createCommand}`,
        { timeoutMs: 15000 },
      )
      if (result.code !== 0) {
        throw Object.assign(new Error(String(result.stderr || '创建容器文件失败').trim()), { statusCode: result.code === 17 ? 409 : 400 })
      }
      return { path: containerPath(container.containerId, destination), name: cleanName, type }
    }
    if (target.kind === 'local') {
      const base = rawDir === '' || rawDir === '~'
        ? os.homedir()
        : rawDir.startsWith('~/')
          ? path.join(os.homedir(), rawDir.slice(2))
          : rawDir
      const resolved = path.resolve(base)
      const stat = await fs.promises.stat(resolved)
      if (!stat.isDirectory()) throw Object.assign(new Error('当前路径不是目录'), { statusCode: 400 })
      const destination = path.join(resolved, cleanName)
      try {
        if (type === 'dir') await fs.promises.mkdir(destination)
        else await fs.promises.writeFile(destination, '', { flag: 'wx' })
      } catch (error) {
        if (error && error.code === 'EEXIST') throw Object.assign(new Error('目标已存在'), { statusCode: 409 })
        throw error
      }
      return { path: destination, name: cleanName, type }
    }
    const dir = rawDir === '' ? '~' : rawDir
    const sftpResult = await state.pool.withSftp(
      target,
      (sftp, entry) => sftpCreateEntry(sftp, entry, dir, cleanName, type),
    )
    if (sftpResult !== null) return sftpResult
    const nameArg = quoteShellArg(cleanName)
    const createCmd = type === 'dir' ? 'mkdir -- ' + nameArg : ': > ' + nameArg
    const command = 'cd -- ' + remoteCdTarget(dir) + ' && if [ -e ' + nameArg + ' ]; then echo "目标已存在" >&2; exit 17; fi && ' + createCmd
    const result = await state.pool.exec(target, command, { timeoutMs: 15000 })
    if (result.code !== 0) throw Object.assign(new Error(String(result.stderr || '创建失败').trim()), { statusCode: result.code === 17 ? 409 : 400 })
    return { path: (dir.replace(/\/+$/, '') || '') + '/' + cleanName, name: cleanName, type }
  }

  const localPathFromInput = (raw) => {
    const text = String(raw ?? '')
    if (text.trim() === '' || text === '~') return os.homedir()
    if (text.startsWith('~/')) return path.resolve(path.join(os.homedir(), text.slice(2)))
    return path.resolve(text)
  }
  const isLocalRootPath = (value) => String(value) === path.parse(String(value)).root
  const isDirectoryStats = (stats) => ((Number(stats && stats.mode) || 0) & 0o170000) === 0o040000
  const normalizeRemotePath = (raw) => {
    const text = String(raw ?? '')
    if (text.trim() === '') return ''
    if (!text.startsWith('/')) throw Object.assign(new Error('路径必须是绝对路径'), { statusCode: 400 })
    return text === '/' ? '/' : path.posix.normalize(text)
  }
  const hostPathFor = (info, innerPath) => info.container
    ? containerPath(info.container.containerId, innerPath)
    : innerPath
  const isLocalHostEntry = (target, container) => target.kind === 'local' && !container
  const hostParentPath = (target, value, isContainer = false) => (!isContainer && target.kind === 'local') ? path.dirname(value) : path.posix.dirname(value)
  const hostJoinPath = (target, dir, name, isContainer = false) => (!isContainer && target.kind === 'local') ? path.join(dir, name) : path.posix.join(dir, name)
  const hostBaseName = (target, value, isContainer = false) => (!isContainer && target.kind === 'local') ? path.basename(value) : path.posix.basename(value)
  const localPathInside = (parent, child) => {
    const relative = path.relative(parent, child)
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
  }
  const inspectHostEntry = async (target, raw) => {
    const container = parseContainerPath(raw)
    if (container) {
      const rootPrefix = await resolveContainerRoot(target, container.containerId)
      if (rootPrefix !== null) {
        try {
          const mapped = mapContainerProcPath(rootPrefix, container.path)
          const stats = await state.pool.withSftp(target, (sftp) => sftpStatPath(sftp, mapped))
          if (stats !== null) {
            return { container, path: container.path, exists: true, type: isDirectoryStats(stats) ? 'dir' : 'file' }
          }
        } catch (error) {
          // On `/proc/<pid>/root`, ENOENT (404) can also mean stale PID after container restart;
          // invalidate cache and fall back to containerExec so we never falsely report missing.
          dropContainerRoot(target, container.containerId)
        }
      }
      const query = quoteShellArg(container.path)
      const result = await containerExec(
        target,
        container.containerId,
        `if [ -d ${query} ]; then echo dir; elif [ -e ${query} ] || [ -L ${query} ]; then echo file; else echo missing; fi`,
        { timeoutMs: 15000 },
      )
      if (result.code !== 0) {
        throw Object.assign(new Error(String(result.stderr || '读取容器路径状态失败').trim()), { statusCode: 400 })
      }
      const type = String(result.stdout || '').trim().split(/\r?\n/).pop() || 'missing'
      return { container, path: container.path, exists: type !== 'missing', type }
    }
    if (target.kind === 'local') {
      if (String(raw || '').trim() === '') throw Object.assign(new Error('路径不能为空'), { statusCode: 400 })
      const resolved = localPathFromInput(raw)
      try {
        const stats = await fs.promises.lstat(resolved)
        return { path: resolved, exists: true, type: stats.isDirectory() ? 'dir' : stats.isSymbolicLink() ? 'link' : 'file' }
      } catch (error) {
        if (error && error.code === 'ENOENT') return { path: resolved, exists: false, type: 'missing' }
        throw error
      }
    }
    const remote = normalizeRemotePath(raw)
    if (remote === '') throw Object.assign(new Error('路径不能为空'), { statusCode: 400 })
    try {
      const stats = await state.pool.withSftp(target, (sftp, entry) => sftpStatPath(sftp, remote))
      if (stats !== null) {
        return { path: remote, exists: true, type: isDirectoryStats(stats) ? 'dir' : 'file' }
      }
    } catch (error) {
      if (error && error.statusCode === 404) return { path: remote, exists: false, type: 'missing' }
      // Fall back to a shell probe when this server cannot serve SFTP stat.
    }
    const query = quoteShellArg(remote)
    const result = await state.pool.exec(
      target,
      `if [ -d ${query} ]; then echo dir; elif [ -e ${query} ] || [ -L ${query} ]; then echo file; else echo missing; fi`,
      { timeoutMs: 15000 },
    )
    if (result.code !== 0) {
      throw Object.assign(new Error(String(result.stderr || '读取路径状态失败').trim()), { statusCode: 400 })
    }
    const type = String(result.stdout || '').trim().split(/\r?\n/).pop() || 'missing'
    return { path: remote, exists: type !== 'missing', type }
  }
  const runMoveOrCopy = async (target, containerId, command, options = {}) => {
    const result = containerId
      ? await containerExec(target, containerId, command, { timeoutMs: 30000 })
      : await state.pool.exec(target, command, { timeoutMs: 30000 })
    if (result.code === 17) throw Object.assign(new Error('目标已存在'), { statusCode: 409 })
    if (result.code !== 0) {
      throw Object.assign(new Error(String(result.stderr || (options.copy ? '复制失败' : '重命名失败')).trim()), { statusCode: 400 })
    }
    return result
  }
  const remoteMoveCommand = (source, destination) => {
    const qSource = quoteShellArg(source)
    const qDestination = quoteShellArg(destination)
    return `if [ -e ${qDestination} ] || [ -L ${qDestination} ]; then echo "目标已存在" >&2; exit 17; fi; mv -- ${qSource} ${qDestination}`
  }
  const remoteCopyCommand = (source, destination) => {
    const qSource = quoteShellArg(source)
    const qDestination = quoteShellArg(destination)
    return `if [ -e ${qDestination} ] || [ -L ${qDestination} ]; then echo "目标已存在" >&2; exit 17; fi; cp -a -- ${qSource} ${qDestination} 2>/dev/null || cp -r -- ${qSource} ${qDestination}`
  }
  const renameHostPath = async (hostId, inputPath, inputName) => {
    const target = resolveHostTarget(hostId)
    const raw = String(inputPath ?? '')
    if (raw.trim() === '') throw Object.assign(new Error('缺少源路径'), { statusCode: 400 })
    const newName = String(inputName ?? '')
    if (newName.trim() === '' || newName === '.' || newName === '..' || /[\\/\0\r\n]/.test(newName)) {
      throw Object.assign(new Error('名称无效'), { statusCode: 400 })
    }
    const source = await inspectHostEntry(target, raw)
    if (!source.exists) throw Object.assign(new Error('源文件或目录不存在'), { statusCode: 404 })
    const isRoot = source.container
      ? source.path === '/'
      : target.kind === 'local' ? isLocalRootPath(source.path) : source.path === '/'
    if (isRoot) throw Object.assign(new Error('不能重命名根目录'), { statusCode: 400 })
    const sourceName = hostBaseName(target, source.path, Boolean(source.container))
    if (sourceName === newName) {
      return { path: hostPathFor(source, source.path), name: newName, renamed: false }
    }
    const parent = hostParentPath(target, source.path, Boolean(source.container))
    const destination = hostJoinPath(target, parent, newName, Boolean(source.container))
    const destinationInfo = await inspectHostEntry(target, hostPathFor(source, destination))
    if (destinationInfo.exists) throw Object.assign(new Error('目标已存在'), { statusCode: 409 })
    if (source.container) {
      let moved = false
      const rootPrefix = await resolveContainerRoot(target, source.container.containerId)
      if (rootPrefix !== null) {
        try {
          const mappedSource = mapContainerProcPath(rootPrefix, source.path)
          const mappedDestination = mapContainerProcPath(rootPrefix, destination)
          const sftpResult = await state.pool.withSftp(target, (sftp) => sftpRenameEntry(sftp, mappedSource, mappedDestination))
          if (sftpResult !== null && sftpResult.handled) moved = true
        } catch (error) {
          if (error && error.statusCode === 409) throw error
          dropContainerRoot(target, source.container.containerId)
        }
      }
      if (!moved) await runMoveOrCopy(target, source.container.containerId, remoteMoveCommand(source.path, destination))
    } else if (target.kind === 'local') {
      await fs.promises.rename(source.path, destination)
    } else {
      let moved = false
      try {
        const sftpResult = await state.pool.withSftp(target, (sftp) => sftpRenameEntry(sftp, source.path, destination))
        if (sftpResult !== null && sftpResult.handled) moved = true
      } catch (error) {
        if (error && error.statusCode === 409) throw error
      }
      if (!moved) await runMoveOrCopy(target, '', remoteMoveCommand(source.path, destination))
    }
    return { path: hostPathFor(source, destination), name: newName, renamed: true }
  }
  const pasteHostPaths = async (hostId, body) => {
    const target = resolveHostTarget(hostId)
    const mode = String(body && body.mode || '')
    if (mode !== 'cut' && mode !== 'copy') throw Object.assign(new Error('粘贴模式无效'), { statusCode: 400 })
    const targetDirRaw = String(body && body.targetDir || '')
    if (targetDirRaw.trim() === '') throw Object.assign(new Error('缺少目标目录'), { statusCode: 400 })
    const inputSources = body && body.sources
    if (!Array.isArray(inputSources) || inputSources.length === 0 || inputSources.some((item) => typeof item !== 'string' || item.trim() === '')) {
      throw Object.assign(new Error('剪贴板内容无效'), { statusCode: 400 })
    }
    if (inputSources.length > 1000) throw Object.assign(new Error('一次粘贴的项目过多'), { statusCode: 400 })
    const targetInfo = await inspectHostEntry(target, targetDirRaw)
    if (!targetInfo.exists) throw Object.assign(new Error('目标目录不存在'), { statusCode: 404 })
    if (targetInfo.type !== 'dir') throw Object.assign(new Error('目标不是目录'), { statusCode: 400 })
    const targetContainerId = targetInfo.container ? targetInfo.container.containerId : null
    const targetIsLocal = isLocalHostEntry(target, targetInfo.container)
    const targetDir = targetInfo.path
    const targetKeyPath = targetIsLocal && process.platform === 'win32' ? targetDir.toLowerCase() : targetDir
    const plan = []
    const plannedDestinations = new Set()
    for (const rawSource of inputSources) {
      const source = await inspectHostEntry(target, rawSource)
      if (!source.exists) throw Object.assign(new Error('源文件或目录不存在：' + rawSource), { statusCode: 404 })
      const sourceContainerId = source.container ? source.container.containerId : null
      if (sourceContainerId !== targetContainerId) {
        throw Object.assign(new Error('不能跨主机或跨容器粘贴'), { statusCode: 400 })
      }
      const sourcePath = source.path
      const sourceIsRoot = source.container
        ? sourcePath === '/'
        : target.kind === 'local' ? isLocalRootPath(sourcePath) : sourcePath === '/'
      if (sourceIsRoot) throw Object.assign(new Error('不能粘贴根目录'), { statusCode: 400 })
      const sourceParent = hostParentPath(target, sourcePath, Boolean(source.container))
      const sourceParentKey = targetIsLocal && process.platform === 'win32' ? sourceParent.toLowerCase() : sourceParent
      const sameParent = sourceParentKey === targetKeyPath
      const samePath = sameParent
      if (source.type === 'dir') {
        const nested = targetIsLocal ? localPathInside(sourcePath, targetDir) : isPathInsideOrEqual(sourcePath, targetDir)
        if (nested) throw Object.assign(new Error('不能将文件夹粘贴到自身或其子目录'), { statusCode: 400 })
      }
      if (mode === 'cut' && samePath) {
        plan.push({ source, destination: sourcePath, skipped: true })
        continue
      }
      const baseName = hostBaseName(target, sourcePath, Boolean(source.container))
      let destination = hostJoinPath(target, targetDir, baseName, Boolean(source.container))
      if (mode === 'copy' && sameParent) {
        let found = false
        for (let attempt = 1; attempt <= 1000; attempt += 1) {
          const candidate = hostJoinPath(target, targetDir, copyNameFor(baseName, attempt, source.type === 'dir'), Boolean(source.container))
          const candidateKey = targetIsLocal && process.platform === 'win32' ? candidate.toLowerCase() : candidate
          if (plannedDestinations.has(candidateKey)) continue
          const candidateInfo = await inspectHostEntry(target, hostPathFor(targetInfo, candidate))
          if (!candidateInfo.exists) {
            destination = candidate
            found = true
            break
          }
        }
        if (!found) throw Object.assign(new Error('无法生成可用的副本名称'), { statusCode: 409 })
      } else {
        const destinationKey = targetIsLocal && process.platform === 'win32' ? destination.toLowerCase() : destination
        if (plannedDestinations.has(destinationKey)) throw Object.assign(new Error('目标已存在'), { statusCode: 409 })
        const destinationInfo = await inspectHostEntry(target, hostPathFor(targetInfo, destination))
        if (destinationInfo.exists) throw Object.assign(new Error('目标已存在'), { statusCode: 409 })
      }
      const destinationKey = targetIsLocal && process.platform === 'win32' ? destination.toLowerCase() : destination
      plannedDestinations.add(destinationKey)
      plan.push({ source, destination, skipped: false })
    }
    const results = []
    for (const item of plan) {
      if (item.skipped) {
        results.push({ source: hostPathFor(item.source, item.source.path), destination: hostPathFor(item.source, item.source.path), name: hostBaseName(target, item.source.path, Boolean(item.source.container)), skipped: true })
        continue
      }
      const source = item.source
      const destination = item.destination
      if (source.container) {
        let moved = false
        if (mode === 'cut') {
          const rootPrefix = await resolveContainerRoot(target, source.container.containerId)
          if (rootPrefix !== null) {
            try {
              const mappedSource = mapContainerProcPath(rootPrefix, source.path)
              const mappedDestination = mapContainerProcPath(rootPrefix, destination)
              const sftpResult = await state.pool.withSftp(target, (sftp) => sftpRenameEntry(sftp, mappedSource, mappedDestination))
              if (sftpResult !== null && sftpResult.handled) moved = true
            } catch (error) {
              if (error && error.statusCode === 409) throw error
              dropContainerRoot(target, source.container.containerId)
            }
          }
        }
        if (mode === 'cut' && moved) {
          // SFTP move completed.
        } else if (mode === 'cut') {
          await runMoveOrCopy(target, source.container.containerId, remoteMoveCommand(source.path, destination))
        } else {
          await runMoveOrCopy(target, source.container.containerId, remoteCopyCommand(source.path, destination), { copy: true })
        }
      } else if (target.kind === 'local') {
        if (mode === 'cut') await fs.promises.rename(source.path, destination)
        else await fs.promises.cp(source.path, destination, { recursive: true, force: false, errorOnExist: true })
      } else if (mode === 'cut') {
        let moved = false
        try {
          const sftpResult = await state.pool.withSftp(target, (sftp) => sftpRenameEntry(sftp, source.path, destination))
          if (sftpResult !== null && sftpResult.handled) moved = true
        } catch (error) {
          if (error && error.statusCode === 409) throw error
        }
        if (!moved) await runMoveOrCopy(target, '', remoteMoveCommand(source.path, destination))
      } else {
        await runMoveOrCopy(target, '', remoteCopyCommand(source.path, destination), { copy: true })
      }
      results.push({ source: hostPathFor(source, source.path), destination: hostPathFor(targetInfo, destination), name: hostBaseName(target, destination, Boolean(source.container)) })
    }
    return { mode, results }
  }

  const ensureTerminalBridge = () => {
    const bridgeSource = fileURLToPath(new URL('./ssh-terminal.js', import.meta.url))
    const file = path.join(dshHome(), 'server-monitor', 'terminal-bridge.mjs')
    const body = `await import(${JSON.stringify(pathToFileURL(bridgeSource).href)})\n`
    let current = ''
    try { current = fs.readFileSync(file, 'utf8') } catch { /* write below */ }
    if (current !== body) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, body, { mode: 0o600 })
    }
    return file
  }

  const terminalLauncher = (hostId, inputContainerId) => {
    const target = resolveHostTarget(hostId)
    const containerId = String(inputContainerId || '').trim()
    if (containerId !== '' && !CONTAINER_ID_RE.test(containerId)) {
      throw Object.assign(new Error('容器 ID 或名称无效'), { statusCode: 400 })
    }
    const containerCommand = containerId === '' ? '' : 'docker exec -it ' + containerId + ' ' + TERMINAL_SHELL_COMMAND
    if (target.kind === 'local') return { path: '', local: true, ...(containerCommand ? { command: containerCommand } : {}) }

    // Reuse the collector's target credentials through the stdio SSH bridge,
    // instead of spawning OpenSSH which cannot see manually stored passwords.
    const port = Number(target.port) || 22
    const dir = path.join(dshHome(), 'server-monitor', 'launchers')
    const safe = String(target.host || 'host').replace(/[^A-Za-z0-9_.-]/g, '-')
    const file = path.join(dir, safe + '-' + port + (containerId ? '-c-' + containerId : '') + (process.platform === 'win32' ? '.cmd' : '.sh'))
    const args = bridgeArgs({
      hostId: target.id,
      sshConfigFile: config.sshConfigFile || '',
      containerId,
      timeoutMs: config.connectTimeoutMs || 8000,
      hostKeyPolicy: config.hostKeyPolicy || 'tofu',
    })
    const command = formatBridgeCommand(resolveNodeExecutable(), ensureTerminalBridge(), args, process.platform)
    const body = process.platform === 'win32'
      ? '@echo off\r\n' + command + '\r\n'
      : '#!/bin/sh\nexec ' + command + '\n'
    let unchanged = false
    try {
      unchanged = fs.readFileSync(file, 'utf8') === body
    } catch { /* file does not exist yet */ }
    if (!unchanged) {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(file, body, { mode: process.platform === 'win32' ? undefined : 0o700 })
    }
    const commandLine = /\s/.test(file)
      ? (process.platform === 'win32' ? '"' + file.replace(/"/g, '""') + '"' : "'" + file.replace(/'/g, "'\\''") + "'")
      : file
    return { path: file, local: false, command: commandLine }
  }

  const updateHostConnection = (hostId, body) => {
    const id = String(hostId || '').trim()
    const loaded = loadTargets(config)
    const manualTargets = loadManualTargets().map(toSshTarget)
    const target = mergeTargets(loaded.targets, manualTargets).find((item) => item.id === id)
    if (!target) throw Object.assign(new Error('找不到对应服务器'), { statusCode: 404 })
    if (target.kind === 'local') throw Object.assign(new Error('本机不需要修改连接地址'), { statusCode: 400 })
    const host = normalizeHost(String(body.host || target.host || '').trim())
    const port = Number(body.port) || target.port || 22
    const username = String(body.username || target.username || '').trim()
    const password = String(body.password || '')
    if (!isDialableHost(host) || username === '' || /[\s\r\n\0]/.test(username)) {
      throw Object.assign(new Error('地址或用户名格式无效'), { statusCode: 400 })
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw Object.assign(new Error('端口必须是 1-65535'), { statusCode: 400 })
    }
    let sshConfig = null
    let nextId = id
    if (target.manualId) {
      updateManualTarget(target.manualId, { host, port, username, ...(password !== '' ? { auth: 'password', password } : {}) })
    } else {
      if (target.alias) sshConfig = updateSshHostBlock(target.alias, { host, port, username })
      if (password !== '') {
        const existing = loadManualTargets().find((item) => item.host === host && Number(item.port) === port)
        if (existing) {
          updateManualTarget(existing.id, { username, auth: 'password', password })
          nextId = 'manual:' + existing.id
        } else {
          const created = addManualTarget({ name: target.name || target.alias || host, host, port, username, auth: 'password', password })
          nextId = 'manual:' + created.id
        }
      }
    }
    state.pool.dropTarget(target)
    state.pool.dropTarget({ host, port, username })
    invalidate()
    return { ok: true, id: nextId, sshConfig, host, port, username }
  }

  const appendSshTarget = (body) => {
    const host = normalizeHost(String(body.host || '').trim())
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
    if (state.hostCache) state.hostCache.clear()
    targetMapCache = { at: 0, map: null }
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
              if ((workspace === null || (workspace.local && !workspace.path && !workspace.id)) && workspacePath !== '') {
                const byPath = resolveWorkspacePath(workspacePath)
                if (byPath !== null && (workspace === null || byPath.local === false || byPath.path)) {
                  workspace = byPath
                }
              }
            } catch {
              workspace = null
            }
            if (workspace && workspace.local === false && workspace.path) {
              const remotePath = remotePathForWorkspace(workspace.path)
              if (remotePath !== '') workspace = { ...workspace, remotePath }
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
              if (!res.writableEnded && !res.destroyed) {
                res.write(`event: snapshot\ndata: ${JSON.stringify(initial)}\n\n`)
              }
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
            sendJson(res, 200, snapshot, req)
            return
          }

          if (pathname === `${PREFIX}/api/token`) {
            if (method !== 'GET') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            sendJson(res, 200, { ok: true, token: state.token })
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/terminal-launcher')) {
            if (method !== 'GET') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/terminal-launcher'.length)
            try {
              sendJson(res, 200, { ok: true, ...terminalLauncher(decodeURIComponent(rawId), url.searchParams.get('container') || '') })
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
              sendJson(res, 200, { ok: true, ...(await listHostFiles(decodeURIComponent(rawId), url.searchParams.get('path') || '')) }, req)
            } catch (error) {
              sendJson(res, error.statusCode || 400, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/upload')) {
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/upload'.length)
            try {
              const result = await uploadHostFile(
                decodeURIComponent(rawId),
                url.searchParams.get('path') || '',
                url.searchParams.get('name') || '',
                req,
              )
              sendJson(res, 200, { ok: true, ...result })
            } catch (error) {
              if (!req.readableEnded && !req.destroyed) req.resume()
              sendJson(res, error.statusCode || 400, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/delete')) {
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/delete'.length)
            const body = await readJsonBody(req)
            try {
              const result = await deleteHostPath(decodeURIComponent(rawId), body.path)
              sendJson(res, 200, { ok: true, ...result })
            } catch (error) {
              sendJson(res, error.statusCode || 400, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/create')) {
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/create'.length)
            const body = await readJsonBody(req)
            try {
              sendJson(res, 200, { ok: true, ...(await createHostEntry(decodeURIComponent(rawId), body.path, body.name, body.type)) })
            } catch (error) {
              sendJson(res, error.statusCode || 400, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/rename')) {
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/rename'.length)
            const body = await readJsonBody(req)
            try {
              sendJson(res, 200, { ok: true, ...(await renameHostPath(decodeURIComponent(rawId), body.path, body.newName)) })
            } catch (error) {
              sendJson(res, error.statusCode || 400, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/paste')) {
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/paste'.length)
            const body = await readJsonBody(req)
            try {
              sendJson(res, 200, { ok: true, ...(await pasteHostPaths(decodeURIComponent(rawId), body)) })
            } catch (error) {
              sendJson(res, error.statusCode || 400, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/read')) {
            if (method !== 'GET') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/read'.length)
            try {
              sendJson(res, 200, { ok: true, ...(await readHostFile(decodeURIComponent(rawId), url.searchParams.get('path') || '')) }, req)
            } catch (error) {
              sendJson(res, error.statusCode || 400, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/write')) {
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/write'.length)
            const body = await readJsonBody(req, 8 * 1024 * 1024)
            try {
              sendJson(res, 200, { ok: true, ...(await writeHostFile(decodeURIComponent(rawId), body.path, body.content)) })
            } catch (error) {
              sendJson(res, error.statusCode || 400, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }

          if (pathname.startsWith(`${PREFIX}/api/hosts/`) && pathname.endsWith('/raw')) {
            if (method !== 'GET') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            const rawId = pathname.slice(`${PREFIX}/api/hosts/`.length, -'/raw'.length)
            const target = resolveHostTarget(decodeURIComponent(rawId))
            const rawPath = String(url.searchParams.get('path') || '').trim()
            if (rawPath === '') {
              sendJson(res, 400, { ok: false, error: '缺少文件路径' })
              return
            }
            const container = parseContainerPath(rawPath)
            const name = (container ? path.posix.basename(rawPath) : target.kind === 'local' ? path.basename(rawPath) : path.posix.basename(rawPath)) || 'file'
            if (container) {
              try {
                await serveContainerFile(res, target, container, false)
              } catch (error) {
                if (!res.headersSent) sendJson(res, error.statusCode || 400, { ok: false, error: String(error && error.message ? error.message : error) })
                else res.destroy()
              }
              return
            }
            if (target.kind === 'local') {
              const resolved = localPathFromInput(rawPath)
              let stat
              try { stat = await fs.promises.stat(resolved) } catch {
                sendJson(res, 404, { ok: false, error: '文件不存在' })
                return
              }
              if (!stat.isFile()) {
                sendJson(res, 400, { ok: false, error: '不是普通文件' })
                return
              }
              res.writeHead(200, {
                'content-type': contentTypeFor(name),
                'content-length': String(stat.size),
                'content-disposition': 'inline',
                'cache-control': 'no-store',
              })
              const fileStream = fs.createReadStream(resolved)
              res.once('close', () => { try { fileStream.destroy() } catch { /* ignore */ } })
              fileStream.on('error', () => { try { res.destroy() } catch { /* ignore */ } }).pipe(res)
              return
            }
            const acquired = await state.pool.acquireSftp(target)
            if (acquired !== null) {
              let downloadStream = null
              try {
                const opened = await sftpOpenDownloadStream(acquired.sftp, acquired.entry, rawPath)
                downloadStream = opened.stream
                if (res.destroyed) {
                  try { downloadStream.destroy() } catch { /* ignore */ }
                  acquired.release()
                  return
                }
                const headers = {
                  'content-type': contentTypeFor(name),
                  'content-disposition': 'inline',
                  'cache-control': 'no-store',
                }
                if (opened.size !== null) headers['content-length'] = String(opened.size)
                res.writeHead(200, headers)
                const cleanup = () => {
                  try { downloadStream.destroy() } catch { /* ignore */ }
                  acquired.release()
                }
                res.once('close', cleanup)
                downloadStream.once('close', acquired.release)
                downloadStream.once('error', () => { cleanup(); try { res.destroy() } catch { /* ignore */ } })
                downloadStream.pipe(res)
              } catch (error) {
                if (downloadStream !== null) { try { downloadStream.destroy() } catch { /* ignore */ } }
                acquired.release()
                sendJson(res, error.statusCode || 400, { ok: false, error: String(error && error.message ? error.message : error) })
              }
              return
            }
            const qRawPath = remoteCdTarget(rawPath)
            const probeRaw = await state.pool.exec(
              target,
              `if [ ! -e ${qRawPath} ]; then echo "ERR:404"; elif [ ! -f ${qRawPath} ]; then echo "ERR:400"; elif [ ! -r ${qRawPath} ]; then echo "ERR:403"; else echo "OK"; fi`,
              { timeoutMs: 10000 },
            )
            const rawLine = String(probeRaw.stdout || '').trim().split(/\r?\n/)[0] || ''
            if (rawLine === 'ERR:404') { sendJson(res, 404, { ok: false, error: '文件不存在' }); return }
            if (rawLine === 'ERR:400') { sendJson(res, 400, { ok: false, error: '仅支持预览普通文件' }); return }
            if (rawLine === 'ERR:403') { sendJson(res, 403, { ok: false, error: '没有读取该文件的权限' }); return }
            res.writeHead(200, {
              'content-type': contentTypeFor(name),
              'content-disposition': 'inline',
              'cache-control': 'no-store',
            })
            state.pool.execStream(target, 'cat -- ' + qRawPath)
              .then((stream) => {
                if (res.destroyed) { try { stream.close() } catch { /* ignore */ } return }
                res.once('close', () => { try { stream.close() } catch { /* ignore */ } })
                stream.on('error', () => { try { res.destroy() } catch { /* ignore */ } })
                stream.pipe(res)
              })
              .catch(() => { try { res.destroy() } catch { /* ignore */ } })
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
            const container = parseContainerPath(remotePath)
            const name = (container ? path.posix.basename(remotePath) : target.kind === 'local' ? path.basename(remotePath) : path.posix.basename(remotePath)) || 'download'
            if (container) {
              try {
                await serveContainerFile(res, target, container, true)
              } catch (error) {
                if (!res.headersSent) sendJson(res, error.statusCode || 400, { ok: false, error: String(error && error.message ? error.message : error) })
                else res.destroy()
              }
              return
            }
            if (target.kind === 'local') {
              const resolvedLocal = localPathFromInput(remotePath)
              let stat
              try {
                stat = await fs.promises.stat(resolvedLocal)
              } catch {
                sendJson(res, 404, { ok: false, error: '文件不存在或无法访问' })
                return
              }
              if (stat.isDirectory()) {
                await serveDirectoryArchive(res, target, resolvedLocal, '')
                return
              }
              if (!stat.isFile()) {
                sendJson(res, 400, { ok: false, error: '仅支持下载普通文件或目录' })
                return
              }
              res.writeHead(200, {
                'content-type': 'application/octet-stream',
                'content-length': String(stat.size),
                'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(name),
                'cache-control': 'no-store',
              })
              const fileStream = fs.createReadStream(resolvedLocal)
              res.once('close', () => { try { fileStream.destroy() } catch { /* ignore */ } })
              fileStream.on('error', () => { try { res.destroy() } catch { /* ignore */ } }).pipe(res)
            } else {
              const acquired = await state.pool.acquireSftp(target)
              if (acquired !== null) {
                let downloadStream = null
                try {
                  const opened = await sftpOpenDownloadStream(acquired.sftp, acquired.entry, remotePath)
                  downloadStream = opened.stream
                  if (res.destroyed) {
                    try { downloadStream.destroy() } catch { /* ignore */ }
                    acquired.release()
                    return
                  }
                  const headers = {
                    'content-type': 'application/octet-stream',
                    'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(name),
                    'cache-control': 'no-store',
                  }
                  if (opened.size !== null) headers['content-length'] = String(opened.size)
                  res.writeHead(200, headers)
                  const cleanup = () => {
                    try { downloadStream.destroy() } catch { /* ignore */ }
                    acquired.release()
                  }
                  res.once('close', cleanup)
                  downloadStream.once('close', acquired.release)
                  downloadStream.once('error', () => { cleanup(); try { res.destroy() } catch { /* ignore */ } })
                  downloadStream.pipe(res)
                } catch (error) {
                  if (downloadStream !== null) { try { downloadStream.destroy() } catch { /* ignore */ } }
                  acquired.release()
                  if (error && error.isDirectory) {
                    await serveDirectoryArchive(res, target, error.path || remotePath, '')
                    return
                  }
                  sendJson(res, error.statusCode || 400, { ok: false, error: String(error && error.message ? error.message : error) })
                }
                return
              }
              const qPath = remoteCdTarget(remotePath)
              const probe = await state.pool.exec(
                target,
                `if [ ! -e ${qPath} ]; then echo "ERR:404"; elif [ -d ${qPath} ]; then echo "DIR"; elif [ ! -f ${qPath} ]; then echo "ERR:400"; elif [ ! -r ${qPath} ]; then echo "ERR:403"; else size=$(stat -c %s ${qPath} 2>/dev/null || stat -f %z ${qPath} 2>/dev/null || wc -c < ${qPath} 2>/dev/null); echo "OK:$size"; fi`,
                { timeoutMs: 10000 },
              )
              const line = String(probe.stdout || '').trim().split(/\r?\n/)[0] || ''
              if (line === 'DIR') {
                await serveDirectoryArchive(res, target, remotePath, '')
                return
              }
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
                .then((stream) => {
                  if (res.destroyed) { try { stream.close() } catch { /* ignore */ } return }
                  res.once('close', () => { try { stream.close() } catch { /* ignore */ } })
                  stream.on('error', () => res.destroy())
                  stream.pipe(res)
                })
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
            sendJson(res, 200, details, req)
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
              const transientPool = { exec: (t, cmd, opts) => state.pool.execTransient(t, cmd, opts) }
              const snap = await collectRemote(transientPool, target, { timeoutMs: config.commandTimeoutMs })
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
                state.pool.resetAll()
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
              const removed = deleteManualTarget(id)
              removeManagedSshHost(removed.host, removed.port, removed.username)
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
