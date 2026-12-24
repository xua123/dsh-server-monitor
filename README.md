# dsh-server-monitor

[English](README.md) | [简体中文](README.zh-CN.md)

A server resource monitor for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). It shows local and SSH server usage in the DSH sidebar, manages processes and Docker, and provides remote terminal, remote file and container tools in the right sidebar.

![Resource monitor dashboard](docs/preview.png)

> All screenshots use simulated hosts and placeholder data (`192.0.2.x`, `edge-node-*`) and contain no real server names, addresses, credentials or customer information.

## Features

- **Host resources** — CPU, memory, swap, disk mounts, network throughput, load average, uptime and SSH latency.
- **Accelerators** — per-card utilization, memory, temperature and power for NVIDIA GPU, Huawei Ascend NPU and Hygon DCU.
- **Processes** — sortable process table, search, and confirmed termination with a force-kill fallback.
- **Live updates** — live resource updates and per-host CPU, memory, accelerator and network history trends.
- **Docker** — image and container lists, search, start/stop/restart/delete, batch operations with progress, startup parameters, dependency trees, and starting containers from images or custom commands.
- **Workspace-aware monitoring** — the global panel covers local and SSH hosts; right-clicking a workspace and choosing **Resource Monitor** opens only that workspace's bound server detail; the session **Resource Monitor** tab also follows the current workspace.
- **Server sessions** — create a DSH session from a server card, browse remote directories, and optionally open a remote terminal and remote folder after creation.
- **Remote terminal** — a right-sidebar terminal bound to the session's remote server. Multiple terminals can be opened in the same session.
- **Remote folder** — a right-sidebar file manager with folder navigation, create, upload files or folders, download, image/text preview, edit/save, delete, batch download/upload, and cancellable transfers. Operations show progress and completion feedback.
- **Container folder** — running containers open their filesystem in the same right-sidebar file manager with the same file operations.
- **Container terminal** — running containers open a terminal inside the container in the right sidebar.
- **Server management** — hide/restore servers, remove SSH Host blocks, sync or edit SSH connection settings, and add manual servers.
- **Two views** — a global server panel and a workspace/session-scoped detail view without the global server list.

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
https://github.com/xua123/dsh-server-monitor/releases/download/v0.2.20/dsh-server-monitor-0.2.20.tgz
```

The URL is pinned to `v0.2.20`, so the asset name can safely contain the version.

Requirements: DSH `>= 0.2.1-rc.1`, Node `>= 22.15.0`.

## Usage

### Global panel

Click the server icon in the left sidebar. The panel lists:

- the local machine;
- hosts discovered from `~/.ssh/config`;
- hosts added manually in the panel.

It supports search, tag filters, card/list views, and sorting by remaining accelerator memory, CPU, memory or average utilization.

### Workspace context menu

Right-click a workspace in the left sidebar and choose **Resource Monitor**. The panel opens the detail view for the server bound to that workspace, without showing the global server list.

### Session tab

Open the **Resource Monitor** tab in a conversation. The tab reads the session workspace and shows the matching server only. If no server can be matched, choose one from the selector in the tab header.

### Remote terminal and folder

The right sidebar contains session-bound **Remote terminal** and **Remote folder** tabs. They open for the remote server attached to the current session; a local session is not connected to a remote host.

![Remote terminal](docs/preview-remote-terminal.png)

![Remote folder](docs/preview-remote-files.png)

The remote folder opens at the session workspace's remote directory. If the workspace has no matching remote directory, it falls back to the remote root.

Remote folder operations:

- enter folders and go back to the parent;
- create files and folders;
- drag-and-drop files or folders, or click **Upload** / **Upload folder**;
- upload files or directories recursively with the same relative structure, with cancellation support;
- download files, choosing the save location first, with cancellation support;
- preview images and read text files (JSON, Python, Markdown, etc.);
- edit and save text files;
- delete files or folders with confirmation;
- select multiple items for batch download or batch delete, with batch download cancellation;
- show per-item progress and a final success/failure summary.

### Containers

In **Resource Monitor → Image / Container details → Running containers**, each running container provides:

- **Container terminal** — opens a terminal inside the container in the right sidebar;
- **Container folder** — opens the container filesystem in the right-sidebar file manager with all remote folder operations.

Stopped or nonexistent containers show an error instead of opening a wrong path.

## Operations

- **Processes** — abort a process; if it survives, a confirmed force-kill action is offered.
- **Containers** — start, stop, restart and delete; select multiple containers for batch operations with progress.
- **Images** — delete an image; when deletion is blocked, list the containers still using it; inspect the image-to-container dependency tree.
- **Servers** — hide/restore a server, or permanently remove its Host block from the SSH config after confirmation. Newly added servers are appended to the SSH config with a backup.

## Server sessions

Each server card has a **New session** action. The dialog can browse the target server's directories, jump to the home directory, and create a workspace/session. After creation, you can optionally open a **remote terminal** and a **remote folder** for that session; both are off by default and can be enabled independently.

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

### Docker

![Docker search and batch actions](docs/preview-docker.png)

## Development

```bash
npm install
npm test
npm pack
```

## License

MIT
