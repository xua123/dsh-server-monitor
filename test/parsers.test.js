import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  parseDcuPids,
  parseDcuSmi,
  parseGpuCsv,
  parseNpuSmi,
  parseNvidiaApps,
} from '../lib/gpu.js'
import {
  computeCpuDelta,
  friendlyProcName,
  parseContainerInfo,
  parseNetDev,
  parseProcInfo,
  parseRemoteDetails,
  parseRemoteSnapshot,
} from '../lib/collect-remote.js'
import { parseDockerSection, summarizeDockerInspect } from '../lib/docker.js'
import { parsePsOutput } from '../lib/processes.js'
import { readSshConfigTargets } from '../lib/machines.js'
import { readJsonFile, writeJsonFile } from '../lib/util.js'
import { loadHostPrefs, loadTargetAliases, setHostPrefs, setTargetAlias } from '../lib/manual-targets.js'

test('parseGpuCsv parses full NVIDIA output and maps compute capability', () => {
  const stdout = [
    '0, NVIDIA A100-SXM4-80GB, 76, 40960, 81920, 8.0, 58, 245.5, GPU-aaa',
    '1, Tesla V100-SXM2-32GB, 12, 2048, 32768, [N/A], 42, 65.0, GPU-bbb',
  ].join('\n')
  const gpus = parseGpuCsv(stdout)
  assert.equal(gpus.length, 2)
  assert.equal(gpus[0].type, 'gpu')
  assert.equal(gpus[0].vendor, 'NVIDIA')
  assert.equal(gpus[0].utilization, 76)
  assert.equal(gpus[0].memoryPercent, 50)
  assert.equal(gpus[0].temperature, 58)
  assert.equal(gpus[0].powerW, 245.5)
  assert.equal(gpus[0].uuid, 'GPU-aaa')
  assert.equal(gpus[1].computeCap, '7.0')
})

test('parseNvidiaApps maps gpu_uuid back to GPU index and memory percent', () => {
  const cards = parseGpuCsv('0, NVIDIA A100-SXM4-80GB, 50, 40960, 81920, 8.0, 55, 200, GPU-111')
  const procs = parseNvidiaApps('GPU-111, 23456, /usr/bin/python3, 20480', cards)
  assert.equal(procs.length, 1)
  assert.equal(procs[0].deviceIndex, 0)
  assert.equal(procs[0].pid, 23456)
  assert.equal(procs[0].memoryPercent, 25)
  assert.equal(procs[0].type, 'gpu')
})

test('parseNpuSmi parses Huawei Ascend NPU cards and bottom process list', () => {
  const npuOut = `
+------------------------------------------------------------------------------------------------+
| npu-smi 23.0.0                   Version: 23.0.0                                               |
+---------------------------+---------------+----------------------------------------------------+
| NPU   Name                | Health        | Power(W)    Temp(C)           Hugepages-Usage(page)|
| Chip                      | Bus-Id        | AICore(%)   Memory-Usage(MB)  HBM-Usage(MB)        |
+===========================+===============+====================================================+
| 0     910B2               | OK            | 92.4        48                0    / 0             |
| 0                         | 0000:C1:00.0  | 85          2400 / 15000      32768 / 65536        |
+===========================+===============+====================================================+
| 1     910B2               | OK            | 68.0        41                0    / 0             |
| 0                         | 0000:C2:00.0  | 0           1200 / 15000      0     / 65536        |
+===========================+===============+====================================================+
+---------------------------+---------------+----------------------------------------------------+
| NPU   Chip                | Process id    | Process name             | Memory(MB)              |
+===========================+===============+====================================================+
| 0     0                   | 41203         | python3                  | 32000                   |
+===========================+===============+====================================================+
`
  const { cards, processes } = parseNpuSmi(npuOut)
  assert.equal(cards.length, 2)
  assert.equal(cards[0].type, 'npu')
  assert.equal(cards[0].name, 'Ascend 910B2')
  assert.equal(cards[0].utilization, 85)
  assert.equal(cards[0].memoryPercent, 50)
  assert.equal(cards[0].temperature, 48)
  assert.equal(cards[0].powerW, 92.4)
  assert.equal(cards[0].memoryLabel, '显存')

  assert.equal(processes.length, 1)
  assert.equal(processes[0].type, 'npu')
  assert.equal(processes[0].deviceIndex, 0)
  assert.equal(processes[0].pid, 41203)
  assert.equal(processes[0].name, 'python3')
})

test('parseDcuSmi and parseDcuPids handle Hygon DCU JSON and pid table', () => {
  const jsonOut = JSON.stringify({
    card0: {
      'Card series': 'Hygon DCU K100',
      'DCU use (%)': '64',
      'VRAM Total Memory (B)': String(64 * 1024 ** 3),
      'VRAM Total Used Memory (B)': String(16 * 1024 ** 3),
      'Temperature (Sensor edge) (C)': '51.0',
      'Average Graphics Package Power (W)': '185.0',
    },
  })
  const cards = parseDcuSmi(jsonOut, 'dcu')
  assert.equal(cards.length, 1)
  assert.equal(cards[0].type, 'dcu')
  assert.equal(cards[0].utilization, 64)
  assert.equal(cards[0].memoryPercent, 25)

  const pids = parseDcuPids('9876  vllm-worker  0  8192 MB', cards, 'dcu')
  assert.equal(pids.length, 1)
  assert.equal(pids[0].pid, 9876)
  assert.equal(pids[0].deviceIndex, 0)
  assert.equal(pids[0].memoryPercent, 12.5)

  const tableOut = [
    '0   44.0c   160.0W   12%   78%',
    'DCU[0] : Card series: Hygon Z100L',
  ].join('\n')
  const tableCards = parseDcuSmi(tableOut, 'dcu')
  assert.equal(tableCards.length, 1)
  assert.equal(tableCards[0].type, 'dcu')
  assert.equal(tableCards[0].name, 'Hygon Z100L')
  assert.equal(tableCards[0].utilization, 78)
  assert.equal(tableCards[0].memoryPercent, 12)
})

test('parsePsOutput parses top processes including commands with spaces', () => {
  const psOut = [
    '  1024 root      123.4  12.5 2097152 Rl   python3 train.py --epochs 10',
    '  2048 deploy      2.1   0.5   65536 S    node server.js',
  ].join('\n')
  const procs = parsePsOutput(psOut)
  assert.equal(procs.length, 2)
  assert.equal(procs[0].pid, 1024)
  assert.equal(procs[0].cpuPercent, 123.4)
  assert.equal(procs[0].command, 'python3 train.py --epochs 10')
})

test('parseRemoteSnapshot and parseRemoteDetails integrate CPU, memory, and accelerators', () => {
  const snapOut = [
    '@@HOST', 'ai-node-01',
    '@@OS', '"Ubuntu 22.04.4 LTS"',
    '@@KERNEL', '5.15.0-91-generic',
    '@@UPTIME', '86400',
    '@@CPU1', 'cpu  100 0 50 850 0 0 0 0',
    '@@CPU2', 'cpu  200 0 100 1050 0 0 0 0',
    '@@MEM', 'MemTotal: 1000000 kB\nMemAvailable: 250000 kB',
    '@@LOAD', '1.20 0.85 0.60 2/345',
    '@@NPROC', '64',
    '@@DF', '/dev/nvme0n1p1 10485760 5242880 5242880 50% /',
    '@@GPU', '0, NVIDIA H100, 90, 40960, 81920, 9.0, 62, 350, GPU-h100',
  ].join('\n')

  const snap = parseRemoteSnapshot(snapOut, 18)
  assert.equal(snap.hostname, 'ai-node-01')
  assert.equal(snap.cpu.cores, 64)
  assert.equal(snap.memory.percent, 75)
  assert.equal(snap.gpus.length, 1)
  assert.equal(snap.gpus[0].type, 'gpu')

  const detailsOut = [
    '@@PS', ' 3333 aiuser 99.5 18.2 1048576 R python3 -m vllm',
    '@@GPU', '0, NVIDIA H100, 90, 40960, 81920, 9.0, 62, 350, GPU-h100',
    '@@GPU_PROC', 'GPU-h100, 3333, python3, 40960',
  ].join('\n')
  const details = parseRemoteDetails(detailsOut)
  assert.equal(details.processes.length, 1)
  assert.equal(details.acceleratorProcesses.length, 1)
  assert.equal(details.acceleratorProcesses[0].memoryPercent, 50)
})

test('setTargetAlias, loadTargetAliases, setHostPrefs and loadHostPrefs persist properly', () => {
  const prevHome = process.env.DSH_HOME
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mon-test-'))
  process.env.DSH_HOME = tmpDir
  try {
    setTargetAlias('node-1', 'A100 训练节点')
    assert.deepEqual({ ...loadTargetAliases() }, { 'node-1': 'A100 训练节点' })
    setTargetAlias('node-1', '   ')
    assert.deepEqual({ ...loadTargetAliases() }, {})

    setHostPrefs('node-1', { pinned: true, tags: ['训练', 'A100', '训练'] })
    assert.deepEqual({ ...loadHostPrefs() }, { 'node-1': { pinned: true, tags: ['训练', 'A100'], monitorPaused: false } })
    setHostPrefs('node-1', { pinned: false, tags: [] })
    assert.deepEqual({ ...loadHostPrefs() }, {})
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('parseNetDev sums physical interfaces and ignores lo/docker/veth', () => {
  const netOut = [
    'Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets',
    '    lo: 1000000 100 0 0 0 0 0 0 1000000 100 0 0 0 0 0 0',
    'docker0: 500000 50 0 0 0 0 0 0 500000 50 0 0 0 0 0 0',
    '  eth0: 2048000 200 0 0 0 0 0 0 1024000 100 0 0 0 0 0 0',
  ].join('\n')
  const net = parseNetDev(netOut)
  assert.equal(net.rxBytes, 2048000)
  assert.equal(net.txBytes, 1024000)
})

test('parseContainerInfo parses cgroup v2 CPU and memory limits', () => {
  const cOut = ['yes', '400000 100000', String(16 * 1024 ** 3)].join('\n')
  const info = parseContainerInfo(cOut)
  assert.equal(info.isContainer, true)
  assert.equal(info.cpuLimit, 4)
  assert.equal(info.memLimitBytes, 16 * 1024 ** 3)
  assert.equal(parseContainerInfo('no\n'), null)
})

test('parseProcInfo resolves systemd units and script names', () => {
  const info = parseProcInfo([
    '@@PID 100',
    'unit=llama-server.service',
    'comm=python3',
    'args=/usr/bin/python3 /opt/llama/server.py',
    '@@PID 200',
    'unit=',
    'comm=python',
    'args=python -m vllm.entrypoints.openai.api_server',
  ].join('\n'))
  assert.equal(friendlyProcName(info.get(100), 100), 'llama-server')
  assert.equal(friendlyProcName(info.get(200), 200), 'vllm')
})

test('parseDockerSection keeps empty trailing fields', () => {
  const docker = parseDockerSection([
    'OK',
    'repo\ttag\tabc\t10MB\tnow',
    '::IMAGES_END',
    'c1\tweb\tnginx\tUp 1 hour\t',
    '::RUNNING_END',
    'c2\told\tnginx\tExited (0)\t',
  ].join('\n'))
  assert.equal(docker.available, true)
  assert.equal(docker.images.length, 1)
  assert.equal(docker.running.length, 1)
  assert.equal(docker.running[0].name, 'web')
  assert.equal(docker.stopped.length, 1)
})

test('summarizeDockerInspect extracts ports, networks and mounts', () => {
  const summary = summarizeDockerInspect(JSON.stringify([{
    Id: 'abcdef1234567890', Name: '/web', Path: 'nginx', Args: ['-g', 'daemon off;'],
    Created: '2026-11-18T10:00:00Z',
    State: { Status: 'running', Running: true, ExitCode: 0, StartedAt: '2026-11-18T10:00:01Z' },
    Config: { Image: 'nginx:latest' },
    HostConfig: { RestartPolicy: { Name: 'always' }, NetworkMode: 'bridge' },
    NetworkSettings: { Networks: { bridge: { IPAddress: '172.17.0.2' } }, Ports: { '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '8080' }] } },
    Mounts: [{ Type: 'bind', Source: '/data', Destination: '/usr/share/nginx/html', RW: true }],
  }]))
  assert.equal(summary.name, 'web')
  assert.equal(summary.networkMode, 'bridge')
  assert.deepEqual(summary.ports, ['8080->80/tcp'])
  assert.equal(summary.mounts[0].source, '/data')
})

test('parseRemoteSnapshot supports single-read cpuRaw and computeCpuDelta', () => {
  const firstOut = [
    '@@HOST', 'ai-node-02',
    '@@CPU1', 'cpu  100 0 50 850 0 0 0 0',
    '@@MEM', 'MemTotal: 1000000 kB\nMemAvailable: 500000 kB',
  ].join('\n')
  const secondOut = [
    '@@HOST', 'ai-node-02',
    '@@CPU1', 'cpu  200 0 100 1050 0 0 0 0',
    '@@MEM', 'MemTotal: 1000000 kB\nMemAvailable: 500000 kB',
  ].join('\n')
  const snap1 = parseRemoteSnapshot(firstOut, 10)
  const snap2 = parseRemoteSnapshot(secondOut, 10)
  assert.equal(snap1.cpu.usage, null)
  assert.ok(snap1.cpuRaw && snap2.cpuRaw)
  assert.equal(computeCpuDelta(snap1.cpuRaw, snap2.cpuRaw), 42.9)
})

test('parseRemoteDetails enriches accelerator processes from inline @@PID section', () => {
  const detailsOut = [
    '@@PS', ' 3333 aiuser 99.5 18.2 1048576 R python3 -m vllm',
    '@@GPU', '0, NVIDIA H100, 90, 40960, 81920, 9.0, 62, 350, GPU-h100',
    '@@GPU_PROC', 'GPU-h100, 3333, python3, 40960',
    '@@DOCKER', 'OK', '::IMAGES_END', 'c1234567890ab\tvllm-srv\tvllm:latest\tUp 2 hours\t\t', '::RUNNING_END',
    '@@PID 3333',
    'unit=',
    'container=c1234567890ab',
    'comm=python3',
    'args=python3 -m vllm.entrypoints.openai.api_server',
  ].join('\n')
  const details = parseRemoteDetails(detailsOut)
  assert.equal(details.acceleratorProcesses.length, 1)
  assert.equal(details.acceleratorProcesses[0].serviceName, 'vllm')
  assert.equal(details.acceleratorProcesses[0].containerName, 'vllm-srv')
})

test('readJsonFile and readSshConfigTargets cache by mtime and invalidate on write', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cache-test-'))
  try {
    const jsonPath = path.join(tmpDir, 'prefs.json')
    assert.equal(writeJsonFile(jsonPath, { count: 1 }), true)
    assert.deepEqual(readJsonFile(jsonPath), { count: 1 })
    assert.equal(writeJsonFile(jsonPath, { count: 2 }), true)
    assert.deepEqual(readJsonFile(jsonPath), { count: 2 })

    const sshCfg = path.join(tmpDir, 'config')
    fs.writeFileSync(sshCfg, 'Host box1\n  HostName 10.0.0.1\n  User alice\n', 'utf8')
    const t1 = readSshConfigTargets(sshCfg)
    assert.equal(t1.length, 1)
    assert.equal(t1[0].host, '10.0.0.1')
    fs.writeFileSync(sshCfg, 'Host box1\n  HostName 10.0.0.1\n  User alice\n\nHost box2\n  HostName 10.0.0.2\n  User bob\n', 'utf8')
    const t2 = readSshConfigTargets(sshCfg)
    assert.equal(t2.length, 2)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('parseContainerInfo parses keyed hybrid cgroup without miscomputing CPU', () => {
  const hybrid = ['yes', 'v2_cpu=max 100000', 'v2_mem=536870912', 'v1_period=100000'].join('\n')
  const info = parseContainerInfo(hybrid)
  assert.equal(info.isContainer, true)
  assert.equal(info.cpuLimit, null)
  assert.equal(info.memLimitBytes, 536870912)
})

test('parseNpuSmi captures both chips of a dual-chip Ascend NPU card', () => {
  const npuOut = [
    '| 0   310P3  | OK | 15.2  52  |',
    '| 0   0      | 0000:01:00.0 | 12   1024 / 21527 |',
    '| 1   1      | 0000:01:00.1 | 34   2048 / 21527 |',
  ].join('\n')
  const { cards } = parseNpuSmi(npuOut)
  assert.equal(cards.length, 2)
  assert.equal(cards[0].chipId, 0)
  assert.equal(cards[0].utilization, 12)
  assert.equal(cards[1].chipId, 1)
  assert.equal(cards[1].utilization, 34)
})

test('parseGpuCsv keeps temperature, power and uuid from the 9-column fallback query', () => {
  const gpus = parseGpuCsv('0, Tesla V100-SXM2-32GB, 12, 2048, 32768, 42, 65.0, 300.0, GPU-legacy')
  assert.equal(gpus.length, 1)
  assert.equal(gpus[0].temperature, 42)
  assert.equal(gpus[0].powerW, 65)
  assert.equal(gpus[0].powerLimit, 300)
  assert.equal(gpus[0].uuid, 'GPU-legacy')
  assert.equal(gpus[0].computeCap, '7.0')
})

test('SSH Include relative paths resolve from the ssh directory and keep first-wins priority', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ssh-include-'))
  try {
    const sshDir = path.join(root, 'ssh')
    const includeDir = path.join(sshDir, 'conf.d')
    fs.mkdirSync(includeDir, { recursive: true })
    fs.writeFileSync(path.join(includeDir, 'extra'), 'Host box1\n  HostName 10.0.0.9\n  User late\nHost box2\n  HostName 10.0.0.2\n  User bob\n', 'utf8')
    const mainConfig = path.join(root, 'config')
    fs.writeFileSync(mainConfig, 'Host box1\n  HostName 10.0.0.1\n  User alice\nInclude conf.d/extra\n', 'utf8')
    const targets = readSshConfigTargets(mainConfig, { sshDir })
    const box1 = targets.find((entry) => entry.alias === 'box1')
    const box2 = targets.find((entry) => entry.alias === 'box2')
    assert.equal(box1.host, '10.0.0.1')
    assert.equal(box1.username, 'alice')
    assert.equal(box2.host, '10.0.0.2')
    assert.equal(box2.username, 'bob')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
