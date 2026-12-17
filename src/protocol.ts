// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.

export type CliCategory = 'native' | 'npm' | 'uv' | 'desktop'
export type ProxyMode = 'system' | 'custom' | 'direct'
export type CliProxyOverride = 'inherit' | 'proxy' | 'direct'
export type NpmMirrorPreset = 'official' | 'npmmirror' | 'custom'
export type PypiMirrorPreset = 'official' | 'tsinghua' | 'custom'
export type CliStatusKind =
  | 'update-available'
  | 'up-to-date'
  | 'not-installed'
  | 'app-managed'
  | 'error'
export type CliActionKind =
  | 'install'
  | 'update'
  | 'resume'
  | 'reinstall'
  | 'uninstall'
  | 'download-installer'
export type DownloadJobStatus =
  | 'queued'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'completed'
  | 'paused'
  | 'cancelled'
  | 'failed'

export interface CliItemState {
  id: string
  name: string
  category: CliCategory
  description: string
  homepage: string
  packageOrRepo: string
  installed: boolean
  installedVersion: string | null
  latestVersion: string | null
  installedPath: string | null
  status: CliStatusKind
  readOnly: boolean
  readOnlyReason: string | null
  supportsDirectChinaMirror: boolean
  channelOptions: string[]
  checkedAt: number | null
  checkError: string | null
  proxyOverride: CliProxyOverride
  hasPartialDownload: boolean
  partialBytes: number
  totalBytes: number | null
  activeJobId: string | null
  updateDownloadUrl: string | null
  releasePageUrl: string | null
  downloadedInstallerPath: string | null
  canDownloadInstaller: boolean
  canLaunchApp: boolean
  updateCheckNote: string | null
}

export interface CliJobState {
  jobId: string
  cliId: string
  action: CliActionKind
  status: DownloadJobStatus
  phase: string
  downloadedBytes: number
  totalBytes: number | null
  percent: number | null
  speedBytesPerSec: number | null
  attempt: number
  maxAttempts: number
  proxyUsed: string | null
  resumable: boolean
  logs: string[]
  error: string | null
  startedAt: number
  updatedAt: number
  finishedAt: number | null
}

export interface ProxySettings {
  mode: ProxyMode
  customProxyUrl: string
  noProxy: string
  npmMirror: NpmMirrorPreset
  customNpmRegistry: string
  pypiMirror: PypiMirrorPreset
  customPypiIndexUrl: string
  perCliProxy: Record<string, CliProxyOverride>
  maxRetries: number
  timeoutSec: number
}

export interface DetectedSystemProxy {
  enabled: boolean
  proxyUrl: string | null
  source: 'windows-registry' | 'env' | 'none'
}

export interface CacheEntryInfo {
  id: string
  cliId: string
  fileName: string
  path: string
  bytes: number
  totalBytes: number | null
  kind: 'partial' | 'verified' | 'backup'
  modifiedAt: number
}

export interface ProxyProbeResult {
  target: string
  url: string
  directOk: boolean
  directMs: number | null
  directStatus: number | null
  directError: string | null
  proxyOk: boolean
  proxyMs: number | null
  proxyStatus: number | null
  proxyError: string | null
}

export interface CliManagerState {
  items: CliItemState[]
  jobs: CliJobState[]
  settings: ProxySettings
  systemProxy: DetectedSystemProxy
  cache: CacheEntryInfo[]
}

declare module 'orca' {
  interface PluginRequests {
    /** Returns the current CLI Manager state without forcing a live rescan. */
    'cli.getState': { output: CliManagerState }
    /** Scans locally installed CLIs, system proxy, and cache entries. */
    'cli.scanInstalled': { output: CliManagerState }
    /** Checks upstream registries/releases in parallel for updates. */
    'cli.checkUpdates': {
      input: { cliIds?: string[] } | undefined
      output: {
        state: CliManagerState
        checkedCount: number
        updatesFound: number
        warnings: string[]
      }
    }
    /** Starts an install/update/resume/reinstall/uninstall job for one CLI. */
    'cli.startAction': {
      input: {
        cliId: string
        action: CliActionKind
        version?: string
        channel?: string
      }
      output: { job: CliJobState; state: CliManagerState }
    }
    /** Cancels an active download/install job, keeping .part cache intact for resume. */
    'cli.cancelJob': {
      input: { jobId: string }
      output: { cancelled: boolean; job: CliJobState | null }
    }
    /** Generates safe PowerShell and Bash command previews with redacted proxy details. */
    'cli.getCommandPreview': {
      input: {
        cliId: string
        action: 'install' | 'update' | 'uninstall'
        version?: string
        channel?: string
      }
      output: { powershell: string; bash: string; proxyNote: string }
    }
    /** Validates and persists proxy/mirror/retry settings. */
    'cli.saveSettings': {
      input: Partial<ProxySettings>
      output: { settings: ProxySettings; state: CliManagerState }
    }
    /** Probes reachability both direct and through the effective or custom proxy. */
    'cli.testProxy': {
      input: { customProxyUrl?: string } | undefined
      output: { proxyUrl: string | null; results: ProxyProbeResult[] }
    }
    /** Lists cached partial, verified, and backup artifacts. */
    'cli.listCache': {
      output: { cache: CacheEntryInfo[] }
    }
    /** Safely deletes selected or all cache artifacts within the plugin cache directory. */
    'cli.clearCache': {
      input: { ids?: string[]; clearAll?: boolean } | undefined
      output: { removedCount: number; freedBytes: number; cache: CacheEntryInfo[] }
    }
    /** Launches a verified cached desktop installer (.exe / .msi) downloaded by CLI Manager. */
    'cli.launchInstaller': {
      input: { cliId: string }
      output: { launched: boolean; installerPath: string }
    }
    /** Launches a detected installed desktop application executable safely. */
    'cli.launchDesktopApp': {
      input: { cliId: string }
      output: { launched: boolean; appPath: string }
    }
  }

  interface PluginPanelEvents {
    /** Posted during active jobs with byte progress, phase, speed, and logs. */
    'cli.job.progress': { job: CliJobState }
    /** Posted whenever scan, update check, job lifecycle, settings, or cache state changes. */
    'cli.state.changed': { reason: 'scan' | 'check' | 'job' | 'settings' | 'cache' }
  }
}
