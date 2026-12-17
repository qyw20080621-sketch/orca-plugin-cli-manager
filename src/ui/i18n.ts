import type {
  CacheEntryInfo,
  CliCategory,
  CliProxyOverride,
  DownloadJobStatus,
  NpmMirrorPreset,
  ProxyMode,
  ProxySettings,
  PypiMirrorPreset
} from '../protocol.ts'

export type Locale = 'zh' | 'en'

export function detectInitialLocale(rawLocale: string | undefined): Locale {
  if (!rawLocale) return 'en'
  return rawLocale.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function formatMb(bytes: number): string {
  const mb = Math.max(0, bytes) / (1024 * 1024)
  return `${mb.toFixed(1)} MB`
}

export function formatSpeed(bytesPerSec: number | null): string | null {
  if (bytesPerSec === null || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return null
  }
  if (bytesPerSec >= 1024 * 1024) {
    return `${(bytesPerSec / (1024 * 1024)).toFixed(2)} MB/s`
  }
  return `${(bytesPerSec / 1024).toFixed(1)} KB/s`
}

export function redactDisplayProxyUrl(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  return trimmed.replace(/(https?|socks5h?):\/\/([^/@\s]+)@/gi, '$1://***@')
}

export function formatProxySummary(
  settings: ProxySettings,
  systemProxy: { enabled: boolean; proxyUrl: string | null },
  locale: Locale
): string {
  if (settings.mode === 'direct') {
    return locale === 'zh' ? '直连' : 'Direct'
  }
  if (settings.mode === 'custom') {
    const url = redactDisplayProxyUrl(settings.customProxyUrl)
    if (!url) {
      return locale === 'zh' ? '自定义代理 (未配置)' : 'Custom proxy (unset)'
    }
    return locale === 'zh' ? `自定义代理 ${url}` : `Custom proxy ${url}`
  }
  const sysUrl = redactDisplayProxyUrl(systemProxy.proxyUrl)
  if (systemProxy.enabled && sysUrl) {
    return locale === 'zh' ? `系统代理 ${sysUrl}` : `System proxy ${sysUrl}`
  }
  return locale === 'zh' ? '系统代理 (直连)' : 'System proxy (direct)'
}

export function categoryLabel(category: CliCategory, locale: Locale): string {
  switch (category) {
    case 'native':
      return locale === 'zh' ? '原生' : 'Native'
    case 'npm':
      return 'npm'
    case 'uv':
      return 'uv'
    case 'desktop':
      return locale === 'zh' ? '桌面托管' : 'App-managed'
  }
}

export function proxyOverrideLabel(override: CliProxyOverride, locale: Locale): string {
  switch (override) {
    case 'inherit':
      return locale === 'zh' ? '继承全局' : 'Inherit'
    case 'proxy':
      return locale === 'zh' ? '强制代理' : 'Force proxy'
    case 'direct':
      return locale === 'zh' ? '强制直连' : 'Force direct'
  }
}

export function jobStatusLabel(status: DownloadJobStatus, locale: Locale): string {
  if (locale === 'en') {
    switch (status) {
      case 'queued':
        return 'Queued'
      case 'downloading':
        return 'Downloading'
      case 'verifying':
        return 'Verifying'
      case 'installing':
        return 'Installing'
      case 'completed':
        return 'Completed'
      case 'paused':
        return 'Paused'
      case 'cancelled':
        return 'Cancelled'
      case 'failed':
        return 'Failed'
    }
  }
  switch (status) {
    case 'queued':
      return '排队中'
    case 'downloading':
      return '下载中'
    case 'verifying':
      return '校验中'
    case 'installing':
      return '安装中'
    case 'completed':
      return '已完成'
    case 'paused':
      return '已暂停'
    case 'cancelled':
      return '已取消'
    case 'failed':
      return '失败'
  }
}

export function cacheKindLabel(kind: CacheEntryInfo['kind'], locale: Locale): string {
  if (locale === 'en') {
    switch (kind) {
      case 'partial':
        return 'Partial'
      case 'verified':
        return 'Verified'
      case 'backup':
        return 'Backup'
    }
  }
  switch (kind) {
    case 'partial':
      return '断点缓存'
    case 'verified':
      return '已校验'
    case 'backup':
      return '旧版备份'
  }
}

export function proxyModeLabel(mode: ProxyMode, locale: Locale): string {
  if (locale === 'en') {
    switch (mode) {
      case 'system':
        return 'System Proxy'
      case 'custom':
        return 'Custom Proxy'
      case 'direct':
        return 'Direct'
    }
  }
  switch (mode) {
    case 'system':
      return '系统代理'
    case 'custom':
      return '自定义代理'
    case 'direct':
      return '直连'
  }
}

export function npmMirrorLabel(preset: NpmMirrorPreset, locale: Locale): string {
  if (locale === 'en') {
    switch (preset) {
      case 'official':
        return 'Official (registry.npmjs.org)'
      case 'npmmirror':
        return 'China npmmirror (registry.npmmirror.com)'
      case 'custom':
        return 'Custom URL'
    }
  }
  switch (preset) {
    case 'official':
      return '官方源 (registry.npmjs.org)'
    case 'npmmirror':
      return '国内 npmmirror (registry.npmmirror.com)'
    case 'custom':
      return '自定义镜像 URL'
  }
}

export function pypiMirrorLabel(preset: PypiMirrorPreset, locale: Locale): string {
  if (locale === 'en') {
    switch (preset) {
      case 'official':
        return 'Official (pypi.org/simple)'
      case 'tsinghua':
        return 'Tsinghua TUNA (pypi.tuna.tsinghua.edu.cn)'
      case 'custom':
        return 'Custom URL'
    }
  }
  switch (preset) {
    case 'official':
      return '官方源 (pypi.org/simple)'
    case 'tsinghua':
      return '清华镜像 (pypi.tuna.tsinghua.edu.cn)'
    case 'custom':
      return '自定义 PyPI URL'
  }
}

export interface UiStrings {
  title: string
  loading: string
  loadingLabel: string
  errorTitle: string
  warningsTitle: string
  scan: string
  checkUpdates: string
  installedCount: (installed: number, total: number) => string
  updatesCount: (count: number) => string
  tabUpdates: string
  tabCatalog: string
  tabProxy: string
  tabsLabel: string
  searchPlaceholderInstalled: string
  searchPlaceholderCatalog: string
  searchLabel: string
  filterAll: string
  filterNative: string
  filterNpm: string
  filterUv: string
  filterDesktop: string
  groupUpdates: string
  groupInstalled: string
  groupAppManaged: string
  emptyInstalledTitle: string
  emptyInstalledDesc: string
  emptyFilteredTitle: string
  emptyFilteredDesc: string
  goToCatalog: string
  partialBadge: (bytes: number) => string
  proxyOverrideLabel: string
  resume: string
  update: string
  reinstall: string
  install: string
  runInstaller: string
  redownloadInstaller: string
  resumeInstaller: string
  downloadInstaller: string
  openRelease: string
  launchApp: string
  launchedInstallerFeedback: (installerPath: string) => string
  launchedAppFeedback: (appPath: string) => string
  openExternalUnavailable: string
  commands: string
  hideCommands: string
  uninstall: string
  confirmUninstallTitle: (name: string) => string
  confirmUninstallBtn: string
  cancel: string
  cancelJob: string
  cancelPreservesPart: string
  dismissJob: string
  pathLabel: string
  versionLabel: string
  latestLabel: string
  upToDate: string
  updateAvailable: string
  readOnlyBadge: string
  chinaMirrorBadge: string
  showAllInstallable: (count: number) => string
  versionInputLabel: string
  versionInputPlaceholder: string
  channelSelectLabel: string
  startInstall: string
  commandPreviewLoading: string
  commandPreviewPs: string
  commandPreviewBash: string
  proxyUsedLabel: string
  directLabel: string
  attemptLabel: (attempt: number, max: number) => string
  logsTitle: (count: number) => string
  jobProgressLabel: (name: string) => string
  jobLogsLabel: (name: string) => string
  proxySettingsTitle: string
  systemProxyDetected: (url: string | null, source: string, enabled: boolean) => string
  proxyModeField: string
  customProxyLabel: string
  customProxyPlaceholder: string
  noProxyLabel: string
  noProxyPlaceholder: string
  npmMirrorLabel: string
  customNpmLabel: string
  pypiMirrorLabel: string
  customPypiLabel: string
  maxRetriesLabel: string
  timeoutSecLabel: string
  saveSettings: string
  settingsSaved: string
  invalidNumbersError: string
  diagnosticsTitle: string
  testProxyBtn: string
  testingProxy: string
  testedProxyUrl: (url: string | null) => string
  tableColTarget: string
  tableColDirect: string
  tableColProxy: string
  diagnosticsEmpty: string
  cacheTitle: string
  cacheEmptyTitle: string
  cacheEmptyDesc: string
  deleteCacheItem: string
  clearAllCache: string
  confirmClearAllText: string
  confirmClearAllBtn: string
  freedFeedback: (count: number, bytes: number) => string
  resumedFromCacheFeedback: (cliId: string) => string
  checkedSummary: (checked: number, updates: number) => string
}

const EN_STRINGS: UiStrings = {
  title: 'CLI Manager',
  loading: 'Loading catalog, proxy settings, and cache...',
  loadingLabel: 'Loading CLI Manager state',
  errorTitle: 'Error',
  warningsTitle: 'Update Check Warnings',
  scan: 'Scan',
  checkUpdates: 'Check Updates',
  installedCount: (installed, total) => `${installed}/${total} installed`,
  updatesCount: (count) => `${count} updates`,
  tabUpdates: 'Installed & Updates',
  tabCatalog: 'Catalog',
  tabProxy: 'Proxy & Cache',
  tabsLabel: 'CLI Manager sections',
  searchPlaceholderInstalled: 'Search installed CLIs...',
  searchPlaceholderCatalog: 'Search catalog CLIs...',
  searchLabel: 'Search CLIs',
  filterAll: 'All',
  filterNative: 'Native',
  filterNpm: 'npm',
  filterUv: 'uv',
  filterDesktop: 'App-managed',
  groupUpdates: 'Updates available',
  groupInstalled: 'Installed / Up to date',
  groupAppManaged: 'App-managed · Read-only',
  emptyInstalledTitle: 'No installed CLIs found',
  emptyInstalledDesc: 'Scan locally installed CLIs or switch to the Catalog tab to install one.',
  emptyFilteredTitle: 'No matching CLIs',
  emptyFilteredDesc: 'Try clearing the search query or switching the category filter.',
  goToCatalog: 'Browse Catalog',
  partialBadge: (bytes) => `Partial ${formatMb(bytes)}`,
  proxyOverrideLabel: 'Per-CLI proxy',
  resume: 'Resume',
  update: 'Update',
  reinstall: 'Reinstall',
  install: 'Install',
  runInstaller: 'Run Installer',
  redownloadInstaller: 'Re-download Installer',
  resumeInstaller: 'Resume Installer',
  downloadInstaller: 'Download Installer',
  openRelease: 'Open Release',
  launchApp: 'Launch App',
  launchedInstallerFeedback: (installerPath) => `Launched installer: ${installerPath}`,
  launchedAppFeedback: (appPath) => `Launched app: ${appPath}`,
  openExternalUnavailable: 'Unable to open external release link.',
  commands: 'Commands',
  hideCommands: 'Hide Commands',
  uninstall: 'Uninstall',
  confirmUninstallTitle: (name) => `Confirm uninstall ${name}?`,
  confirmUninstallBtn: 'Confirm Uninstall',
  cancel: 'Cancel',
  cancelJob: 'Cancel',
  cancelPreservesPart: '.part progress is preserved for resume',
  dismissJob: 'Dismiss',
  pathLabel: 'Path',
  versionLabel: 'Installed',
  latestLabel: 'Latest',
  upToDate: 'Up to date',
  updateAvailable: 'Update available',
  readOnlyBadge: 'Read-only',
  chinaMirrorBadge: 'China Mirror',
  showAllInstallable: (count) => `Show all ${count} CLIs`,
  versionInputLabel: 'Version (optional)',
  versionInputPlaceholder: 'latest or e.g. 1.0.112',
  channelSelectLabel: 'Channel',
  startInstall: 'Start install',
  commandPreviewLoading: 'Generating command preview...',
  commandPreviewPs: 'PowerShell',
  commandPreviewBash: 'Bash',
  proxyUsedLabel: 'Proxy',
  directLabel: 'Direct',
  attemptLabel: (attempt, max) => `Attempt ${attempt}/${max}`,
  logsTitle: (count) => `Execution Logs (${count})`,
  jobProgressLabel: (name) => `${name} job progress`,
  jobLogsLabel: (name) => `${name} job logs`,
  proxySettingsTitle: 'Proxy & Mirror Settings',
  systemProxyDetected: (url, source, enabled) =>
    enabled && url
      ? `Detected system proxy: ${url} (${source})`
      : `No active system proxy detected (${source})`,
  proxyModeField: 'Proxy Mode',
  customProxyLabel: 'Custom Proxy URL',
  customProxyPlaceholder: 'http://127.0.0.1:10808 or socks5://127.0.0.1:10808',
  noProxyLabel: 'No Proxy',
  noProxyPlaceholder: 'localhost,127.0.0.1,::1',
  npmMirrorLabel: 'npm Registry Mirror',
  customNpmLabel: 'Custom npm Registry URL',
  pypiMirrorLabel: 'PyPI Mirror',
  customPypiLabel: 'Custom PyPI Index URL',
  maxRetriesLabel: 'Max Retries (0-10)',
  timeoutSecLabel: 'Timeout (sec, 10-3600)',
  saveSettings: 'Save settings',
  settingsSaved: 'Proxy & mirror settings saved.',
  invalidNumbersError: 'Max retries (0-10) and timeout (10-3600) must be valid integers.',
  diagnosticsTitle: 'Proxy Diagnostics',
  testProxyBtn: 'Test Proxy vs Direct',
  testingProxy: 'Probing endpoints...',
  testedProxyUrl: (url) => (url ? `Tested proxy: ${url}` : 'No proxy configured for comparison'),
  tableColTarget: 'Target',
  tableColDirect: 'Direct',
  tableColProxy: 'Proxy',
  diagnosticsEmpty: 'Click "Test Proxy vs Direct" to measure GitHub, npm, PyPI, and x.ai latency.',
  cacheTitle: 'Resumable Cache',
  cacheEmptyTitle: 'Cache is empty',
  cacheEmptyDesc: 'Interrupted downloads (.part), verified archives, and backups appear here.',
  deleteCacheItem: 'Delete',
  clearAllCache: 'Clear all cache',
  confirmClearAllText: 'Delete all cached artifacts and partial downloads?',
  confirmClearAllBtn: 'Confirm Clear All',
  freedFeedback: (count, bytes) => `Removed ${count} cache item(s), freed ${formatBytes(bytes)}.`,
  resumedFromCacheFeedback: (cliId) => `Resumed download job for ${cliId}.`,
  checkedSummary: (checked, updates) => `Checked ${checked} CLIs · ${updates} update(s) found.`
}

const ZH_STRINGS: UiStrings = {
  title: 'CLI Manager',
  loading: '正在加载 CLI 目录、代理配置和缓存...',
  loadingLabel: '正在加载 CLI Manager 状态',
  errorTitle: '错误',
  warningsTitle: '更新检查警告',
  scan: '刷新扫描',
  checkUpdates: '检查全部更新',
  installedCount: (installed, total) => `已装 ${installed}/${total}`,
  updatesCount: (count) => `${count} 个可更新`,
  tabUpdates: '已装与更新',
  tabCatalog: '安装新 CLI',
  tabProxy: '代理与缓存',
  tabsLabel: 'CLI Manager 分页',
  searchPlaceholderInstalled: '搜索已安装的 CLI...',
  searchPlaceholderCatalog: '搜索目录中的 CLI...',
  searchLabel: '搜索 CLI',
  filterAll: '全部',
  filterNative: '原生',
  filterNpm: 'npm',
  filterUv: 'uv',
  filterDesktop: '桌面托管',
  groupUpdates: '有可用更新',
  groupInstalled: '已安装',
  groupAppManaged: '桌面端 / Orca 托管',
  emptyInstalledTitle: '未检测到已安装的 CLI',
  emptyInstalledDesc: '点击“刷新扫描”检测本机环境，或前往“安装新 CLI”分页进行安装。',
  emptyFilteredTitle: '没有匹配的 CLI',
  emptyFilteredDesc: '请尝试清空搜索关键词或切换分类筛选。',
  goToCatalog: '浏览目录',
  partialBadge: (bytes) => `断点缓存 ${formatMb(bytes)}`,
  proxyOverrideLabel: '单 CLI 代理策略',
  resume: '继续下载',
  update: '更新',
  reinstall: '重装',
  install: '安装',
  runInstaller: '运行安装向导',
  redownloadInstaller: '重新下载安装包',
  resumeInstaller: '继续下载安装包',
  downloadInstaller: '断点下载安装包',
  openRelease: '打开下载 / Release 页',
  launchApp: '打开应用检查更新',
  launchedInstallerFeedback: (installerPath) => `已启动安装程序: ${installerPath}`,
  launchedAppFeedback: (appPath) => `已启动应用: ${appPath}`,
  openExternalUnavailable: '无法打开外部发布页面。',
  commands: '查看命令',
  hideCommands: '收起命令',
  uninstall: '卸载',
  confirmUninstallTitle: (name) => `确认卸载 ${name} 吗？`,
  confirmUninstallBtn: '确认卸载',
  cancel: '取消',
  cancelJob: '取消',
  cancelPreservesPart: '取消后将保留 .part 断点缓存以便续传',
  dismissJob: '关闭',
  pathLabel: '路径',
  versionLabel: '当前版本',
  latestLabel: '最新版本',
  upToDate: '已是最新',
  updateAvailable: '有可用更新',
  readOnlyBadge: '只读托管',
  chinaMirrorBadge: '支持国内镜像',
  showAllInstallable: (count) => `显示全部 ${count} 个 CLI`,
  versionInputLabel: '指定版本（可选）',
  versionInputPlaceholder: 'latest 或例如 1.0.112',
  channelSelectLabel: '发布通道',
  startInstall: '开始安装',
  commandPreviewLoading: '正在生成命令预览...',
  commandPreviewPs: 'PowerShell',
  commandPreviewBash: 'Bash',
  proxyUsedLabel: '代理',
  directLabel: '直连',
  attemptLabel: (attempt, max) => `尝试 ${attempt}/${max}`,
  logsTitle: (count) => `执行日志 (${count})`,
  jobProgressLabel: (name) => `${name} 任务进度`,
  jobLogsLabel: (name) => `${name} 任务日志`,
  proxySettingsTitle: '代理与镜像设置',
  systemProxyDetected: (url, source, enabled) =>
    enabled && url ? `检测到系统代理: ${url} (${source})` : `未检测到系统代理 (${source})`,
  proxyModeField: '代理模式',
  customProxyLabel: '自定义代理地址',
  customProxyPlaceholder: 'http://127.0.0.1:10808 或 socks5://127.0.0.1:10808',
  noProxyLabel: '直连白名单 (No Proxy)',
  noProxyPlaceholder: 'localhost,127.0.0.1,::1',
  npmMirrorLabel: 'npm 镜像源',
  customNpmLabel: '自定义 npm 镜像地址',
  pypiMirrorLabel: 'PyPI 镜像源',
  customPypiLabel: '自定义 PyPI 镜像地址',
  maxRetriesLabel: '最大重试次数 (0-10)',
  timeoutSecLabel: '超时时间 (秒, 10-3600)',
  saveSettings: '保存设置',
  settingsSaved: '代理与镜像设置已保存。',
  invalidNumbersError: '最大重试次数 (0-10) 和超时时间 (10-3600) 必须为有效整数。',
  diagnosticsTitle: '代理连通性诊断',
  testProxyBtn: '测试直连与代理延迟',
  testingProxy: '正在探测各镜像端点...',
  testedProxyUrl: (url) => (url ? `测试代理: ${url}` : '未配置可对比的代理地址'),
  tableColTarget: '目标',
  tableColDirect: '直连',
  tableColProxy: '代理',
  diagnosticsEmpty: '点击“测试直连与代理延迟”检测 GitHub、npm、PyPI 与 x.ai 的连通性。',
  cacheTitle: '断点缓存管理',
  cacheEmptyTitle: '暂无缓存文件',
  cacheEmptyDesc: '中断下载保留的 .part 文件、已校验安装包和备份将显示在这里。',
  deleteCacheItem: '删除',
  clearAllCache: '清空全部缓存',
  confirmClearAllText: '确定要删除全部缓存文件与断点进度吗？',
  confirmClearAllBtn: '确认清空',
  freedFeedback: (count, bytes) => `已删除 ${count} 项缓存，释放 ${formatBytes(bytes)}。`,
  resumedFromCacheFeedback: (cliId) => `已启动 ${cliId} 的断点续传任务。`,
  checkedSummary: (checked, updates) => `已检查 ${checked} 个 CLI · 发现 ${updates} 个可用更新。`
}

export function getStrings(locale: Locale): UiStrings {
  return locale === 'zh' ? ZH_STRINGS : EN_STRINGS
}
