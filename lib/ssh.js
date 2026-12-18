/**
 * SSH transport for metric collection.
 *
 * One persistent connection per `host:port:user`, reused across snapshots and
 * closed after an idle period. Connections are established with ssh2 using the
 * credentials already stored by dsh-remote (password / private key / agent), so
 * the plugin does not invent a second authentication story.
 *
 * Host keys use trust-on-first-use: the SHA-256 fingerprint of every host is
 * recorded under `$DSH_HOME/server-monitor/known-hosts.json` on first contact,
 * and a changed fingerprint is refused instead of silently accepted. Set
 * `hostKeyPolicy: 'off'` to disable that check.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { dshHome, expandPath, normalizeHost, readJsonFile, targetKey, writeJsonFile } from './util.js'

// Resolve ssh2 through CommonJS. On some DSH builds the host plugin is loaded by
// an ESM loader that produced an empty namespace for this CJS package
// (`import { Client }` / `import * as ssh2` both yielded undefined). `require`
// is the one resolution path that does not depend on ESM/CJS interop.
const require = createRequire(import.meta.url)
const ssh2 = require('ssh2')
const SshClient = ssh2 && ssh2.Client

if (typeof SshClient !== 'function') {
  throw new Error(`dsh-server-monitor: ssh2.Client is unavailable (exports: ${Object.keys(ssh2 || {}).join(', ')})`)
}

/** A failure with a stable, UI-friendly code. */
export class MonitorError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'MonitorError'
    this.code = code
    Object.assign(this, extra)
  }
}

/** Human sentence for a failure code. */
export function friendlyError(error) {
  const code = error && error.code
  if (code === 'AUTH') return '认证失败：用户名、密码或密钥不被该主机接受'
  if (code === 'NETWORK') return '无法连接：网络不可达或 SSH 端口未开放'
  if (code === 'TIMEOUT') return '连接超时：主机在限定时间内没有响应'
  if (code === 'HOSTKEY') return '主机密钥已变化，已阻止连接（如确认安全请清理 known-hosts.json）'
  if (code === 'UNSUPPORTED') return '暂不支持该主机的系统类型（目前支持 Linux 远程主机）'
  if (code === 'NO_CREDENTIALS') return '没有可用凭据：请在 dsh-remote 中配置密码或密钥'
  const raw = error && error.message ? String(error.message) : '未知错误'
  return raw
}

/** Map an ssh2/network error onto the plugin's failure vocabulary. */
export function classifyError(error) {
  if (error instanceof MonitorError) return error
  const message = error && error.message ? String(error.message) : String(error || '')
  const code = String((error && error.code) || '')
  if (/host key|host denied|fingerprint/i.test(message)) {
    return new MonitorError('HOSTKEY', message, { cause: error })
  }
  if (/authentication methods failed|permission denied|authentication failure|no auth/i.test(message)) {
    return new MonitorError('AUTH', message, { cause: error })
  }
  if (/timed out|timeout/i.test(message) || code === 'ETIMEDOUT') {
    return new MonitorError('TIMEOUT', message, { cause: error })
  }
  if (['ENOTFOUND', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EPIPE'].includes(code)) {
    return new MonitorError('NETWORK', message, { cause: error })
  }
  return new MonitorError('INTERNAL', message, { cause: error })
}

function sha256Fingerprint(key) {
  const raw = Buffer.isBuffer(key) ? key : Buffer.from(key || '')
  return `SHA256:${crypto.createHash('sha256').update(raw).digest('base64').replace(/=+$/, '')}`
}

/** Trust-on-first-use host-key store, persisted as one small JSON object. */
class KnownHosts {
  constructor(file, policy, log) {
    this.file = file
    this.policy = policy === 'off' ? 'off' : 'tofu'
    this.log = typeof log === 'function' ? log : () => {}
    this.records = null
    this.dirty = false
  }

  #load() {
    if (this.records !== null) return this.records
    const data = readJsonFile(this.file)
    this.records = data !== null && typeof data === 'object' && !Array.isArray(data) ? data : {}
    return this.records
  }

  /**
   * @param {object} target
   * @param {Buffer} key raw host key blob from ssh2
   * @returns {boolean} true when the connection may proceed
   */
  verify(target, key) {
    if (this.policy === 'off') return true
    const records = this.#load()
    const id = `${normalizeHost(target.host).toLowerCase()}:${Number(target.port) || 22}`
    const fingerprint = sha256Fingerprint(key)
    const known = records[id]
    if (known === undefined) {
      records[id] = { fingerprint, firstSeen: new Date().toISOString(), label: target.name || target.host }
      this.dirty = true
      this.#flush()
      return true
    }
    if (known.fingerprint === fingerprint) return true
    this.log(`host key changed for ${id}: ${known.fingerprint} -> ${fingerprint}`)
    return false
  }

  #flush() {
    if (!this.dirty) return
    this.dirty = false
    try {
      writeJsonFile(this.file, this.records)
    } catch {
      /* trust records are a convenience; a read-only home must not break metrics */
    }
  }
}

/** Resolve the connection options for one target. */
function localUsername() {
  try {
    return os.userInfo().username
  } catch {
    return process.env.USERNAME || process.env.USER || 'root'
  }
}

const privateKeyCache = new Map()

function readPrivateKeyCached(keyPath) {
  const stat = fs.statSync(keyPath)
  const cached = privateKeyCache.get(keyPath)
  if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.data
  }
  const data = fs.readFileSync(keyPath)
  privateKeyCache.set(keyPath, { mtimeMs: stat.mtimeMs, size: stat.size, data })
  return data
}

function isUsablePrivateKey(keyData, passphrase) {
  if (typeof ssh2?.utils?.parseKey !== 'function') {
    return true
  }
  try {
    // Never let a malformed or passphrase-protected default key reach
    // ssh2.Client.connect(), which throws synchronously before trying agent/password.
    const parsed = ssh2.utils.parseKey(keyData, passphrase || undefined)
    if (parsed instanceof Error) return false
    if (Array.isArray(parsed)) return parsed.length > 0
    return Boolean(parsed)
  } catch {
    return false
  }
}

export function createHostKeyVerifier(target, options = {}) {
  const store = new KnownHosts(
    options.knownHostsFile || path.join(dshHome(), 'server-monitor', 'known-hosts.json'),
    options.hostKeyPolicy,
    options.log,
  )
  return (key, verify) => {
    let allowed = false
    try {
      allowed = store.verify(target, key)
    } catch {
      allowed = false
    }
    if (typeof verify === 'function') {
      verify(allowed)
      return undefined
    }
    return allowed
  }
}

export function connectionOptions(target, connectTimeoutMs) {
  const port = Number(target.port) || 22
  const options = {
    host: normalizeHost(target.host),
    port,
    username: target.username || localUsername(),
    readyTimeout: Math.max(2000, Number(connectTimeoutMs) || 8000),
    keepaliveInterval: 15000,
    keepaliveCountMax: 3,
    tryKeyboard: true,
    algorithms: {
      // Prefer hardware-accelerated AEAD ciphers while keeping standard fallbacks for older servers.
      cipher: [
        'aes128-gcm@openssh.com',
        'aes256-gcm@openssh.com',
        'aes128-ctr',
        'aes192-ctr',
        'aes256-ctr',
      ],
    },
  }

  if (target.password) options.password = target.password

  const agent = process.env.SSH_AUTH_SOCK
    || (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : '')

  if (target.privateKey) {
    const inlineKey = Buffer.isBuffer(target.privateKey)
      ? target.privateKey
      : Buffer.from(String(target.privateKey), 'utf8')
    if (isUsablePrivateKey(inlineKey, target.passphrase)) {
      options.privateKey = inlineKey
      if (target.passphrase) options.passphrase = target.passphrase
    }
  } else {
    // Explicit IdentityFile wins. Without one, keep OpenSSH's default identity
    // behavior (~/.ssh/id_ed25519, id_ecdsa, id_rsa), but skip unreadable,
    // malformed, or passphrase-protected files so agent/password fallback works.
    const explicitKeyPath = target.privateKeyPath ? expandPath(target.privateKeyPath) : ''
    const keyPaths = explicitKeyPath !== ''
      ? [explicitKeyPath]
      : ['id_ed25519', 'id_ecdsa', 'id_rsa'].map((name) => path.join(os.homedir(), '.ssh', name))
    for (const keyPath of keyPaths) {
      try {
        if (!fs.statSync(keyPath).isFile()) continue
        const keyBytes = readPrivateKeyCached(keyPath)
        if (!isUsablePrivateKey(keyBytes, target.passphrase)) continue
        options.privateKey = keyBytes
        if (target.passphrase) options.passphrase = target.passphrase
        options.privateKeyPath = keyPath
        break
      } catch {
        /* try the next default identity */
      }
    }
  }

  if (agent && options.agent === undefined) {
    options.agent = agent
  }

  return options
}

/**
 * A small SSH connection pool with idle eviction.
 */
export class SshPool {
  /**
   * @param {object} config
   * @param {number} [config.idleCloseMs]
   * @param {string} [config.knownHostsFile]
   * @param {string} [config.hostKeyPolicy]
   * @param {(message: string) => void} [config.log]
   */
  constructor(config = {}) {
    this.idleCloseMs = Math.max(10000, Number(config.idleCloseMs) || 120000)
    this.connectTimeoutMs = Math.max(2000, Number(config.connectTimeoutMs) || 8000)
    this.knownHosts = new KnownHosts(
      config.knownHostsFile || path.join(dshHome(), 'server-monitor', 'known-hosts.json'),
      config.hostKeyPolicy,
      config.log,
    )
    this.log = typeof config.log === 'function' ? config.log : () => {}
    this.entries = new Map()
    this.sweeper = setInterval(() => this.#sweep(), 30000)
    if (typeof this.sweeper.unref === 'function') this.sweeper.unref()
  }

  #sweep() {
    const now = Date.now()
    for (const [key, entry] of [...this.entries]) {
      if (entry.activeOps > 0) continue
      if (now - entry.lastUsed > this.idleCloseMs) {
        this.log(`closing idle SSH connection ${key}`)
        this.#drop(key, entry)
      }
    }
  }

  #drop(key, entry) {
    if (entry === undefined) return
    if (this.entries.get(key) === entry) this.entries.delete(key)
    const sftp = entry.sftp
    entry.sftp = null
    entry.sftpPromise = null
    if (sftp !== null) {
      try {
        sftp.end()
      } catch {
        /* already gone */
      }
      try {
        if (typeof sftp.removeAllListeners === 'function') sftp.removeAllListeners()
        // Keep a sink for late error events emitted while the channel tears down.
        if (typeof sftp.on === 'function') sftp.on('error', () => {})
      } catch {
        /* ignore */
      }
    }
    try {
      entry.client.end()
    } catch {
      /* already gone */
    }
    try {
      if (typeof entry.client.destroy === 'function') entry.client.destroy()
    } catch {
      /* already gone */
    }
    try {
      if (typeof entry.client.removeAllListeners === 'function') entry.client.removeAllListeners()
      // ssh2 emits protocol/socket errors after close; an unhandled 'error'
      // event would take down the whole host process.
      if (typeof entry.client.on === 'function') entry.client.on('error', () => {})
    } catch {
      /* ignore */
    }
  }

  /** Drop cached connection(s) for a specific host/port without stopping the sweeper. */
  dropTarget(target) {
    if (!target) return
    const exactKey = targetKey(target)
    const hostPortPrefix = `${normalizeHost(target.host).toLowerCase()}:${Number(target.port) || 22}:`
    for (const [key, entry] of [...this.entries]) {
      if (key === exactKey || (target.host && key.startsWith(hostPortPrefix))) {
        this.#drop(key, entry)
      }
    }
  }

  /** Close all active connections while keeping the pool reusable. */
  resetAll() {
    for (const [key, entry] of [...this.entries]) this.#drop(key, entry)
  }

  async #entry(target) {
    const key = targetKey(target)
    const existing = this.entries.get(key)
    if (existing !== undefined) {
      existing.lastUsed = Date.now()
      try {
        await existing.ready
        return existing
      } catch (error) {
        this.#drop(key, existing)
        throw error
      }
    }

    const entry = {
      client: new SshClient(),
      lastUsed: Date.now(),
      ready: null,
      key,
      consecutiveTimeouts: 0,
      activeOps: 0,
      sftp: null,
      sftpPromise: null,
      sftpUnsupported: false,
    }
    this.entries.set(key, entry)
    entry.ready = this.#connect(target, entry).catch((error) => {
      this.#drop(key, entry)
      throw classifyError(error)
    })
    // Avoid an unhandled rejection when nobody awaits before the catch above.
    entry.ready.catch(() => {})
    await entry.ready
    entry.lastUsed = Date.now()
    return entry
  }

  #connect(target, entry) {
    const client = entry.client
    const options = connectionOptions(target, this.connectTimeoutMs)
    const hostKeyPolicy = this.knownHosts

    return new Promise((resolve, reject) => {
      let settled = false
      const settle = (fn, value) => {
        if (settled) return
        settled = true
        fn(value)
      }

      client.once('ready', () => settle(resolve, undefined))
      client.on('error', (error) => {
        if (settled) {
          this.#drop(entry.key, entry)
          return
        }
        settle(reject, error)
      })
      client.once('close', () => {
        entry.sftp = null
        entry.sftpPromise = null
        if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key)
        settle(reject, new MonitorError('NETWORK', 'SSH 连接已关闭'))
      })
      client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
        finish(prompts.map(() => target.password || ''))
      })

      client.connect({
        ...options,
        hostVerifier: (key, verify) => {
          let allowed = false
          try {
            allowed = hostKeyPolicy.verify(target, key)
          } catch {
            allowed = false
          }
          if (typeof verify === 'function') {
            verify(allowed)
            return undefined
          }
          return allowed
        },
      })
    })
  }

  /**
   * Execute one command on a target and return its output.
   *
   * @param {object} target
   * @param {string} command
   * @param {{timeoutMs?: number, maxBytes?: number}} [options]
   * @returns {Promise<{stdout: string, stderr: string, code: number, ms: number}>}
   */
  async exec(target, command, options = {}) {
    const entry = await this.#entry(target)
    const client = entry.client
    const key = entry.key
    const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 12000)
    const maxBytes = Math.max(16 * 1024, Number(options.maxBytes) || 512 * 1024)
    const maxStderrBytes = 64 * 1024
    const started = Date.now()
    entry.activeOps += 1

    return await new Promise((resolve, reject) => {
      let settled = false
      let stream = null
      const stdoutChunks = []
      const stderrChunks = []
      let stdoutBytes = 0
      let stderrBytes = 0
      let truncated = false
      let timedOut = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        entry.activeOps = Math.max(0, entry.activeOps - 1)
        entry.lastUsed = Date.now()
        fn(value)
      }
      const timer = setTimeout(() => {
        timedOut = true
        finish(reject, new MonitorError('TIMEOUT', `命令在 ${timeoutMs}ms 内没有完成`))
        try {
          stream?.close()
        } catch {
          /* stream might not exist yet */
        }
        entry.consecutiveTimeouts = (entry.consecutiveTimeouts || 0) + 1
        if (entry.consecutiveTimeouts >= 3) {
          this.#drop(key, entry)
        }
      }, timeoutMs)

      try {
        client.exec(command, (error, nextStream) => {
          if (error) {
            finish(reject, classifyError(error))
            this.#drop(key, entry)
            return
          }
          if (settled) {
            nextStream.on('error', () => {})
            try { nextStream.close() } catch { /* ignore */ }
            return
          }
          stream = nextStream
          stream.on('data', (chunk) => {
            entry.lastUsed = Date.now()
            if (truncated) return
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            if (stdoutBytes + buf.length <= maxBytes) {
              stdoutChunks.push(buf)
              stdoutBytes += buf.length
            } else {
              const remain = maxBytes - stdoutBytes
              if (remain > 0) stdoutChunks.push(buf.subarray(0, remain))
              stdoutBytes = maxBytes
              truncated = true
              try { stream.close() } catch { /* ignore */ }
            }
          })
          stream.stderr.on('data', (chunk) => {
            if (stderrBytes >= maxStderrBytes) return
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            const remain = maxStderrBytes - stderrBytes
            stderrChunks.push(buf.length <= remain ? buf : buf.subarray(0, remain))
            stderrBytes += Math.min(buf.length, remain)
          })
          stream.on('error', (streamError) => {
            this.#drop(entry.key, entry)
            finish(reject, classifyError(streamError))
          })
          stream.once('close', (code) => {
            if (!timedOut) entry.consecutiveTimeouts = 0
            const stdout = stdoutChunks.length === 0 ? '' : Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8')
            const stderr = stderrChunks.length === 0 ? '' : Buffer.concat(stderrChunks, stderrBytes).toString('utf8')
            finish(resolve, {
              stdout,
              stderr,
              code: Number.isInteger(code) ? code : 0,
              ms: Date.now() - started,
            })
          })
        })
      } catch (syncError) {
        this.#drop(key, entry)
        finish(reject, classifyError(syncError))
      }
    })
  }

  /** Open a raw command stream for downloads/streaming without buffering. */
  async execStream(target, command) {
    const entry = await this.#entry(target)
    const client = entry.client
    entry.activeOps += 1
    return await new Promise((resolve, reject) => {
      let released = false
      const release = () => {
        if (released) return
        released = true
        entry.activeOps = Math.max(0, entry.activeOps - 1)
        entry.lastUsed = Date.now()
      }
      try {
        client.exec(command, (error, stream) => {
          if (error) {
            release()
            this.#drop(entry.key, entry)
            reject(classifyError(error))
            return
          }
          entry.lastUsed = Date.now()
          stream.once('close', release)
          stream.on('error', () => {
            release()
            this.#drop(entry.key, entry)
          })
          resolve(stream)
        })
      } catch (syncError) {
        release()
        this.#drop(entry.key, entry)
        reject(classifyError(syncError))
      }
    })
  }

  /** Run a command over an isolated transient SSH connection (never pooled) for credential testing. */
  async execTransient(target, command, options = {}) {
    const key = targetKey(target)
    const entry = {
      client: new SshClient(),
      lastUsed: Date.now(),
      ready: null,
      key,
      consecutiveTimeouts: 0,
      activeOps: 0,
      sftp: null,
      sftpPromise: null,
      sftpUnsupported: false,
    }
    const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 10000)
    try {
      await this.#connect(target, entry)
      return await new Promise((resolve, reject) => {
        let settled = false
        let stream = null
        const chunks = []
        let bytes = 0
        const finish = (fn, value) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          fn(value)
        }
        const timer = setTimeout(() => {
          try { stream?.close() } catch { /* ignore */ }
          finish(reject, new MonitorError('TIMEOUT', `命令在 ${timeoutMs}ms 内没有完成`))
        }, timeoutMs)
        try {
          entry.client.exec(command, (err, nextStream) => {
            if (err) { finish(reject, classifyError(err)); return }
            if (settled) { nextStream.on('error', () => {}); try { nextStream.close() } catch { /* ignore */ } return }
            stream = nextStream
            stream.on('data', (chunk) => {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
              if (bytes < 64 * 1024) { chunks.push(buf); bytes += buf.length }
            })
            stream.on('error', (e) => finish(reject, classifyError(e)))
            stream.once('close', (code) => {
              finish(resolve, { stdout: Buffer.concat(chunks).toString('utf8'), stderr: '', code: Number.isInteger(code) ? code : 0, ms: Date.now() - entry.lastUsed })
            })
          })
        } catch (syncErr) {
          finish(reject, classifyError(syncErr))
        }
      })
    } catch (error) {
      throw classifyError(error)
    } finally {
      try { entry.client.end() } catch { /* ignore */ }
      try { if (typeof entry.client.destroy === 'function') entry.client.destroy() } catch { /* ignore */ }
    }
  }

  /**
   * Lazily open and reuse a persistent SFTP session on top of the pooled SSH
   * connection. Returns `null` when the remote server does not support SFTP so
   * callers can fall back cleanly to `exec`.
   */
  async getSftp(target) {
    const entry = await this.#entry(target)
    if (entry.sftpUnsupported) return null
    if (entry.sftp !== null) {
      entry.lastUsed = Date.now()
      return { sftp: entry.sftp, entry }
    }
    if (entry.sftpPromise === null) {
      entry.sftpPromise = new Promise((resolve, reject) => {
        entry.client.sftp((error, sftp) => {
          if (error) {
            reject(error)
            return
          }
          const clear = () => {
            if (entry.sftp === sftp) entry.sftp = null
          }
          sftp.once('close', clear)
          sftp.once('end', clear)
          sftp.on('error', clear)
          entry.sftp = sftp
          resolve(sftp)
        })
      }).finally(() => {
        entry.sftpPromise = null
      })
    }
    try {
      const sftp = await entry.sftpPromise
      entry.lastUsed = Date.now()
      return { sftp, entry }
    } catch (error) {
      const msg = String((error && error.message) || error || '')
      if (/subsystem|sftp|channel open failure|administratively prohibited/i.test(msg)) {
        entry.sftpUnsupported = true
        return null
      }
      this.#drop(entry.key, entry)
      throw classifyError(error)
    }
  }

  /**
   * Run a callback with a reusable SFTP session while holding an active-op
   * lease so idle eviction never closes the underlying SSH connection mid-op.
   * Returns `null` when SFTP is unavailable on the host.
   */
  async withSftp(target, fn) {
    const handle = await this.getSftp(target)
    if (handle === null) return null
    const { sftp, entry } = handle
    entry.activeOps += 1
    try {
      return await fn(sftp, entry)
    } finally {
      entry.activeOps = Math.max(0, entry.activeOps - 1)
      entry.lastUsed = Date.now()
    }
  }

  /**
   * Acquire an SFTP session with a manual `release()` handle for long-lived
   * streaming operations (downloads/uploads). Returns `null` if unsupported.
   */
  async acquireSftp(target) {
    const handle = await this.getSftp(target)
    if (handle === null) return null
    const { sftp, entry } = handle
    entry.activeOps += 1
    let released = false
    const release = () => {
      if (released) return
      released = true
      entry.activeOps = Math.max(0, entry.activeOps - 1)
      entry.lastUsed = Date.now()
    }
    return { sftp, entry, release }
  }

  /** Best-effort background SFTP warm-up on an already connected SSH entry. */
  warmSftp(target) {
    const key = targetKey(target)
    const entry = this.entries.get(key)
    if (entry === undefined || entry.sftp !== null || entry.sftpPromise !== null || entry.sftpUnsupported) return
    void this.getSftp(target).catch(() => {})
  }

  /** Close every connection and stop the idle sweeper. */
  closeAll() {
    clearInterval(this.sweeper)
    for (const [key, entry] of [...this.entries]) this.#drop(key, entry)
  }
}
