# dsh-server-monitor

[English](README.md) | [简体中文](README.zh-CN.md)

A server resource monitor for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). It shows local and SSH server usage in the DSH sidebar and in a per-session tab, and includes process, Docker, image and server-management actions.

![Resource monitor dashboard](docs/preview.png)

## Features

- **Host resources** — CPU, memory, swap, disk mounts, network throughput, load average, uptime and SSH latency.
- **Accelerators** — per-card utilization, memory, temperature and power for NVIDIA GPU, Huawei Ascend NPU and Hygon DCU.
- **Processes** — sortable process table, process search, and confirmed `SIGTERM` termination with a `SIGKILL` fallback.
- **Live updates** — session-scoped SSE snapshots and per-host CPU, memory, accelerator and network history sparklines.
- **Deleted servers** — expand the list below the dashboard to restore a server or permanently remove its Host block from the SSH config.
- **Docker** — image and container lists, keyword search, start/stop/restart/delete, multi-select batch start/stop/restart/delete with progress, startup parameters, an image-to-container dependency tree, and starting containers from an image with template fields or a custom `docker run` command.
- **Server sessions** — create a DSH session from a server card, browse remote directories, and optionally open a remote terminal and remote folder tab after creation.
- **Remote terminal and files** — a built-in right-sidebar remote terminal and read-only file browser with folder navigation and download; downloads ask for a save location first and then show progress.
- **Server management** — hide or restore servers, permanently remove a Host block from the SSH config, sync newly added servers into `~/.ssh/config`, and create a session for a server.
- **Two scopes** — a global server panel and a session-scoped tab that shows only the current server's detail view (processes, accelerator memory, Docker and disks) without the global list.
- **Read-only collection** — resource samples use read-only commands; credentials stay on the local machine.

## Install

### npm

```bash
dsh plugin --profile desktop add dsh-server-monitor
```

### GitHub

1. Open **Settings → Plugins → Install**.
2. Enter:

```text
https://github.com/xua123/dsh-server-monitor
```

3. Quit DSH completely, then start it again.

### GitHub Release tarball

```text
https://github.com/xua123/dsh-server-monitor/releases/download/v0.2.15/dsh-server-monitor-0.2.15.tgz
```

The URL is pinned to `v0.2.15`, so the asset name can safely contain the version.

Requirements: DSH `>= 0.2.1-rc.1`, Node `>= 20`.

## Usage

### Global panel

Click the server icon in the left sidebar. The panel lists:

- the local machine;
- hosts discovered from `~/.ssh/config`;
- hosts added manually in the panel.

It supports search, tag filters, card/list views, and sorting by remaining accelerator memory, CPU, memory or average utilization.

### Session tab

Open the **Resource Monitor** tab in a conversation. The tab reads the session workspace and shows the matching server only. If no server can be matched, choose one from the selector in the tab header.

## Operations

- **Processes** — abort with `SIGTERM`; if the process survives, offer a confirmed `SIGKILL` force-kill action.
- **Containers** — start, stop, restart and delete; select multiple containers, then press the card's Delete button to open a batch confirmation with progress such as `1/3`, `2/3`, `3/3`.
- **Images** — delete an image; when deletion is blocked, list the containers still using it; inspect the image-to-container dependency tree.
- **Servers** — hide a server from the dashboard or restore it; permanently delete its Host block from the SSH config after a second confirmation. Newly added servers are appended to the SSH config with a backup.

## Server sessions

Each server card has a **New session** action. The dialog can browse the target server's directories, jump to the home directory, and create a workspace/session. After creation, you can optionally open a **remote terminal** and a **remote folder** for that session; both are on by default and can be disabled independently.

Remote paths are stored as mirrors under `~/.dsh/remote-workspaces/<host>-<user>-<port>/`. The remote folder tab lists directories over SSH and downloads files; downloads ask for a save location first, then report progress and completion.

## Live updates and history

When the page is visible, the dashboard subscribes to session-scoped Server-Sent Events. Completed host samples are pushed without triggering another full collection, and each host card includes 60-point CPU, memory, accelerator and network sparklines.

## Resource coverage

| Area | Data |
| --- | --- |
| CPU | usage, cores, model, 1/5/15-minute load |
| Memory | used/total, percentage, swap |
| Disk | root and mounted filesystems, used/total, busiest mount |
| Network | receive/transmit rate |
| System | hostname, OS, kernel, uptime, SSH latency |
| GPU | utilization, memory, temperature, power, compute capability |
| NPU | AICore utilization, memory, temperature, power; Ascend 310P/910B compatible |
| DCU | utilization, VRAM, temperature, power; `hy-smi` JSON/table compatible |
| Containers | CPU/memory limits when running inside a container |

### Process details

![Process details](docs/preview-processes.png)

### Accelerator memory

![Accelerator memory details](docs/preview-memory.png)

## Process and Docker operations

Process termination and Docker mutations require the page token and a confirmation dialog.

- A process can only be terminated if its PID is present in the current detail view.
- `SIGTERM` is sent first; if the process remains, a separate **Force kill (SIGKILL)** action is offered.
- Container start, stop, restart and delete are confirmed.
- Image deletion reports the containers that still reference the image.
- Running containers must be stopped before they can be deleted.

### Docker search and batch actions

![Docker search and batch actions](docs/preview-docker.png)

## Security and privacy

- Resource collection uses read-only commands such as `/proc`, `df`, `nvidia-smi`, `npu-smi` and `hy-smi`.
- The plugin does not upload telemetry or resource data.
- Manually added passwords are stored locally in `~/.dsh/server-monitor/targets.json` with mode `0600`; use SSH keys where possible.
- Host visibility, aliases and selection state are stored locally under `~/.dsh/server-monitor/`.
- The repository contains no server addresses, credentials, private hostnames or customer data.

## Limitations

- Remote collection targets Linux; Windows is supported for the local host only.
- `ProxyJump` / `ProxyCommand` are not supported yet.
- DCGM exporter or Prometheus is not required.
- NPU/DCU power limits depend on the vendor tool; only actual power is shown when no limit is available.
- Session scoping depends on DSH session `cwd` metadata; use the manual selector when it cannot be resolved.

## Development

```bash
npm install
npm test
npm pack
```

## License

MIT

---
