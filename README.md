# CLI Manager (`cli-manager`)

An Orca plugin (v0.2.0) for installing, updating, resuming, and managing 25 AI coding CLIs and desktop runtimes across **Native**, **npm**, **uv**, and **App-managed (read-only)** categories with full proxy awareness and HTTP Range resumable downloads.

## Install

```sh
orca plugin install qyw20080621-sketch/orca-plugin-cli-manager
```

## Features

- **Bilingual UI (`中 / EN`)**: Automatically detects `zh` from Orca's locale and includes a one-click `中/EN` header toggle.
- **Installed & Updates (`已装与更新`)**:
  - Scans local installations (`cli.scanInstalled`) and checks upstream registries/releases in parallel (`cli.checkUpdates`).
  - Groups CLIs into **Updates available** (including desktop entries with available updates), **Installed / Up to date**, and **App-managed · Read-only** (`Antigravity`, `DeepSeek Harness`, `Cursor`, `Codex Desktop (MSIX)`, `Orca Built-in OpenCode`).
  - Search and category filter chips (`All` / `Native` / `npm` / `uv` / `App-managed`).
  - **In-place card drawers** for every action:
    - **Resume / Update / Reinstall / Cancel** with live byte progress, speed, attempt count, proxy badge, error callouts, and collapsible execution logs (`cli.job.progress`).
    - **Commands** preview (`cli.getCommandPreview`) rendering redacted PowerShell and Bash commands with `<CodeView>`.
    - **Uninstall** with inline confirmation (never shown for app-managed read-only entries).
    - **Per-CLI proxy override** (`inherit` / `proxy` / `direct`) persisted immediately via `cli.saveSettings` (including desktop items with network update feeds).
- **Desktop Update Feeds, MSIX Detection & Resumable Installer Launch (v0.2.0)**:
  - **Cursor**: Live `cursor-api` update feed with SHA-256 verification and resumable installer download (`download-installer` / `resume`).
  - **DeepSeek Harness (DSH)**: Local Electron `app-update.yml` / `develop.yml` feed parsing with SRI SHA-512 verification and resumable installer download.
  - **Codex Desktop (MSIX)**: Detects Windows Store MSIX / `WindowsApps` `Codex.exe` installations and checks GitHub Releases (`openai/codex`).
  - **Orca Built-in OpenCode**: Checks GitHub Releases (`anomalyco/opencode`) while remaining strictly read-only.
  - **Antigravity**: Surfaces in-app updater status notes cleanly with one-click app launch.
  - **In-card Desktop Actions**: Resumable **Download / Resume / Re-download Installer**, verified **Run Installer** (`cli.launchInstaller`), **Open Release** (`shell.openExternal`), and **Launch App** (`cli.launchDesktopApp`) with inline feedback.
- **Catalog (`安装新 CLI`)**:
  - Lists installable CLIs with search, category chips, China-mirror hints, and a toggle to view all catalog entries.
  - In-place **Install** drawer supporting optional pinned version, release channel selection (e.g. Grok `stable` / `alpha`), command preview, and live progress/cancel/resume.
- **Proxy & Cache (`代理与缓存`)**:
  - Supports **System Proxy** (Windows Registry / environment detection), **Custom Proxy** (`http`, `https`, `socks5`, `socks5h`), and **Direct** mode, plus `noProxy`, retry count, and timeout settings.
  - Configurable **npm** (`official`, `npmmirror`, `custom`) and **PyPI** (`official`, `tsinghua`, `custom`) mirrors.
  - **Proxy Diagnostics** (`cli.testProxy`) probing GitHub, npm, PyPI, and x.ai direct vs proxy latency in a structured table.
  - **Resumable Cache Management** (`cli.listCache`, `cli.clearCache`) for `.part` partial downloads (with one-click Resume, including desktop installers), verified desktop `.exe`/`.msi` installers (with **Run Installer** shortcut), verified archives, and `.old` backups.

## Architecture

- `src/protocol.ts`: Typed panel ↔ worker RPC requests (`PluginRequests`, including `cli.launchInstaller` and `cli.launchDesktopApp`) and events (`PluginPanelEvents`).
- `src/worker.ts` & `src/core/**`: Trusted Node worker running `CliManagerEngine`, catalog adapters, desktop feed parsers, proxy resolution/redaction, and `curl`-based HTTP Range `ResumableDownloader`.
- `src/panel.tsx` & `src/ui/**`: Orca Components UI (`"ui": "components"`), state atoms, bilingual strings, and in-place card drawers.
- `src/fixtures.ts` & `src/panel.check.ts`: Mock state fixtures, launch mock handlers, and check scenarios (`updates`, `catalog`, `proxy`, `empty`).

## Development & Verification

```sh
npx tsc -p .
orca plugin test .
orca plugin validate .
orca plugin check .
orca plugin dev watch .
```
