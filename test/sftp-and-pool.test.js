import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough, Readable, Writable } from 'node:stream'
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
  sftpUploadStream,
  sftpWriteTextFile,
} from '../lib/sftp-ops.js'
import { REMOTE_SCRIPT_STEADY, collectRemote, collectRemoteDetails, detectAccelHint } from '../lib/collect-remote.js'
import { dockerImageCommandRef, parseDockerSection } from '../lib/docker.js'
import { SshPool, connectionOptions } from '../lib/ssh.js'

/** Minimal in-memory mock SFTP subsystem implementing the ssh2 SFTPWrapper API. */
function createMockSftp(initialFiles = {}, { homeDir = '/home/tester', readChunkSize = 4096 } = {}) {
  const files = new Map()
  const dirs = new Set(['/', '/home', homeDir])
  for (const [p, v] of Object.entries(initialFiles)) {
    if (v && v.dir) {
      dirs.add(p)
    } else {
      const buf = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8')
      files.set(p, { data: buf, mode: 0o100644, mtime: 1700000000 })
    }
  }
  const calls = []
  const sftp = {
    calls,
    files,
    dirs,
    realpath(p, cb) {
      calls.push(['realpath', p])
      if (p === '.') return cb(null, homeDir)
      if (dirs.has(p) || files.has(p)) return cb(null, p)
      cb(Object.assign(new Error('No such file'), { code: 2 }))
    },
    stat(p, cb) {
      calls.push(['stat', p])
      if (dirs.has(p)) return cb(null, { mode: 0o040755, size: 4096, mtime: 1700000000 })
      const f = files.get(p)
      if (!f) return cb(Object.assign(new Error('No such file'), { code: 2 }))
      cb(null, { mode: f.mode, size: f.data.length, mtime: f.mtime })
    },
    readdir(dir, cb) {
      calls.push(['readdir', dir])
      if (!dirs.has(dir)) return cb(Object.assign(new Error('No such file'), { code: 2 }))
      const prefix = dir.endsWith('/') ? dir : dir + '/'
      const list = []
      for (const d of dirs) {
        if (d.startsWith(prefix) && !d.slice(prefix.length).includes('/')) {
          list.push({ filename: d.slice(prefix.length), attrs: { mode: 0o040755, size: 4096, mtime: 1700000000 } })
        }
      }
      for (const [f, meta] of files) {
        if (f.startsWith(prefix) && !f.slice(prefix.length).includes('/')) {
          list.push({ filename: f.slice(prefix.length), attrs: { mode: meta.mode, size: meta.data.length, mtime: meta.mtime } })
        }
      }
      cb(null, list)
    },
    createReadStream(p) {
      calls.push(['createReadStream', p])
      const f = files.get(p)
      if (!f) {
        const s = new Readable({ read() {} })
        queueMicrotask(() => s.destroy(Object.assign(new Error('No such file'), { code: 2 })))
        return s
      }
      let offset = 0
      const chunkSize = readChunkSize
      return new Readable({
        read() {
          if (offset >= f.data.length) {
            this.push(null)
            return
          }
          const slice = f.data.subarray(offset, offset + chunkSize)
          offset += slice.length
          this.push(slice)
        },
      })
    },
    createWriteStream(p, opts = {}) {
      calls.push(['createWriteStream', p])
      const chunks = []
      // Real SFTP creates the temp file when the stream opens, not only at final().
      files.set(p, { data: Buffer.alloc(0), mode: 0o100000 | (opts.mode ?? 0o644), mtime: 1700000001 })
      const ws = new Writable({
        write(chunk, _enc, cb) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
          cb()
        },
        final(cb) {
          files.set(p, { data: Buffer.concat(chunks), mode: 0o100000 | (opts.mode ?? 0o644), mtime: 1700000001 })
          cb()
        },
      })
      return ws
    },
    chmod(p, mode, cb) {
      calls.push(['chmod', p, mode])
      const f = files.get(p)
      if (f) f.mode = 0o100000 | (mode & 0o777)
      cb(null)
    },
    ext_openssh_rename(src, dst, cb) {
      calls.push(['posixRename', src, dst])
      const f = files.get(src)
      if (!f) return cb(Object.assign(new Error('No such file'), { code: 2 }))
      files.set(dst, f)
      files.delete(src)
      cb(null)
    },
    rename(src, dst, cb) {
      calls.push(['rename', src, dst])
      const f = files.get(src)
      if (!f) return cb(Object.assign(new Error('No such file'), { code: 2 }))
      if (files.has(dst) || dirs.has(dst)) return cb(Object.assign(new Error('Failure'), { code: 4 }))
      files.set(dst, f)
      files.delete(src)
      cb(null)
    },
    unlink(p, cb) {
      calls.push(['unlink', p])
      files.delete(p)
      cb(null)
    },
    mkdir(p, cb) {
      calls.push(['mkdir', p])
      dirs.add(p)
      cb(null)
    },
    open(p, flags, mode, cb) {
      let callback = cb
      let fileMode = mode
      if (typeof mode === 'function') {
        callback = mode
        fileMode = 0o644
      }
      calls.push(['open', p, flags])
      if (flags === 'r') {
        if (!files.has(p)) return callback(Object.assign(new Error('No such file'), { code: 2 }))
        return callback(null, Buffer.from(p))
      }
      if (flags === 'wx' && files.has(p)) {
        return callback(Object.assign(new Error('File exists'), { code: 4 }))
      }
      files.set(p, { data: Buffer.alloc(0), mode: 0o100000 | (fileMode & 0o777), mtime: 1700000002 })
      callback(null, Buffer.from(p))
    },
    close(_handle, cb) {
      cb(null)
    },
  }
  return sftp
}

test('sftpListDir and sftpBrowseDirs resolve ~ and cache homeDir', async () => {
  const sftp = createMockSftp({
    '/home/tester/sub': { dir: true },
    '/home/tester/notes.txt': 'hello',
  })
  const entry = { lastUsed: 0 }
  const listed = await sftpListDir(sftp, entry, '~')
  assert.equal(listed.path, '/home/tester')
  assert.deepEqual(listed.entries.map((e) => [e.name, e.type]), [['sub', 'dir'], ['notes.txt', 'file']])
  assert.equal(entry.homeDir, '/home/tester')

  const browsed = await sftpBrowseDirs(sftp, entry, '~')
  assert.deepEqual(browsed.dirs, ['sub'])
  // homeDir was cached, so realpath('.') was called only once
  assert.equal(sftp.calls.filter((c) => c[0] === 'realpath' && c[1] === '.').length, 1)
})

test('sftpReadTextFile rejects binary files on initial probe and respects size limit', async () => {
  const binary = Buffer.concat([Buffer.from('PNG\0'), Buffer.alloc(64 * 1024, 0x41)])
  const sftp = createMockSftp({
    '/home/tester/hello.txt': '你好世界',
    '/home/tester/img.bin': binary,
    '/home/tester/big.txt': Buffer.alloc(2048, 0x61),
  })
  const entry = { lastUsed: 0 }
  const text = await sftpReadTextFile(sftp, entry, '~/hello.txt', 1024)
  assert.equal(text.text, '你好世界')
  assert.equal(text.size, Buffer.byteLength('你好世界', 'utf8'))

  await assert.rejects(
    () => sftpReadTextFile(sftp, entry, '~/img.bin', 1024 * 1024),
    (err) => err.statusCode === 400 && /二进制/.test(err.message),
  )
  await assert.rejects(
    () => sftpReadTextFile(sftp, entry, '~/big.txt', 1024),
    (err) => err.statusCode === 413,
  )
})

test('sftpReadTextFile rejects NUL beyond the first 8KB in a large SFTP chunk', async () => {
  const binary = Buffer.alloc(20 * 1024, 0x41)
  binary[10 * 1024] = 0
  const sftp = createMockSftp({ '/home/tester/late-bin.dat': binary }, { readChunkSize: 256 * 1024 })
  await assert.rejects(
    () => sftpReadTextFile(sftp, { lastUsed: 0 }, '~/late-bin.dat', 1024 * 1024),
    (err) => err.statusCode === 400 && /二进制/.test(err.message),
  )
})

test('sftpWriteTextFile performs atomic temp-file write + posixRename and preserves mode', async () => {
  const sftp = createMockSftp({ '/home/tester/app.sh': '#!/bin/sh\necho old\n' })
  sftp.files.get('/home/tester/app.sh').mode = 0o100755
  const entry = { lastUsed: 0 }
  const res = await sftpWriteTextFile(sftp, entry, '~/app.sh', '#!/bin/sh\necho new\n')
  assert.equal(res.path, '/home/tester/app.sh')
  assert.equal(sftp.files.get('/home/tester/app.sh').data.toString('utf8'), '#!/bin/sh\necho new\n')
  assert.equal(sftp.files.get('/home/tester/app.sh').mode & 0o777, 0o755)
  assert.ok(sftp.calls.some((c) => c[0] === 'posixRename' && c[2] === '/home/tester/app.sh'))
})

test('sftpUploadStream cleans temp file and never overwrites target on abort', async () => {
  const sftp = createMockSftp({ '/home/tester/data.bin': 'ORIGINAL' })
  const entry = { lastUsed: 0 }
  const req = new PassThrough()
  const promise = sftpUploadStream(sftp, entry, '~', 'data.bin', req, 1024 * 1024)
  req.write('PARTIAL')
  setTimeout(() => req.emit('aborted'), 15)
  await assert.rejects(() => promise, (err) => err.statusCode === 499)
  assert.equal(sftp.files.get('/home/tester/data.bin').data.toString('utf8'), 'ORIGINAL')
  // No leftover .upload-* temp files
  assert.deepEqual([...sftp.files.keys()], ['/home/tester/data.bin'])
})

test('sftpUploadStream rejects an already-aborted request without creating a target', async () => {
  const sftp = createMockSftp({})
  const req = new PassThrough()
  req.aborted = true
  await assert.rejects(
    () => sftpUploadStream(sftp, { lastUsed: 0 }, '~', 'new.bin', req, 1024 * 1024),
    (err) => err.statusCode === 499,
  )
  assert.deepEqual([...sftp.files.keys()], [])
})

test('sftpCreateEntry creates file/dir and rejects duplicates with 409', async () => {
  const sftp = createMockSftp({})
  const entry = { lastUsed: 0 }
  await sftpCreateEntry(sftp, entry, '~', 'new.txt', 'file')
  assert.ok(sftp.files.has('/home/tester/new.txt'))
  await assert.rejects(
    () => sftpCreateEntry(sftp, entry, '~', 'new.txt', 'file'),
    (err) => err.statusCode === 409,
  )
  await sftpCreateEntry(sftp, entry, '~', 'folder', 'dir')
  assert.ok(sftp.dirs.has('/home/tester/folder'))
})

test('sftpCreateEntry keeps /proc/<pid>/root paths without realpath resolution', async () => {
  const sftp = createMockSftp({})
  const entry = { lastUsed: 0 }
  const result = await sftpCreateEntry(sftp, entry, '/proc/300/root/tmp', 'new.txt', 'file')
  assert.equal(result.path, '/proc/300/root/tmp/new.txt')
  assert.equal(sftp.calls.some((call) => call[0] === 'realpath'), false)
  assert.ok(sftp.files.has('/proc/300/root/tmp/new.txt'))
})

test('sftpRenameEntry renames proc-root paths without realpath and rejects conflicts', async () => {
  const sftp = createMockSftp({ '/proc/300/root/tmp/a.txt': 'a', '/proc/300/root/tmp/b.txt': 'b' })
  const moved = await sftpRenameEntry(sftp, '/proc/300/root/tmp/a.txt', '/proc/300/root/tmp/c.txt')
  assert.equal(moved.handled, true)
  assert.equal(moved.path, '/proc/300/root/tmp/c.txt')
  assert.ok(sftp.files.has('/proc/300/root/tmp/c.txt'))
  assert.equal(sftp.calls.some((call) => call[0] === 'realpath'), false)
  await assert.rejects(
    () => sftpRenameEntry(sftp, '/proc/300/root/tmp/c.txt', '/proc/300/root/tmp/b.txt'),
    (error) => error.statusCode === 409,
  )
})

test('sftpRenameEntry returns handled false for a vanished proc-root source', async () => {
  const sftp = createMockSftp({})
  const result = await sftpRenameEntry(sftp, '/proc/999/root/tmp/missing.txt', '/proc/999/root/tmp/new.txt')
  assert.deepEqual(result, { handled: false })
})

test('copyNameFor handles hidden files, extensions and directories', () => {
  assert.equal(copyNameFor('a.txt', 1), 'a (copy).txt')
  assert.equal(copyNameFor('a.txt', 2), 'a (copy 2).txt')
  assert.equal(copyNameFor('.env', 1), '.env (copy)')
  assert.equal(copyNameFor('archive.tar.gz', 2), 'archive.tar (copy 2).gz')
  assert.equal(copyNameFor('dir', 1, true), 'dir (copy)')
  assert.equal(copyNameFor('dir.with.dot', 1, true), 'dir.with.dot (copy)')
})

test('isPathInsideOrEqual blocks copying a directory into itself or a child', () => {
  assert.equal(isPathInsideOrEqual('/srv/app', '/srv/app'), true)
  assert.equal(isPathInsideOrEqual('/srv/app', '/srv/app/releases'), true)
  assert.equal(isPathInsideOrEqual('/srv/app', '/srv/application'), false)
  assert.equal(isPathInsideOrEqual('/', '/srv/app'), true)
})

test('SshPool dropTarget drops only matching host without stopping the sweeper', () => {
  const pool = new SshPool({ idleCloseMs: 10000 })
  try {
    let endedA = false
    let endedB = false
    const fakeA = { end() { endedA = true } }
    const fakeB = { end() { endedB = true } }
    pool.entries.set('10.0.0.1:22:root', { client: fakeA, lastUsed: 0, activeOps: 0, sftp: null, sftpPromise: null })
    pool.entries.set('10.0.0.2:22:root', { client: fakeB, lastUsed: 0, activeOps: 1, sftp: null, sftpPromise: null })
    pool.dropTarget({ host: '10.0.0.1', port: 22, username: 'root' })
    assert.equal(endedA, true)
    assert.equal(endedB, false)
    assert.equal(pool.entries.has('10.0.0.1:22:root'), false)
    assert.equal(pool.entries.has('10.0.0.2:22:root'), true)
    assert.ok(pool.sweeper, 'sweeper timer must remain active after dropTarget')
  } finally {
    pool.closeAll()
  }
})

test('collectRemote uses steady script when staticMeta is provided and merges cached metadata', async () => {
  let capturedScript = ''
  const fakePool = {
    async exec(_target, script) {
      capturedScript = script
      return {
        code: 0,
        ms: 12,
        stderr: '',
        stdout: [
          '@@UPTIME', '12345',
          '@@CPU1', 'cpu  100 0 50 850 0 0 0 0',
          '@@MEM', 'MemTotal: 16384000 kB', 'MemAvailable: 8192000 kB',
          '@@LOAD', '0.50 0.40 0.30 1/200 123',
          '@@NET', 'eth0: 1000 0 0 0 0 0 0 0 2000 0 0 0 0 0 0 0',
          '@@DF', '/dev/sda1 1000000 400000 600000 40% /',
          '@@GPU', '',
          '@@NPU', '',
          '@@DCU', '',
        ].join('\n'),
      }
    },
  }
  const snap = await collectRemote(fakePool, { host: '10.0.0.1' }, {
    sampleCpu: false,
    staticMeta: {
      hostname: 'gpu-node-1',
      osName: 'Ubuntu 22.04 LTS',
      kernel: '5.15.0',
      cores: 32,
      cpuModel: 'AMD EPYC',
      container: null,
    },
  })
  assert.equal(capturedScript, REMOTE_SCRIPT_STEADY)
  assert.equal(snap.hostname, 'gpu-node-1')
  assert.equal(snap.osName, 'Ubuntu 22.04 LTS')
  assert.equal(snap.cpu.cores, 32)
  assert.equal(snap.cpu.model, 'AMD EPYC')
  assert.ok(snap.cpuRaw && snap.cpuRaw.total === 1000)
})

test('sftpListDir skips redundant realpath for canonical absolute paths', async () => {
  const sftp = createMockSftp({
    '/home/tester/sub': { dir: true },
    '/home/tester/sub/file.txt': 'ok',
  })
  const entry = { lastUsed: 0, homeDir: '/home/tester' }
  const listed = await sftpListDir(sftp, entry, '/home/tester/sub')
  assert.equal(listed.path, '/home/tester/sub')
  assert.deepEqual(listed.entries.map((e) => e.name), ['file.txt'])
  assert.equal(sftp.calls.filter((c) => c[0] === 'realpath').length, 0)
})

test('sftpReadTextFile uses exact sftp.read without extra EOF round-trip and rejects binary', async () => {
  const sftp = createMockSftp({
    '/home/tester/cfg.json': '{"ok":true}',
    '/home/tester/bin.dat': Buffer.from([0x41, 0x00, 0x42]),
  })
  let readCalls = 0
  sftp.read = (handle, buf, offset, length, position, cb) => {
    readCalls += 1
    const file = sftp.files.get(handle.toString('utf8'))
    if (!file || position >= file.data.length) return cb(null, 0)
    const slice = file.data.subarray(position, position + length)
    slice.copy(buf, offset)
    cb(null, slice.length)
  }
  const res = await sftpReadTextFile(sftp, { lastUsed: 0 }, '/home/tester/cfg.json', 1024)
  assert.equal(res.text, '{"ok":true}')
  assert.equal(readCalls, 1)
  assert.equal(sftp.calls.filter((c) => c[0] === 'createReadStream').length, 0)

  await assert.rejects(
    () => sftpReadTextFile(sftp, { lastUsed: 0 }, '/home/tester/bin.dat', 1024),
    (err) => err.statusCode === 400 && /二进制/.test(err.message),
  )
})

test('sftpReadTextFile pipelines concurrent reads for files larger than 256KB', async () => {
  const payload = 'A'.repeat(260 * 1024) + 'B'.repeat(260 * 1024) + 'C'.repeat(180 * 1024)
  const sftp = createMockSftp({ '/home/tester/large.txt': payload })
  let active = 0
  let maxActive = 0
  sftp.read = (handle, buf, offset, length, position, cb) => {
    active += 1
    if (active > maxActive) maxActive = active
    setTimeout(() => {
      const file = sftp.files.get(handle.toString('utf8'))
      const slice = file.data.subarray(position, position + length)
      slice.copy(buf, offset)
      active -= 1
      cb(null, slice.length)
    }, 10)
  }
  const res = await sftpReadTextFile(sftp, { lastUsed: 0 }, '/home/tester/large.txt', 2 * 1024 * 1024)
  assert.equal(res.size, payload.length)
  assert.equal(res.text, payload)
  assert.ok(maxActive >= 2, `expected concurrent pipelined reads, got maxActive=${maxActive}`)
})

test('sftpDeleteFast unlinks files and empty dirs, falls back for non-empty dirs', async () => {
  const sftp = createMockSftp({
    '/home/tester/a.txt': 'hello',
    '/home/tester/empty': { dir: true },
    '/home/tester/nonempty': { dir: true },
    '/home/tester/nonempty/child.txt': 'x',
  })
  sftp.rmdir = (p, cb) => {
    const prefix = p + '/'
    for (const f of sftp.files.keys()) {
      if (f.startsWith(prefix)) return cb(Object.assign(new Error('Directory not empty'), { code: 4 }))
    }
    sftp.dirs.delete(p)
    cb(null)
  }
  const entry = { lastUsed: 0 }
  const r1 = await sftpDeleteFast(sftp, entry, '/home/tester/a.txt')
  assert.equal(r1.handled, true)
  assert.equal(sftp.files.has('/home/tester/a.txt'), false)

  const r2 = await sftpDeleteFast(sftp, entry, '/home/tester/empty')
  assert.equal(r2.handled, true)
  assert.equal(sftp.dirs.has('/home/tester/empty'), false)

  const r3 = await sftpDeleteFast(sftp, entry, '/home/tester/nonempty')
  assert.equal(r3.handled, false)
  assert.equal(sftp.dirs.has('/home/tester/nonempty'), true)
})

test('parseDockerSection splits ::CONTAINERS_ALL by state and collectRemoteDetails runs in parallel', async () => {
  const dockerText = [
    'OK',
    'nginx\tlatest\timg123456789\t140MB\t2 weeks ago',
    '::CONTAINERS_ALL',
    'aaa111222333\tweb\tnginx:latest\tUp 2 hours\t80/tcp\tbridge\trunning',
    'bbb444555666\told\tnginx:latest\tExited (0) 1 day ago\t\tbridge\texited',
  ].join('\n')
  const parsed = parseDockerSection(dockerText)
  assert.equal(parsed.available, true)
  assert.equal(parsed.images.length, 1)
  assert.equal(parsed.running.length, 1)
  assert.equal(parsed.running[0].name, 'web')
  assert.equal(parsed.stopped.length, 1)
  assert.equal(parsed.stopped[0].name, 'old')

  const execCalls = []
  const fakePool = {
    async exec(_target, script) {
      execCalls.push(script)
      if (script.includes('@@DOCKER')) {
        return { code: 0, ms: 5, stderr: '', stdout: '@@DOCKER\n' + dockerText }
      }
      return { code: 0, ms: 5, stderr: '', stdout: '@@PS\n100 root 5.0 1.2 10240 S python3\n' }
    },
  }
  const details = await collectRemoteDetails(fakePool, { host: '10.0.0.1' }, { accelHint: [] })
  assert.equal(execCalls.length, 2)
  assert.equal(execCalls[0].includes('nvidia-smi'), false, 'accelHint=[] should skip accelerator commands')
  assert.equal(details.processes.length, 1)
  assert.equal(details.docker.running.length, 1)
  assert.deepEqual(detectAccelHint([{ vendor: 'NVIDIA', type: 'gpu' }]), ['nvidia'])
})

test('sftpDeleteFast returns handled:false on ENOENT for /proc/<pid>/root paths', async () => {
  const sftp = createMockSftp({})
  const res = await sftpDeleteFast(sftp, { lastUsed: 0 }, '/proc/99999/root/tmp/stale.txt')
  assert.equal(res.handled, false)
})

test('sftpReadTextFile waits for all concurrent workers before closing handle on error', async () => {
  const payload = 'A'.repeat(900 * 1024)
  const sftp = createMockSftp({ '/home/tester/err.txt': payload })
  let inflight = 0
  let closedWhileInflight = false
  sftp.read = (handle, buf, offset, length, position, cb) => {
    inflight += 1
    setTimeout(() => {
      inflight -= 1
      if (position === 256 * 1024) return cb(new Error('I/O error'))
      const file = sftp.files.get(handle.toString('utf8'))
      const slice = file.data.subarray(position, position + length)
      slice.copy(buf, offset)
      cb(null, slice.length)
    }, 10)
  }
  sftp.close = (_handle, cb) => {
    if (inflight > 0) closedWhileInflight = true
    cb(null)
  }
  await assert.rejects(() => sftpReadTextFile(sftp, { lastUsed: 0 }, '/home/tester/err.txt', 2 * 1024 * 1024))
  assert.equal(closedWhileInflight, false, 'handle must not close while concurrent reads are still in flight')
})

test('sftpOpenDownloadStream flags directories with isDirectory:true for archive fallback', async () => {
  const sftp = createMockSftp({ '/home/tester/bundle': { dir: true }, '/home/tester/bundle/a.txt': 'hello' })
  await assert.rejects(
    () => sftpOpenDownloadStream(sftp, { lastUsed: 0 }, '/home/tester/bundle'),
    (error) => error && error.isDirectory === true && error.path === '/home/tester/bundle',
  )
})

test('sftpReadTextFile handles short 32KB SFTP first-chunk reads without truncation', async () => {
  const payload = 'X'.repeat(80 * 1024)
  const sftp = createMockSftp({ '/home/tester/short.txt': payload }, { readChunkSize: 32 * 1024 })
  const res = await sftpReadTextFile(sftp, { lastUsed: 0 }, '/home/tester/short.txt', 2 * 1024 * 1024)
  assert.equal(res.size, payload.length)
  assert.equal(res.text.length, payload.length)
})

test('sftpReadTextFile preserves trailing whitespace in filenames', async () => {
  const sftp = createMockSftp({ '/home/tester/note.txt ': 'with space' })
  const res = await sftpReadTextFile(sftp, { lastUsed: 0 }, '/home/tester/note.txt ', 1024 * 1024)
  assert.equal(res.text, 'with space')
})

test('SshPool dropTarget removes client and sftp event listeners on drop', () => {
  const pool = new SshPool({ idleCloseMs: 60000 })
  let clientCleared = false
  let sftpCleared = false
  const fakeEntry = {
    key: '10.0.0.1:22:root',
    lastUsed: Date.now(),
    activeOps: 0,
    ready: Promise.resolve(),
    sftp: {
      end() {},
      removeAllListeners() { sftpCleared = true },
    },
    sftpPromise: null,
    client: {
      end() {},
      destroy() {},
      removeAllListeners() { clientCleared = true },
    },
  }
  pool.entries.set(fakeEntry.key, fakeEntry)
  pool.dropTarget({ host: '10.0.0.1', port: 22, username: 'root' })
  assert.equal(pool.entries.size, 0)
  assert.equal(sftpCleared, true)
  assert.equal(clientCleared, true)
  pool.closeAll()
})

test('sftpAtomicRename uses the backup fallback for OP_UNSUPPORTED posix-rename', async () => {
  const sftp = createMockSftp({ '/home/tester/app.sh': 'OLD' })
  sftp.ext_openssh_rename = (_src, _dst, cb) => cb(Object.assign(new Error('Operation unsupported'), { code: 8 }))
  const res = await sftpWriteTextFile(sftp, { lastUsed: 0 }, '~/app.sh', 'NEW')
  assert.equal(res.path, '/home/tester/app.sh')
  assert.equal(sftp.files.get('/home/tester/app.sh').data.toString('utf8'), 'NEW')
  assert.equal([...sftp.files.keys()].some((name) => name.includes('.bak-')), false)
})

test('sftpAtomicRename does not fall back on non-OP_UNSUPPORTED posix-rename errors', async () => {
  const sftp = createMockSftp({ '/home/tester/app.sh': 'OLD' })
  sftp.ext_openssh_rename = (_src, _dst, cb) => cb(Object.assign(new Error('extension failure'), { code: 4 }))
  await assert.rejects(
    () => sftpWriteTextFile(sftp, { lastUsed: 0 }, '~/app.sh', 'NEW'),
    (error) => error && error.statusCode === 400,
  )
  assert.equal(sftp.files.get('/home/tester/app.sh').data.toString('utf8'), 'OLD')
  assert.equal(sftp.calls.some((call) => call[0] === 'rename'), false)
})

function makeTestPrivateKey(encrypted = false) {
  const encoding = { type: 'pkcs1', format: 'pem' }
  if (encrypted) {
    encoding.cipher = 'aes-256-cbc'
    encoding.passphrase = 'test-passphrase'
  }
  return crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: encoding }).privateKey
}

function withFakeHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ssh-home-'))
  const previousHome = process.env.HOME
  const previousProfile = process.env.USERPROFILE
  const previousAgent = process.env.SSH_AUTH_SOCK
  try {
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true })
    process.env.HOME = home
    process.env.USERPROFILE = home
    process.env.SSH_AUTH_SOCK = 'test-agent-socket'
    return fn(home)
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    if (previousProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = previousProfile
    if (previousAgent === undefined) delete process.env.SSH_AUTH_SOCK
    else process.env.SSH_AUTH_SOCK = previousAgent
    fs.rmSync(home, { recursive: true, force: true })
  }
}

test('connectionOptions does not blindly consume invalid ~/.ssh default identity files', () => {
  withFakeHome((home) => {
    fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), 'dummy-default-key')
    const options = connectionOptions({ host: '127.0.0.1', port: 22, username: 'tester' }, 3000)
    assert.equal(options.privateKey, undefined)
    assert.ok(options.agent)
  })
})

test('connectionOptions falls back to a valid unencrypted default identity', () => {
  withFakeHome((home) => {
    const key = makeTestPrivateKey(false)
    fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), key)
    const options = connectionOptions({ host: '127.0.0.1', port: 22, username: 'tester' }, 3000)
    assert.ok(Buffer.isBuffer(options.privateKey))
    assert.equal(options.privateKey.toString('utf8'), key)
    assert.ok(options.agent)
  })
})

test('connectionOptions skips an encrypted default identity without passphrase and keeps agent', () => {
  withFakeHome((home) => {
    const key = makeTestPrivateKey(true)
    fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), key)
    const options = connectionOptions({ host: '127.0.0.1', port: 22, username: 'tester' }, 3000)
    assert.equal(options.privateKey, undefined)
    assert.ok(options.agent)
  })
})

test('connectionOptions prefers an explicit IdentityFile over default identities', () => {
  withFakeHome((home) => {
    const defaultKey = makeTestPrivateKey(false)
    const explicitKey = makeTestPrivateKey(false)
    fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), defaultKey)
    const explicitPath = path.join(home, 'explicit.key')
    fs.writeFileSync(explicitPath, explicitKey)
    const options = connectionOptions({ host: '127.0.0.1', port: 22, username: 'tester', privateKeyPath: explicitPath }, 3000)
    assert.equal(options.privateKey.toString('utf8'), explicitKey)
    assert.equal(options.privateKeyPath, explicitPath)
  })
})

test('dockerImageCommandRef keeps the repository tag used for multi-tag image removal', () => {
  assert.equal(dockerImageCommandRef({ id: 'sha256:aaa', repository: 'repo', tag: 'v1' }), 'repo:v1')
  assert.equal(dockerImageCommandRef({ id: 'sha256:aaa', repository: '<none>', tag: '<none>' }), 'sha256:aaa')
})

test('SshPool dropTarget leaves error sinks so late ssh2/SFTP errors cannot crash the host', () => {
  const pool = new SshPool({ idleCloseMs: 60000 })
  const sinks = []
  const makeChannel = (label) => ({
    end() {},
    destroy() {},
    removeAllListeners() {},
    on(event, handler) { if (event === 'error') sinks.push([label, handler]) },
  })
  const fakeEntry = {
    key: '10.0.0.2:22:root',
    lastUsed: Date.now(),
    activeOps: 0,
    ready: Promise.resolve(),
    sftp: makeChannel('sftp'),
    sftpPromise: null,
    client: makeChannel('client'),
  }
  pool.entries.set(fakeEntry.key, fakeEntry)
  pool.dropTarget({ host: '10.0.0.2', port: 22, username: 'root' })
  assert.deepEqual(sinks.map(([label]) => label).sort(), ['client', 'sftp'])
  for (const [, handler] of sinks) assert.doesNotThrow(() => handler(new Error('late protocol error')))
  pool.closeAll()
})
