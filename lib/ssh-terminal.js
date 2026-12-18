/**
 * Interactive stdin/stdout SSH terminal bridge.
 *
 * Launched by the plugin's local launcher file. It authenticates with the same
 * target credentials as the resource collector (password, explicit key, default
 * OpenSSH key, or ssh-agent), then proxies a remote PTY to the local terminal.
 * Secrets stay in the host process/profile files and never appear in argv.
 */
import { createRequire } from 'node:module'
import { connectionOptions, createHostKeyVerifier } from './ssh.js'
import { TERMINAL_SHELL_COMMAND, decodeBridgeArg, resolveTerminalTarget } from './terminal-bridge.js'

const require = createRequire(import.meta.url)
const ssh2 = require('ssh2')
const SshClient = ssh2 && ssh2.Client

function readFlag(name) {
  const index = process.argv.indexOf(name)
  if (index < 0 || index + 1 >= process.argv.length) return ''
  return String(process.argv[index + 1] || '')
}

function fail(message) {
  process.stderr.write(String(message || '远程终端启动失败') + '\n')
  process.exit(1)
}

const hostId = decodeBridgeArg(readFlag('--host'))
const sshConfigFile = decodeBridgeArg(readFlag('--ssh-config'))
const containerId = decodeBridgeArg(readFlag('--container'))
const timeoutMs = Math.max(2000, Number(readFlag('--timeout')) || 8000)
const hostKeyPolicy = readFlag('--policy') === 'off' ? 'off' : 'tofu'

if (hostId === '') fail('远程终端缺少主机 ID')
if (typeof SshClient !== 'function') fail('ssh2 不可用')
if (containerId !== '' && !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(containerId)) fail('容器 ID 或名称无效')

const target = resolveTerminalTarget(hostId, sshConfigFile)
if (target === null) fail('找不到对应服务器')
if (target.kind === 'local') fail('本机不需要远程终端桥接')

const options = connectionOptions(target, timeoutMs)
options.hostVerifier = createHostKeyVerifier(target, { hostKeyPolicy })
const client = new SshClient()
let rawMode = false
let stream = null

function cleanup() {
  if (rawMode) {
    rawMode = false
    try { process.stdin.setRawMode(false) } catch { /* ignore */ }
  }
  try { process.stdin.pause() } catch { /* ignore */ }
  try { process.stdin.destroy() } catch { /* ignore */ }
  try { client.end() } catch { /* ignore */ }
}

function attach(nextStream) {
  stream = nextStream
  if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
    try {
      process.stdin.setRawMode(true)
      rawMode = true
    } catch { /* keep cooked mode */ }
  }
  process.stdin.resume()
  process.stdin.on('data', (chunk) => {
    try { stream.write(chunk) } catch { /* channel closed */ }
  })
  process.stdin.on('end', () => {
    try { stream.end() } catch { /* ignore */ }
  })
  stream.on('data', (chunk) => { process.stdout.write(chunk) })
  if (stream.stderr) stream.stderr.on('data', (chunk) => { process.stderr.write(chunk) })
  stream.once('error', (error) => {
    process.stderr.write('远程终端已断开：' + String(error && error.message ? error.message : error) + '\n')
    cleanup()
    process.exitCode = 1
  })
  stream.once('close', () => {
    cleanup()
    process.exitCode = 0
  })
  if (process.platform !== 'win32') {
    process.on('SIGWINCH', () => {
      try {
        const rows = Number(process.stdout.rows) || 40
        const cols = Number(process.stdout.columns) || 120
        stream.setWindow(rows, cols, 0, 0)
      } catch { /* ignore resize failures */ }
    })
  }
  process.on('SIGTERM', () => { cleanup(); process.exit(0) })
}

client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
  finish(prompts.map(() => target.password || ''))
})
client.once('ready', () => {
  const pty = {
    term: process.env.TERM || 'xterm-256color',
    cols: Number(process.stdout.columns) || 120,
    rows: Number(process.stdout.rows) || 40,
  }
  try {
    if (containerId !== '') {
      client.exec('docker exec -it ' + containerId + ' ' + TERMINAL_SHELL_COMMAND, { pty }, (error, nextStream) => {
        if (error) fail('打开容器终端失败：' + String(error.message || error))
        attach(nextStream)
      })
    } else {
      client.shell(pty, (error, nextStream) => {
        if (error) fail('打开远程终端失败：' + String(error.message || error))
        attach(nextStream)
      })
    }
  } catch (error) {
    fail('打开远程终端失败：' + String(error && error.message ? error.message : error))
  }
})
client.on('error', (error) => {
  fail('远程终端连接失败：' + String(error && error.message ? error.message : error))
})
client.on('close', () => {
  if (stream === null) {
    cleanup()
    if (process.exitCode === undefined) process.exitCode = 0
  }
})

try {
  client.connect(options)
} catch (error) {
  fail('远程终端连接失败：' + String(error && error.message ? error.message : error))
}
