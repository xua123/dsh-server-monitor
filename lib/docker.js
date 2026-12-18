/**
 * Docker images and containers for the on-demand details drawer.
 *
 * Everything here is read-only. Mutating actions are executed by the Host
 * endpoint after validating the target against the last collected snapshot.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

function splitImages(text) {
  const images = []
  for (const line of String(text || '').split(/\r?\n/)) {
    if (line.trim() === '') continue
    const fields = line.split('\t')
    if (fields.length < 5) continue
    images.push({
      repository: fields[0] === '<none>' ? '' : fields[0],
      tag: fields[1] === '<none>' ? '' : fields[1],
      id: fields[2],
      shortId: fields[2].replace(/^sha256:/, '').slice(0, 12),
      size: fields[3],
      created: fields[4],
    })
    if (images.length >= 80) break
  }
  return images
}

function splitContainers(text) {
  const containers = []
  for (const line of String(text || '').split(/\r?\n/)) {
    if (line.trim() === '') continue
    const fields = line.split('\t')
    if (fields.length < 5) continue
    const entry = {
      id: fields[0],
      shortId: fields[0].slice(0, 12),
      name: fields[1],
      image: fields[2],
      status: fields[3],
      ports: fields[4] === '<no value>' ? '' : fields[4],
      networks: fields[5] === '<no value>' ? '' : (fields[5] || ''),
    }
    if (fields.length >= 7 && fields[6] && fields[6] !== '<no value>') {
      entry._state = fields[6].trim().toLowerCase()
    }
    containers.push(entry)
    if (containers.length >= 160) break
  }
  return containers
}

/**
 * Parse the `DOCKER` section emitted by REMOTE_DETAILS_SCRIPT / REMOTE_DOCKER_SCRIPT.
 * Supports both legacy 3-part format (`::IMAGES_END` + `::RUNNING_END`) and the
 * single-call combined `docker ps -a` format (`::CONTAINERS_ALL`).
 */
export function attachContainerImageIds(result) {
  const byRef = new Map()
  for (const image of result.images) {
    if (image.repository === '') continue
    const full = `${image.repository}:${image.tag}`.toLowerCase()
    byRef.set(full, image.id)
    const bare = image.repository.toLowerCase()
    if (image.tag === 'latest' || !byRef.has(bare)) {
      byRef.set(bare, image.id)
    }
  }
  for (const container of [...result.running, ...result.stopped]) {
    const ref = String(container.image || '').toLowerCase()
    const normalized = ref.replace(/^sha256:/, '')
    const byId = normalized === ''
      ? undefined
      : result.images.find((image) => {
        const imgId = String(image.id || '').toLowerCase().replace(/^sha256:/, '')
        return imgId !== '' && (normalized.startsWith(imgId) || imgId.startsWith(normalized))
      })
    container.imageId = byRef.get(ref) || (byId && byId.id) || (ref.startsWith('sha256:') ? ref : '')
  }
  return result
}

export function parseDockerSection(text) {
  const result = { available: false, images: [], running: [], stopped: [] }
  let phase = 'images'
  let lines = []
  const finish = () => {
    if (phase === 'images') result.images = splitImages(lines.join('\n'))
    else if (phase === 'running') result.running = splitContainers(lines.join('\n')).slice(0, 80)
    else if (phase === 'all') {
      for (const item of splitContainers(lines.join('\n'))) {
        const state = item._state || ''
        delete item._state
        const isRunning = state !== ''
          ? (state === 'running' || state === 'restarting' || state === 'paused')
          : /^up\b/i.test(item.status)
        if (isRunning) {
          if (result.running.length < 80) result.running.push(item)
        } else if (result.stopped.length < 80) {
          result.stopped.push(item)
        }
      }
    } else {
      result.stopped = splitContainers(lines.join('\n')).slice(0, 80)
    }
    lines = []
  }
  for (const rawLine of String(text == null ? '' : text).split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '')
    const marker = line.trim()
    if (marker === 'OK') {
      result.available = true
      continue
    }
    if (marker === '::IMAGES_END') {
      finish()
      phase = 'running'
      continue
    }
    if (marker === '::CONTAINERS_ALL') {
      finish()
      phase = 'all'
      continue
    }
    if (marker === '::RUNNING_END') {
      finish()
      phase = 'stopped'
      continue
    }
    if (result.available) lines.push(line)
  }
  finish()
  return attachContainerImageIds(result)
}

/** Read images and containers on the local machine (best effort). */
export async function collectLocalDocker() {
  const imageFormat = '{{.Repository}}\t{{.Tag}}\t{{.ID}}\t{{.Size}}\t{{.CreatedSince}}'
  const containerFormat = '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}\t{{.Networks}}'
  const run = async (args) => {
    try {
      const { stdout } = await execFileAsync('docker', args, { timeout: 8000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 })
      return { ok: true, stdout }
    } catch {
      return { ok: false, stdout: '' }
    }
  }
  const [imagesRes, runningRes, stoppedRes] = await Promise.all([
    run(['images', '--format', imageFormat]),
    run(['ps', '--format', containerFormat]),
    run(['ps', '-a', '--filter', 'status=exited', '--filter', 'status=created', '--filter', 'status=dead', '--format', containerFormat]),
  ])
  if (!imagesRes.ok && !runningRes.ok && !stoppedRes.ok) {
    return { available: false, images: [], running: [], stopped: [] }
  }
  return attachContainerImageIds({
    available: true,
    images: splitImages(imagesRes.stdout),
    running: splitContainers(runningRes.stdout),
    stopped: splitContainers(stoppedRes.stdout),
  })
}

/** Validate a Docker id/name before it is interpolated into a shell command. */
export function isSafeDockerRef(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@-]*$/.test(value)
}

/** Prefer `repository:tag` for image commands so other tags of the same image survive. */
export function dockerImageCommandRef(image) {
  const repoTag = image && image.repository && image.tag && image.repository !== '<none>' && image.tag !== '<none>'
    ? `${image.repository}:${image.tag}`
    : ''
  return repoTag && isSafeDockerRef(repoTag) ? repoTag : (image && image.id) || ''
}

function inspectPorts(ports) {
  const out = []
  for (const [containerPort, bindings] of Object.entries(ports || {})) {
    if (!Array.isArray(bindings) || bindings.length === 0) {
      out.push(containerPort)
      continue
    }
    for (const binding of bindings) {
      const host = binding.HostIp && binding.HostIp !== '0.0.0.0' ? binding.HostIp : ''
      out.push(`${host ? host + ':' : ''}${binding.HostPort || ''}->${containerPort}`)
    }
  }
  return out
}

function maskEnv(list) {
  return (Array.isArray(list) ? list : []).slice(0, 60).map((entry) => {
    const text = String(entry)
    const index = text.indexOf('=')
    if (index < 0) return text
    const key = text.slice(0, index)
    const value = text.slice(index + 1)
    if (/pass(word)?|secret|token|api[_-]?key|credential|auth/i.test(key)) return `${key}=***`
    return `${key}=${value}`
  })
}

/** Convert `docker inspect` JSON into a small, secret-free summary. */
export function summarizeDockerInspect(raw) {
  const parsed = JSON.parse(String(raw || ''))
  const info = Array.isArray(parsed) ? parsed[0] : parsed
  if (info === null || typeof info !== 'object') throw new Error('Docker inspect 返回为空')
  const state = info.State || {}
  const config = info.Config || {}
  const host = info.HostConfig || {}
  const settings = info.NetworkSettings || {}
  return {
    id: String(info.Id || ''),
    shortId: String(info.Id || '').slice(0, 12),
    name: String(info.Name || '').replace(/^\//, ''),
    image: String(config.Image || info.Image || ''),
    command: [info.Path, ...(info.Args || [])].filter(Boolean).join(' '),
    entrypoint: Array.isArray(config.Entrypoint) ? config.Entrypoint.map(String) : [],
    cmd: Array.isArray(config.Cmd) ? config.Cmd.map(String) : [],
    env: maskEnv(config.Env),
    user: String(config.User || ''),
    workingDir: String(config.WorkingDir || ''),
    privileged: host.Privileged === true,
    capAdd: Array.isArray(host.CapAdd) ? host.CapAdd.map(String) : [],
    devices: (host.Devices || []).map((device) => `${device.PathOnHost || ''}:${device.PathInContainer || ''}`),
    runtime: String(host.Runtime || ''),
    memory: host.Memory === undefined ? null : Number(host.Memory),
    nanoCpus: host.NanoCpus === undefined ? null : Number(host.NanoCpus),
    created: String(info.Created || ''),
    status: String(state.Status || ''),
    running: state.Running === true,
    exitCode: state.ExitCode === undefined ? null : Number(state.ExitCode),
    startedAt: String(state.StartedAt || ''),
    finishedAt: String(state.FinishedAt || ''),
    restartPolicy: String((host.RestartPolicy && host.RestartPolicy.Name) || ''),
    networkMode: String(host.NetworkMode || ''),
    networks: Object.entries(settings.Networks || {}).map(([name, value]) => ({
      name,
      ip: String(value.IPAddress || ''),
      gateway: String(value.Gateway || ''),
    })),
    ports: inspectPorts(settings.Ports),
    mounts: (info.Mounts || []).map((mount) => ({
      type: String(mount.Type || ''),
      source: String(mount.Source || ''),
      destination: String(mount.Destination || ''),
      readOnly: mount.RW === false,
    })),
  }
}

/** Run one local docker command and return its exit status instead of throwing. */
export async function runLocalDocker(args) {
  try {
    const { stdout, stderr } = await execFileAsync('docker', args, {
      timeout: 30000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return {
      code: Number(error && error.code) || 1,
      stdout: String((error && error.stdout) || ''),
      stderr: String((error && error.stderr) || (error && error.message) || ''),
    }
  }
}
