import { CLI_CATALOG } from './core/catalog.ts'
import type {
  CacheEntryInfo,
  CliItemState,
  CliJobState,
  CliManagerState,
  ProxyProbeResult,
  ProxySettings
} from './protocol.ts'

export const DEFAULT_FIXTURE_SETTINGS: ProxySettings = {
  mode: 'system',
  customProxyUrl: 'http://127.0.0.1:10808',
  noProxy: 'localhost,127.0.0.1,::1',
  npmMirror: 'npmmirror',
  customNpmRegistry: '',
  pypiMirror: 'tsinghua',
  customPypiIndexUrl: '',
  perCliProxy: {
    codebuddy: 'direct',
    grok: 'proxy'
  },
  maxRetries: 4,
  timeoutSec: 300
}

export const FIXTURE_PROXY_DIAGNOSTICS: {
  proxyUrl: string | null
  results: ProxyProbeResult[]
} = {
  proxyUrl: 'http://127.0.0.1:10808',
  results: [
    {
      target: 'github',
      url: 'https://api.github.com',
      directOk: false,
      directMs: 3012,
      directStatus: null,
      directError: 'Connection reset by peer',
      proxyOk: true,
      proxyMs: 148,
      proxyStatus: 200,
      proxyError: null
    },
    {
      target: 'npm',
      url: 'https://registry.npmjs.org',
      directOk: true,
      directMs: 420,
      directStatus: 200,
      directError: null,
      proxyOk: true,
      proxyMs: 165,
      proxyStatus: 200,
      proxyError: null
    },
    {
      target: 'pypi',
      url: 'https://pypi.org/simple',
      directOk: false,
      directMs: 2504,
      directStatus: null,
      directError: 'TLS handshake timeout',
      proxyOk: true,
      proxyMs: 210,
      proxyStatus: 200,
      proxyError: null
    },
    {
      target: 'xai',
      url: 'https://x.ai/cli',
      directOk: false,
      directMs: 2901,
      directStatus: null,
      directError: 'Timed out',
      proxyOk: true,
      proxyMs: 192,
      proxyStatus: 200,
      proxyError: null
    }
  ]
}

export const FIXTURE_CACHE_ITEMS: CacheEntryInfo[] = [
  {
    id: 'grok-cli-win-x64.exe.part',
    cliId: 'grok',
    fileName: 'grok-cli-win-x64.exe.part',
    path: 'C:\\Users\\Admin\\.orca\\cli-manager\\cache\\grok-cli-win-x64.exe.part',
    bytes: 14_680_064,
    totalBytes: 31_457_280,
    kind: 'partial',
    modifiedAt: 1765770000000
  },
  {
    id: 'openclaw-2.1.0.tgz',
    cliId: 'openclaw',
    fileName: 'openclaw-2.1.0.tgz',
    path: 'C:\\Users\\Admin\\.orca\\cli-manager\\cache\\openclaw-2.1.0.tgz',
    bytes: 6_291_456,
    totalBytes: 6_291_456,
    kind: 'verified',
    modifiedAt: 1765768000000
  },
  {
    id: 'grok.exe.old',
    cliId: 'grok',
    fileName: 'grok.exe.old',
    path: 'C:\\Users\\Admin\\.grok\\bin\\grok.exe.old',
    bytes: 29_360_128,
    totalBytes: 29_360_128,
    kind: 'backup',
    modifiedAt: 1765760000000
  }
]

export const FIXTURE_ACTIVE_JOB: CliJobState = {
  jobId: 'job_opencode_active_1',
  cliId: 'opencode',
  action: 'update',
  status: 'downloading',
  phase: 'Downloading opencode-windows-x64.zip (Resumable HTTP Range)',
  downloadedBytes: 18_874_368,
  totalBytes: 33_554_432,
  percent: 56,
  speedBytesPerSec: 3_407_872,
  attempt: 1,
  maxAttempts: 5,
  proxyUsed: 'http://127.0.0.1:10808',
  resumable: true,
  logs: [
    '[update] OpenCode CLI via proxy http://127.0.0.1:10808',
    '[github] Resolved release tag v0.2.15 asset opencode-windows-x64.zip',
    '[range] Resuming at byte offset 8388608 (ETag "opencode-0.2.15")'
  ],
  error: null,
  startedAt: 1765771000000,
  updatedAt: 1765771005000,
  finishedAt: null
}

export function createRichFixtureState(overrides: Partial<CliManagerState> = {}): CliManagerState {
  const settings: ProxySettings = {
    ...DEFAULT_FIXTURE_SETTINGS,
    perCliProxy: { ...DEFAULT_FIXTURE_SETTINGS.perCliProxy },
    ...(overrides.settings ?? {})
  }

  const items: CliItemState[] = CLI_CATALOG.map((entry) => {
    const base: CliItemState = {
      id: entry.id,
      name: entry.name,
      category: entry.category,
      description: entry.description,
      homepage: entry.homepage,
      packageOrRepo: entry.packageOrRepo,
      installed: false,
      installedVersion: null,
      latestVersion: null,
      installedPath: null,
      status: 'not-installed',
      readOnly: entry.readOnly,
      readOnlyReason: entry.readOnlyReason,
      supportsDirectChinaMirror: entry.supportsDirectChinaMirror,
      channelOptions: [...entry.channelOptions],
      checkedAt: 1765770500000,
      checkError: null,
      proxyOverride: settings.perCliProxy[entry.id] ?? 'inherit',
      hasPartialDownload: false,
      partialBytes: 0,
      totalBytes: null,
      activeJobId: null,
      updateDownloadUrl: null,
      releasePageUrl: entry.releasePageUrl ?? null,
      downloadedInstallerPath: null,
      canDownloadInstaller: false,
      canLaunchApp: false,
      updateCheckNote: null
    }

    switch (entry.id) {
      case 'openclaw':
        return {
          ...base,
          installed: true,
          installedVersion: '2.0.4',
          latestVersion: '2.2.0',
          installedPath: 'C:\\Users\\Admin\\AppData\\Roaming\\npm\\openclaw.cmd',
          status: 'update-available'
        }
      case 'grok':
        return {
          ...base,
          installed: true,
          installedVersion: '0.4.1',
          latestVersion: '0.5.0',
          installedPath: 'C:\\Users\\Admin\\.grok\\bin\\grok.exe',
          status: 'update-available',
          hasPartialDownload: true,
          partialBytes: 14_680_064,
          totalBytes: 31_457_280
        }
      case 'opencode':
        return {
          ...base,
          installed: true,
          installedVersion: '0.2.10',
          latestVersion: '0.2.15',
          installedPath: 'C:\\Users\\Admin\\.local\\bin\\opencode.exe',
          status: 'update-available',
          activeJobId: FIXTURE_ACTIVE_JOB.jobId
        }
      case 'codebuddy':
        return {
          ...base,
          installed: true,
          installedVersion: '1.3.2',
          latestVersion: '1.3.2',
          installedPath: 'C:\\Users\\Admin\\AppData\\Roaming\\npm\\codebuddy.cmd',
          status: 'up-to-date'
        }
      case 'aider':
        return {
          ...base,
          installed: true,
          installedVersion: '0.82.1',
          latestVersion: '0.82.1',
          installedPath: 'C:\\Users\\Admin\\.local\\bin\\aider.exe',
          status: 'up-to-date'
        }
      case 'antigravity':
        return {
          ...base,
          installed: true,
          installedVersion: '2.40.1',
          installedPath: 'C:\\Users\\Admin\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
          status: 'app-managed',
          canLaunchApp: true,
          updateCheckNote: 'Managed by in-app updater (no public unauthenticated feed).'
        }
      case 'dsh':
        return {
          ...base,
          installed: true,
          installedVersion: '0.3.0-rc.3',
          latestVersion: '0.3.0-rc.3',
          installedPath:
            'C:\\Users\\Admin\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe',
          status: 'app-managed',
          canLaunchApp: true
        }
      case 'cursor':
        return {
          ...base,
          installed: true,
          installedVersion: '3.27.22',
          latestVersion: '3.35.4',
          installedPath: 'C:\\Users\\Admin\\AppData\\Local\\Programs\\cursor\\Cursor.exe',
          status: 'update-available',
          updateDownloadUrl:
            'https://downloads.cursor.com/production/99999999999999999999999999999999/win32/x64/user-setup/CursorUserSetup-x64-3.35.4.exe',
          releasePageUrl: 'https://cursor.com/downloads',
          canDownloadInstaller: true,
          canLaunchApp: true
        }
      case 'codex-desktop':
        return {
          ...base,
          installed: true,
          installedVersion: '0.178.0-alpha.5',
          latestVersion: '0.178.0',
          installedPath:
            'C:\\Program Files\\WindowsApps\\OpenAI.Codex_0.178.0.0_x64__2p2nqsd0c76g0\\app\\Codex.exe',
          status: 'update-available',
          releasePageUrl: 'https://github.com/openai/codex/releases/tag/rust-v0.178.0',
          canDownloadInstaller: false,
          canLaunchApp: true
        }
      case 'orca-opencode':
        return {
          ...base,
          installed: true,
          installedVersion: '2.5.1',
          latestVersion: '2.5.1',
          installedPath:
            'C:\\Users\\Admin\\AppData\\Roaming\\orca\\agent-runtimes\\opencode\\2.5.1\\opencode.exe',
          status: 'app-managed'
        }
      case 'codex':
        return { ...base, latestVersion: '0.180.0' }
      case 'claude':
        return { ...base, latestVersion: '1.0.115' }
      case 'copilot':
        return { ...base, latestVersion: '0.1.24' }
      default:
        return base
    }
  })

  return {
    items,
    jobs: overrides.jobs ?? [FIXTURE_ACTIVE_JOB],
    settings,
    systemProxy: overrides.systemProxy ?? {
      enabled: true,
      proxyUrl: 'http://127.0.0.1:10808',
      source: 'windows-registry'
    },
    cache: overrides.cache ?? FIXTURE_CACHE_ITEMS.map((c) => ({ ...c })),
    ...(overrides.items ? { items: overrides.items } : {})
  }
}

export function createEmptyFixtureState(): CliManagerState {
  const items: CliItemState[] = CLI_CATALOG.map((entry) => ({
    id: entry.id,
    name: entry.name,
    category: entry.category,
    description: entry.description,
    homepage: entry.homepage,
    packageOrRepo: entry.packageOrRepo,
    installed: false,
    installedVersion: null,
    latestVersion: null,
    installedPath: null,
    status: 'not-installed',
    readOnly: entry.readOnly,
    readOnlyReason: entry.readOnlyReason,
    supportsDirectChinaMirror: entry.supportsDirectChinaMirror,
    channelOptions: [...entry.channelOptions],
    checkedAt: null,
    checkError: null,
    proxyOverride: 'inherit',
    hasPartialDownload: false,
    partialBytes: 0,
    totalBytes: null,
    activeJobId: null,
    updateDownloadUrl: null,
    releasePageUrl: entry.releasePageUrl ?? null,
    downloadedInstallerPath: null,
    canDownloadInstaller: false,
    canLaunchApp: false,
    updateCheckNote: null
  }))

  return {
    items,
    jobs: [],
    settings: {
      mode: 'direct',
      customProxyUrl: '',
      noProxy: 'localhost,127.0.0.1,::1',
      npmMirror: 'official',
      customNpmRegistry: '',
      pypiMirror: 'official',
      customPypiIndexUrl: '',
      perCliProxy: {},
      maxRetries: 4,
      timeoutSec: 300
    },
    systemProxy: { enabled: false, proxyUrl: null, source: 'none' },
    cache: []
  }
}

export function createFixtureLaunchHandlers(getState: () => CliManagerState) {
  return {
    'cli.launchInstaller': (input: { cliId: string }) => {
      const item = getState().items.find((i) => i.id === input.cliId)
      return {
        launched: true,
        installerPath:
          item?.downloadedInstallerPath ??
          `C:\\Users\\Admin\\.orca\\cli-manager\\cache\\${input.cliId}-installer.exe`
      }
    },
    'cli.launchDesktopApp': (input: { cliId: string }) => {
      const item = getState().items.find((i) => i.id === input.cliId)
      return {
        launched: true,
        appPath:
          item?.installedPath ??
          `C:\\Users\\Admin\\AppData\\Local\\Programs\\${input.cliId}\\${input.cliId}.exe`
      }
    }
  }
}
