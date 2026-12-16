/**
 * High-throughput, zero-fork remote file operations over a pooled ssh2 SFTP
 * subsystem channel.
 *
 * Every function accepts a live `sftp` instance (from `SshPool.withSftp` /
 * `SshPool.acquireSftp`) and the connection `entry` (used to cache the remote
 * home directory and refresh `lastUsed` during streaming transfers).
 */
import crypto from 'node:crypto'
import path from 'node:path'

const SFTP_CHUNK_BYTES = 256 * 1024
const BINARY_PROBE_BYTES = 8 * 1024
const S_IFMT = 0o170000
const S_IFDIR = 0o040000
const S_IFLNK = 0o120000
const S_IFREG = 0o100000

function isDirMode(mode) {
  return (mode & S_IFMT) === S_IFDIR
}

function isLinkMode(mode) {
  return (mode & S_IFMT) === S_IFLNK
}

function isRegMode(mode) {
  return (mode & S_IFMT) === S_IFREG
}

function mapSftpError(error, fallbackMessage) {
  if (error && error.statusCode) return error
  const code = error && error.code
  const msg = String((error && error.message) || fallbackMessage || 'SFTP 操作失败')
  if (code === 2 || /no such file/i.test(msg)) {
    return Object.assign(new Error('远程文件或目录不存在'), { statusCode: 404, cause: error })
  }
  if (code === 3 || /permission denied/i.test(msg)) {
    return Object.assign(new Error('没有访问该路径的权限'), { statusCode: 403, cause: error })
  }
  return Object.assign(new Error(msg), { statusCode: 400, cause: error })
}

function isProcRootPath(remotePath) {
  return /^\/proc\/\d+\/root(?:\/|$)/.test(String(remotePath || ''))
}

export function isPathInsideOrEqual(parentPath, childPath) {
  const clean = (value) => {
    const normalized = path.posix.normalize(String(value || '/'))
    return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized
  }
  const parent = clean(parentPath)
  const child = clean(childPath)
  if (parent === '/') return child.startsWith('/')
  return child === parent || child.startsWith(parent + '/')
}

export function copyNameFor(name, attempt = 1, isDirectory = false) {
  const text = String(name || '')
  const suffix = Number(attempt) <= 1 ? ' (copy)' : ' (copy ' + Number(attempt) + ')'
  if (isDirectory) return text + suffix
  const dot = text.lastIndexOf('.')
  // Keep hidden files such as .env intact; only split a real extension.
  if (dot <= 0) return text + suffix
  return text.slice(0, dot) + suffix + text.slice(dot)
}

export async function sftpStatPath(sftp, remotePath) {
  return sftpLstat(sftp, normalizeAbsPosix(remotePath))
}

export async function sftpRenameEntry(sftp, oldPath, newPath) {
  const sourceInput = normalizeAbsPosix(oldPath)
  const targetPath = normalizeAbsPosix(newPath)
  // `/proc/<pid>/root` is a magic namespace path. Resolving it with realpath
  // would collapse the container root into the host root before rename.
  const sourcePath = isProcRootPath(sourceInput)
    ? sourceInput
    : normalizeAbsPosix(await sftpRealpath(sftp, sourceInput))
  try {
    await sftpLstat(sftp, targetPath)
    throw Object.assign(new Error('目标已存在'), { statusCode: 409 })
  } catch (error) {
    if (!error || error.statusCode !== 409) {
      if (!error || error.statusCode !== 404) throw error
    } else {
      throw error
    }
  }
  try {
    await new Promise((resolve, reject) => {
      sftp.rename(sourcePath, targetPath, (error) => {
        if (error) reject(error)
        else resolve()
      })
    })
  } catch (error) {
    const message = String((error && error.message) || '')
    if (isProcRootPath(sourceInput) && (error && error.code === 2 || /no such file/i.test(message))) {
      return { handled: false }
    }
    if (error && error.code === 18 || /exdev|cross-device/i.test(message)) return { handled: false }
    throw mapSftpError(error, '重命名失败')
  }
  return { handled: true, path: targetPath, name: path.posix.basename(targetPath) }
}

function sftpRealpath(sftp, remotePath) {
  return new Promise((resolve, reject) => {
    sftp.realpath(remotePath, (error, absPath) => {
      if (error) reject(mapSftpError(error, '解析远程路径失败'))
      else resolve(absPath)
    })
  })
}

function sftpStat(sftp, remotePath) {
  return new Promise((resolve, reject) => {
    sftp.stat(remotePath, (error, stats) => {
      if (error) reject(mapSftpError(error, '读取远程文件属性失败'))
      else resolve(stats)
    })
  })
}

function sftpLstat(sftp, remotePath) {
  const fn = typeof sftp.lstat === 'function' ? sftp.lstat.bind(sftp) : sftp.stat.bind(sftp)
  return new Promise((resolve, reject) => {
    fn(remotePath, (error, stats) => {
      if (error) reject(mapSftpError(error, '读取远程文件属性失败'))
      else resolve(stats)
    })
  })
}

function sftpReaddir(sftp, remotePath) {
  return new Promise((resolve, reject) => {
    sftp.readdir(remotePath, (error, list) => {
      if (error) reject(mapSftpError(error, '读取目录失败'))
      else resolve(list || [])
    })
  })
}

function sftpUnlink(sftp, remotePath) {
  return new Promise((resolve) => {
    sftp.unlink(remotePath, () => resolve())
  })
}

function sftpMkdir(sftp, remotePath) {
  return new Promise((resolve, reject) => {
    sftp.mkdir(remotePath, (error) => {
      if (error) reject(mapSftpError(error, '创建目录失败'))
      else resolve()
    })
  })
}

function sftpChmod(sftp, remotePath, mode) {
  return new Promise((resolve) => {
    sftp.chmod(remotePath, mode, () => resolve())
  })
}

/** Atomic overwrite rename: prefer OpenSSH posix-rename extension, fall back safely without losing dst. */
function sftpAtomicRename(sftp, src, dst) {
  const renameOnce = (from, to) => new Promise((resolve, reject) => {
    sftp.rename(from, to, (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
  const tryPlainRename = async () => {
    try {
      await renameOnce(src, dst)
      return
    } catch (error) {
      if (!error || error.code !== 4) {
        throw mapSftpError(error, '重命名临时文件失败')
      }
    }
    const backup = `${dst}.bak-${crypto.randomBytes(4).toString('hex')}`
    let backedUp = false
    try {
      await renameOnce(dst, backup)
      backedUp = true
      await renameOnce(src, dst)
      await sftpUnlink(sftp, backup)
    } catch (retryError) {
      if (backedUp) {
        try { await renameOnce(backup, dst) } catch { /* best effort restore */ }
      }
      throw mapSftpError(retryError, '重命名临时文件失败')
    }
  }

  if (typeof sftp.ext_openssh_rename === 'function') {
    return new Promise((resolve, reject) => {
      sftp.ext_openssh_rename(src, dst, (error) => {
        if (!error) resolve()
        else if (error.code === 8 || /unsupported|extension/i.test(String(error.message || ''))) {
          tryPlainRename().then(resolve, reject)
        } else {
          reject(mapSftpError(error, '重命名临时文件失败'))
        }
      })
    })
  }
  return tryPlainRename()
}

function normalizeAbsPosix(p) {
  const normalized = path.posix.normalize(p)
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized
}

/** Resolve `~` / `~/...` / relative paths against the remote user's cached home directory. */
export async function resolveRemotePath(sftp, entry, inputPath) {
  const raw = inputPath == null || String(inputPath) === '' ? '~' : String(inputPath)
  if (raw === '~' || raw.startsWith('~/')) {
    if (!entry.homeDir) {
      entry.homeDir = normalizeAbsPosix(await sftpRealpath(sftp, '.'))
    }
    if (raw === '~') return entry.homeDir
    return normalizeAbsPosix(path.posix.join(entry.homeDir, raw.slice(2)))
  }
  if (!raw.startsWith('/')) {
    if (!entry.homeDir) {
      entry.homeDir = normalizeAbsPosix(await sftpRealpath(sftp, '.'))
    }
    return normalizeAbsPosix(path.posix.join(entry.homeDir, raw))
  }
  return normalizeAbsPosix(raw)
}

/** List directory entries with type, size and mtime in a single SFTP round-trip. */
export async function sftpListDir(sftp, entry, inputPath) {
  const raw = inputPath == null || String(inputPath) === '' ? '~' : String(inputPath)
  const targetPath = await resolveRemotePath(sftp, entry, raw)
  const needsRealpath = raw.includes('..') && !isProcRootPath(targetPath)
  const resolved = needsRealpath ? normalizeAbsPosix(await sftpRealpath(sftp, targetPath)) : targetPath
  const list = await sftpReaddir(sftp, resolved)
  const entries = list.map((item) => {
    const mode = Number(item.attrs && item.attrs.mode) || 0
    return {
      name: item.filename,
      type: isLinkMode(mode) ? 'link' : isDirMode(mode) ? 'dir' : 'file',
      size: Number(item.attrs && item.attrs.size) || 0,
      mtime: Math.floor(Number(item.attrs && item.attrs.mtime) || 0),
    }
  })
  entries.sort((a, b) => (a.type === 'dir' ? -1 : 1) - (b.type === 'dir' ? -1 : 1) || a.name.localeCompare(b.name))
  return { path: resolved, entries }
}

/** List subdirectories for the workspace browser dialog. */
export async function sftpBrowseDirs(sftp, entry, inputPath) {
  const raw = inputPath == null || String(inputPath) === '' ? '~' : String(inputPath)
  const targetPath = await resolveRemotePath(sftp, entry, raw)
  const needsRealpath = raw.includes('..') && !isProcRootPath(targetPath)
  const resolved = needsRealpath ? normalizeAbsPosix(await sftpRealpath(sftp, targetPath)) : targetPath
  const list = await sftpReaddir(sftp, resolved)
  const dirs = list
    .filter((item) => {
      const mode = Number(item.attrs && item.attrs.mode) || 0
      return isDirMode(mode) && item.filename !== '.' && item.filename !== '..'
    })
    .map((item) => item.filename)
    .sort((a, b) => a.localeCompare(b))
  const parent = resolved === '/' ? '/' : resolved.replace(/\/[^/]+$/, '') || '/'
  return { path: resolved, parent, dirs, home: '~' }
}

function sftpOpen(sftp, remotePath, flags) {
  return new Promise((resolve, reject) => {
    sftp.open(remotePath, flags, (error, handle) => {
      if (error) reject(mapSftpError(error, '打开远程文件失败'))
      else resolve(handle)
    })
  })
}

function sftpReadChunk(sftp, handle, buffer, offset, length, position) {
  return new Promise((resolve, reject) => {
    sftp.read(handle, buffer, offset, length, position, (error, bytesRead) => {
      if (error) reject(mapSftpError(error, '读取文件失败'))
      else resolve(Number(bytesRead) || 0)
    })
  })
}

function sftpClose(sftp, handle) {
  return new Promise((resolve) => {
    sftp.close(handle, () => resolve())
  })
}

/**
 * Read a UTF-8 text file over SFTP.
 * Uses O(1) stat + exact-sized `sftp.read` (avoiding the extra trailing EOF
 * round-trip of `createReadStream`) and rejects binary files on the first chunk
 * containing a NUL byte.
 */
export async function sftpReadTextFile(sftp, entry, inputPath, maxBytes, timeoutMs = 20000) {
  const resolved = await resolveRemotePath(sftp, entry, inputPath)
  const stats = await sftpStat(sftp, resolved)
  const mode = Number(stats.mode) || 0
  if (mode !== 0 && !isRegMode(mode)) {
    throw Object.assign(new Error('不是普通文件'), { statusCode: 400 })
  }
  const size = Number(stats.size) || 0
  if (size > maxBytes) {
    throw Object.assign(new Error('文件过大，无法在面板中查看'), { statusCode: 413 })
  }
  if (size === 0) {
    return { path: resolved, name: path.posix.basename(resolved), size: 0, text: '' }
  }

  if (typeof sftp.open === 'function' && typeof sftp.read === 'function' && typeof sftp.close === 'function') {
    const deadline = Date.now() + timeoutMs
    const withDeadline = (promise) => {
      const remain = deadline - Date.now()
      if (remain <= 0) return Promise.reject(Object.assign(new Error('读取文件超时'), { statusCode: 504 }))
      let timer = null
      return Promise.race([
        promise.finally(() => { if (timer) clearTimeout(timer) }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('读取文件超时'), { statusCode: 504 })), remain)
        }),
      ])
    }
    const handle = await withDeadline(sftpOpen(sftp, resolved, 'r'))
    try {
      const out = Buffer.allocUnsafe(size)
      // Read the first chunk completely (looping across short SFTP reads) before fanning out.
      const firstLen = Math.min(SFTP_CHUNK_BYTES, size)
      let firstRead = 0
      let hitEof = false
      while (firstRead < firstLen) {
        const n = await withDeadline(sftpReadChunk(sftp, handle, out, firstRead, firstLen - firstRead, firstRead))
        entry.lastUsed = Date.now()
        if (n <= 0) {
          hitEof = true
          break
        }
        if (out.subarray(firstRead, firstRead + n).includes(0)) {
          throw Object.assign(new Error('二进制文件，无法以文本方式查看'), { statusCode: 400 })
        }
        firstRead += n
      }
      if (hitEof || firstRead >= size) {
        const slice = firstRead === size ? out : out.subarray(0, firstRead)
        return {
          path: resolved,
          name: path.posix.basename(resolved),
          size: slice.length,
          text: slice.toString('utf8'),
        }
      }
      // Pipeline remaining chunks with up to 4 concurrent SFTP reads.
      const ranges = []
      for (let pos = firstRead; pos < size; pos += SFTP_CHUNK_BYTES) {
        ranges.push([pos, Math.min(SFTP_CHUNK_BYTES, size - pos)])
      }
      let cursor = 0
      let firstError = null
      let actualEnd = size
      const worker = async () => {
        while (firstError === null && cursor < ranges.length) {
          const [pos, len] = ranges[cursor++]
          if (Date.now() > deadline) {
            firstError = Object.assign(new Error('读取文件超时'), { statusCode: 504 })
            return
          }
          let got = 0
          try {
            while (got < len && firstError === null) {
              const n = await withDeadline(sftpReadChunk(sftp, handle, out, pos + got, len - got, pos + got))
              entry.lastUsed = Date.now()
              if (n <= 0) {
                actualEnd = Math.min(actualEnd, pos + got)
                break
              }
              if (out.subarray(pos + got, pos + got + n).includes(0)) {
                firstError = Object.assign(new Error('二进制文件，无法以文本方式查看'), { statusCode: 400 })
                return
              }
              got += n
            }
          } catch (err) {
            if (firstError === null) firstError = err
            return
          }
        }
      }
      const workers = Array.from({ length: Math.min(4, ranges.length) }, () => worker())
      await Promise.all(workers)
      if (firstError !== null) throw firstError
      const slice = actualEnd === size ? out : out.subarray(0, actualEnd)
      return {
        path: resolved,
        name: path.posix.basename(resolved),
        size: slice.length,
        text: slice.toString('utf8'),
      }
    } finally {
      await Promise.race([sftpClose(sftp, handle), new Promise((r) => setTimeout(r, 2000))])
    }
  }

  const buffer = await new Promise((resolve, reject) => {
    const stream = sftp.createReadStream(resolved, { highWaterMark: SFTP_CHUNK_BYTES })
    const chunks = []
    let received = 0
    let probed = false
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    const timer = setTimeout(() => {
      try { stream.destroy() } catch { /* ignore */ }
      finish(reject, Object.assign(new Error('读取文件超时'), { statusCode: 504 }))
    }, timeoutMs)

    stream.on('data', (chunk) => {
      entry.lastUsed = Date.now()
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (!probed) {
        const probeSlice = buf.length > BINARY_PROBE_BYTES ? buf.subarray(0, BINARY_PROBE_BYTES) : buf
        if (probeSlice.includes(0) || (buf.length > BINARY_PROBE_BYTES && buf.subarray(BINARY_PROBE_BYTES).includes(0))) {
          try { stream.destroy() } catch { /* ignore */ }
          finish(reject, Object.assign(new Error('二进制文件，无法以文本方式查看'), { statusCode: 400 }))
          return
        }
        if (received + buf.length >= BINARY_PROBE_BYTES) probed = true
      } else if (buf.includes(0)) {
        try { stream.destroy() } catch { /* ignore */ }
        finish(reject, Object.assign(new Error('二进制文件，无法以文本方式查看'), { statusCode: 400 }))
        return
      }
      received += buf.length
      if (received > maxBytes) {
        try { stream.destroy() } catch { /* ignore */ }
        finish(reject, Object.assign(new Error('文件过大，无法在面板中查看'), { statusCode: 413 }))
        return
      }
      chunks.push(buf)
    })
    stream.once('error', (error) => finish(reject, mapSftpError(error, '读取文件失败')))
    stream.once('end', () => finish(resolve, Buffer.concat(chunks, received)))
  })

  return {
    path: resolved,
    name: path.posix.basename(resolved),
    size: buffer.length,
    text: buffer.toString('utf8'),
  }
}

/**
 * Atomically write a UTF-8 text file over SFTP: write to a sibling temp file,
 * preserve existing permissions when possible, and rename into place.
 */
export async function sftpWriteTextFile(sftp, entry, inputPath, text, timeoutMs = 20000) {
  const resolved = await resolveRemotePath(sftp, entry, inputPath)
  let existingMode = null
  try {
    const stats = await sftpStat(sftp, resolved)
    const mode = Number(stats.mode) || 0
    if (mode !== 0 && isDirMode(mode)) {
      throw Object.assign(new Error('目标路径是目录，无法保存'), { statusCode: 400 })
    }
    if (mode !== 0) existingMode = mode & 0o777
  } catch (error) {
    if (error && error.statusCode !== 404) throw error
  }

  const dir = path.posix.dirname(resolved)
  const base = path.posix.basename(resolved)
  const tmpPath = path.posix.join(dir, `.${base}.save-${crypto.randomBytes(4).toString('hex')}`)
  const payload = Buffer.from(text, 'utf8')

  try {
    await new Promise((resolve, reject) => {
      const out = sftp.createWriteStream(tmpPath, {
        flags: 'w',
        mode: existingMode ?? 0o644,
        highWaterMark: SFTP_CHUNK_BYTES,
      })
      let settled = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn(value)
      }
      const timer = setTimeout(() => {
        try { out.destroy() } catch { /* ignore */ }
        finish(reject, Object.assign(new Error('保存文件超时'), { statusCode: 504 }))
      }, timeoutMs)

      out.once('error', (error) => finish(reject, mapSftpError(error, '保存文件失败')))
      out.once('close', () => finish(resolve))
      out.end(payload)
    })
    if (existingMode !== null) {
      await sftpChmod(sftp, tmpPath, existingMode)
    }
    await sftpAtomicRename(sftp, tmpPath, resolved)
    entry.lastUsed = Date.now()
    return { path: resolved, name: base, size: payload.length }
  } catch (error) {
    await sftpUnlink(sftp, tmpPath)
    throw error
  }
}

/**
 * Stream an HTTP upload directly to a sibling temp file over SFTP and rename
 * atomically only after the full request body finishes cleanly.
 */
export async function sftpUploadStream(sftp, entry, rawDir, cleanName, req, maxBytes) {
  const dirPath = await resolveRemotePath(sftp, entry, rawDir || '~')
  const resolvedDir = isProcRootPath(dirPath) ? dirPath : await sftpRealpath(sftp, dirPath)
  const tmpPath = path.posix.join(resolvedDir, `.${cleanName}.upload-${crypto.randomBytes(4).toString('hex')}`)
  const destPath = path.posix.join(resolvedDir, cleanName)
  let size = 0

  try {
    await new Promise((resolve, reject) => {
      const out = sftp.createWriteStream(tmpPath, { flags: 'w', highWaterMark: SFTP_CHUNK_BYTES })
      let settled = false
      const onData = (chunk) => {
        entry.lastUsed = Date.now()
        size += chunk.length
        if (size > maxBytes) {
          fail(Object.assign(new Error('文件过大，最大支持 2GB'), { statusCode: 413 }))
        }
      }
      const onAborted = () => fail(Object.assign(new Error('上传已取消'), { statusCode: 499 }))
      const onError = (error) => fail(error)
      const cleanupListeners = () => {
        req.off('data', onData)
        req.off('aborted', onAborted)
        req.off('error', onError)
      }
      const fail = (error) => {
        if (settled) return
        settled = true
        cleanupListeners()
        try { req.unpipe(out) } catch { /* ignore */ }
        try { out.destroy() } catch { /* ignore */ }
        reject(error)
      }
      if (req.aborted || req.destroyed) {
        fail(Object.assign(new Error('上传已取消'), { statusCode: 499 }))
        return
      }
      req.on('data', onData)
      req.once('aborted', onAborted)
      req.once('error', onError)
      out.once('error', (error) => fail(mapSftpError(error, '上传失败')))
      out.once('close', () => {
        if (!settled) {
          settled = true
          cleanupListeners()
          resolve()
        }
      })
      req.pipe(out)
    })
    await sftpAtomicRename(sftp, tmpPath, destPath)
    entry.lastUsed = Date.now()
    return { path: destPath, name: cleanName, size }
  } catch (error) {
    await sftpUnlink(sftp, tmpPath)
    if (error && (size > 0 || req.readableEnded)) error.streamConsumed = true
    throw error
  }
}

/** Create a new file (O_EXCL) or directory over SFTP without spawning a shell. */
export async function sftpCreateEntry(sftp, entry, rawDir, cleanName, type) {
  const dirPath = await resolveRemotePath(sftp, entry, rawDir || '~')
  const resolvedDir = isProcRootPath(dirPath) ? dirPath : await sftpRealpath(sftp, dirPath)
  const destPath = path.posix.join(resolvedDir, cleanName)

  let exists = false
  try {
    await sftpStat(sftp, destPath)
    exists = true
  } catch (error) {
    if (error && error.statusCode !== 404) throw error
  }
  if (exists) {
    throw Object.assign(new Error('目标已存在'), { statusCode: 409 })
  }

  if (type === 'dir') {
    await sftpMkdir(sftp, destPath)
  } else {
    await new Promise((resolve, reject) => {
      sftp.open(destPath, 'wx', 0o644, (error, handle) => {
        if (error) {
          if (error.code === 4 || /exist/i.test(String(error.message || ''))) {
            reject(Object.assign(new Error('目标已存在'), { statusCode: 409 }))
          } else {
            reject(mapSftpError(error, '创建文件失败'))
          }
          return
        }
        sftp.close(handle, () => resolve())
      })
    })
  }
  entry.lastUsed = Date.now()
  return { path: destPath, name: cleanName, type }
}

/** Stat and open a high-watermark SFTP read stream for `/download` and `/raw`. */
export async function sftpOpenDownloadStream(sftp, entry, inputPath) {
  const resolved = await resolveRemotePath(sftp, entry, inputPath)
  const stats = await sftpStat(sftp, resolved)
  const mode = Number(stats.mode) || 0
  if (mode !== 0 && isDirMode(mode)) {
    throw Object.assign(new Error('目标是目录'), { statusCode: 400, isDirectory: true, path: resolved })
  }
  if (mode !== 0 && !isRegMode(mode)) {
    throw Object.assign(new Error('仅支持下载普通文件'), { statusCode: 400 })
  }
  const size = Number(stats.size)
  const stream = sftp.createReadStream(resolved, { highWaterMark: SFTP_CHUNK_BYTES })
  return {
    path: resolved,
    size: Number.isFinite(size) && size >= 0 ? size : null,
    stream,
  }
}

/**
 * Fast-path delete over SFTP for files, symlinks, and empty directories
 * (zero remote shell fork). Returns `{ handled: false }` for non-empty
 * directories so the caller falls back cleanly to `rm -rf`.
 */
export async function sftpDeleteFast(sftp, entry, inputPath) {
  const resolved = await resolveRemotePath(sftp, entry, inputPath)
  if (resolved === '/') {
    throw Object.assign(new Error('不能删除根目录'), { statusCode: 400 })
  }
  const lstatFn = typeof sftp.lstat === 'function' ? sftp.lstat.bind(sftp) : sftp.stat.bind(sftp)
  let stats
  try {
    stats = await new Promise((resolve, reject) => {
      lstatFn(resolved, (error, res) => (error ? reject(error) : resolve(res)))
    })
  } catch (error) {
    if (error && (error.code === 2 || /no such file/i.test(String(error.message || '')))) {
      // For /proc/<pid>/root paths, ENOENT may mean the container restarted with a new PID;
      // fall back to docker exec so we never falsely report success.
      if (isProcRootPath(resolved)) return { handled: false }
      return { handled: true, path: resolved, name: path.posix.basename(resolved) }
    }
    return { handled: false }
  }
  const mode = Number(stats && stats.mode) || 0
  if (isDirMode(mode)) {
    if (typeof sftp.rmdir !== 'function') return { handled: false }
    const ok = await new Promise((resolve) => {
      sftp.rmdir(resolved, (error) => resolve(!error))
    })
    if (!ok) return { handled: false }
    entry.lastUsed = Date.now()
    return { handled: true, path: resolved, name: path.posix.basename(resolved) }
  }
  await new Promise((resolve, reject) => {
    sftp.unlink(resolved, (error) => {
      if (error && error.code !== 2) reject(mapSftpError(error, '删除文件失败'))
      else resolve()
    })
  })
  entry.lastUsed = Date.now()
  return { handled: true, path: resolved, name: path.posix.basename(resolved) }
}
