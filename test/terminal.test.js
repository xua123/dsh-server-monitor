import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  bridgeArgs,
  decodeBridgeArg,
  encodeBridgeArg,
  formatBridgeCommand,
  resolveTerminalTarget,
} from '../lib/terminal-bridge.js'

test('terminal bridge arguments are base64url encoded and restore exactly', () => {
  const hostId = 'manual:manual-abc123'
  const encoded = encodeBridgeArg(hostId)
  assert.match(encoded, /^[A-Za-z0-9_-]+$/)
  assert.equal(decodeBridgeArg(encoded), hostId)
  const args = bridgeArgs({
    hostId,
    sshConfigFile: 'C:/Users/test/.ssh/config',
    containerId: 'vllm-srv',
    timeoutMs: 5000,
    hostKeyPolicy: 'tofu',
  })
  assert.equal(args[0], '--host')
  assert.equal(decodeBridgeArg(args[1]), hostId)
  assert.ok(args.includes('--container'))
  assert.equal(decodeBridgeArg(args[args.indexOf('--container') + 1]), 'vllm-srv')
  assert.equal(args[args.indexOf('--timeout') + 1], '5000')
  assert.equal(args[args.indexOf('--policy') + 1], 'tofu')
})

test('terminal bridge command quotes runtime paths and never takes a password argument', () => {
  const args = bridgeArgs({ hostId: 'ssh:gpu-box', containerId: 'c1', timeoutMs: 4000 })
  const win = formatBridgeCommand('C:/Program Files/nodejs/node.exe', 'C:/tmp/bridge.mjs', args, 'win32')
  assert.ok(win.includes('"C:/Program Files/nodejs/node.exe"'))
  assert.ok(win.includes('"C:/tmp/bridge.mjs"'))
  assert.ok(!win.includes('ssh:gpu-box'), 'host id must be encoded, not embedded raw')
  assert.ok(win.includes(encodeBridgeArg('ssh:gpu-box')))
  const posix = formatBridgeCommand('/usr/bin/node', '/tmp/bridge.mjs', args, 'linux')
  assert.ok(posix.includes("'/usr/bin/node'"))
  assert.ok(posix.includes("'/tmp/bridge.mjs'"))
})

test('resolveTerminalTarget resolves ssh-config targets by id', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-term-target-'))
  try {
    const configFile = path.join(root, 'config')
    fs.writeFileSync(configFile, 'Host demo-box\n  HostName 10.0.0.8\n  User tester\n  Port 2222\n', 'utf8')
    const target = resolveTerminalTarget('ssh:demo-box', configFile)
    assert.ok(target)
    assert.equal(target.id, 'ssh:demo-box')
    assert.equal(target.host, '10.0.0.8')
    assert.equal(target.username, 'tester')
    assert.equal(target.port, 2222)
    assert.equal(resolveTerminalTarget('ssh:missing', configFile), null)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
