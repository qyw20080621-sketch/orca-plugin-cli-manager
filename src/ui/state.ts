import { atom, env, plugin, read, set, shell, update, type PanelContext } from 'orca'
import { parseSafePublicHttpsUrl } from '../core/url.ts'
import type {
  CliActionKind,
  CliCategory,
  CliItemState,
  CliJobState,
  CliManagerState,
  CliProxyOverride,
  NpmMirrorPreset,
  ProxyMode,
  ProxyProbeResult,
  ProxySettings,
  PypiMirrorPreset
} from '../protocol.ts'
import { detectInitialLocale, getStrings, type Locale } from './i18n.ts'

export type TabId = 'updates' | 'catalog' | 'proxy'
export type InstalledFilterCategory = 'all' | CliCategory
export type CatalogFilterCategory = 'all' | 'native' | 'npm' | 'uv'

export interface CommandPreviewEntry {
  powershell: string
  bash: string
  proxyNote: string
}

export interface InstallOptionsDraft {
  version: string
  channel: string
}

export interface SettingsFormDraft {
  mode: ProxyMode
  customProxyUrl: string
  noProxy: string
  npmMirror: NpmMirrorPreset
  customNpmRegistry: string
  pypiMirror: PypiMirrorPreset
  customPypiIndexUrl: string
  maxRetriesText: string
  timeoutSecText: string
}

export interface ProxyTestOutput {
  proxyUrl: string | null
  results: ProxyProbeResult[]
}

const ACTIVE_JOB_STATUSES = new Set(['queued', 'downloading', 'verifying', 'installing'])

export const localeOverride = atom<Locale | null>(null)
export const activeTab = atom<TabId>('cli_manager_active_tab', 'updates', { persist: 'plugin' })

export const managerState = atom<CliManagerState | null>(null)
export const liveJobsById = atom<Record<string, CliJobState>>({})
export const dismissedJobIds = atom<Record<string, boolean>>({})
export const openLogJobIds = atom<Record<string, boolean>>({})

export const headerBusy = atom<boolean>(false)
export const headerError = atom<string | null>(null)
export const checkSummaryNote = atom<string | null>(null)
export const checkWarnings = atom<string[]>([])

// Tab 1 filters
export const installedSearch = atom<string>('')
export const installedCategory = atom<InstalledFilterCategory>('all')

// Tab 2 filters & toggle
export const catalogSearch = atom<string>('')
export const catalogCategory = atom<CatalogFilterCategory>('all')
export const catalogShowAll = atom<boolean>(false)

export interface CommandPreviewRequestParams {
  cliId: string
  action: 'install' | 'update' | 'uninstall'
  version?: string
  channel?: string
}

// In-place card drawers (keyed by cliId so background progress never closes them)
export const openCommandCliIds = atom<Record<string, boolean>>({})
export const commandPreviewsByCli = atom<Record<string, CommandPreviewEntry>>({})
export const commandLoadingCliIds = atom<Record<string, boolean>>({})
export const commandErrorByCli = atom<Record<string, string>>({})
const lastCommandParamsByCli = atom<Record<string, CommandPreviewRequestParams>>({})
const commandRequestSeqByCli = new Map<string, number>()

export const openInstallCliIds = atom<Record<string, boolean>>({})
export const installOptionsByCli = atom<Record<string, InstallOptionsDraft>>({})
export const confirmUninstallCliIds = atom<Record<string, boolean>>({})
export const cardActionBusyByCli = atom<Record<string, boolean>>({})
export const cardActionErrorByCli = atom<Record<string, string>>({})
export const cardActionFeedbackByCli = atom<Record<string, string>>({})

// Tab 3 settings, diagnostics, and cache
export const settingsDraft = atom<SettingsFormDraft | null>(null)
export const settingsDirty = atom<boolean>(false)
export const settingsSaving = atom<boolean>(false)
export const settingsFeedback = atom<{ tone: 'success' | 'danger'; message: string } | null>(null)

export const proxyTesting = atom<boolean>(false)
export const proxyTestError = atom<string | null>(null)
export const proxyTestOutput = atom<ProxyTestOutput | null>(null)

export const cacheBusy = atom<boolean>(false)
export const confirmClearAllCache = atom<boolean>(false)
export const cacheFeedback = atom<{ tone: 'success' | 'danger'; message: string } | null>(null)

export function getEffectiveLocale(): Locale {
  return read(localeOverride) ?? detectInitialLocale(env.locale)
}

export function toggleLocale(): void {
  const current = getEffectiveLocale()
  set(localeOverride, current === 'zh' ? 'en' : 'zh')
}

function toSettingsDraft(s: ProxySettings): SettingsFormDraft {
  return {
    mode: s.mode,
    customProxyUrl: s.customProxyUrl,
    noProxy: s.noProxy,
    npmMirror: s.npmMirror,
    customNpmRegistry: s.customNpmRegistry,
    pypiMirror: s.pypiMirror,
    customPypiIndexUrl: s.customPypiIndexUrl,
    maxRetriesText: String(s.maxRetries),
    timeoutSecText: String(s.timeoutSec)
  }
}

function applyManagerState(nextState: CliManagerState): void {
  const live = read(liveJobsById)
  const mergedJobs = mergeJobs(nextState.jobs, live)
  const nextLive: Record<string, CliJobState> = { ...live }
  for (const j of mergedJobs) {
    nextLive[j.jobId] = j
  }
  set(liveJobsById, nextLive)
  set(managerState, {
    ...nextState,
    jobs: mergedJobs
  })
  if (!read(settingsDirty) || !read(settingsDraft)) {
    set(settingsDraft, toSettingsDraft(nextState.settings))
  }
}

function mergeJobs(
  stateJobs: readonly CliJobState[],
  liveMap: Record<string, CliJobState>
): CliJobState[] {
  const byId = new Map<string, CliJobState>()
  for (const j of stateJobs) {
    byId.set(j.jobId, j)
  }
  for (const j of Object.values(liveMap)) {
    const existing = byId.get(j.jobId)
    if (!existing || j.updatedAt >= existing.updatedAt) {
      byId.set(j.jobId, j)
    }
  }
  return [...byId.values()].sort((a, b) => b.startedAt - a.startedAt)
}

function upsertJobProgress(job: CliJobState): void {
  update(liveJobsById, (prev) => ({ ...prev, [job.jobId]: job }))
  update(dismissedJobIds, (prev) => {
    if (!prev[job.jobId]) return prev
    const copy = { ...prev }
    delete copy[job.jobId]
    return copy
  })

  const current = read(managerState)
  if (!current) return

  const jobs = mergeJobs(current.jobs, { [job.jobId]: job })
  const isActive = ACTIVE_JOB_STATUSES.has(job.status)
  const items = current.items.map((item) => {
    if (item.id !== job.cliId) return item
    if (isActive) {
      return { ...item, activeJobId: job.jobId }
    }
    if (item.activeJobId === job.jobId) {
      return { ...item, activeJobId: null }
    }
    return item
  })

  set(managerState, {
    ...current,
    items,
    jobs
  })
}

export function getLatestJobForCli(cliId: string, state: CliManagerState): CliJobState | null {
  const dismissed = read(dismissedJobIds)
  const live = read(liveJobsById)
  const candidates = mergeJobs(state.jobs, live).filter((j) => j.cliId === cliId)
  if (candidates.length === 0) return null
  const active = candidates.find((j) => ACTIVE_JOB_STATUSES.has(j.status))
  if (active) return active
  const latest = candidates[0]
  if (dismissed[latest.jobId]) return null
  return latest
}

export function dismissJob(jobId: string): void {
  update(dismissedJobIds, (prev) => ({ ...prev, [jobId]: true }))
}

export function setJobLogsOpen(jobId: string, open: boolean): void {
  update(openLogJobIds, (prev) => ({ ...prev, [jobId]: open }))
}

export async function refreshState(signal?: AbortSignal): Promise<void> {
  try {
    set(headerError, null)
    const state = await plugin.request('cli.getState')
    if (signal?.aborted) return
    applyManagerState(state)
  } catch (err) {
    if (signal?.aborted) return
    set(headerError, err instanceof Error ? err.message : String(err))
  }
}

export async function scanInstalled(): Promise<void> {
  set(headerBusy, true)
  set(headerError, null)
  set(cardActionFeedbackByCli, {})
  set(cardActionErrorByCli, {})
  try {
    const state = await plugin.request('cli.scanInstalled')
    applyManagerState(state)
  } catch (err) {
    set(headerError, err instanceof Error ? err.message : String(err))
  } finally {
    set(headerBusy, false)
  }
}

export async function checkAllUpdates(): Promise<void> {
  set(headerBusy, true)
  set(headerError, null)
  set(checkSummaryNote, null)
  set(checkWarnings, [])
  set(cardActionFeedbackByCli, {})
  set(cardActionErrorByCli, {})
  try {
    const res = await plugin.request('cli.checkUpdates')
    applyManagerState(res.state)
    const t = getStrings(getEffectiveLocale())
    set(checkSummaryNote, t.checkedSummary(res.checkedCount, res.updatesFound))
    set(checkWarnings, res.warnings)
  } catch (err) {
    set(headerError, err instanceof Error ? err.message : String(err))
  } finally {
    set(headerBusy, false)
  }
}

function clearCommandPreviewForCli(cliId: string): void {
  update(commandPreviewsByCli, (prev) => {
    if (!(cliId in prev)) return prev
    const copy = { ...prev }
    delete copy[cliId]
    return copy
  })
  update(commandErrorByCli, (prev) => {
    if (!(cliId in prev)) return prev
    const copy = { ...prev }
    delete copy[cliId]
    return copy
  })
}

async function refreshOpenCommandPreview(cliId: string): Promise<void> {
  if (!read(openCommandCliIds)[cliId]) return
  const lastParams = read(lastCommandParamsByCli)[cliId]
  if (!lastParams) return
  await toggleCommandPreview({ ...lastParams, forceOpen: true })
}

function clearCardFeedbackAndError(cliId: string): void {
  update(cardActionErrorByCli, (prev) => {
    if (!(cliId in prev)) return prev
    const copy = { ...prev }
    delete copy[cliId]
    return copy
  })
  update(cardActionFeedbackByCli, (prev) => {
    if (!(cliId in prev)) return prev
    const copy = { ...prev }
    delete copy[cliId]
    return copy
  })
}

export async function updatePerCliProxy(cliId: string, override: CliProxyOverride): Promise<void> {
  clearCardFeedbackAndError(cliId)
  try {
    const res = await plugin.request('cli.saveSettings', {
      perCliProxy: { [cliId]: override }
    })
    applyManagerState(res.state)
    clearCommandPreviewForCli(cliId)
    await refreshOpenCommandPreview(cliId)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    update(cardActionErrorByCli, (prev) => ({ ...prev, [cliId]: msg }))
  }
}

export async function startCliAction(params: {
  cliId: string
  action: CliActionKind
  version?: string
  channel?: string
}): Promise<void> {
  const { cliId, action } = params
  update(cardActionBusyByCli, (prev) => ({ ...prev, [cliId]: true }))
  clearCardFeedbackAndError(cliId)
  try {
    const payload: {
      cliId: string
      action: CliActionKind
      version?: string
      channel?: string
    } = { cliId, action }
    const trimmedVersion = params.version?.trim()
    if (trimmedVersion) {
      payload.version = trimmedVersion
    }
    if (params.channel && params.channel.trim()) {
      payload.channel = params.channel.trim()
    }
    const res = await plugin.request('cli.startAction', payload)
    upsertJobProgress(res.job)
    applyManagerState(res.state)
    if (action === 'uninstall') {
      update(confirmUninstallCliIds, (prev) => ({ ...prev, [cliId]: false }))
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    update(cardActionErrorByCli, (prev) => ({ ...prev, [cliId]: msg }))
  } finally {
    update(cardActionBusyByCli, (prev) => ({ ...prev, [cliId]: false }))
  }
}

export async function cancelCliJob(cliId: string, jobId: string): Promise<void> {
  update(cardActionBusyByCli, (prev) => ({ ...prev, [cliId]: true }))
  clearCardFeedbackAndError(cliId)
  try {
    const res = await plugin.request('cli.cancelJob', { jobId })
    if (res.job) {
      upsertJobProgress(res.job)
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    update(cardActionErrorByCli, (prev) => ({ ...prev, [cliId]: msg }))
  } finally {
    update(cardActionBusyByCli, (prev) => ({ ...prev, [cliId]: false }))
  }
}

async function runCardLaunch(
  cliId: string,
  invoke: () => Promise<{ launched: boolean; feedback: string }>
): Promise<boolean> {
  update(cardActionBusyByCli, (prev) => ({ ...prev, [cliId]: true }))
  clearCardFeedbackAndError(cliId)
  try {
    const res = await invoke()
    if (res.launched) {
      update(cardActionFeedbackByCli, (prev) => ({ ...prev, [cliId]: res.feedback }))
    }
    return res.launched
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    update(cardActionErrorByCli, (prev) => ({ ...prev, [cliId]: msg }))
    return false
  } finally {
    update(cardActionBusyByCli, (prev) => ({ ...prev, [cliId]: false }))
  }
}

export async function launchInstaller(cliId: string): Promise<boolean> {
  return runCardLaunch(cliId, async () => {
    const res = await plugin.request('cli.launchInstaller', { cliId })
    const t = getStrings(getEffectiveLocale())
    return {
      launched: res.launched,
      feedback: t.launchedInstallerFeedback(res.installerPath)
    }
  })
}

export async function launchDesktopApp(cliId: string): Promise<boolean> {
  return runCardLaunch(cliId, async () => {
    const res = await plugin.request('cli.launchDesktopApp', { cliId })
    const t = getStrings(getEffectiveLocale())
    return {
      launched: res.launched,
      feedback: t.launchedAppFeedback(res.appPath)
    }
  })
}

export async function openExternalUrl(cliId: string, url: string): Promise<void> {
  const safeUrl = parseSafePublicHttpsUrl(url)
  if (!safeUrl) {
    clearCardFeedbackAndError(cliId)
    const t = getStrings(getEffectiveLocale())
    update(cardActionErrorByCli, (prev) => ({ ...prev, [cliId]: t.openExternalUnavailable }))
    return
  }
  try {
    // Call shell.openExternal before any state update or await so the user gesture remains active.
    const res = await shell.openExternal(safeUrl.toString())
    clearCardFeedbackAndError(cliId)
    if (!res.opened && res.reason !== 'cancelled') {
      const t = getStrings(getEffectiveLocale())
      update(cardActionErrorByCli, (prev) => ({ ...prev, [cliId]: t.openExternalUnavailable }))
    }
  } catch (err) {
    clearCardFeedbackAndError(cliId)
    const msg = err instanceof Error ? err.message : String(err)
    update(cardActionErrorByCli, (prev) => ({ ...prev, [cliId]: msg }))
  }
}

export async function toggleCommandPreview(params: {
  cliId: string
  action: 'install' | 'update' | 'uninstall'
  version?: string
  channel?: string
  forceOpen?: boolean
}): Promise<void> {
  const { cliId, action, forceOpen } = params
  const currentlyOpen = Boolean(read(openCommandCliIds)[cliId])
  if (currentlyOpen && !forceOpen) {
    update(openCommandCliIds, (prev) => ({ ...prev, [cliId]: false }))
    return
  }

  const seq = (commandRequestSeqByCli.get(cliId) ?? 0) + 1
  commandRequestSeqByCli.set(cliId, seq)

  update(openCommandCliIds, (prev) => ({ ...prev, [cliId]: true }))
  update(lastCommandParamsByCli, (prev) => ({
    ...prev,
    [cliId]: { cliId, action, version: params.version, channel: params.channel }
  }))
  update(commandLoadingCliIds, (prev) => ({ ...prev, [cliId]: true }))
  update(commandErrorByCli, (prev) => {
    const copy = { ...prev }
    delete copy[cliId]
    return copy
  })

  try {
    const payload: {
      cliId: string
      action: 'install' | 'update' | 'uninstall'
      version?: string
      channel?: string
    } = { cliId, action }
    const trimmedVersion = params.version?.trim()
    if (trimmedVersion) {
      payload.version = trimmedVersion
    }
    if (params.channel && params.channel.trim()) {
      payload.channel = params.channel.trim()
    }
    const preview = await plugin.request('cli.getCommandPreview', payload)
    if (commandRequestSeqByCli.get(cliId) !== seq) return
    update(commandPreviewsByCli, (prev) => ({ ...prev, [cliId]: preview }))
  } catch (err) {
    if (commandRequestSeqByCli.get(cliId) !== seq) return
    const msg = err instanceof Error ? err.message : String(err)
    update(commandErrorByCli, (prev) => ({ ...prev, [cliId]: msg }))
  } finally {
    if (commandRequestSeqByCli.get(cliId) === seq) {
      update(commandLoadingCliIds, (prev) => ({ ...prev, [cliId]: false }))
    }
  }
}

export function getInstallOptions(item: CliItemState): InstallOptionsDraft {
  const saved = read(installOptionsByCli)[item.id]
  if (saved) return saved
  return {
    version: '',
    channel: item.channelOptions[0] ?? ''
  }
}

export function updateInstallOptions(cliId: string, patch: Partial<InstallOptionsDraft>): void {
  update(installOptionsByCli, (prev) => {
    const current = prev[cliId] ?? { version: '', channel: '' }
    return {
      ...prev,
      [cliId]: { ...current, ...patch }
    }
  })
  clearCommandPreviewForCli(cliId)
}

export function toggleInstallDrawer(item: CliItemState): void {
  const open = Boolean(read(openInstallCliIds)[item.id])
  if (!open && !read(installOptionsByCli)[item.id]) {
    update(installOptionsByCli, (prev) => ({
      ...prev,
      [item.id]: {
        version: '',
        channel: item.channelOptions[0] ?? ''
      }
    }))
  }
  update(openInstallCliIds, (prev) => ({ ...prev, [item.id]: !open }))
}

export function setConfirmUninstall(cliId: string, open: boolean): void {
  update(confirmUninstallCliIds, (prev) => ({ ...prev, [cliId]: open }))
}

export function updateSettingsDraft(patch: Partial<SettingsFormDraft>): void {
  const current = read(settingsDraft)
  if (!current) return
  set(settingsDraft, { ...current, ...patch })
  set(settingsDirty, true)
  set(settingsFeedback, null)
}

export async function saveProxySettings(): Promise<void> {
  const draft = read(settingsDraft)
  if (!draft) return
  const t = getStrings(getEffectiveLocale())

  const maxRetries = Number(draft.maxRetriesText.trim())
  const timeoutSec = Number(draft.timeoutSecText.trim())
  if (
    !Number.isInteger(maxRetries) ||
    maxRetries < 0 ||
    maxRetries > 10 ||
    !Number.isInteger(timeoutSec) ||
    timeoutSec < 10 ||
    timeoutSec > 3600
  ) {
    set(settingsFeedback, { tone: 'danger', message: t.invalidNumbersError })
    return
  }

  set(settingsSaving, true)
  set(settingsFeedback, null)
  try {
    const res = await plugin.request('cli.saveSettings', {
      mode: draft.mode,
      customProxyUrl: draft.customProxyUrl,
      noProxy: draft.noProxy,
      npmMirror: draft.npmMirror,
      customNpmRegistry: draft.customNpmRegistry,
      pypiMirror: draft.pypiMirror,
      customPypiIndexUrl: draft.customPypiIndexUrl,
      maxRetries,
      timeoutSec
    })
    set(settingsDirty, false)
    set(settingsDraft, toSettingsDraft(res.settings))
    applyManagerState(res.state)
    // Reset stale previews and diagnostics that depend on the old proxy/mirror config.
    set(commandPreviewsByCli, {})
    set(commandErrorByCli, {})
    set(proxyTestOutput, null)
    set(proxyTestError, null)
    const openCmds = read(openCommandCliIds)
    for (const [cliId, isOpen] of Object.entries(openCmds)) {
      if (isOpen) {
        void refreshOpenCommandPreview(cliId)
      }
    }
    set(settingsFeedback, { tone: 'success', message: t.settingsSaved })
  } catch (err) {
    set(settingsFeedback, {
      tone: 'danger',
      message: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(settingsSaving, false)
  }
}

export async function runProxyTest(): Promise<void> {
  const draft = read(settingsDraft)
  set(proxyTesting, true)
  set(proxyTestError, null)
  try {
    const customProxyUrl =
      draft && draft.mode === 'custom' && draft.customProxyUrl.trim()
        ? draft.customProxyUrl.trim()
        : undefined
    const res = await plugin.request(
      'cli.testProxy',
      customProxyUrl ? { customProxyUrl } : undefined
    )
    set(proxyTestOutput, res)
  } catch (err) {
    set(proxyTestOutput, null)
    set(proxyTestError, err instanceof Error ? err.message : String(err))
  } finally {
    set(proxyTesting, false)
  }
}

function applyUpdatedCache(cache: CliManagerState['cache']): void {
  const current = read(managerState)
  if (!current) return
  const partialByCli = new Map<string, { bytes: number; totalBytes: number | null }>()
  for (const c of cache) {
    if (c.kind !== 'partial') continue
    const existing = partialByCli.get(c.cliId)
    if (!existing || c.bytes > existing.bytes) {
      partialByCli.set(c.cliId, { bytes: c.bytes, totalBytes: c.totalBytes })
    }
  }
  const clearedInstallerCliIds: string[] = []
  const items = current.items.map((item) => {
    const partial = partialByCli.get(item.id) ?? null
    const stillHasInstaller =
      item.downloadedInstallerPath !== null &&
      cache.some(
        (c) =>
          c.cliId === item.id &&
          c.kind === 'verified' &&
          c.path === item.downloadedInstallerPath
      )
    if (item.downloadedInstallerPath && !stillHasInstaller) {
      clearedInstallerCliIds.push(item.id)
    }
    return {
      ...item,
      hasPartialDownload: partial !== null && partial.bytes > 0,
      partialBytes: partial?.bytes ?? 0,
      totalBytes: partial?.totalBytes ?? null,
      downloadedInstallerPath: stillHasInstaller ? item.downloadedInstallerPath : null
    }
  })
  for (const cliId of clearedInstallerCliIds) {
    clearCardFeedbackAndError(cliId)
  }
  set(managerState, { ...current, items, cache })
}

export async function removeCacheEntry(id: string): Promise<void> {
  set(cacheBusy, true)
  set(cacheFeedback, null)
  try {
    const res = await plugin.request('cli.clearCache', { ids: [id] })
    applyUpdatedCache(res.cache)
    const t = getStrings(getEffectiveLocale())
    set(cacheFeedback, {
      tone: 'success',
      message: t.freedFeedback(res.removedCount, res.freedBytes)
    })
  } catch (err) {
    set(cacheFeedback, {
      tone: 'danger',
      message: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(cacheBusy, false)
  }
}

export async function resumeCacheEntry(cliId: string): Promise<void> {
  set(cacheBusy, true)
  set(cacheFeedback, null)
  try {
    await startCliAction({ cliId, action: 'resume' })
    const err = read(cardActionErrorByCli)[cliId]
    if (err) {
      set(cacheFeedback, { tone: 'danger', message: err })
    } else {
      const t = getStrings(getEffectiveLocale())
      set(cacheFeedback, { tone: 'success', message: t.resumedFromCacheFeedback(cliId) })
    }
  } finally {
    set(cacheBusy, false)
  }
}

export async function launchInstallerFromCache(cliId: string): Promise<void> {
  set(cacheBusy, true)
  set(cacheFeedback, null)
  try {
    const ok = await launchInstaller(cliId)
    if (ok) {
      const msg = read(cardActionFeedbackByCli)[cliId]
      if (msg) {
        set(cacheFeedback, { tone: 'success', message: msg })
      }
    } else {
      const err = read(cardActionErrorByCli)[cliId]
      if (err) {
        set(cacheFeedback, { tone: 'danger', message: err })
      }
    }
  } finally {
    set(cacheBusy, false)
  }
}

export async function clearAllCache(): Promise<void> {
  set(cacheBusy, true)
  set(cacheFeedback, null)
  try {
    const res = await plugin.request('cli.clearCache', { clearAll: true })
    set(confirmClearAllCache, false)
    applyUpdatedCache(res.cache)
    const t = getStrings(getEffectiveLocale())
    set(cacheFeedback, {
      tone: 'success',
      message: t.freedFeedback(res.removedCount, res.freedBytes)
    })
  } catch (err) {
    set(cacheFeedback, {
      tone: 'danger',
      message: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(cacheBusy, false)
  }
}

export function setupPanelSubscriptions(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('cli.job.progress', ({ job }) => {
      if (ctx.signal.aborted) return
      upsertJobProgress(job)
    }),
    plugin.on('cli.state.changed', () => {
      if (ctx.signal.aborted) return
      void refreshState(ctx.signal)
    })
  )
  void refreshState(ctx.signal)
}
