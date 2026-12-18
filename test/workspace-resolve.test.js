import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { mirrorDirectoryName, resolveWorkspacePath, resolveWorkspaceSession } from '../lib/machines.js'

const targets = [
  { id: 'ssh:gpu-p100-161.in.hexops.cn', host: 'gpu-p100-161.in.hexops.cn', port: 22, username: 'test', alias: 'gpu-p100-161.in.hexops.cn' },
  { id: 'ssh:gpu-p100-162.in.hexops.cn', host: 'gpu-p100-162.in.hexops.cn', port: 22, username: 'test', alias: 'gpu-p100-162.in.hexops.cn' },
  { id: 'ssh:gpu-p100', host: 'gpu-p100', port: 22, username: 'test', alias: 'gpu-p100' },
  { id: 'ssh:172.18.21.162', host: '172.18.21.162', port: 22, username: 'test', alias: '162' },
]

function writeSession(root, id, cwd) {
  const dirName = '--' + cwd.replace(/[\\/:]/g, '-') + '--'
  const sessionDir = path.join(root, 'sessions', dirName, id)
  fs.mkdirSync(sessionDir, { recursive: true })
  const header = JSON.stringify({ type: 'session', version: 4, id, cwd, isSeeded: true, delegationDepth: 0, agentPreset: 'standard' }) + '\n'
  fs.writeFileSync(path.join(sessionDir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(header)))
}

test('mirrorDirectoryName extracts the host-user-port directory', () => {
  assert.equal(
    mirrorDirectoryName('C:\\Users\\x\\.dsh\\remote-workspaces\\gpu-p100-161.in.hexops.cn-test-22\\test'),
    'gpu-p100-161.in.hexops.cn-test-22',
  )
  assert.equal(mirrorDirectoryName('/home/x/.dsh/remote-workspaces/172.18.21.162-test-22/git/sub'), '172.18.21.162-test-22')
  assert.equal(mirrorDirectoryName('C:\\Users\\x\\Desktop\\project'), '')
})

test('hostname mirror directories resolve to the longest matching ssh target', () => {
  const cwd = 'C:\\Users\\x\\.dsh\\remote-workspaces\\gpu-p100-161.in.hexops.cn-test-22\\test'
  const result = resolveWorkspacePath(cwd, { targets })
  assert.deepEqual(result, {
    local: false,
    host: 'gpu-p100-161.in.hexops.cn',
    id: 'ssh:gpu-p100-161.in.hexops.cn',
    username: 'test',
    path: cwd,
  })
})

test('mirror directory without a username still matches host-port', () => {
  const cwd = 'C:\\Users\\x\\.dsh\\remote-workspaces\\gpu-p100-162.in.hexops.cn-22\\project'
  assert.equal(resolveWorkspacePath(cwd, { targets }).id, 'ssh:gpu-p100-162.in.hexops.cn')
})

test('resolveWorkspaceSession reads a 161 session cwd and returns its target id', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ws-resolve-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = root
  try {
    const cwd = 'C:\\Users\\x\\.dsh\\remote-workspaces\\gpu-p100-161.in.hexops.cn-test-22\\test'
    const id = 'session-32249392-40b4-4e72-99f4-6f420163b1cd'
    writeSession(root, id, cwd)
    const result = resolveWorkspaceSession(id, { targets })
    assert.equal(result.local, false)
    assert.equal(result.id, 'ssh:gpu-p100-161.in.hexops.cn')
    assert.equal(result.host, 'gpu-p100-161.in.hexops.cn')
    assert.equal(result.username, 'test')
    assert.equal(result.path, cwd)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('local workspaces stay local', () => {
  const cwd = 'C:\\Users\\x\\Desktop\\备库'
  assert.deepEqual(resolveWorkspacePath(cwd, { targets }), { local: true, path: cwd })
})
