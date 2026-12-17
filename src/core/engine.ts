import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { JsonValue } from 'orca/worker'
import type {
  CacheEntryInfo,
  CliActionKind,
  CliItemState,
  CliJobState,
  CliManagerState,
  CliProxyOverride,
  CliStatusKind,
  DetectedSystemProxy,
  ProxyProbeResult,
  ProxySettings
} from '../protocol.ts'
import {
  type AdapterDeps,
  checkCliUpdate,
  createDefaultAdapterDeps,
  createDefaultLaunchDetached,
  executeCliAction,
  scanAllCatalog,
  type ScanOutcome
} from './adapters.ts'
import { CLI_CATALOG, type CliCatalogEntry, getCatalogEntry } from './catalog.ts'
import {
  DownloadCancelledError,
  type DownloadProgressInfo,
  ResumableDownloader
} from './downloader.ts'
import {
  assertNoForbiddenKeys,
  compareVersions,
  PluginActionError,
  toStrictJson
} from './json.ts'
import {
  buildChildEnv,
  DEFAULT_NO_PROXY,
  DEFAULT_PROXY_SETTINGS,
  detectSystemProxy,
  type DetectSystemProxyDeps,
  isValidCliProxyOverride,
  isValidNpmMirror,
  isValidProxyMode,
  isValidPypiMirror,
  redactProxySecretsInText,
  redactProxyUrl,
  resolveEffectiveProxy,
  resolveNpmRegistry,
  resolvePypiIndex,
  validateMirrorUrl,
  validateProxyUrl
} from './proxy.ts'
import { parseSafePublicHttpsUrl } from './url.ts'

const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*)?$/
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const ACTIVE_JOB_STATUSES = new Set(['queued', 'downloading', 'verifying', 'installing'])
const SETTINGS_STORAGE_KEY = 'cli_manager_settings_v1'
const CODEX_AUMID_RE = /^OpenAI\.Codex_[a-z0-9]{13}![A-Za-z0-9._-]+$/i

function isLaunchableCodexGuiExe(filePath: string): boolean {
  const lower = filePath.toLowerCase()
  if (!lower.endsWith('.exe')) return false
  if (
    lower.includes('.plugin-appserver') ||
    lower.includes(`${path.sep}resources${path.sep}`) ||
    lower.includes('/resources/')
  ) {
    return false
  }
  const base = path.basename(lower)
  return base === 'codex.exe' || base === 'codex++.exe' || base === 'chatgpt.exe'
}

function isContainedInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(baseDir, targetPath)
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel))
}

export interface StateStorage {
  get(key: string): Promise<JsonValue | null>
  set(key: string, value: JsonValue): Promise<void>
}

export interface EngineEvents {
  onJobProgress?: (job: CliJobState) => void
  onStateChanged?: (reason: 'scan' | 'check' | 'job' | 'settings' | 'cache') => void
  onLog?: (message: string) => void
}

export interface EngineDeps {
  storage?: StateStorage
  downloader?: ResumableDownloader
  adapterDeps?: Partial<AdapterDeps>
  detectSystemProxy?: (deps?: DetectSystemProxyDeps) => Promise<DetectedSystemProxy>
  launchDetached?: (file: string, args: readonly string[]) => Promise<void>
  events?: EngineEvents
  now?: () => number
}

interface InternalItemRuntime {
  installed: boolean
  installedVersion: string | null
  latestVersion: string | null
  installedPath: string | null
  launchAumid: string | null
  checkedAt: number | null
  checkError: string | null
  updateDownloadUrl: string | null
  releasePageUrl: string | null
  expectedSha256: string | null
  expectedIntegrity: string | null
  downloadedInstallerPath: string | null
  updateCheckNote: string | null
}

interface ActiveJobHandle {
  controller: AbortController
  promise: Promise<void>
}

export class CliManagerEngine {
  private readonly storage: StateStorage | null
  private readonly downloader: ResumableDownloader
  private readonly adapterDeps: AdapterDeps
  private readonly detectSysProxyFn: (deps?: DetectSystemProxyDeps) => Promise<DetectedSystemProxy>
  private readonly launchDetached: (file: string, args: readonly string[]) => Promise<void>
  private readonly events: EngineEvents
  private readonly now: () => number

  private settings: ProxySettings = cloneSettings(DEFAULT_PROXY_SETTINGS)
  private systemProxy: DetectedSystemProxy = { enabled: false, proxyUrl: null, source: 'none' }
  private cache: CacheEntryInfo[] = []
  private readonly runtimeByCli = new Map<string, InternalItemRuntime>()
  private readonly jobs = new Map<string, CliJobState>()
  private readonly jobOrder: string[] = []
  private readonly activeByCli = new Map<string, string>()
  private readonly activeHandles = new Map<string, ActiveJobHandle>()
  private initialized = false
  private initInFlight: Promise<void> | null = null
  private hasScanned = false
  private scanInFlight: Promise<CliManagerState> | null = null
  private pendingScanShouldEmit = false

  constructor(deps: EngineDeps = {}) {
    this.storage = deps.storage ?? null
    this.downloader = deps.downloader ?? new ResumableDownloader()
    this.adapterDeps = createDefaultAdapterDeps(this.downloader, deps.adapterDeps)
    this.detectSysProxyFn = deps.detectSystemProxy ?? detectSystemProxy
    this.launchDetached =
      deps.launchDetached ?? this.adapterDeps.launchDetached ?? createDefaultLaunchDetached()
    this.events = deps.events ?? {}
    this.now = deps.now ?? (() => Date.now())

    for (const entry of CLI_CATALOG) {
      this.runtimeByCli.set(entry.id, {
        installed: false,
        installedVersion: null,
        latestVersion: null,
        installedPath: null,
        launchAumid: null,
        checkedAt: null,
        checkError: null,
        updateDownloadUrl: null,
        releasePageUrl: entry.releasePageUrl ?? null,
        expectedSha256: null,
        expectedIntegrity: null,
        downloadedInstallerPath: null,
        updateCheckNote: null
      })
    }
  }

  async init(): Promise<void> {
    if (this.initialized) return
    if (this.initInFlight) {
      return await this.initInFlight
    }
    const promise = (async () => {
      if (this.storage) {
        try {
          const raw = await this.storage.get(SETTINGS_STORAGE_KEY)
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            this.settings = sanitizeStoredSettings(raw as Record<string, unknown>)
          }
        } catch (err) {
          this.events.onLog?.(
            redactProxySecretsInText(`Failed to load stored settings: ${String(err)}`)
          )
        }
      }
      this.systemProxy = await this.detectSysProxyFn({
        platform: this.adapterDeps.platform,
        env: this.adapterDeps.env
      })
      this.cache = await this.downloader.listCache()
      this.initialized = true
    })()

    this.initInFlight = promise
    try {
      await promise
    } finally {
      if (this.initInFlight === promise) {
        this.initInFlight = null
      }
    }
  }

  async dispose(): Promise<void> {
    for (const handle of this.activeHandles.values()) {
      handle.controller.abort()
    }
    await Promise.allSettled([...this.activeHandles.values()].map((h) => h.promise))
  }

  async getState(): Promise<CliManagerState> {
    await this.init()
    if (!this.hasScanned) {
      return await this.scanInstalledInternal(false)
    }
    this.cache = await this.downloader.listCache()
    this.reconcileDownloadedInstallers()
    return this.buildState()
  }

  async scanInstalled(): Promise<CliManagerState> {
    return this.scanInstalledInternal(true)
  }

  private async scanInstalledInternal(emitEvent: boolean): Promise<CliManagerState> {
    await this.init()
    if (this.scanInFlight) {
      if (emitEvent) {
        this.pendingScanShouldEmit = true
      }
      return await this.scanInFlight
    }

    const promise = (async (): Promise<CliManagerState> => {
      const [sysProxy, scanMap, cache] = await Promise.all([
        this.detectSysProxyFn({
          platform: this.adapterDeps.platform,
          env: this.adapterDeps.env
        }),
        scanAllCatalog(CLI_CATALOG, this.adapterDeps),
        this.downloader.listCache()
      ])
      this.systemProxy = sysProxy
      this.cache = cache

      for (const entry of CLI_CATALOG) {
        const scan: ScanOutcome = scanMap.get(entry.id) ?? {
          installed: false,
          installedVersion: null,
          installedPath: null,
          launchAumid: null
        }
        const prev = this.runtimeByCli.get(entry.id)!
        this.runtimeByCli.set(entry.id, {
          ...prev,
          installed: scan.installed,
          installedVersion: scan.installedVersion,
          installedPath: scan.installedPath,
          launchAumid: scan.launchAumid ?? null
        })
      }
      this.reconcileDownloadedInstallers()

      this.hasScanned = true
      if (emitEvent || this.pendingScanShouldEmit) {
        this.events.onStateChanged?.('scan')
      }
      return this.buildState()
    })()

    this.scanInFlight = promise
    try {
      return await promise
    } finally {
      if (this.scanInFlight === promise) {
        this.scanInFlight = null
      }
      this.pendingScanShouldEmit = false
    }
  }

  async checkUpdates(input?: { cliIds?: string[] }): Promise<{
    state: CliManagerState
    checkedCount: number
    updatesFound: number
    warnings: string[]
  }> {
    await this.init()
    if (input !== undefined && input !== null) {
      assertNoForbiddenKeys(input, 'input')
      if (typeof input !== 'object' || Array.isArray(input)) {
        throw new PluginActionError('invalid_params', 'input must be an object')
      }
    }

    let targets: readonly CliCatalogEntry[]
    if (input?.cliIds !== undefined) {
      if (!Array.isArray(input.cliIds)) {
        throw new PluginActionError('invalid_params', 'cliIds must be an array')
      }
      const seen = new Set<string>()
      const resolved: CliCatalogEntry[] = []
      for (const id of input.cliIds) {
        if (typeof id !== 'string') {
          throw new PluginActionError('invalid_params', 'Each cliId must be a string')
        }
        const entry = this.requireValidatedEntry(id)
        if (!seen.has(entry.id)) {
          seen.add(entry.id)
          resolved.push(entry)
        }
      }
      targets = resolved
    } else {
      targets = CLI_CATALOG.filter((e) => !e.readOnly || Boolean(e.supportsDesktopFeed))
    }

    if (!this.hasScanned) {
      await this.scanInstalledInternal(false)
    }

    this.systemProxy = await this.detectSysProxyFn({
      platform: this.adapterDeps.platform,
      env: this.adapterDeps.env
    })

    const warnings: string[] = []
    let checkedCount = 0
    let updatesFound = 0
    const checkTargets = targets.filter((e) => !e.readOnly || Boolean(e.supportsDesktopFeed))

    await mapWithConcurrency(checkTargets, 6, async (entry) => {
      const prev = this.runtimeByCli.get(entry.id)!
      const nowMs = this.now()
      try {
        const proxy = resolveEffectiveProxy(entry.id, this.settings, this.systemProxy)
        const outcome = await checkCliUpdate(entry, this.settings, proxy, this.adapterDeps, {
          installedVersion: prev.installedVersion,
          installedPath: prev.installedPath
        })
        checkedCount += 1
        if (outcome.warning) {
          warnings.push(`${entry.id}: ${outcome.warning}`)
        }
        const latestVersion = outcome.latestVersion
        const validatedReleasePage =
          outcome.releasePageUrl && parseSafePublicHttpsUrl(outcome.releasePageUrl)
            ? parseSafePublicHttpsUrl(outcome.releasePageUrl)!.toString()
            : null
        this.runtimeByCli.set(entry.id, {
          ...prev,
          latestVersion,
          checkedAt: nowMs,
          checkError: null,
          updateDownloadUrl: outcome.downloadUrl ?? null,
          releasePageUrl: validatedReleasePage ?? prev.releasePageUrl ?? entry.releasePageUrl ?? null,
          expectedSha256: outcome.expectedSha256 ?? null,
          expectedIntegrity: outcome.expectedIntegrity ?? null,
          updateCheckNote: outcome.updateCheckNote ?? null
        })
        if (
          prev.installed &&
          latestVersion &&
          compareVersions(prev.installedVersion, latestVersion) < 0
        ) {
          updatesFound += 1
        }
      } catch (err: unknown) {
        checkedCount += 1
        const msg = redactProxySecretsInText(
          err instanceof Error ? err.message : String(err)
        )
        warnings.push(`${entry.id}: ${msg}`)
        this.runtimeByCli.set(entry.id, {
          ...prev,
          checkedAt: nowMs,
          checkError: msg
        })
      }
    })

    this.cache = await this.downloader.listCache()
    this.reconcileDownloadedInstallers()
    this.events.onStateChanged?.('check')

    return toStrictJson({
      state: this.buildState(),
      checkedCount,
      updatesFound,
      warnings
    })
  }

  async startAction(input: {
    cliId: string
    action: CliActionKind
    version?: string
    channel?: string
  }): Promise<{ job: CliJobState; state: CliManagerState }> {
    await this.init()
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new PluginActionError('invalid_params', 'input must be an object')
    }
    assertNoForbiddenKeys(input, 'input')

    const entry = this.requireValidatedEntry(input.cliId)
    const action = input.action
    if (
      action !== 'install' &&
      action !== 'update' &&
      action !== 'resume' &&
      action !== 'reinstall' &&
      action !== 'uninstall' &&
      action !== 'download-installer'
    ) {
      throw new PluginActionError('invalid_params', `Invalid action: ${String(action)}`)
    }

    const rt = this.runtimeByCli.get(entry.id)!
    if (entry.readOnly) {
      const isAllowedDesktopDownload =
        entry.category === 'desktop' && (action === 'download-installer' || action === 'resume')
      if (!isAllowedDesktopDownload) {
        throw new PluginActionError(
          'not_permitted',
          entry.readOnlyReason ?? `${entry.name} is read-only`
        )
      }
      if (!rt.updateDownloadUrl) {
        throw new PluginActionError(
          'not_permitted',
          rt.updateCheckNote ??
            `${entry.name} has no verified downloadable installer URL. Run Check Updates first.`
        )
      }
    } else if (action === 'download-installer') {
      throw new PluginActionError(
        'invalid_params',
        `Action "download-installer" is only valid for desktop entries`
      )
    }

    let version: string | undefined
    if (input.version !== undefined) {
      if (entry.category === 'desktop') {
        throw new PluginActionError(
          'invalid_params',
          'Desktop installer downloads always use the verified upstream feed version'
        )
      }
      if (typeof input.version !== 'string' || !VERSION_RE.test(input.version)) {
        throw new PluginActionError(
          'invalid_params',
          `Invalid version format "${String(input.version)}"`
        )
      }
      version = input.version
    }

    let channel: string | undefined
    if (input.channel !== undefined) {
      if (
        typeof input.channel !== 'string' ||
        !entry.channelOptions.includes(input.channel)
      ) {
        throw new PluginActionError(
          'invalid_params',
          `Unsupported channel "${String(input.channel)}" for ${entry.id}`
        )
      }
      channel = input.channel
    }

    const existingJobId = this.activeByCli.get(entry.id)
    if (existingJobId) {
      const existing = this.jobs.get(existingJobId)
      if (existing && ACTIVE_JOB_STATUSES.has(existing.status)) {
        throw new PluginActionError(
          'conflict',
          `CLI "${entry.id}" already has an active job (${existingJobId})`
        )
      }
    }

    this.systemProxy = await this.detectSysProxyFn({
      platform: this.adapterDeps.platform,
      env: this.adapterDeps.env
    })
    const proxy = resolveEffectiveProxy(entry.id, this.settings, this.systemProxy)

    const jobId = `job_${randomUUID()}`
    const startedAt = this.now()
    const job: CliJobState = {
      jobId,
      cliId: entry.id,
      action,
      status: 'queued',
      phase: 'queued',
      downloadedBytes: 0,
      totalBytes: null,
      percent: null,
      speedBytesPerSec: null,
      attempt: 1,
      maxAttempts: this.settings.maxRetries + 1,
      proxyUsed: proxy.redactedProxyUrl,
      resumable:
        entry.category === 'native' || entry.category === 'npm' || entry.category === 'desktop',
      logs: [
        `[${action}] ${entry.name} via ${proxy.redactedProxyUrl ? `proxy ${proxy.redactedProxyUrl}` : 'direct connection'}`
      ],
      error: null,
      startedAt,
      updatedAt: startedAt,
      finishedAt: null
    }

    this.recordJob(job)
    this.activeByCli.set(entry.id, jobId)

    const effectiveVersion =
      version ?? (entry.category === 'desktop' ? rt.latestVersion ?? undefined : undefined)

    const controller = new AbortController()
    const promise = this.runJob(
      jobId,
      entry,
      action,
      effectiveVersion,
      channel,
      proxy,
      controller.signal,
      entry.category === 'desktop'
        ? {
            downloadUrl: rt.updateDownloadUrl,
            expectedSha256: rt.expectedSha256,
            expectedIntegrity: rt.expectedIntegrity
          }
        : undefined
    )
    this.activeHandles.set(jobId, { controller, promise })

    this.emitJobProgress(job)
    this.events.onStateChanged?.('job')

    return toStrictJson({
      job: cloneJob(job),
      state: this.buildState()
    })
  }

  /** Test helper / internal awaiter for settling a started background job. */
  async waitForJob(jobId: string): Promise<CliJobState | null> {
    const handle = this.activeHandles.get(jobId)
    if (handle) {
      await handle.promise
    }
    const job = this.jobs.get(jobId)
    return job ? toStrictJson(cloneJob(job)) : null
  }

  async cancelJob(input: { jobId: string }): Promise<{
    cancelled: boolean
    job: CliJobState | null
  }> {
    await this.init()
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new PluginActionError('invalid_params', 'input must be an object')
    }
    assertNoForbiddenKeys(input, 'input')
    if (typeof input.jobId !== 'string' || !input.jobId.trim()) {
      throw new PluginActionError('invalid_params', 'jobId must be a non-empty string')
    }

    const job = this.jobs.get(input.jobId)
    const handle = this.activeHandles.get(input.jobId)
    if (!job || !handle || !ACTIVE_JOB_STATUSES.has(job.status)) {
      return toStrictJson({
        cancelled: false,
        job: job ? cloneJob(job) : null
      })
    }

    handle.controller.abort()
    await handle.promise.catch(() => {})
    const updated = this.jobs.get(input.jobId) ?? job
    return toStrictJson({
      cancelled: true,
      job: cloneJob(updated)
    })
  }

  async getCommandPreview(input: {
    cliId: string
    action: 'install' | 'update' | 'uninstall'
    version?: string
    channel?: string
  }): Promise<{ powershell: string; bash: string; proxyNote: string }> {
    await this.init()
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new PluginActionError('invalid_params', 'input must be an object')
    }
    assertNoForbiddenKeys(input, 'input')

    const entry = this.requireValidatedEntry(input.cliId)
    if (input.action !== 'install' && input.action !== 'update' && input.action !== 'uninstall') {
      throw new PluginActionError('invalid_params', `Invalid preview action: ${String(input.action)}`)
    }
    if (input.version !== undefined) {
      if (typeof input.version !== 'string' || !VERSION_RE.test(input.version)) {
        throw new PluginActionError('invalid_params', `Invalid version "${String(input.version)}"`)
      }
    }
    if (input.channel !== undefined) {
      if (typeof input.channel !== 'string' || !entry.channelOptions.includes(input.channel)) {
        throw new PluginActionError('invalid_params', `Invalid channel "${String(input.channel)}"`)
      }
    }

    const proxy = resolveEffectiveProxy(entry.id, this.settings, this.systemProxy)
    const redacted = proxy.redactedProxyUrl
    const proxyNote = redacted
      ? `Uses proxy ${redacted} (credentials redacted if present).`
      : 'Direct connection (proxy env variables cleared).'

    if (entry.readOnly) {
      const msg = `# ${entry.name} is app-managed (${entry.readOnlyReason ?? 'read-only'}).`
      return toStrictJson({ powershell: msg, bash: msg, proxyNote })
    }

    const psEnvLines = redacted
      ? [
          `$env:HTTP_PROXY = '${escapePowershell(redacted)}'`,
          `$env:HTTPS_PROXY = '${escapePowershell(redacted)}'`,
          `$env:ALL_PROXY = '${escapePowershell(redacted)}'`
        ]
      : [
          'Remove-Item Env:HTTP_PROXY,Env:HTTPS_PROXY,Env:ALL_PROXY -ErrorAction SilentlyContinue'
        ]

    const bashEnvLines = redacted
      ? [
          `export HTTP_PROXY='${escapeBash(redacted)}'`,
          `export HTTPS_PROXY='${escapeBash(redacted)}'`,
          `export ALL_PROXY='${escapeBash(redacted)}'`
        ]
      : ['unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy']

    let psCmd = ''
    let bashCmd = ''

    if (entry.category === 'npm') {
      const registry = resolveNpmRegistry(this.settings)
      const pkgSpec = input.version ? `${entry.packageOrRepo}@${input.version}` : entry.packageOrRepo
      if (input.action === 'uninstall') {
        psCmd = `npm uninstall -g '${escapePowershell(entry.packageOrRepo)}'`
        bashCmd = `npm uninstall -g '${escapeBash(entry.packageOrRepo)}'`
      } else {
        psCmd = `npm install -g '${escapePowershell(pkgSpec)}' --registry='${escapePowershell(registry)}' --fetch-retries=5`
        bashCmd = `npm install -g '${escapeBash(pkgSpec)}' --registry='${escapeBash(registry)}' --fetch-retries=5`
      }
    } else if (entry.category === 'uv') {
      const pypi = resolvePypiIndex(this.settings)
      const pkgSpec = input.version
        ? `${entry.packageOrRepo}==${input.version}`
        : entry.packageOrRepo
      if (input.action === 'uninstall') {
        psCmd = `uv tool uninstall '${escapePowershell(entry.packageOrRepo)}'`
        bashCmd = `uv tool uninstall '${escapeBash(entry.packageOrRepo)}'`
      } else {
        psCmd = `uv tool install --upgrade '${escapePowershell(pkgSpec)}' --index-url '${escapePowershell(pypi)}'`
        bashCmd = `uv tool install --upgrade '${escapeBash(pkgSpec)}' --index-url '${escapeBash(pypi)}'`
      }
    } else if (entry.id === 'grok') {
      const ch = input.channel ?? 'stable'
      if (input.action === 'uninstall') {
        psCmd = `Remove-Item "$env:USERPROFILE\\.grok\\bin\\grok.exe" -Force`
        bashCmd = `rm -f "$HOME/.grok/bin/grok"`
      } else if (input.action === 'update') {
        psCmd = `grok update`
        bashCmd = `grok update`
      } else {
        psCmd = `# Resumable download (${ch}) from https://x.ai/cli (fallback: ${entry.gcsFallbackBase})`
        bashCmd = `# Resumable download (${ch}) from https://x.ai/cli (fallback: ${entry.gcsFallbackBase})`
      }
    } else {
      if (input.action === 'uninstall') {
        const bin = entry.binaryNames[0] ?? entry.id
        psCmd = `Remove-Item "$env:USERPROFILE\\.local\\bin\\${bin}.exe" -Force`
        bashCmd = `rm -f "$HOME/.local/bin/${bin}"`
      } else {
        const tag = input.version ? `v${input.version}` : 'latest'
        psCmd = `# Resumable GitHub release (${tag}) download from https://github.com/${entry.packageOrRepo}`
        bashCmd = `# Resumable GitHub release (${tag}) download from https://github.com/${entry.packageOrRepo}`
      }
    }

    return toStrictJson({
      powershell: [...psEnvLines, psCmd].join('\n'),
      bash: [...bashEnvLines, bashCmd].join('\n'),
      proxyNote
    })
  }

  async saveSettings(partial: Partial<ProxySettings>): Promise<{
    settings: ProxySettings
    state: CliManagerState
  }> {
    await this.init()
    if (!partial || typeof partial !== 'object' || Array.isArray(partial)) {
      throw new PluginActionError('invalid_params', 'settings payload must be an object')
    }
    assertNoForbiddenKeys(partial, 'settings')

    const next: ProxySettings = cloneSettings(this.settings)

    if (partial.mode !== undefined) {
      if (!isValidProxyMode(partial.mode)) {
        throw new PluginActionError('invalid_params', `Invalid proxy mode: ${String(partial.mode)}`)
      }
      next.mode = partial.mode
    }

    if (partial.customProxyUrl !== undefined) {
      if (typeof partial.customProxyUrl !== 'string') {
        throw new PluginActionError('invalid_params', 'customProxyUrl must be a string')
      }
      const trimmed = partial.customProxyUrl.trim()
      next.customProxyUrl = trimmed ? validateProxyUrl(trimmed) : ''
    }

    if (partial.noProxy !== undefined) {
      if (typeof partial.noProxy !== 'string' || CONTROL_CHAR_RE.test(partial.noProxy)) {
        throw new PluginActionError('invalid_params', 'noProxy must be a single-line string')
      }
      next.noProxy = partial.noProxy.trim() || DEFAULT_NO_PROXY
    }

    if (partial.npmMirror !== undefined) {
      if (!isValidNpmMirror(partial.npmMirror)) {
        throw new PluginActionError(
          'invalid_params',
          `Invalid npmMirror preset: ${String(partial.npmMirror)}`
        )
      }
      next.npmMirror = partial.npmMirror
    }

    if (partial.customNpmRegistry !== undefined) {
      if (typeof partial.customNpmRegistry !== 'string') {
        throw new PluginActionError('invalid_params', 'customNpmRegistry must be a string')
      }
      const trimmed = partial.customNpmRegistry.trim()
      next.customNpmRegistry = trimmed
        ? validateMirrorUrl(trimmed, 'Custom npm registry URL')
        : ''
    }

    if (partial.pypiMirror !== undefined) {
      if (!isValidPypiMirror(partial.pypiMirror)) {
        throw new PluginActionError(
          'invalid_params',
          `Invalid pypiMirror preset: ${String(partial.pypiMirror)}`
        )
      }
      next.pypiMirror = partial.pypiMirror
    }

    if (partial.customPypiIndexUrl !== undefined) {
      if (typeof partial.customPypiIndexUrl !== 'string') {
        throw new PluginActionError('invalid_params', 'customPypiIndexUrl must be a string')
      }
      const trimmed = partial.customPypiIndexUrl.trim()
      next.customPypiIndexUrl = trimmed
        ? validateMirrorUrl(trimmed, 'Custom PyPI index URL')
        : ''
    }

    if (partial.perCliProxy !== undefined) {
      if (
        !partial.perCliProxy ||
        typeof partial.perCliProxy !== 'object' ||
        Array.isArray(partial.perCliProxy)
      ) {
        throw new PluginActionError('invalid_params', 'perCliProxy must be a plain object')
      }
      const merged: Record<string, CliProxyOverride> = { ...next.perCliProxy }
      for (const [cliId, override] of Object.entries(partial.perCliProxy)) {
        this.requireValidatedEntry(cliId)
        if (!isValidCliProxyOverride(override)) {
          throw new PluginActionError(
            'invalid_params',
            `Invalid proxy override "${String(override)}" for "${cliId}"`
          )
        }
        if (override === 'inherit') {
          delete merged[cliId]
        } else {
          merged[cliId] = override
        }
      }
      next.perCliProxy = merged
    }

    if (partial.maxRetries !== undefined) {
      if (
        typeof partial.maxRetries !== 'number' ||
        !Number.isInteger(partial.maxRetries) ||
        partial.maxRetries < 0 ||
        partial.maxRetries > 10
      ) {
        throw new PluginActionError('invalid_params', 'maxRetries must be an integer between 0 and 10')
      }
      next.maxRetries = partial.maxRetries
    }

    if (partial.timeoutSec !== undefined) {
      if (
        typeof partial.timeoutSec !== 'number' ||
        !Number.isInteger(partial.timeoutSec) ||
        partial.timeoutSec < 10 ||
        partial.timeoutSec > 3600
      ) {
        throw new PluginActionError(
          'invalid_params',
          'timeoutSec must be an integer between 10 and 3600'
        )
      }
      next.timeoutSec = partial.timeoutSec
    }

    // Cross-field consistency checks
    if (next.mode === 'custom' && !next.customProxyUrl) {
      throw new PluginActionError(
        'invalid_params',
        'customProxyUrl is required when proxy mode is "custom"'
      )
    }
    if (next.npmMirror === 'custom' && !next.customNpmRegistry) {
      throw new PluginActionError(
        'invalid_params',
        'customNpmRegistry is required when npmMirror is "custom"'
      )
    }
    if (next.pypiMirror === 'custom' && !next.customPypiIndexUrl) {
      throw new PluginActionError(
        'invalid_params',
        'customPypiIndexUrl is required when pypiMirror is "custom"'
      )
    }

    this.settings = next
    if (this.storage) {
      await this.storage.set(SETTINGS_STORAGE_KEY, toStrictJson(next) as unknown as JsonValue)
    }

    this.events.onStateChanged?.('settings')
    return toStrictJson({
      settings: cloneSettings(this.settings),
      state: this.buildState()
    })
  }

  async testProxy(input?: { customProxyUrl?: string }): Promise<{
    proxyUrl: string | null
    results: ProxyProbeResult[]
  }> {
    await this.init()
    if (input !== undefined && input !== null) {
      assertNoForbiddenKeys(input, 'input')
      if (typeof input !== 'object' || Array.isArray(input)) {
        throw new PluginActionError('invalid_params', 'input must be an object')
      }
    }

    let candidateProxyUrl: string | null = null
    if (input?.customProxyUrl !== undefined && input.customProxyUrl.trim() !== '') {
      candidateProxyUrl = validateProxyUrl(input.customProxyUrl)
    } else {
      this.systemProxy = await this.detectSysProxyFn({
        platform: this.adapterDeps.platform,
        env: this.adapterDeps.env
      })
      const effective = resolveEffectiveProxy('__probe__', this.settings, this.systemProxy)
      candidateProxyUrl = effective.proxyUrl ?? this.systemProxy.proxyUrl
    }

    const targets = [
      { target: 'github', url: 'https://api.github.com' },
      { target: 'npm', url: 'https://registry.npmjs.org' },
      { target: 'pypi', url: 'https://pypi.org/simple' },
      { target: 'xai', url: 'https://x.ai/cli/stable' }
    ]

    const directResolution = resolveEffectiveProxy(
      '__probe_direct__',
      { ...this.settings, mode: 'direct', perCliProxy: {} },
      this.systemProxy
    )
    const directEnv = buildChildEnv(this.adapterDeps.env, directResolution)

    const proxyEnv = candidateProxyUrl
      ? buildChildEnv(this.adapterDeps.env, {
          isDirect: false,
          proxyUrl: candidateProxyUrl,
          redactedProxyUrl: redactProxyUrl(candidateProxyUrl),
          noProxy: this.settings.noProxy,
          envPatch: {
            HTTP_PROXY: candidateProxyUrl,
            HTTPS_PROXY: candidateProxyUrl,
            ALL_PROXY: candidateProxyUrl
          }
        })
      : directEnv

    const results = await Promise.all(
      targets.map(async ({ target, url }): Promise<ProxyProbeResult> => {
        const [directProbe, proxyProbe] = await Promise.all([
          this.probeSingle(url, null, directEnv),
          candidateProxyUrl
            ? this.probeSingle(url, candidateProxyUrl, proxyEnv)
            : Promise.resolve({ ok: false, ms: null, status: null, error: 'No proxy configured' })
        ])

        return {
          target,
          url,
          directOk: directProbe.ok,
          directMs: directProbe.ms,
          directStatus: directProbe.status,
          directError: directProbe.error,
          proxyOk: proxyProbe.ok,
          proxyMs: proxyProbe.ms,
          proxyStatus: proxyProbe.status,
          proxyError: proxyProbe.error
        }
      })
    )

    return toStrictJson({
      proxyUrl: redactProxyUrl(candidateProxyUrl),
      results
    })
  }

  async listCache(): Promise<{ cache: CacheEntryInfo[] }> {
    await this.init()
    this.cache = await this.downloader.listCache()
    return toStrictJson({ cache: this.cache.map((c) => ({ ...c })) })
  }

  async clearCache(input?: { ids?: string[]; clearAll?: boolean }): Promise<{
    removedCount: number
    freedBytes: number
    cache: CacheEntryInfo[]
  }> {
    await this.init()
    if (input !== undefined && input !== null) {
      assertNoForbiddenKeys(input, 'input')
      if (typeof input !== 'object' || Array.isArray(input)) {
        throw new PluginActionError('invalid_params', 'input must be an object')
      }
      if (input.ids !== undefined) {
        if (!Array.isArray(input.ids) || input.ids.some((id) => typeof id !== 'string')) {
          throw new PluginActionError('invalid_params', 'ids must be an array of strings')
        }
      }
    }

    const res = await this.downloader.clearCache({
      ids: input?.ids,
      clearAll: Boolean(input?.clearAll)
    })
    this.cache = res.cache
    this.reconcileDownloadedInstallers()
    this.events.onStateChanged?.('cache')
    return toStrictJson(res)
  }

  async launchInstaller(input: {
    cliId: string
  }): Promise<{ launched: boolean; installerPath: string }> {
    await this.init()
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new PluginActionError('invalid_params', 'input must be an object')
    }
    assertNoForbiddenKeys(input, 'input')

    const entry = this.requireValidatedEntry(input.cliId)
    if (entry.category !== 'desktop') {
      throw new PluginActionError(
        'not_permitted',
        `launchInstaller is only supported for desktop entries`
      )
    }

    this.cache = await this.downloader.listCache()
    this.reconcileDownloadedInstallers()
    const rt = this.runtimeByCli.get(entry.id)!
    const installerPath = this.resolveCachedInstallerPath(entry.id, rt)
    if (!installerPath) {
      throw new PluginActionError(
        'action_failed',
        `No verified cached installer found for ${entry.name}. Download the installer first.`
      )
    }

    const resolvedCacheDir = path.resolve(this.downloader.cacheDir)
    const resolvedInstaller = path.resolve(installerPath)
    if (!isContainedInsideDir(resolvedCacheDir, resolvedInstaller)) {
      throw new PluginActionError(
        'invalid_params',
        `Refusing to launch installer outside plugin cache directory`
      )
    }

    const lowerPath = resolvedInstaller.toLowerCase()
    if (!lowerPath.endsWith('.exe') && !lowerPath.endsWith('.msi')) {
      throw new PluginActionError(
        'invalid_params',
        `Refusing to launch non-installer file: ${path.basename(resolvedInstaller)}`
      )
    }

    let realInstaller: string
    try {
      const st = await fs.lstat(resolvedInstaller)
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new PluginActionError('action_failed', 'Cached installer is not a regular file')
      }
      const realCacheDir = await fs.realpath(resolvedCacheDir)
      realInstaller = await fs.realpath(resolvedInstaller)
      const realRel = path.relative(realCacheDir, realInstaller)
      if (
        !realRel ||
        realRel.startsWith('..') ||
        path.isAbsolute(realRel) ||
        realRel.includes(path.sep) ||
        realRel.includes('/')
      ) {
        throw new PluginActionError(
          'invalid_params',
          'Refusing to launch installer that resolves outside plugin cache directory'
        )
      }
      const realLower = realInstaller.toLowerCase()
      if (!realLower.endsWith('.exe') && !realLower.endsWith('.msi')) {
        throw new PluginActionError(
          'invalid_params',
          `Refusing to launch non-installer file: ${path.basename(realInstaller)}`
        )
      }
    } catch (err) {
      if (err instanceof PluginActionError) throw err
      throw new PluginActionError(
        'action_failed',
        `Cached installer is missing on disk: ${path.basename(resolvedInstaller)}`
      )
    }

    if (this.adapterDeps.platform === 'win32' && realInstaller.toLowerCase().endsWith('.msi')) {
      await this.launchDetached('msiexec.exe', ['/i', realInstaller])
    } else {
      await this.launchDetached(realInstaller, [])
    }
    return toStrictJson({ launched: true, installerPath: realInstaller })
  }

  async launchDesktopApp(input: {
    cliId: string
  }): Promise<{ launched: boolean; appPath: string }> {
    await this.init()
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new PluginActionError('invalid_params', 'input must be an object')
    }
    assertNoForbiddenKeys(input, 'input')

    const entry = this.requireValidatedEntry(input.cliId)
    if (entry.category !== 'desktop' || !entry.isGuiApp) {
      throw new PluginActionError('not_permitted', `${entry.name} is not a launchable desktop app`)
    }

    if (!this.hasScanned) {
      await this.scanInstalledInternal(false)
    }

    const rt = this.runtimeByCli.get(entry.id)!
    if (!rt.installed || (!rt.installedPath && !rt.launchAumid)) {
      throw new PluginActionError('action_failed', `${entry.name} is not installed`)
    }

    // Windows Store MSIX apps (OpenAI.Codex) live under ACL-restricted WindowsApps;
    // launch via explorer.exe shell:AppsFolder\<PackageFamilyName>!<AppId> without shell:true.
    if (entry.id === 'codex-desktop' && this.adapterDeps.platform === 'win32' && rt.launchAumid) {
      if (!CODEX_AUMID_RE.test(rt.launchAumid)) {
        throw new PluginActionError('not_permitted', `Invalid Codex Desktop MSIX AppUserModelId`)
      }
      const appsFolderTarget = `shell:AppsFolder\\${rt.launchAumid}`
      await this.launchDetached('explorer.exe', [appsFolderTarget])
      return toStrictJson({ launched: true, appPath: appsFolderTarget })
    }

    if (!rt.installedPath) {
      throw new PluginActionError('action_failed', `No launchable .exe detected for ${entry.name}`)
    }

    const resolvedAppPath = path.resolve(rt.installedPath)
    if (!path.isAbsolute(resolvedAppPath) || !resolvedAppPath.toLowerCase().endsWith('.exe')) {
      throw new PluginActionError(
        'action_failed',
        `No launchable .exe detected for ${entry.name}`
      )
    }

    let realAppPath: string
    try {
      const st = await fs.lstat(resolvedAppPath)
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new PluginActionError('action_failed', `${entry.name} executable is not a regular file`)
      }
      realAppPath = await fs.realpath(resolvedAppPath)
      if (!realAppPath.toLowerCase().endsWith('.exe')) {
        throw new PluginActionError('not_permitted', `${entry.name} resolved path is not an .exe`)
      }
    } catch (err) {
      if (err instanceof PluginActionError) throw err
      throw new PluginActionError('action_failed', `${entry.name} executable not found on disk`)
    }

    if (entry.desktopLocation) {
      const baseEnv = this.adapterDeps.env[entry.desktopLocation.envVar]
      if (!baseEnv) {
        throw new PluginActionError('action_failed', `${entry.name} base directory is unavailable`)
      }
      const expectedDir = path.resolve(baseEnv, ...entry.desktopLocation.subPath)
      const realExpectedDir = await fs.realpath(expectedDir).catch(() => expectedDir)
      if (!isContainedInsideDir(realExpectedDir, realAppPath)) {
        throw new PluginActionError(
          'not_permitted',
          `Refusing to launch executable outside ${entry.name} install directory`
        )
      }
    } else if (entry.id === 'codex-desktop') {
      if (!isLaunchableCodexGuiExe(realAppPath)) {
        throw new PluginActionError(
          'not_permitted',
          `Unexpected executable for Codex Desktop: ${path.basename(realAppPath)}`
        )
      }
      const localAppData =
        this.adapterDeps.env.LOCALAPPDATA ?? path.join(this.adapterDeps.homeDir, 'AppData', 'Local')
      const codexPlusDir = path.resolve(localAppData, 'Programs', 'Codex++')
      const realCodexPlusDir = await fs.realpath(codexPlusDir).catch(() => codexPlusDir)
      const inCodexPlus = isContainedInsideDir(realCodexPlusDir, realAppPath)
      const inWindowsAppsCodex = /[\\/]windowsapps[\\/]openai\.codex[^\\/]*[\\/]/i.test(realAppPath)
      if (!inCodexPlus && !inWindowsAppsCodex) {
        throw new PluginActionError(
          'not_permitted',
          `Refusing to launch Codex Desktop executable outside trusted install directory`
        )
      }
    }

    await this.launchDetached(realAppPath, [])
    return toStrictJson({ launched: true, appPath: realAppPath })
  }

  private async probeSingle(
    url: string,
    proxyUrl: string | null,
    env: NodeJS.ProcessEnv
  ): Promise<{ ok: boolean; ms: number | null; status: number | null; error: string | null }> {
    const start = this.now()
    try {
      const res = await this.adapterDeps.fetch(url, {
        method: 'HEAD',
        proxyUrl,
        env,
        timeoutMs: 8000
      })
      const elapsed = Math.max(0, this.now() - start)
      return {
        ok: res.status >= 200 && res.status < 500,
        ms: elapsed,
        status: res.status,
        error: res.status >= 500 ? `HTTP ${res.status}` : null
      }
    } catch (err: unknown) {
      return {
        ok: false,
        ms: Math.max(0, this.now() - start),
        status: null,
        error: redactProxySecretsInText(err instanceof Error ? err.message : String(err))
      }
    }
  }

  private async runJob(
    jobId: string,
    entry: CliCatalogEntry,
    action: CliActionKind,
    version: string | undefined,
    channel: string | undefined,
    proxy: ReturnType<typeof resolveEffectiveProxy>,
    signal: AbortSignal,
    desktopMeta?: {
      downloadUrl: string | null
      expectedSha256: string | null
      expectedIntegrity: string | null
    }
  ): Promise<void> {
    const job = this.jobs.get(jobId)
    if (!job) return

    const appendLog = (line: string) => {
      const sanitized = redactProxySecretsInText(line)
      job.logs.push(sanitized)
      if (job.logs.length > 100) {
        job.logs.splice(0, job.logs.length - 100)
      }
      job.updatedAt = this.now()
    }

    try {
      const result = await executeCliAction(
        {
          entry,
          action,
          version,
          channel,
          downloadUrl: desktopMeta?.downloadUrl ?? null,
          expectedSha256: desktopMeta?.expectedSha256 ?? null,
          expectedIntegrity: desktopMeta?.expectedIntegrity ?? null,
          settings: this.settings,
          proxy,
          signal,
          onPhase: (phase, status) => {
            job.phase = phase
            job.status = status
            job.updatedAt = this.now()
            this.emitJobProgress(job)
          },
          onProgress: (info: DownloadProgressInfo) => {
            job.downloadedBytes = info.downloadedBytes
            job.totalBytes = info.totalBytes
            job.percent = info.percent
            job.speedBytesPerSec = info.speedBytesPerSec
            job.attempt = info.attempt
            job.updatedAt = this.now()
            this.emitJobProgress(job)
          },
          onLog: (line: string) => {
            appendLog(line)
            this.emitJobProgress(job)
          }
        },
        this.adapterDeps
      )

      const prev = this.runtimeByCli.get(entry.id)!
      if (entry.category === 'desktop') {
        this.runtimeByCli.set(entry.id, {
          ...prev,
          downloadedInstallerPath: result.downloadedInstallerPath ?? prev.downloadedInstallerPath,
          checkError: null
        })
      } else if (action === 'uninstall') {
        this.runtimeByCli.set(entry.id, {
          ...prev,
          installed: false,
          installedVersion: null,
          installedPath: null,
          checkError: null
        })
      } else {
        this.runtimeByCli.set(entry.id, {
          ...prev,
          installed: true,
          installedVersion: result.installedVersion ?? prev.installedVersion,
          installedPath: result.installedPath ?? prev.installedPath,
          checkError: null
        })
      }

      job.status = 'completed'
      job.phase = 'completed'
      job.percent = action === 'uninstall' ? null : 100
      job.speedBytesPerSec = null
      job.resumable = result.resumable
      job.finishedAt = this.now()
      job.updatedAt = job.finishedAt
      appendLog(`[done] ${entry.name} ${action} succeeded.`)
    } catch (err: unknown) {
      if (err instanceof DownloadCancelledError || signal.aborted) {
        job.status = 'cancelled'
        job.phase = 'cancelled (partial cache preserved)'
        job.speedBytesPerSec = null
        job.finishedAt = this.now()
        job.updatedAt = job.finishedAt
        appendLog('[cancelled] Job aborted; partial download preserved for resume.')
      } else {
        const message = redactProxySecretsInText(
          err instanceof Error ? err.message : String(err)
        )
        job.status = 'failed'
        job.phase = 'failed'
        job.speedBytesPerSec = null
        job.error = message
        job.finishedAt = this.now()
        job.updatedAt = job.finishedAt
        appendLog(`[error] ${message}`)
      }
    } finally {
      this.activeByCli.delete(entry.id)
      this.activeHandles.delete(jobId)
      this.cache = await this.downloader.listCache()
      this.reconcileDownloadedInstallers()
      this.emitJobProgress(job)
      this.events.onStateChanged?.('job')
    }
  }

  private requireValidatedEntry(cliId: string): CliCatalogEntry {
    if (typeof cliId !== 'string' || !cliId.trim()) {
      throw new PluginActionError('invalid_params', 'cliId must be a non-empty string')
    }
    const entry = getCatalogEntry(cliId)
    if (!entry) {
      throw new PluginActionError('invalid_params', `Unknown CLI id: "${cliId}"`)
    }
    return entry
  }

  private recordJob(job: CliJobState): void {
    this.jobs.set(job.jobId, job)
    this.jobOrder.unshift(job.jobId)
    while (this.jobOrder.length > 50) {
      const removedId = this.jobOrder.pop()
      if (removedId && !this.activeHandles.has(removedId)) {
        this.jobs.delete(removedId)
      }
    }
  }

  private emitJobProgress(job: CliJobState): void {
    this.events.onJobProgress?.(toStrictJson(cloneJob(job)))
  }

  private reconcileDownloadedInstallers(): void {
    for (const [cliId, rt] of this.runtimeByCli.entries()) {
      if (!rt.downloadedInstallerPath) continue
      const stillCached = this.cache.some(
        (c) => c.cliId === cliId && c.kind === 'verified' && c.path === rt.downloadedInstallerPath
      )
      if (!stillCached) {
        this.runtimeByCli.set(cliId, { ...rt, downloadedInstallerPath: null })
      }
    }
  }

  private resolveCachedInstallerPath(cliId: string, rt: InternalItemRuntime): string | null {
    const verifiedDesktopInstallers = this.cache.filter(
      (c) =>
        c.cliId === cliId &&
        c.kind === 'verified' &&
        (c.fileName.toLowerCase().endsWith('.exe') || c.fileName.toLowerCase().endsWith('.msi'))
    )
    if (verifiedDesktopInstallers.length === 0) {
      return null
    }
    if (rt.latestVersion) {
      const exactExe = `${cliId}-${rt.latestVersion}-installer.exe`.toLowerCase()
      const exactMsi = `${cliId}-${rt.latestVersion}-installer.msi`.toLowerCase()
      const exact = verifiedDesktopInstallers.find((c) => {
        const lower = c.fileName.toLowerCase()
        return lower === exactExe || lower === exactMsi
      })
      return exact ? exact.path : null
    }
    if (rt.downloadedInstallerPath) {
      const match = verifiedDesktopInstallers.find((c) => c.path === rt.downloadedInstallerPath)
      if (match) return match.path
    }
    return null
  }

  private buildState(): CliManagerState {
    const partialByCli = new Map<string, { bytes: number; totalBytes: number | null }>()
    for (const c of this.cache) {
      if (c.kind !== 'partial') continue
      const existing = partialByCli.get(c.cliId)
      if (!existing || c.bytes > existing.bytes) {
        partialByCli.set(c.cliId, { bytes: c.bytes, totalBytes: c.totalBytes })
      }
    }

    const items: CliItemState[] = CLI_CATALOG.map((entry) => {
      const rt = this.runtimeByCli.get(entry.id)!
      const partial = partialByCli.get(entry.id) ?? null
      const activeJobId = this.activeByCli.get(entry.id) ?? null
      const proxyOverride: CliProxyOverride = this.settings.perCliProxy[entry.id] ?? 'inherit'
      const downloadedInstallerPath =
        entry.category === 'desktop' ? this.resolveCachedInstallerPath(entry.id, rt) : null
      const canLaunchApp =
        entry.category === 'desktop' &&
        Boolean(entry.isGuiApp) &&
        rt.installed &&
        (entry.id === 'codex-desktop'
          ? Boolean(rt.launchAumid) ||
            Boolean(rt.installedPath && isLaunchableCodexGuiExe(rt.installedPath))
          : Boolean(rt.installedPath && rt.installedPath.toLowerCase().endsWith('.exe')))

      const status = computeItemStatus(entry, rt)
      return {
        id: entry.id,
        name: entry.name,
        category: entry.category,
        description: entry.description,
        homepage: entry.homepage,
        packageOrRepo: entry.packageOrRepo,
        installed: rt.installed,
        installedVersion: rt.installedVersion,
        latestVersion: rt.latestVersion,
        installedPath: rt.installedPath,
        status,
        readOnly: entry.readOnly,
        readOnlyReason: entry.readOnlyReason,
        supportsDirectChinaMirror: entry.supportsDirectChinaMirror,
        channelOptions: [...entry.channelOptions],
        checkedAt: rt.checkedAt,
        checkError: rt.checkError,
        proxyOverride,
        hasPartialDownload: partial !== null && partial.bytes > 0,
        partialBytes: partial?.bytes ?? 0,
        totalBytes: partial?.totalBytes ?? null,
        activeJobId,
        updateDownloadUrl: rt.updateDownloadUrl,
        releasePageUrl: rt.releasePageUrl ?? entry.releasePageUrl ?? null,
        downloadedInstallerPath,
        canDownloadInstaller: entry.category === 'desktop' && Boolean(rt.updateDownloadUrl),
        canLaunchApp,
        updateCheckNote: rt.updateCheckNote
      }
    })

    const jobList: CliJobState[] = this.jobOrder
      .map((id) => this.jobs.get(id))
      .filter((j): j is CliJobState => Boolean(j))
      .map((j) => cloneJob(j))

    return toStrictJson({
      items,
      jobs: jobList,
      settings: cloneSettings(this.settings),
      systemProxy: {
        ...this.systemProxy,
        proxyUrl: redactProxyUrl(this.systemProxy.proxyUrl)
      },
      cache: this.cache.map((c) => ({ ...c }))
    })
  }
}

function computeItemStatus(entry: CliCatalogEntry, rt: InternalItemRuntime): CliStatusKind {
  if (rt.checkError) {
    return 'error'
  }
  if (!rt.installed) {
    return 'not-installed'
  }
  if (rt.latestVersion && compareVersions(rt.installedVersion, rt.latestVersion) < 0) {
    return 'update-available'
  }
  if (entry.readOnly) {
    return 'app-managed'
  }
  return 'up-to-date'
}

function cloneSettings(s: ProxySettings): ProxySettings {
  return {
    ...s,
    perCliProxy: { ...s.perCliProxy }
  }
}

function cloneJob(j: CliJobState): CliJobState {
  return {
    ...j,
    logs: [...j.logs]
  }
}

function sanitizeStoredSettings(raw: Record<string, unknown>): ProxySettings {
  const out = cloneSettings(DEFAULT_PROXY_SETTINGS)
  if (isValidProxyMode(raw.mode)) out.mode = raw.mode
  if (typeof raw.customProxyUrl === 'string' && raw.customProxyUrl.trim()) {
    try {
      out.customProxyUrl = validateProxyUrl(raw.customProxyUrl)
    } catch {
      out.customProxyUrl = ''
    }
  }
  if (typeof raw.noProxy === 'string' && !CONTROL_CHAR_RE.test(raw.noProxy) && raw.noProxy.trim()) {
    out.noProxy = raw.noProxy.trim()
  }
  if (isValidNpmMirror(raw.npmMirror)) out.npmMirror = raw.npmMirror
  if (typeof raw.customNpmRegistry === 'string' && raw.customNpmRegistry.trim()) {
    try {
      out.customNpmRegistry = validateMirrorUrl(raw.customNpmRegistry)
    } catch {
      out.customNpmRegistry = ''
    }
  }
  if (isValidPypiMirror(raw.pypiMirror)) out.pypiMirror = raw.pypiMirror
  if (typeof raw.customPypiIndexUrl === 'string' && raw.customPypiIndexUrl.trim()) {
    try {
      out.customPypiIndexUrl = validateMirrorUrl(raw.customPypiIndexUrl)
    } catch {
      out.customPypiIndexUrl = ''
    }
  }
  if (raw.perCliProxy && typeof raw.perCliProxy === 'object' && !Array.isArray(raw.perCliProxy)) {
    for (const [k, v] of Object.entries(raw.perCliProxy as Record<string, unknown>)) {
      if (getCatalogEntry(k) && isValidCliProxyOverride(v) && v !== 'inherit') {
        out.perCliProxy[k] = v
      }
    }
  }
  if (
    typeof raw.maxRetries === 'number' &&
    Number.isInteger(raw.maxRetries) &&
    raw.maxRetries >= 0 &&
    raw.maxRetries <= 10
  ) {
    out.maxRetries = raw.maxRetries
  }
  if (
    typeof raw.timeoutSec === 'number' &&
    Number.isInteger(raw.timeoutSec) &&
    raw.timeoutSec >= 10 &&
    raw.timeoutSec <= 3600
  ) {
    out.timeoutSec = raw.timeoutSec
  }
  return out
}

async function mapWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let index = 0
  const runners = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, async () => {
    while (index < items.length) {
      const current = items[index]
      index += 1
      await worker(current)
    }
  })
  await Promise.all(runners)
}

function escapePowershell(val: string): string {
  return val.replace(/'/g, "''")
}

function escapeBash(val: string): string {
  return val.replace(/'/g, "'\\''")
}
