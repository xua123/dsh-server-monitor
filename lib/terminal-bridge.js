/**
 * Helpers shared by the host plugin and the small stdio SSH terminal bridge.
 *
 * The bridge reuses the same target records and `connectionOptions()` as the
 * collector, so a server that is online can open a terminal without asking for
 * the password again. Arguments passed through the local shell are base64url
 * encoded so host IDs and paths survive cmd.exe/PowerShell/POSIX quoting.
 */
import fs from 'node:fs'
import path from 'node:path'
import { loadTargets, mergeTargets } from './machines.js'
import { loadManualTargets, toSshTarget } from './manual-targets.js'

export const TERMINAL_SHELL_COMMAND = 'sh -c "if [ -x /bin/bash ]; then exec /bin/bash -l; else exec /bin/sh -l; fi"'

export function encodeBridgeArg(value) {
  return Buffer.from(String(value == null ? '' : value), 'utf8').toString('base64url')
}

export function decodeBridgeArg(value) {
  const text = String(value == null ? '' : value)
  if (text === '') return ''
  return Buffer.from(text, 'base64url').toString('utf8')
}

/** Resolve the local Node binary used to run the stdio terminal bridge. */
export function resolveNodeExecutable() {
  const execPath = String(process.execPath || '')
  if (/^node(?:\.exe)?$/i.test(path.basename(execPath))) return execPath
  const bundled = path.join(
    path.dirname(execPath),
    'resources',
    'runtime',
    'primary-runtime',
    'dependencies',
    'node',
    'bin',
    process.platform === 'win32' ? 'node.exe' : 'node',
  )
  try {
    if (fs.statSync(bundled).isFile()) return bundled
  } catch { /* fall through */ }
  const fromEnv = String(process.env.DSH_NODE_EXECUTABLE || '')
  if (fromEnv !== '' && /^node(?:\.exe)?$/i.test(path.basename(fromEnv))) return fromEnv
  return 'node'
}

export function bridgeArgs({ hostId, sshConfigFile = '', containerId = '', timeoutMs = 8000, hostKeyPolicy = 'tofu' } = {}) {
  const args = ['--host', encodeBridgeArg(hostId)]
  if (sshConfigFile) args.push('--ssh-config', encodeBridgeArg(sshConfigFile))
  if (containerId) args.push('--container', encodeBridgeArg(containerId))
  args.push('--timeout', String(Math.max(1000, Number(timeoutMs) || 8000)))
  if (hostKeyPolicy) args.push('--policy', String(hostKeyPolicy))
  return args
}

export function formatBridgeCommand(nodePath, bridgePath, args, platform = process.platform) {
  const quote = platform === 'win32'
    ? (value) => '"' + String(value).replace(/"/g, '""') + '"'
    : (value) => "'" + String(value).replace(/'/g, "'\\''") + "'"
  return [nodePath, bridgePath, ...args].map(quote).join(' ')
}

/** Resolve the same target view the HTTP host uses (`ssh:` and `manual:` ids). */
export function resolveTerminalTarget(hostId, sshConfigFile = '') {
  const loaded = loadTargets({ includeSshConfig: true, sshConfigFile })
  const manual = loadManualTargets().map(toSshTarget)
  return mergeTargets(loaded.targets, manual).find((item) => item.id === hostId) || null
}
