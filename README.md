# CLI Manager (`cli-manager`)

An Orca plugin for installing, updating, resuming, and managing 24 AI coding CLIs across **Native**, **npm**, **uv**, and **App-managed (read-only)** categories with full proxy awareness and HTTP Range resumable downloads.

## Install

```sh
orca plugin install qyw20080621-sketch/orca-plugin-cli-manager
```

## Features

- **Bilingual UI (`中 / EN`)**: Automatically detects `zh` from Orca's locale and includes a one-click `中/EN` header toggle.
- **Installed & Updates (`已装与更新`)**:
  - Scans local installations (`cli.scanInstalled`) and checks upstream releases/registries in parallel (`cli.checkUpdates`).
  - Groups CLIs into **Updates available**, **Installed / Up to date**, and **App-managed · Read-only** (`Antigravity`, `DeepSeek Harness`, `Cursor`, `Orca Built-in OpenCode`).
  - Search and category filter chips (`All` / `Native` / `npm` / `uv` / `App-managed`).
  - **In-place card drawers** for every action:
    - **Resume / Update / Reinstall / Cancel** with live byte progress, speed, attempt count, proxy badge, error callouts, and collapsible execution logs (`cli.job.progress`).
    - **Commands** preview (`cli.getCommandPreview`) rendering redacted PowerShell and Bash commands with `<CodeView>`.
    - **Uninstall** with inline confirmation (disabled/hidden for app-managed read-only entries).
    - **Per-CLI proxy override** (`inherit` / `proxy` / `direct`) persisted immediately via `cli.saveSettings`.
- **Catalog (`安装新 CLI`)**:
  - Lists installable CLIs with search, category chips, China-mirror hints, and a toggle to view all 24 catalog entries.
  - In-place **Install** drawer supporting optional pinned version, release channel selection (e.g. Grok `stable` / `alpha`), command preview, and live progress/cancel/resume.
- **Proxy & Cache (`代理与缓存`)**:
  - Supports **System Proxy** (Windows Registry / environment detection), **Custom Proxy** (`http`, `https`, `socks5`, `socks5h`), and **Direct** mode, plus `noProxy`, retry count, and timeout settings.
  - Configurable **npm** (`official`, `npmmirror`, `custom`) and **PyPI** (`official`, `tsinghua`, `custom`) mirrors.
  - **Proxy Diagnostics** (`cli.testProxy`) probing GitHub, npm, PyPI, and x.ai direct vs proxy latency in a structured table.
  - **Resumable Cache Management** (`cli.listCache`, `cli.clearCache`) for `.part` partial downloads (with one-click Resume), verified archives, and `.old` backups.

## Architecture

- `src/protocol.ts`: Typed panel ↔ worker RPC requests (`PluginRequests`) and events (`PluginPanelEvents`).
- `src/worker.ts` & `src/core/**`: Trusted Node worker running `CliManagerEngine`, catalog adapters, proxy resolution/redaction, and `curl`-based HTTP Range `ResumableDownloader`.
- `src/panel.tsx` & `src/ui/**`: Orca Components UI (`"ui": "components"`), state atoms, bilingual strings, and in-place card drawers.
- `src/fixtures.ts` & `src/panel.check.ts`: Mock state fixtures and check scenarios (`updates`, `catalog`, `proxy`, `empty`).

## Development & Verification

```sh
npx tsc -p .
orca plugin test .
orca plugin validate .
orca plugin check .
orca plugin dev watch .
```
