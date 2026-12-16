/**
 * Local host metrics.
 *
 * Node gives us CPU, memory and uptime directly. Disks are read with
 * `fs.statfsSync`, which works on every platform Node supports (including
 * Windows drive letters), so no PowerShell/CIM round-trip is needed for the
 * normal refresh path. Volume enumeration is cached because probing a dead
 * mapped drive is the one call that can be slow.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { collectLocalDocker } from './docker.js'
import { collectLocalAccelerators } from './gpu.js'
import { parseNetDev } from './collect-remote.js'
import { collectLocalProcesses } from './processes.js'
import { percent, round1, sleep } from './util.js'

const diskCache = { at: 0, mounts: [], platform: process.platform }
const gpuCache = { at: 0, gpus: [] }

function cpuSnapshot() {
  const cpus = os.cpus()
  let idle = 0
  let total = 0
  for (const cpu of cpus) {
    const t = cpu.times
    idle += t.idle
    total += t.user + t.nice + t.sys + t.idle + t.irq
  }
  return { at: Date.now(), idle, total, cores: cpus.length, model: (cpus[0] && cpus[0].model) || '' }
}

let lastCpu = null

async function sampleCpu() {
  const first = cpuSnapshot()
  let previous = lastCpu
  if (previous === null || first.at - previous.at < 350) {
    // First call (or two requests in quick succession): take a short second
    // sample so a percentage exists without waiting for the next refresh.
    const wait = previous === null ? 180 : Math.max(60, 350 - (first.at - previous.at))
    await sleep(wait)
    const second = cpuSnapshot()
    previous = previous === null ? first : previous
    lastCpu = second
    return finishCpu(previous, second)
  }
  lastCpu = first
  return finishCpu(previous, first)
}

function finishCpu(previous, current) {
  const totalDelta = current.total - previous.total
  const idleDelta = current.idle - previous.idle
  const usage = totalDelta > 0 ? (1 - idleDelta / totalDelta) * 100 : null
  return {
    usage: usage === null ? null : round1(usage),
    cores: current.cores,
    model: current.model,
  }
}

async function statfsMountAsync(mount) {
  try {
    const stats = await Promise.race([
      fs.promises.statfs(mount),
      new Promise((_, reject) => setTimeout(() => reject(new Error('statfs timeout')), 1500)),
    ])
    const total = Number(stats.blocks) * Number(stats.bsize)
    if (!Number.isFinite(total) || total <= 0) return null
    const available = Number(stats.bavail) * Number(stats.bsize)
    const used = Math.max(0, total - available)
    return {
      mount,
      total,
      used,
      free: Math.max(0, available),
      percent: percent(used, total),
    }
  } catch {
    return null
  }
}

function statfsMount(mount) {
  try {
    const stats = fs.statfsSync(mount)
    const total = Number(stats.blocks) * Number(stats.bsize)
    if (!Number.isFinite(total) || total <= 0) return null
    const available = Number(stats.bavail) * Number(stats.bsize)
    const used = Math.max(0, total - available)
    return {
      mount,
      total,
      used,
      free: Math.max(0, available),
      percent: percent(used, total),
    }
  } catch {
    return null
  }
}

async function windowsMounts() {
  const letters = []
  for (let code = 67; code <= 90; code += 1) letters.push(String.fromCharCode(code))
  const results = await Promise.all(letters.map(async (letter) => {
    const mount = `${letter}:`
    const info = await statfsMountAsync(`${mount}\\`)
    if (info !== null) info.mount = mount
    return info
  }))
  return results.filter(Boolean)
}

function decodeMountOctal(value) {
  return String(value || '').replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(Number.parseInt(oct, 8)))
}

async function posixMounts() {
  const seen = new Set()
  const candidates = []
  let table = ''
  try {
    table = fs.readFileSync('/proc/mounts', 'utf8')
  } catch {
    table = ''
  }
  const pseudo = new Set([
    'proc', 'sysfs', 'devtmpfs', 'devpts', 'tmpfs', 'cgroup', 'cgroup2', 'overlay',
    'squashfs', 'ramfs', 'debugfs', 'tracefs', 'securityfs', 'pstore', 'bpf',
    'autofs', 'mqueue', 'hugetlbfs', 'fusectl', 'configfs', 'efivarfs', 'nsfs',
  ])
  for (const line of table.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 3) continue
    const mountPoint = decodeMountOctal(parts[1])
    const fsType = parts[2]
    if (mountPoint.startsWith('/proc') || mountPoint.startsWith('/sys') || mountPoint.startsWith('/dev')) continue
    if (pseudo.has(fsType)) continue
    if (seen.has(mountPoint)) continue
    seen.add(mountPoint)
    candidates.push(mountPoint)
  }
  const mounts = (await Promise.all(candidates.map((mp) => statfsMountAsync(mp)))).filter(Boolean)
  if (mounts.length === 0) {
    const root = await statfsMountAsync('/')
    if (root !== null) mounts.push(root)
  }
  return mounts
}

async function readMounts() {
  const now = Date.now()
  if (diskCache.at !== 0 && now - diskCache.at < 30000) return diskCache.mounts
  const rawMounts = process.platform === 'win32' ? await windowsMounts() : await posixMounts()
  const mounts = rawMounts
    .filter((mount) => mount.percent !== null)
    .sort((a, b) => b.percent - a.percent)
  diskCache.at = now
  diskCache.mounts = mounts
  return mounts
}

function memoryInfo() {
  if (process.platform === 'linux') {
    try {
      const text = fs.readFileSync('/proc/meminfo', 'utf8')
      const values = new Map()
      for (const line of text.split(/\r?\n/)) {
        const match = line.match(/^([A-Za-z_]+):\s+(\d+)/)
        if (match !== null) values.set(match[1], Number(match[2]) * 1024)
      }
      const total = values.get('MemTotal')
      if (total > 0) {
        const available = values.get('MemAvailable')
          ?? ((values.get('MemFree') || 0) + (values.get('Buffers') || 0) + (values.get('Cached') || 0) + (values.get('SReclaimable') || 0))
        const used = Math.max(0, total - available)
        return { total, used, free: Math.max(0, available), percent: percent(used, total) }
      }
    } catch { /* fall back to os.totalmem/freemem */ }
  }
  const total = os.totalmem()
  const free = os.freemem()
  const used = Math.max(0, total - free)
  return { total, used, free, percent: percent(used, total) }
}

function swapInfo() {
  if (process.platform === 'win32') return null
  try {
    const text = fs.readFileSync('/proc/meminfo', 'utf8')
    const read = (name) => {
      const match = text.match(new RegExp(`^${name}:\\s+(\\d+)\\s+kB`, 'm'))
      return match === null ? null : Number(match[1]) * 1024
    }
    const total = read('SwapTotal')
    const free = read('SwapFree')
    if (total === null || free === null || total <= 0) return null
    const used = Math.max(0, total - free)
    return { total, used, free, percent: percent(used, total) }
  } catch {
    return null
  }
}

function osName() {
  try {
    if (process.platform === 'win32') return os.version() || 'Windows'
    if (process.platform === 'darwin') return `macOS ${os.release()}`
    const pretty = fs.readFileSync('/etc/os-release', 'utf8').match(/^PRETTY_NAME="?([^"\n]+)"?/m)
    if (pretty !== null) return pretty[1]
  } catch {
    /* fall through */
  }
  return `${os.type()} ${os.release()}`.trim()
}

function systemMountName(mounts) {
  if (process.platform === 'win32') {
    const systemDrive = String(process.env.SystemDrive || 'C:').replace(/\\$/, '').toUpperCase()
    return mounts.find((mount) => String(mount.mount || '').toUpperCase() === systemDrive) || mounts[0]
  }
  return mounts.find((mount) => mount.mount === '/') || mounts[0]
}

/** Accelerators (GPU/NPU/DCU) on the local host, cached briefly. */
async function collectLocalGpus() {
  if (gpuCache.at !== 0 && Date.now() - gpuCache.at < 8000) return gpuCache.gpus
  const { cards } = await collectLocalAccelerators({ withProcesses: false })
  gpuCache.at = Date.now()
  gpuCache.gpus = cards
  return gpuCache.gpus
}

/**
 * On-demand detailed view for local host: top system processes and
 * accelerator (GPU/NPU/DCU) memory processes.
 */
export async function collectLocalDetails() {
  const [processes, acc, docker] = await Promise.all([
    collectLocalProcesses(),
    collectLocalAccelerators({ withProcesses: true }),
    collectLocalDocker(),
  ])
  gpuCache.at = Date.now()
  gpuCache.gpus = acc.cards
  return {
    processes,
    accelerators: acc.cards,
    acceleratorProcesses: acc.processes,
    docker,
    sampledAt: Date.now(),
  }
}

let lastLocalNet = null

function localNetworkInfo() {
  if (process.platform !== 'linux') return null
  try {
    const raw = fs.readFileSync('/proc/net/dev', 'utf8')
    const cur = parseNetDev(raw)
    if (!cur) return null
    const now = Date.now()
    if (lastLocalNet && now > lastLocalNet.at) {
      const dt = (now - lastLocalNet.at) / 1000
      if (dt > 0 && cur.rxBytes >= lastLocalNet.rxBytes && cur.txBytes >= lastLocalNet.txBytes) {
        cur.rxBps = Math.round((cur.rxBytes - lastLocalNet.rxBytes) / dt)
        cur.txBps = Math.round((cur.txBytes - lastLocalNet.txBytes) / dt)
      }
    }
    lastLocalNet = { at: now, rxBytes: cur.rxBytes, txBytes: cur.txBytes }
    return cur
  } catch {
    return null
  }
}

/**
 * @returns {Promise<object>} a sanitized snapshot for the local machine
 */
export async function collectLocal() {
  const [cpu, mounts, gpus] = await Promise.all([
    sampleCpu(),
    readMounts(),
    collectLocalGpus(),
  ])
  const primary = systemMountName(mounts)
  const peak = mounts.reduce((worst, mount) => (
    worst === undefined || mount.percent > worst.percent ? mount : worst
  ), undefined)

  return {
    hostname: os.hostname(),
    osName: osName(),
    kernel: os.release(),
    arch: os.arch(),
    platform: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux',
    cpu,
    memory: memoryInfo(),
    swap: swapInfo(),
    gpus,
    disk: {
      percent: peak === undefined ? null : peak.percent,
      mount: peak === undefined ? '' : peak.mount,
      used: peak === undefined ? null : peak.used,
      total: peak === undefined ? null : peak.total,
      root: primary === undefined
        ? null
        : { mount: primary.mount, percent: primary.percent, used: primary.used, total: primary.total },
      mounts: mounts.slice(0, 8).map(({ mount, percent: p, used, total }) => ({ mount, percent: p, used, total })),
    },
    load: process.platform === 'win32' ? null : os.loadavg().map((value) => round1(value)),
    network: localNetworkInfo(),
    uptime: Math.round(os.uptime()),
    latencyMs: 0,
    sampledAt: Date.now(),
  }
}

/** Exposed for the standalone test server. */
export const __test = { statfsMount, readMounts, path }
