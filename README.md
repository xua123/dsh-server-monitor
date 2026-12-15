# dsh-server-monitor

[English](README.md) | [简体中文](README.zh-CN.md)

A server resource monitor, remote workspace and container operations toolkit for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). It combines a local/SSH resource dashboard, process and Docker controls, a session-bound right-sidebar terminal and file manager, and direct container filesystem and terminal access.

![Resource monitor dashboard](docs/preview.png)

> All screenshots use simulated hosts and placeholder data (`192.0.2.x`, `edge-node-*`) and contain no real server names, addresses, credentials or customer information.

## Features

- **Host resources** — CPU, memory, swap, disk mounts, network throughput, load average, uptime and SSH latency.
- **Accelerators** — per-card utilization, memory, temperature and power for NVIDIA GPU, Huawei Ascend NPU and Hygon DCU.
- **Processes** — sortable process table, process search, and confirmed `SIGTERM` termination with a `SIGKILL` fallback.
- **Live updates** — session-scoped SSE snapshots, 60-point CPU/memory/accelerator/network history sparklines, and on-demand details.
- **Docker** — image and container lists, search, start/stop/restart/delete, multi-select batch operations with progress, startup parameters, dependency trees, and starting containers from images or custom `docker run` commands.
- **Workspace-aware monitoring** — the global panel covers local and SSH hosts; right-clicking a workspace and choosing **Resource Monitor** opens only that workspace's bound server detail view; the session **Resource Monitor** tab also follows the current workspace.
- **Server sessions** — create a DSH session from a server card, browse remote directories, and optionally open a remote terminal and remote folder after creation.
- **Remote terminal** — a built-in right-sidebar terminal bound to the session's remote server. Multiple terminals can be opened in the same session.
- **Remote file workspace** — a session-bound right-sidebar file manager with folder navigation, create, upload (drag and drop or picker), download (save location first), text/image preview, edit/save, delete, batch download and batch delete. Operations show per-item progress and completion feedback. A text file is limited to 5 MB in the built-in viewer.
- **Container folder** — running containers expose **Container folder**, opening the container filesystem in the same right-sidebar file manager with the same file operations. On supported remote hosts the backend uses `/proc/<pid>/root` over the persistent SFTP channel; otherwise it falls back to `docker exec`.
- **Container terminal** — running containers expose **Container terminal**, which opens an SSH-backed terminal and enters a login shell inside the container: `/bin/bash -l`, falling back to `/bin/sh -l` when bash is unavailable.
- **Server management** — hide/restore servers, remove SSH Host blocks, sync or edit SSH connection settings (including IP and port), and add manual targets.
- **Two scopes** — a global server panel and a workspace/session-scoped detail view without the global server list.
- **Read-only monitoring collection** — resource sampling uses read-only commands; credentials stay on the local machine.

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

### Workspace context menu

Right-click a workspace in the left sidebar and choose **Resource Monitor**. The panel opens the detail view for the server bound to that workspace, without showing the global server list.

### Session tab

Open the **Resource Monitor** tab in a conversation. The tab reads the session workspace and shows the matching server only. If no server can be matched, choose one from the selector in the tab header.

### Remote terminal and files

The right sidebar contains session-bound **Remote terminal** and **Remote folder** tabs. They open for the remote server attached to the current session; a local session is not connected to a remote host.

The remote folder opens at the session workspace's remote directory. If the workspace has no matching remote directory, it falls back to the remote root. Remote paths are mirrored locally under `~/.dsh/remote-workspaces/<host>-<user>-<port>/`.

Remote folder operations:

- enter folders and go back to the parent;
- create files and folders;
- drag-and-drop upload or click **Upload**;
- download files, choosing the save location first;
- preview images and read text files (JSON, Python, Markdown, etc.);
- edit and save text files;
- delete files or folders with confirmation;
- select multiple items for batch download or batch delete;
- show per-item progress and a final success/failure summary.

### Containers

In **Resource Monitor → Image / Container details → Running containers**, each running container provides:

- **Container terminal** — opens a right-sidebar terminal and runs `docker exec -it <container> /bin/bash -l` (falling back to `/bin/sh -l`);
- **Container folder** — opens the container filesystem in the right-sidebar file manager with all remote folder operations.

Container file operations and container terminals use the container ID/name, not a local path. Stopped containers and nonexistent containers return an error instead of opening a wrong path. Container file operations fall back from the fast SFTP `/proc/<pid>/root` path to `docker exec` when the remote user lacks permission or the container restarts.

## Operations

- **Processes** — abort with `SIGTERM`; if the process survives, offer a confirmed `SIGKILL` force-kill action.
- **Containers** — start, stop, restart and delete; select multiple containers, then press the batch confirmation to see progress such as `1/3`, `2/3`, `3/3`.
- **Images** — delete an image; when deletion is blocked, list the containers still using it; inspect the image-to-container dependency tree.
- **Servers** — hide a server from the dashboard or restore it; permanently delete its Host block from the SSH config after a second confirmation. Newly added servers are appended to the SSH config with a backup.

## Server sessions

Each server card has a **New session** action. The dialog can browse the target server's directories, jump to the home directory, and create a workspace/session. After creation, you can optionally open a **remote terminal** and a **remote folder** for that session; both are off by default and can be enabled independently.

## Performance and transport

- One persistent SSH pool with idle eviction protection for active operations.
- Reusable SFTP sessions with 256 KB streaming chunks, concurrent shard reads for larger text files, exact-size reads and fast `unlink`/`rmdir` deletion.
- Background SFTP warm-up after a successful monitor connection.
- SSH cipher preference for AES-GCM/AES-CTR on modern servers, with compatibility fallback.
- Parallel `/details` collection (processes/accelerators and Docker), cached accelerator-family probes and steady-state metadata reuse.
- Optional gzip responses for large JSON endpoints (`/snapshot`, `/files`, `/read`, `/details`).
- On non-Windows hosts, `ControlMaster=auto -o ControlPersist=120` reuses local SSH connections for terminal sessions.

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
- Write operations (file edit/upload/create/delete, Docker mutations, process termination) require the authenticated page's write token.

## Limitations

- Remote collection targets Linux; Windows is supported for the local host only.
- `ProxyJump` / `ProxyCommand` are not supported yet.
- Container file fast path `/proc/<pid>/root` needs a remote SSH user that can read the container process root; otherwise it falls back to `docker exec`.
- Container terminals require `docker` and `sh`/`bash` inside the container; bash is preferred.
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
