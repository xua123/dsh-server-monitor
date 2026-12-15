import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { REMOTE_DETAILS_SCRIPT } from '../lib/collect-remote.js'
import { REMOTE_LIST_DIR, REMOTE_LIST_POSIX, createMonitor } from '../lib/index.js'

/** A POSIX shell to run the remote snippets against; Git for Windows ships one. */
function findShell() {
  const candidates = ['sh', 'C:\\Program Files\\Git\\bin\\sh.exe']
  for (const shell of candidates) {
    try {
      execFileSync(shell, ['-c', 'echo ok'], { stdio: 'pipe' })
      return shell
    } catch {
      /* try next */
    }
  }
  return null
}

const SHELL = findShell()
const runShell = (script, cwd) => execFileSync(SHELL, ['-c', script], { cwd, encoding: 'utf8' })

test('details script only takes PIDs from the NVIDIA CSV pid column', { skip: SHELL === null && 'no POSIX shell' }, () => {
  const pidLine = REMOTE_DETAILS_SCRIPT.split('\n').find((line) => line.startsWith('_pids='))
  assert.ok(pidLine, 'details script must define _pids')
  const script = [
    "_gpu_proc='GPU-aaa, 3333, python3, 40960\nGPU-bbb, 4444, python3, 2048\nGPU-aaa, 3333, python3, 100'",
    "_npu_out='| 0  910B | OK | 93.5  45  0 / 0 |\n| 0  0  | 0000:C1:00.0 | 0  3154 / 15662 |'",
    "_dcu_proc='PID 1 2 80'",
    pidLine,
    'echo $_pids',
  ].join('\n')
  assert.equal(runShell(script).trim(), '3333 4444')
})

test('remote directory listing returns one row per entry on both paths', { skip: SHELL === null && 'no POSIX shell' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ls-test-'))
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello')
    fs.writeFileSync(path.join(dir, '.hidden'), 'x')
    fs.mkdirSync(path.join(dir, 'sub'))
    const parse = (stdout) => stdout.trim().split(/\r?\n/).map((line) => line.split('\t')).sort((a, b) => a[3].localeCompare(b[3]))
    for (const script of [REMOTE_LIST_DIR, REMOTE_LIST_POSIX]) {
      const rows = parse(runShell(script, dir))
      assert.deepEqual(rows.map((row) => row[3]), ['.hidden', 'a.txt', 'sub'])
      assert.deepEqual(rows.map((row) => row[0]), ['f', 'f', 'd'])
      assert.equal(Number(rows[1][1]), 5)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('SSE push reuses cached samples instead of collecting again', async () => {
  const prevHome = process.env.DSH_HOME
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sse-test-'))
  process.env.DSH_HOME = tmpDir
  const monitor = createMonitor({ includeSshConfig: false, showLocal: true })
  try {
    await monitor.snapshot()
    const before = monitor.state.history.get('local').length
    const writes = []
    monitor.state.sseClients.add({ onlyHost: '', res: { write: (chunk) => writes.push(chunk) }, close: () => {} })
    monitor.state.onHostUpdated('any')
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(writes.length, 1)
    assert.match(writes[0], /^event: snapshot\n/)
    assert.equal(monitor.state.history.get('local').length, before, 'push must not sample the local host again')
  } finally {
    monitor.close()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
