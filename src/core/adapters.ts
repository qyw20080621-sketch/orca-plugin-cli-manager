import { execFile as nodeExecFile, spawn } from 'node:child_process'
import * as fsSync from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { CliActionKind, ProxySettings } from '../protocol.ts'
import type { CliCatalogEntry } from './catalog.ts'
import type { DownloadProgressInfo, ResumableDownloader } from './downloader.ts'
import { compareVersions, normalizeVersionString, PluginActionError } from './json.ts'
import {
  buildChildEnv,
  type EffectiveProxyResolution,
  redactProxySecretsInText,
  resolveNpmRegistry,
  resolvePypiIndex
} from './proxy.ts'
import { parseSafePublicHttpsUrl } from './url.ts'

const execFileAsync = promisify(nodeExecFile)

export interface ExecResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface FetchResponseLike {
  ok: boolean
  status: number
  json(): Promise<unknown>
  text(): Promise<string>
}

export interface FetchOptions {
  method?: 'GET' | 'HEAD'
  proxyUrl?: string | null
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  timeoutMs?: number
  headers?: Record<string, string>
}

export interface AdapterDeps {
  platform: NodeJS.Platform
  arch: string
  homeDir: string
  env: NodeJS.ProcessEnv
  downloader: ResumableDownloader
  execFile: (
    file: string,
    args: readonly string[],
    options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal; cwd?: string }
  ) => Promise<ExecResult>
  fetch: (url: string, options?: FetchOptions) => Promise<FetchResponseLike>
  launchDetached?: (file: string, args: readonly string[]) => Promise<void>
}

export interface ScanOutcome {
  installed: boolean
  installedVersion: string | null
  installedPath: string | null
  launchAumid?: string | null
}

export interface CheckUpdateOutcome {
  latestVersion: string | null
  downloadUrl?: string | null
  releasePageUrl?: string | null
  expectedSha256?: string | null
  expectedIntegrity?: string | null
  totalBytes?: number | null
  updateCheckNote?: string | null
  warning?: string | null
}

export interface ActionExecutionContext {
  entry: CliCatalogEntry
  action: CliActionKind
  version?: string
  channel?: string
  downloadUrl?: string | null
  expectedSha256?: string | null
  expectedIntegrity?: string | null
  settings: ProxySettings
  proxy: EffectiveProxyResolution
  signal: AbortSignal
  onPhase: (phase: string, status: 'downloading' | 'verifying' | 'installing') => void
  onProgress: (info: DownloadProgressInfo) => void
  onLog: (line: string) => void
}

export interface ActionExecutionResult {
  installedVersion: string | null
  installedPath: string | null
  downloadedInstallerPath?: string | null
  resumable: boolean
}

const UNSAFE_CMD_METACHAR_RE = /[&|<>^%!"\r\n\0]/
const SEMVER_DIR_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

export interface ResolvedCommandInvocation {
  file: string
  args: string[]
  windowsVerbatimArguments: boolean
}

function findNpmCliJs(file: string, execPath: string, env: NodeJS.ProcessEnv): string | null {
  const candidates: string[] = []
  if (path.isAbsolute(file)) {
    candidates.push(path.join(path.dirname(file), 'node_modules', 'npm', 'bin', 'npm-cli.js'))
  }
  candidates.push(path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'))

  const pathEnv = env.PATH ?? env.Path ?? ''
  for (const dir of pathEnv.split(';')) {
    const trimmed = dir.trim()
    if (!trimmed) continue
    candidates.push(path.join(trimmed, 'node_modules', 'npm', 'bin', 'npm-cli.js'))
  }

  for (const candidate of candidates) {
    try {
      if (fsSync.existsSync(candidate) && fsSync.statSync(candidate).isFile()) {
        return candidate
      }
    } catch {
      // Try next candidate.
    }
  }
  return null
}

function resolveNpmCmdShimScript(cmdPath: string): string | null {
  try {
    const st = fsSync.statSync(cmdPath)
    if (!st.isFile() || st.size > 16_384) return null
    const content = fsSync.readFileSync(cmdPath, 'utf8')
    const match =
      content.match(/"%_prog%"\s+"%dp0%\\([^"]+)"/i) ??
      content.match(/"node(?:\.exe)?"\s+"%~dp0\\([^"]+)"/i)
    if (!match) return null
    const baseDir = path.resolve(path.dirname(cmdPath))
    const resolved = path.resolve(baseDir, match[1])
    if (!resolved.toLowerCase().startsWith((baseDir + path.sep).toLowerCase())) {
      return null
    }
    if (fsSync.existsSync(resolved) && fsSync.statSync(resolved).isFile()) {
      return resolved
    }
  } catch {
    // Fall back to ComSpec execution.
  }
  return null
}

function quoteCmdToken(token: string): string {
  if (token === '' || /[\s()]/.test(token)) {
    return `"${token}"`
  }
  return token
}

/**
 * Safely resolves Windows `.cmd` / `.bat` / `npm` invocations without `shell: true`:
 * 1. `npm` / `npm.cmd` -> `node.exe <npm-cli.js> ...args`
 * 2. npm-generated `.cmd` shims -> `node.exe <shim-target.js> ...args`
 * 3. Other `.cmd` / `.bat` -> `cmd.exe /d /s /c ...` ONLY after rejecting all shell metacharacters.
 */
export function resolveWindowsCommandInvocation(
  file: string,
  args: readonly string[],
  options: {
    platform?: NodeJS.Platform
    execPath?: string
    comSpec?: string
    env?: NodeJS.ProcessEnv
  } = {}
): ResolvedCommandInvocation {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return { file, args: [...args], windowsVerbatimArguments: false }
  }

  const execPath = options.execPath ?? process.execPath
  const env = options.env ?? process.env
  const comSpec = options.comSpec ?? env.ComSpec ?? env.COMSPEC ?? 'cmd.exe'

  let resolvedFile = file
  if (path.isAbsolute(resolvedFile) && !path.extname(resolvedFile)) {
    if (fsSync.existsSync(`${resolvedFile}.exe`)) {
      resolvedFile = `${resolvedFile}.exe`
    } else if (fsSync.existsSync(`${resolvedFile}.cmd`)) {
      resolvedFile = `${resolvedFile}.cmd`
    }
  }

  const baseLower = path.basename(resolvedFile).toLowerCase()
  if (baseLower === 'npm' || baseLower === 'npm.cmd') {
    const npmCliJs = findNpmCliJs(resolvedFile, execPath, env)
    if (npmCliJs) {
      return {
        file: execPath,
        args: [npmCliJs, ...args],
        windowsVerbatimArguments: false
      }
    }
  }

  if (/\.(cmd|bat)$/i.test(resolvedFile)) {
    if (path.isAbsolute(resolvedFile)) {
      const shimScript = resolveNpmCmdShimScript(resolvedFile)
      if (shimScript) {
        return {
          file: execPath,
          args: [shimScript, ...args],
          windowsVerbatimArguments: false
        }
      }
    }

    if (UNSAFE_CMD_METACHAR_RE.test(resolvedFile)) {
      throw new PluginActionError(
        'invalid_params',
        `Refusing to execute Windows batch command with unsafe characters: ${resolvedFile}`
      )
    }
    for (const arg of args) {
      if (UNSAFE_CMD_METACHAR_RE.test(arg)) {
        throw new PluginActionError(
          'invalid_params',
          'Refusing to pass unsafe shell metacharacters to Windows batch command'
        )
      }
    }

    const commandLine = `"${[quoteCmdToken(resolvedFile), ...args.map(quoteCmdToken)].join(' ')}"`
    return {
      file: comSpec,
      args: ['/d', '/s', '/c', commandLine],
      windowsVerbatimArguments: true
    }
  }

  return { file: resolvedFile, args: [...args], windowsVerbatimArguments: false }
}

export function createDefaultExecFile(): AdapterDeps['execFile'] {
  return async (file, args, options) => {
    const env = options?.env ?? process.env
    const resolved = resolveWindowsCommandInvocation(file, args, { env })
    try {
      const res = await execFileAsync(resolved.file, resolved.args, {
        encoding: 'utf8',
        windowsHide: true,
        windowsVerbatimArguments: resolved.windowsVerbatimArguments,
        env,
        timeout: options?.timeoutMs ?? 60_000,
        signal: options?.signal,
        cwd: options?.cwd,
        maxBuffer: 10 * 1024 * 1024
      })
      return { exitCode: 0, stdout: res.stdout, stderr: res.stderr }
    } catch (err: unknown) {
      const e = err as {
        code?: number | string
        stdout?: string
        stderr?: string
        message?: string
      }
      if (e && typeof e === 'object' && ('stdout' in e || 'stderr' in e)) {
        return {
          exitCode: typeof e.code === 'number' ? e.code : 1,
          stdout: typeof e.stdout === 'string' ? e.stdout : '',
          stderr: typeof e.stderr === 'string' ? e.stderr : e.message ?? ''
        }
      }
      throw err
    }
  }
}

/**
 * Dependency-free HTTP fetch backed by system `curl`, ensuring proxy URLs (including socks5)
 * and system TLS certificates work consistently across Windows, macOS, and Linux.
 */
export function createCurlFetch(
  execFile: AdapterDeps['execFile'],
  platform: NodeJS.Platform = process.platform
): AdapterDeps['fetch'] {
  const curlBin = platform === 'win32' ? 'curl.exe' : 'curl'
  const nullDev = platform === 'win32' ? 'NUL' : '/dev/null'
  const statusMarker = '\n__ORCA_HTTP_STATUS__:'

  return async (url, options = {}) => {
    const safeUrl = validateHttpsWebUrl(url)
    const timeoutSec = Math.max(2, Math.ceil((options.timeoutMs ?? 15_000) / 1000))
    const proxyArgs = options.proxyUrl ? ['--proxy', options.proxyUrl] : ['--noproxy', '*']
    const protoArgs = ['--proto', '=https', '--proto-redir', '=https']
    const headerArgs: string[] = []
    if (options.headers) {
      for (const [k, v] of Object.entries(options.headers)) {
        headerArgs.push('-H', `${k}: ${v}`)
      }
    }

    if (options.method === 'HEAD') {
      const args = [
        '--silent',
        '--show-error',
        '--location',
        '--head',
        '--output',
        nullDev,
        '--write-out',
        '%{http_code}',
        '--connect-timeout',
        '10',
        '--max-time',
        String(timeoutSec),
        ...protoArgs,
        ...proxyArgs,
        ...headerArgs,
        '--',
        safeUrl
      ]
      const res = await execFile(curlBin, args, {
        env: options.env,
        timeoutMs: (timeoutSec + 5) * 1000,
        signal: options.signal
      })
      const status = Number.parseInt(res.stdout.trim(), 10) || 0
      if (res.exitCode !== 0 && status === 0) {
        throw new Error(redactProxySecretsInText(res.stderr.trim() || `curl failed (${res.exitCode})`))
      }
      return {
        ok: status >= 200 && status < 400,
        status,
        async json() {
          return {}
        },
        async text() {
          return ''
        }
      }
    }

    const args = [
      '--silent',
      '--show-error',
      '--location',
      '--write-out',
      `${statusMarker}%{http_code}`,
      '--connect-timeout',
      '10',
      '--max-time',
      String(timeoutSec),
      ...protoArgs,
      ...proxyArgs,
      ...headerArgs,
      '--',
      safeUrl
    ]
    const res = await execFile(curlBin, args, {
      env: options.env,
      timeoutMs: (timeoutSec + 5) * 1000,
      signal: options.signal
    })
    const markerIdx = res.stdout.lastIndexOf(statusMarker)
    const body = markerIdx >= 0 ? res.stdout.slice(0, markerIdx) : res.stdout
    const statusStr = markerIdx >= 0 ? res.stdout.slice(markerIdx + statusMarker.length).trim() : '0'
    const status = Number.parseInt(statusStr, 10) || 0
    if (res.exitCode !== 0 && status === 0) {
      throw new Error(redactProxySecretsInText(res.stderr.trim() || `curl failed (${res.exitCode})`))
    }

    return {
      ok: status >= 200 && status < 300,
      status,
      async json() {
        return JSON.parse(body) as unknown
      },
      async text() {
        return body
      }
    }
  }
}

export function createDefaultLaunchDetached(): (
  file: string,
  args: readonly string[]
) => Promise<void> {
  return async (file, args) => {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(file, [...args], {
        detached: true,
        stdio: 'ignore',
        shell: false
      })
      let settled = false
      child.once('error', (err) => {
        if (!settled) {
          settled = true
          reject(err)
        }
      })
      child.once('spawn', () => {
        if (!settled) {
          settled = true
          child.unref()
          resolve()
        }
      })
    })
  }
}

export function createDefaultAdapterDeps(
  downloader: ResumableDownloader,
  overrides: Partial<AdapterDeps> = {}
): AdapterDeps {
  const platform = overrides.platform ?? process.platform
  const execFile = overrides.execFile ?? createDefaultExecFile()
  return {
    platform,
    arch: overrides.arch ?? process.arch,
    homeDir: overrides.homeDir ?? os.homedir(),
    env: overrides.env ?? process.env,
    downloader,
    execFile,
    fetch: overrides.fetch ?? createCurlFetch(execFile, platform),
    launchDetached: overrides.launchDetached ?? createDefaultLaunchDetached()
  }
}

export function encodeNpmPackage(pkg: string): string {
  if (pkg.startsWith('@')) {
    const slash = pkg.indexOf('/')
    if (slash > 0) {
      return `${pkg.slice(0, slash)}%2F${encodeURIComponent(pkg.slice(slash + 1))}`
    }
  }
  return encodeURIComponent(pkg)
}

export interface ParsedNpmDependency {
  depName: string
  actualPkg: string
  versionSpec: string
  isAlias: boolean
}

/** Parses npm dependency specs including `npm:<pkg>@<ver>` aliases such as `@openai/codex@0.177.4-win32-x64`. */
export function parseNpmDependencySpec(depName: string, rawSpec: string): ParsedNpmDependency {
  const trimmed = rawSpec.trim()
  if (trimmed.startsWith('npm:')) {
    const body = trimmed.slice(4)
    const atIdx = body.lastIndexOf('@')
    if (atIdx > 0) {
      return {
        depName,
        actualPkg: body.slice(0, atIdx),
        versionSpec: body.slice(atIdx + 1),
        isAlias: true
      }
    }
    return {
      depName,
      actualPkg: body,
      versionSpec: 'latest',
      isAlias: true
    }
  }
  return {
    depName,
    actualPkg: depName,
    versionSpec: trimmed,
    isAlias: false
  }
}

const OS_TOKEN_GROUPS: Record<NodeJS.Platform, string[]> = {
  win32: ['win32', 'windows', 'win'],
  darwin: ['darwin', 'macos', 'osx'],
  linux: ['linux'],
  aix: ['aix'],
  android: ['android'],
  freebsd: ['freebsd'],
  haiku: ['haiku'],
  openbsd: ['openbsd'],
  sunos: ['sunos'],
  cygwin: ['cygwin'],
  netbsd: ['netbsd']
}

const ARCH_TOKEN_GROUPS: Record<string, string[]> = {
  x64: ['x64', 'amd64', 'x86_64'],
  arm64: ['arm64', 'aarch64'],
  ia32: ['ia32', 'x86', 'x32'],
  arm: ['arm', 'armv7'],
  ppc64: ['ppc64'],
  s390x: ['s390x'],
  loong64: ['loong64'],
  riscv64: ['riscv64']
}

const ALL_OS_TOKENS = Object.values(OS_TOKEN_GROUPS).flat()
const ALL_ARCH_TOKENS = Object.values(ARCH_TOKEN_GROUPS).flat()

export function matchesPlatformTokens(
  text: string,
  platform: NodeJS.Platform,
  arch: string
): boolean {
  const lower = text.toLowerCase()
  const tokens = lower.split(/[^a-z0-9_]+/).filter(Boolean)

  const foundOs = tokens.filter((t) => ALL_OS_TOKENS.includes(t))
  if (foundOs.length > 0) {
    const allowedOs = OS_TOKEN_GROUPS[platform] ?? [platform]
    if (!foundOs.some((t) => allowedOs.includes(t))) {
      return false
    }
  }

  const foundArch = tokens.filter((t) => ALL_ARCH_TOKENS.includes(t))
  if (foundArch.length > 0) {
    const allowedArch = ARCH_TOKEN_GROUPS[arch] ?? [arch]
    if (!foundArch.some((t) => allowedArch.includes(t))) {
      return false
    }
  }

  if (tokens.includes('musl')) {
    return false
  }

  return true
}

function rankWindowsBinaryCandidate(candidatePath: string): number {
  const lower = candidatePath.toLowerCase()
  const shimPenalty = lower.includes('copilot-shim') ? 100 : 0
  if (lower.endsWith('.exe')) return shimPenalty + 0
  if (lower.endsWith('.cmd')) return shimPenalty + 1
  if (lower.endsWith('.bat')) return shimPenalty + 2
  if (lower.endsWith('.com')) return shimPenalty + 3
  return shimPenalty + 10
}

export async function findBinaryOnPath(
  binaryNames: readonly string[],
  deps: AdapterDeps
): Promise<string | null> {
  const locator = deps.platform === 'win32' ? 'where.exe' : 'which'
  for (const bin of binaryNames) {
    try {
      const res = await deps.execFile(locator, [bin], { env: deps.env, timeoutMs: 4000 })
      if (res.exitCode === 0 && res.stdout.trim()) {
        const lines = res.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.length > 0)
        if (lines.length > 0) {
          if (deps.platform === 'win32') {
            lines.sort((a, b) => rankWindowsBinaryCandidate(a) - rankWindowsBinaryCandidate(b))
          }
          return lines[0]
        }
      }
    } catch {
      // Ignore missing locator or binary.
    }

    if (deps.platform === 'win32') {
      const knownCandidates: string[] = []
      if (deps.env.APPDATA) {
        knownCandidates.push(path.join(deps.env.APPDATA, 'npm', `${bin}.cmd`))
      }
      knownCandidates.push(
        path.join(deps.homeDir, '.local', 'bin', `${bin}.exe`),
        path.join(deps.homeDir, '.grok', 'bin', `${bin}.exe`)
      )
      for (const candidate of knownCandidates) {
        if (await fileExists(candidate)) {
          return candidate
        }
      }
    }
  }
  return null
}

async function readBinaryVersion(
  binPath: string,
  deps: AdapterDeps
): Promise<{ version: string | null; output: string }> {
  try {
    const res = await deps.execFile(binPath, ['--version'], { env: deps.env, timeoutMs: 5000 })
    const combined = `${res.stdout}\n${res.stderr}`.trim()
    if (res.exitCode !== 0 && !combined) {
      return { version: null, output: '' }
    }
    return { version: normalizeVersionString(combined), output: combined }
  } catch {
    return { version: null, output: '' }
  }
}

export async function cleanupGrokZeroByteTemps(deps: AdapterDeps): Promise<number> {
  const downloadsDir = path.join(deps.homeDir, '.grok', 'downloads')
  let removed = 0
  try {
    const entries = await fs.readdir(downloadsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.tmp')) continue
      const fullPath = path.join(downloadsDir, entry.name)
      try {
        const st = await fs.stat(fullPath)
        if (st.size === 0) {
          await fs.rm(fullPath, { force: true })
          removed += 1
        }
      } catch {
        // Ignore transient file errors.
      }
    }
  } catch {
    // ~/.grok/downloads may not exist yet.
  }
  return removed
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}

function getGrokBinPath(deps: AdapterDeps): string {
  const exe = deps.platform === 'win32' ? 'grok.exe' : 'grok'
  return path.join(deps.homeDir, '.grok', 'bin', exe)
}

function getLocalBinPath(deps: AdapterDeps, binName: string): string {
  const exe = deps.platform === 'win32' ? `${binName}.exe` : binName
  return path.join(deps.homeDir, '.local', 'bin', exe)
}

async function atomicSwapBinary(
  sourcePath: string,
  targetPath: string,
  platform: NodeJS.Platform
): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true })
  const backupPath = `${targetPath}.old`

  if (await fileExists(targetPath)) {
    try {
      await fs.rm(backupPath, { force: true })
    } catch {
      // Ignore if old backup cannot be deleted yet.
    }
    try {
      await fs.rename(targetPath, backupPath)
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
        throw new PluginActionError(
          'conflict',
          `Cannot replace ${path.basename(targetPath)} because it is locked by a running process. Close running instances and retry.`
        )
      }
      throw err
    }
  }

  const stagePath = `${targetPath}.new`
  try {
    await fs.copyFile(sourcePath, stagePath)
    if (platform !== 'win32') {
      await fs.chmod(stagePath, 0o755)
    }
    await fs.rename(stagePath, targetPath)
  } catch (err) {
    await fs.rm(stagePath, { force: true }).catch(() => {})
    // Restore backup if swap failed
    if (!(await fileExists(targetPath)) && (await fileExists(backupPath))) {
      await fs.rename(backupPath, targetPath).catch(() => {})
    }
    throw err
  }
}

async function scanGrok(deps: AdapterDeps): Promise<ScanOutcome> {
  const grokDir = path.join(deps.homeDir, '.grok')
  const versionFile = path.join(grokDir, 'version.json')
  const preferredBin = getGrokBinPath(deps)

  let fileVersion: string | null = null
  try {
    const raw = await fs.readFile(versionFile, 'utf8')
    const parsed = JSON.parse(raw) as { version?: string } | string
    fileVersion = normalizeVersionString(
      typeof parsed === 'string' ? parsed : parsed?.version ?? null
    )
  } catch {
    // version.json optional.
  }

  let binPath: string | null = (await fileExists(preferredBin)) ? preferredBin : null
  if (!binPath) {
    binPath = await findBinaryOnPath(['grok'], deps)
  }

  if (!binPath && !fileVersion) {
    return { installed: false, installedVersion: null, installedPath: null }
  }

  let cliVersion: string | null = null
  if (binPath) {
    const vRes = await readBinaryVersion(binPath, deps)
    cliVersion = vRes.version
  }

  return {
    installed: Boolean(binPath || fileVersion),
    installedVersion: cliVersion ?? fileVersion,
    installedPath: binPath
  }
}

async function scanGenericNative(entry: CliCatalogEntry, deps: AdapterDeps): Promise<ScanOutcome> {
  const binName = entry.binaryNames[0] ?? entry.id
  const preferredBin = getLocalBinPath(deps, binName)
  let binPath: string | null = (await fileExists(preferredBin)) ? preferredBin : null
  if (!binPath) {
    binPath = await findBinaryOnPath(entry.binaryNames, deps)
  }
  if (!binPath) {
    return { installed: false, installedVersion: null, installedPath: null }
  }
  const vRes = await readBinaryVersion(binPath, deps)
  return {
    installed: true,
    installedVersion: vRes.version,
    installedPath: binPath
  }
}

export async function scanNpmBatch(deps: AdapterDeps): Promise<Map<string, string>> {
  const installed = new Map<string, string>()
  const npmCmd = deps.platform === 'win32' ? 'npm.cmd' : 'npm'
  try {
    const res = await deps.execFile(npmCmd, ['list', '-g', '--depth=0', '--json'], {
      env: deps.env,
      timeoutMs: 15_000
    })
    if (res.stdout.trim()) {
      const parsed = JSON.parse(res.stdout) as {
        dependencies?: Record<string, { version?: string }>
      }
      if (parsed.dependencies) {
        for (const [pkg, info] of Object.entries(parsed.dependencies)) {
          if (info && typeof info.version === 'string') {
            installed.set(pkg, info.version)
          }
        }
      }
    }
  } catch {
    // npm unavailable or failed.
  }
  return installed
}

export async function scanNpmEntry(
  entry: CliCatalogEntry,
  npmGlobals: Map<string, string>,
  deps: AdapterDeps
): Promise<ScanOutcome> {
  const pkgVersion = npmGlobals.get(entry.packageOrRepo) ?? null
  const rawBinPath = await findBinaryOnPath(entry.binaryNames, deps)
  const isCopilotShim = Boolean(rawBinPath && /copilot-shim/i.test(rawBinPath))

  if (!pkgVersion && !rawBinPath) {
    return { installed: false, installedVersion: null, installedPath: null }
  }

  if (pkgVersion) {
    return {
      installed: true,
      installedVersion: pkgVersion,
      installedPath: isCopilotShim ? null : rawBinPath
    }
  }

  if (rawBinPath) {
    if (isCopilotShim) {
      return { installed: false, installedVersion: null, installedPath: null }
    }
    const { version: cliVer, output } = await readBinaryVersion(rawBinPath, deps)
    // Detect VS Code's fake copilot-shim or missing-CLI stubs printing "... was not found".
    if (/was not found/i.test(output)) {
      return { installed: false, installedVersion: null, installedPath: null }
    }
    return {
      installed: Boolean(cliVer),
      installedVersion: cliVer,
      installedPath: cliVer ? rawBinPath : null
    }
  }

  return { installed: false, installedVersion: null, installedPath: null }
}

export async function scanUvBatch(deps: AdapterDeps): Promise<Map<string, string>> {
  const installed = new Map<string, string>()
  const uvCmd = deps.platform === 'win32' ? 'uv.exe' : 'uv'
  try {
    const res = await deps.execFile(uvCmd, ['tool', 'list'], {
      env: deps.env,
      timeoutMs: 10_000
    })
    if (res.exitCode === 0 && res.stdout) {
      for (const line of res.stdout.split(/\r?\n/)) {
        const match = line.match(/^([A-Za-z0-9._-]+)\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)
        if (match) {
          installed.set(match[1].toLowerCase(), match[2])
        }
      }
    }
  } catch {
    // uv unavailable.
  }
  return installed
}

async function scanUvEntry(
  entry: CliCatalogEntry,
  uvTools: Map<string, string>,
  deps: AdapterDeps
): Promise<ScanOutcome> {
  const uvVersion = uvTools.get(entry.packageOrRepo.toLowerCase()) ?? null
  const binPath = await findBinaryOnPath(entry.binaryNames, deps)
  if (!uvVersion && !binPath) {
    return { installed: false, installedVersion: null, installedPath: null }
  }
  let cliVersion: string | null = null
  if (binPath) {
    const vRes = await readBinaryVersion(binPath, deps)
    cliVersion = vRes.version
  }
  return {
    installed: Boolean(uvVersion || cliVersion),
    installedVersion: uvVersion ?? cliVersion,
    installedPath: binPath
  }
}

const SAFE_CHANNEL_RE = /^[A-Za-z0-9._-]+$/
const BLOCK_SCALAR_HEADER_RE = /^[>|][+-]?\d*$/
const APPX_PFN_RE = /^OpenAI\.Codex_[a-z0-9]{13}$/i
const APPX_FOLDER_PFN_RE = /^(OpenAI\.Codex)_[0-9.]+_[A-Za-z0-9]+_[^_]*_([a-z0-9]{13})$/i
const APPX_APP_ID_RE = /^[A-Za-z0-9._-]+$/

export function validateHttpsWebUrl(rawUrl: string): string {
  const parsed = parseSafePublicHttpsUrl(rawUrl)
  if (!parsed) {
    throw new PluginActionError('action_failed', `Untrusted or non-HTTPS URL: ${String(rawUrl)}`)
  }
  return parsed.toString()
}

export function validateHttpsInstallerUrl(rawUrl: string): string {
  const validated = validateHttpsWebUrl(rawUrl)
  const parsed = new URL(validated)
  const lowerPath = parsed.pathname.toLowerCase()
  if (!lowerPath.endsWith('.exe') && !lowerPath.endsWith('.msi')) {
    throw new PluginActionError(
      'action_failed',
      `Installer URL must point to an .exe or .msi binary: ${validated}`
    )
  }
  return validated
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith("'") && trimmed.length >= 2) {
    // Parse single-quoted YAML scalar ('' escapes a literal ')
    let endIdx = -1
    for (let i = 1; i < trimmed.length; i += 1) {
      if (trimmed[i] === "'") {
        if (trimmed[i + 1] === "'") {
          i += 1
          continue
        }
        endIdx = i
        break
      }
    }
    if (endIdx > 0) {
      return trimmed.slice(1, endIdx).replace(/''/g, "'").trim()
    }
  }
  if (trimmed.startsWith('"') && trimmed.length >= 2) {
    let endIdx = -1
    for (let i = 1; i < trimmed.length; i += 1) {
      if (trimmed[i] === '\\') {
        i += 1
        continue
      }
      if (trimmed[i] === '"') {
        endIdx = i
        break
      }
    }
    if (endIdx > 0) {
      return trimmed
        .slice(1, endIdx)
        .replace(/\\(["\\])/g, '$1')
        .trim()
    }
  }
  // Strip inline YAML comment preceded by whitespace on unquoted scalar
  return trimmed.replace(/\s+#.*$/, '').trim()
}

function readYamlScalar(
  lines: readonly string[],
  startIndex: number,
  keyIndent: number,
  inlineRaw: string
): { value: string; nextIndex: number } {
  const inline = inlineRaw.trim()
  const blockHeader = inline.replace(/\s+#.*$/, '').trim()
  if (BLOCK_SCALAR_HEADER_RE.test(blockHeader)) {
    const parts: string[] = []
    let idx = startIndex + 1
    while (idx < lines.length) {
      const line = lines[idx]
      const trimmed = line.trim()
      if (!trimmed) {
        idx += 1
        continue
      }
      const indent = line.length - line.trimStart().length
      if (indent <= keyIndent) {
        break
      }
      parts.push(trimmed)
      idx += 1
    }
    return { value: parts.join(' ').trim(), nextIndex: idx }
  }
  return { value: unquoteYamlScalar(inline), nextIndex: startIndex + 1 }
}

export function parseAppUpdateYml(raw: string): { url: string | null; channel: string } {
  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/)
  let url: string | null = null
  let channel = 'latest'

  for (let i = 0; i < lines.length; ) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      i += 1
      continue
    }
    const indent = line.length - line.trimStart().length
    if (indent === 0) {
      const match = trimmed.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
      if (match) {
        const [, key, rest] = match
        const { value, nextIndex } = readYamlScalar(lines, i, indent, rest)
        if (key === 'url' && value) url = value.trim()
        if (key === 'channel' && value) channel = value.trim()
        i = nextIndex
        continue
      }
    }
    i += 1
  }

  return { url, channel }
}

export interface ParsedElectronUpdaterYml {
  version: string | null
  url: string | null
  sha512: string | null
  size: number | null
}

export function parseElectronUpdaterYml(raw: string): ParsedElectronUpdaterYml {
  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/)
  let version: string | null = null
  let topPath: string | null = null
  let topSha512: string | null = null
  let topSize: number | null = null
  const files: { url?: string; sha512?: string; size?: number }[] = []

  let inFiles = false
  let currentFile: { url?: string; sha512?: string; size?: number } | null = null

  for (let i = 0; i < lines.length; ) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      i += 1
      continue
    }
    const indent = line.length - line.trimStart().length

    if (indent === 0 && !trimmed.startsWith('-')) {
      inFiles = false
      currentFile = null
      const match = trimmed.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
      if (match) {
        const [, key, rest] = match
        if (key === 'files' && rest.replace(/\s+#.*$/, '').trim() === '') {
          inFiles = true
          i += 1
          continue
        }
        const { value, nextIndex } = readYamlScalar(lines, i, indent, rest)
        if (key === 'version') version = normalizeVersionString(value)
        else if (key === 'path' || key === 'url') topPath = value.trim()
        else if (key === 'sha512') topSha512 = value.replace(/\s+/g, '')
        else if (key === 'size') {
          const n = Number.parseInt(value, 10)
          if (Number.isFinite(n) && n >= 0) topSize = n
        }
        i = nextIndex
        continue
      }
      i += 1
      continue
    }

    if (inFiles) {
      if (trimmed === '-' || trimmed.startsWith('- ')) {
        currentFile = {}
        files.push(currentFile)
        const afterDash = trimmed === '-' ? '' : trimmed.slice(2).trim()
        const dashIndent = indent + 2
        const match = afterDash.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
        if (match) {
          const [, key, rest] = match
          const { value, nextIndex } = readYamlScalar(lines, i, dashIndent, rest)
          if (key === 'url' || key === 'path') currentFile.url = value.trim()
          else if (key === 'sha512') currentFile.sha512 = value.replace(/\s+/g, '')
          else if (key === 'size') {
            const n = Number.parseInt(value, 10)
            if (Number.isFinite(n) && n >= 0) currentFile.size = n
          }
          i = nextIndex
          continue
        }
      } else if (currentFile) {
        const match = trimmed.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
        if (match) {
          const [, key, rest] = match
          const { value, nextIndex } = readYamlScalar(lines, i, indent, rest)
          if (key === 'url' || key === 'path') currentFile.url = value.trim()
          else if (key === 'sha512') currentFile.sha512 = value.replace(/\s+/g, '')
          else if (key === 'size') {
            const n = Number.parseInt(value, 10)
            if (Number.isFinite(n) && n >= 0) currentFile.size = n
          }
          i = nextIndex
          continue
        }
      }
    }

    i += 1
  }

  const primary =
    files.find((f) => f.url && /\.(exe|msi)(?:[?#].*)?$/i.test(f.url)) ?? files[0]
  return {
    version,
    url: primary?.url ?? topPath,
    sha512: primary?.sha512 ?? topSha512,
    size: primary?.size ?? topSize
  }
}

async function readWindowsExeVersion(exePath: string, deps: AdapterDeps): Promise<string | null> {
  if (deps.platform !== 'win32') return null
  if (!(await fileExists(exePath))) return null
  for (const field of ['FileVersion', 'ProductVersion'] as const) {
    try {
      const res = await deps.execFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-Item -LiteralPath $env:ORCA_VERSION_EXE).VersionInfo.${field}`
        ],
        {
          env: { ...deps.env, ORCA_VERSION_EXE: exePath },
          timeoutMs: 6000
        }
      )
      if (res.exitCode === 0 && res.stdout.trim()) {
        const ver = normalizeVersionString(res.stdout)
        if (ver) return ver
      }
    } catch {
      // Try next version property.
    }
  }
  return null
}

async function readJsonVersion(filePath: string): Promise<string | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as { version?: string }
    if (parsed?.version) {
      return normalizeVersionString(parsed.version)
    }
  } catch {
    // Metadata file optional.
  }
  return null
}

async function readAppxPrimaryAppId(installLocation: string): Promise<string> {
  try {
    const manifestRaw = await fs.readFile(path.join(installLocation, 'AppxManifest.xml'), 'utf8')
    const appTags = [...manifestRaw.matchAll(/<Application\b([^>]*)>/gi)]
    let fallbackId: string | null = null
    for (const match of appTags) {
      const attrs = match[1] ?? ''
      const idMatch = attrs.match(/\bId\s*=\s*"([^"]+)"/i)
      const exeMatch = attrs.match(/\bExecutable\s*=\s*"([^"]+)"/i)
      const id = idMatch?.[1]?.trim() ?? ''
      if (!id || !APPX_APP_ID_RE.test(id)) continue
      if (!fallbackId) fallbackId = id
      const exeLower = (exeMatch?.[1] ?? '').toLowerCase()
      if (id === 'App' || exeLower.endsWith('chatgpt.exe') || exeLower.endsWith('codex.exe')) {
        return id
      }
    }
    if (fallbackId) return fallbackId
  } catch {
    // AppxManifest.xml may be missing in mock or non-MSIX environments.
  }
  return 'App'
}

async function scanCodexDesktop(deps: AdapterDeps): Promise<ScanOutcome> {
  if (deps.platform === 'win32') {
    try {
      const res = await deps.execFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "$p = Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object -First 1; if ($p) { \"$($p.InstallLocation)`t$($p.PackageFamilyName)\" }"
        ],
        { env: deps.env, timeoutMs: 8000 }
      )
      const firstLine = res.exitCode === 0 ? res.stdout.trim().split(/\r?\n/)[0] ?? '' : ''
      const [rawLocation, rawPfnFromPs] = firstLine.split('\t')
      const installLocation = rawLocation?.trim() ?? ''
      if (installLocation) {
        let packageFamilyName = (rawPfnFromPs ?? '').trim()
        if (!packageFamilyName) {
          const folderMatch = path.basename(installLocation).match(APPX_FOLDER_PFN_RE)
          if (folderMatch) {
            packageFamilyName = `${folderMatch[1]}_${folderMatch[2]}`
          }
        }
        const validatedPfn = APPX_PFN_RE.test(packageFamilyName) ? packageFamilyName : null
        const launchAumid = validatedPfn
          ? `${validatedPfn}!${await readAppxPrimaryAppId(installLocation)}`
          : null

        const codexCliExe = path.join(installLocation, 'app', 'resources', 'codex.exe')
        const codexGuiExe = path.join(installLocation, 'app', 'Codex.exe')
        const chatGptGuiExe = path.join(installLocation, 'app', 'ChatGPT.exe')

        let version: string | null = null
        if (await fileExists(codexCliExe)) {
          const vRes = await readBinaryVersion(codexCliExe, deps)
          version = vRes.version
        }

        let appExePath: string | null = null
        for (const candidate of [codexGuiExe, chatGptGuiExe, codexCliExe]) {
          if (await fileExists(candidate)) {
            appExePath = candidate
            break
          }
        }
        if (!version && appExePath) {
          version = await readWindowsExeVersion(appExePath, deps)
        }

        return {
          installed: true,
          installedVersion: version,
          installedPath: appExePath ?? installLocation,
          launchAumid
        }
      }
    } catch {
      // Fall through to non-MSIX fallback locations.
    }

    const localAppData = deps.env.LOCALAPPDATA ?? path.join(deps.homeDir, 'AppData', 'Local')
    const codexPlusDir = path.join(localAppData, 'Programs', 'Codex++')
    if (await fileExists(codexPlusDir)) {
      const guiCandidate = path.join(codexPlusDir, 'Codex++.exe')
      const altGuiCandidate = path.join(codexPlusDir, 'Codex.exe')
      const cliCandidate = path.join(codexPlusDir, 'resources', 'codex.exe')
      const appPath = (await fileExists(guiCandidate))
        ? guiCandidate
        : (await fileExists(altGuiCandidate))
          ? altGuiCandidate
          : codexPlusDir

      let version = await readJsonVersion(path.join(codexPlusDir, 'resources', 'app', 'package.json'))
      if (!version && (await fileExists(cliCandidate))) {
        version = (await readBinaryVersion(cliCandidate, deps)).version
      }
      if (!version && appPath.toLowerCase().endsWith('.exe')) {
        version = await readWindowsExeVersion(appPath, deps)
      }
      return {
        installed: true,
        installedVersion: version,
        installedPath: appPath,
        launchAumid: null
      }
    }

    const appServerExe = path.join(deps.homeDir, '.codex', 'plugins', '.plugin-appserver', 'codex.exe')
    if (await fileExists(appServerExe)) {
      const vRes = await readBinaryVersion(appServerExe, deps)
      return {
        installed: true,
        installedVersion: vRes.version,
        installedPath: appServerExe,
        launchAumid: null
      }
    }
    return { installed: false, installedVersion: null, installedPath: null, launchAumid: null }
  }

  const unixAppServer = path.join(deps.homeDir, '.codex', 'plugins', '.plugin-appserver', 'codex')
  if (await fileExists(unixAppServer)) {
    const vRes = await readBinaryVersion(unixAppServer, deps)
    return {
      installed: true,
      installedVersion: vRes.version,
      installedPath: unixAppServer,
      launchAumid: null
    }
  }
  return { installed: false, installedVersion: null, installedPath: null, launchAumid: null }
}

async function scanDesktopEntry(entry: CliCatalogEntry, deps: AdapterDeps): Promise<ScanOutcome> {
  if (entry.id === 'codex-desktop') {
    return scanCodexDesktop(deps)
  }
  if (!entry.desktopLocation) {
    return { installed: false, installedVersion: null, installedPath: null }
  }
  const baseEnv = deps.env[entry.desktopLocation.envVar]
  if (!baseEnv) {
    return { installed: false, installedVersion: null, installedPath: null }
  }
  const dirPath = path.join(baseEnv, ...entry.desktopLocation.subPath)
  try {
    const st = await fs.stat(dirPath)
    if (!st.isDirectory()) {
      return { installed: false, installedVersion: null, installedPath: null }
    }
  } catch {
    return { installed: false, installedVersion: null, installedPath: null }
  }

  if (entry.id === 'cursor') {
    const exePath = path.join(dirPath, 'Cursor.exe')
    const hasExe = await fileExists(exePath)
    const version =
      (await readJsonVersion(path.join(dirPath, 'resources', 'app', 'product.json'))) ??
      (await readJsonVersion(path.join(dirPath, 'resources', 'app', 'package.json'))) ??
      (await readJsonVersion(path.join(dirPath, 'package.json'))) ??
      (hasExe ? await readWindowsExeVersion(exePath, deps) : null)

    return {
      installed: true,
      installedVersion: version,
      installedPath: hasExe ? exePath : dirPath
    }
  }

  if (entry.id === 'antigravity' || entry.id === 'dsh') {
    const candidateExes =
      entry.id === 'antigravity' ? ['Antigravity.exe'] : ['DeepSeek Harness.exe', 'dsh.exe']
    let exePath: string | null = null
    for (const exeName of candidateExes) {
      const candidate = path.join(dirPath, exeName)
      if (await fileExists(candidate)) {
        exePath = candidate
        break
      }
    }

    // Never read Electron's top-level `version` text file (contains Electron 44.x, not app version).
    const version =
      (await readJsonVersion(path.join(dirPath, 'resources', 'app', 'package.json'))) ??
      (await readJsonVersion(path.join(dirPath, 'package.json'))) ??
      (exePath ? await readWindowsExeVersion(exePath, deps) : null)

    return {
      installed: true,
      installedVersion: version,
      installedPath: exePath ?? dirPath
    }
  }

  // orca-opencode and any generic desktop runtime
  let version =
    (await readJsonVersion(path.join(dirPath, 'resources', 'app', 'package.json'))) ??
    (await readJsonVersion(path.join(dirPath, 'package.json')))

  let semverDirs: string[] = []
  try {
    const subEntries = await fs.readdir(dirPath, { withFileTypes: true })
    semverDirs = subEntries
      .filter((d) => d.isDirectory() && SEMVER_DIR_RE.test(d.name))
      .map((d) => d.name)
      .sort((a, b) => compareVersions(b, a))
    if (!version && semverDirs.length > 0) {
      version = normalizeVersionString(semverDirs[0])
    }
  } catch {
    // Ignore directory listing errors.
  }

  const exeName = deps.platform === 'win32' ? `${entry.binaryNames[0]}.exe` : entry.binaryNames[0]
  let installedBin: string | null = null
  if (semverDirs.length > 0) {
    const versionedBin = path.join(dirPath, semverDirs[0], exeName)
    if (await fileExists(versionedBin)) {
      installedBin = versionedBin
    }
  }
  if (!installedBin) {
    const directBin = path.join(dirPath, exeName)
    if (await fileExists(directBin)) {
      installedBin = directBin
    }
  }

  if (!version && installedBin) {
    const vRes = await readBinaryVersion(installedBin, deps)
    version = vRes.version
  }

  return {
    installed: true,
    installedVersion: version,
    installedPath: installedBin ?? dirPath
  }
}

export async function scanAllCatalog(
  entries: readonly CliCatalogEntry[],
  deps: AdapterDeps
): Promise<Map<string, ScanOutcome>> {
  const [npmGlobals, uvTools] = await Promise.all([scanNpmBatch(deps), scanUvBatch(deps)])
  const results = new Map<string, ScanOutcome>()

  await Promise.all(
    entries.map(async (entry) => {
      if (entry.category === 'desktop') {
        results.set(entry.id, await scanDesktopEntry(entry, deps))
      } else if (entry.category === 'npm') {
        results.set(entry.id, await scanNpmEntry(entry, npmGlobals, deps))
      } else if (entry.category === 'uv') {
        results.set(entry.id, await scanUvEntry(entry, uvTools, deps))
      } else if (entry.id === 'grok') {
        results.set(entry.id, await scanGrok(deps))
      } else {
        results.set(entry.id, await scanGenericNative(entry, deps))
      }
    })
  )

  return results
}

function selectGrokPlatformToken(platform: NodeJS.Platform, arch: string): {
  osToken: string
  archToken: string
  legacyArchToken: string
  ext: string
} {
  const osToken =
    platform === 'win32' ? 'windows' : platform === 'darwin' ? 'darwin' : 'linux'
  const archToken = arch === 'arm64' ? 'aarch64' : 'x86_64'
  const legacyArchToken = arch === 'arm64' ? 'arm64' : 'x64'
  const ext = platform === 'win32' ? '.exe' : ''
  return { osToken, archToken, legacyArchToken, ext }
}

async function resolveGrokManifest(
  channel: string,
  proxy: EffectiveProxyResolution,
  deps: AdapterDeps,
  signal?: AbortSignal,
  pinnedVersion?: string
): Promise<{ version: string | null; url: string | null; sha256: string | null }> {
  const childEnv = buildChildEnv(deps.env, proxy)
  const { osToken, archToken, legacyArchToken, ext } = selectGrokPlatformToken(
    deps.platform,
    deps.arch
  )
  const platformKey = `${osToken}-${archToken}`
  const legacyPlatformKey = `${osToken}-${legacyArchToken}`
  const gcsBase = 'https://storage.googleapis.com/grok-build-public-artifacts/cli'
  const primaryBase = 'https://x.ai/cli'
  const encodedChannel = encodeURIComponent(channel)
  const candidates: readonly { url: string; baseUrl: string }[] = [
    { url: `${primaryBase}/${encodedChannel}`, baseUrl: primaryBase },
    { url: `${gcsBase}/${encodedChannel}`, baseUrl: gcsBase },
    { url: `${gcsBase}/${encodedChannel}/manifest.json`, baseUrl: gcsBase }
  ]

  for (const candidate of candidates) {
    try {
      const res = await deps.fetch(candidate.url, {
        proxyUrl: proxy.proxyUrl,
        env: childEnv,
        signal,
        timeoutMs: 12_000
      })
      if (!res.ok) continue
      const text = (await res.text()).trim()
      if (!text) continue
      if (text.startsWith('{')) {
        const data = JSON.parse(text) as {
          version?: string
          url?: string
          sha256?: string
          platforms?: Record<string, { url?: string; sha256?: string }>
          channels?: Record<
            string,
            {
              version?: string
              url?: string
              sha256?: string
              platforms?: Record<string, { url?: string; sha256?: string }>
            }
          >
        }
        const ch = data.channels?.[channel] ?? data
        const version = pinnedVersion ?? normalizeVersionString(ch.version ?? data.version ?? null)
        const platObj =
          ch.platforms?.[platformKey] ??
          ch.platforms?.[legacyPlatformKey] ??
          data.platforms?.[platformKey] ??
          data.platforms?.[legacyPlatformKey]
        const dlUrl =
          (!pinnedVersion ? platObj?.url ?? ch.url ?? data.url : undefined) ??
          (version ? `${candidate.baseUrl}/grok-${version}-${platformKey}${ext}` : null)
        const sha256 = !pinnedVersion
          ? platObj?.sha256 ?? ch.sha256 ?? data.sha256 ?? null
          : null
        if (version || dlUrl) {
          return { version, url: dlUrl, sha256 }
        }
      } else {
        const pointerVersion = normalizeVersionString(text)
        const targetVer = pinnedVersion ?? pointerVersion
        if (targetVer) {
          return {
            version: targetVer,
            url: `${candidate.baseUrl}/grok-${targetVer}-${platformKey}${ext}`,
            sha256: null
          }
        }
      }
    } catch {
      // Try next fallback URL.
    }
  }

  return { version: null, url: null, sha256: null }
}

interface GithubReleaseAsset {
  name?: string
  browser_download_url?: string
  digest?: string
}

interface GithubReleasePayload {
  tag_name?: string
  html_url?: string
  assets?: GithubReleaseAsset[]
}

export function selectGithubReleaseAsset(
  assets: readonly GithubReleaseAsset[],
  platform: NodeJS.Platform,
  arch: string
): GithubReleaseAsset | null {
  const scored: { asset: GithubReleaseAsset; score: number }[] = []
  for (const asset of assets) {
    const name = (asset.name ?? '').toLowerCase()
    if (!name || !asset.browser_download_url) continue
    if (
      name.endsWith('.sha256') ||
      name.endsWith('.sig') ||
      name.endsWith('.asc') ||
      name.endsWith('.txt') ||
      name.endsWith('.json')
    ) {
      continue
    }
    if (!matchesPlatformTokens(name, platform, arch)) continue

    let score = 0
    if (platform === 'win32' && (name.includes('win') || name.endsWith('.exe') || name.endsWith('.zip'))) {
      score += 10
    } else if (platform === 'darwin' && (name.includes('darwin') || name.includes('macos'))) {
      score += 10
    } else if (platform === 'linux' && name.includes('linux')) {
      score += 10
    }

    const archTokens = ARCH_TOKEN_GROUPS[arch] ?? [arch]
    if (archTokens.some((t) => name.includes(t))) score += 5
    if (name.endsWith('.zip') || name.endsWith('.tar.gz') || name.endsWith('.tgz')) score += 2
    if (platform === 'win32' && name.endsWith('.exe')) score += 3

    if (score > 0) scored.push({ asset, score })
  }

  scored.sort((a, b) => b.score - a.score)
  return scored[0]?.asset ?? null
}

async function fetchGithubRelease(
  repo: string,
  version: string | undefined,
  proxy: EffectiveProxyResolution,
  deps: AdapterDeps,
  signal?: AbortSignal
): Promise<GithubReleasePayload> {
  const childEnv = buildChildEnv(deps.env, proxy)
  const urls = version
    ? [
        `https://api.github.com/repos/${repo}/releases/tags/v${version}`,
        `https://api.github.com/repos/${repo}/releases/tags/${version}`
      ]
    : [`https://api.github.com/repos/${repo}/releases/latest`]

  let lastStatus = 0
  for (const url of urls) {
    const res = await deps.fetch(url, {
      proxyUrl: proxy.proxyUrl,
      env: childEnv,
      signal,
      timeoutMs: 15_000,
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'orca-plugin-cli-manager'
      }
    })
    lastStatus = res.status
    if (res.ok) {
      return (await res.json()) as GithubReleasePayload
    }
  }
  throw new PluginActionError(
    'action_failed',
    `GitHub release lookup failed for ${repo} (HTTP ${lastStatus})`
  )
}

function getCursorPlatformToken(platform: NodeJS.Platform, arch: string): string {
  if (platform === 'win32') {
    return arch === 'arm64' ? 'win32-arm64-user' : 'win32-x64-user'
  }
  if (platform === 'darwin') {
    return arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64'
  }
  return arch === 'arm64' ? 'linux-arm64' : 'linux-x64'
}

function resolveDesktopAppDir(
  entry: CliCatalogEntry,
  deps: AdapterDeps,
  installedPath?: string | null
): string | null {
  if (installedPath) {
    return installedPath.toLowerCase().endsWith('.exe')
      ? path.dirname(installedPath)
      : installedPath
  }
  if (!entry.desktopLocation) return null
  const baseEnv = deps.env[entry.desktopLocation.envVar]
  if (!baseEnv) return null
  return path.join(baseEnv, ...entry.desktopLocation.subPath)
}

export async function checkDesktopUpdate(
  entry: CliCatalogEntry,
  proxy: EffectiveProxyResolution,
  deps: AdapterDeps,
  options: { installedVersion?: string | null; installedPath?: string | null } = {}
): Promise<CheckUpdateOutcome> {
  const childEnv = buildChildEnv(deps.env, proxy)
  const feedKind = entry.supportsDesktopFeed

  if (feedKind === 'in-app-only') {
    return {
      latestVersion: null,
      downloadUrl: null,
      releasePageUrl: entry.releasePageUrl ?? null,
      updateCheckNote: 'Managed by in-app updater (no public unauthenticated feed).'
    }
  }

  if (feedKind === 'cursor-api') {
    const installedVer = options.installedVersion || '0.0.0'
    const platformToken = getCursorPlatformToken(deps.platform, deps.arch)
    const apiUrl = `https://api2.cursor.sh/updates/api/update/${platformToken}/cursor/${encodeURIComponent(installedVer)}/stable`
    const res = await deps.fetch(apiUrl, {
      proxyUrl: proxy.proxyUrl,
      env: childEnv,
      timeoutMs: 12_000
    })
    const releasePageUrl = entry.releasePageUrl ?? 'https://cursor.com/downloads'
    if (res.status === 204) {
      return {
        latestVersion: options.installedVersion ?? null,
        downloadUrl: null,
        releasePageUrl,
        updateCheckNote: null
      }
    }
    if (!res.ok) {
      throw new PluginActionError(
        'action_failed',
        `Cursor update check failed (HTTP ${res.status})`
      )
    }
    const payload = (await res.json()) as {
      version?: string
      url?: string
      productVersion?: string
    }
    const latestVersion =
      normalizeVersionString(payload.productVersion ?? payload.version ?? null) ??
      options.installedVersion ??
      null
    const downloadUrl = payload.url ? validateHttpsInstallerUrl(payload.url) : null
    return {
      latestVersion,
      downloadUrl,
      releasePageUrl,
      updateCheckNote: null
    }
  }

  if (feedKind === 'electron-yml') {
    const appDir = resolveDesktopAppDir(entry, deps, options.installedPath)
    const appUpdatePath = appDir ? path.join(appDir, 'resources', 'app-update.yml') : null
    if (!appUpdatePath || !(await fileExists(appUpdatePath))) {
      return {
        latestVersion: null,
        downloadUrl: null,
        releasePageUrl: entry.releasePageUrl ?? null,
        updateCheckNote: 'Local app-update.yml not found (app not installed locally).'
      }
    }

    const appUpdateRaw = await fs.readFile(appUpdatePath, 'utf8')
    const appUpdate = parseAppUpdateYml(appUpdateRaw)
    if (!appUpdate.url) {
      throw new PluginActionError(
        'action_failed',
        'Local resources/app-update.yml is missing update feed url'
      )
    }
    const baseFeedUrl = validateHttpsWebUrl(appUpdate.url).replace(/\/+$/, '')
    const channel = appUpdate.channel.trim() || 'latest'
    if (!SAFE_CHANNEL_RE.test(channel)) {
      throw new PluginActionError('action_failed', `Invalid update channel in app-update.yml: ${channel}`)
    }
    const feedUrl = `${baseFeedUrl}/${encodeURIComponent(channel)}.yml`
    const res = await deps.fetch(feedUrl, {
      proxyUrl: proxy.proxyUrl,
      env: childEnv,
      timeoutMs: 12_000
    })
    if (!res.ok) {
      throw new PluginActionError(
        'action_failed',
        `${entry.name} update feed failed (HTTP ${res.status})`
      )
    }

    const feedText = await res.text()
    const parsed = parseElectronUpdaterYml(feedText)
    let downloadUrl: string | null = null
    if (parsed.url) {
      const resolvedUrl = new URL(parsed.url, `${baseFeedUrl}/`).toString()
      downloadUrl = validateHttpsInstallerUrl(resolvedUrl)
    }
    return {
      latestVersion: parsed.version,
      downloadUrl,
      releasePageUrl: entry.releasePageUrl ?? null,
      expectedIntegrity: parsed.sha512 ? `sha512-${parsed.sha512}` : null,
      totalBytes: parsed.size,
      updateCheckNote: null
    }
  }

  if (feedKind === 'github-release') {
    const repo = entry.githubRepo ?? entry.packageOrRepo
    const release = await fetchGithubRelease(repo, undefined, proxy, deps)
    const latestVersion = normalizeVersionString(release.tag_name ?? null)
    let releasePageUrl = entry.releasePageUrl ?? entry.homepage
    if (release.html_url) {
      try {
        releasePageUrl = validateHttpsWebUrl(release.html_url)
      } catch {
        // Keep catalog releasePageUrl fallback.
      }
    }
    return {
      latestVersion,
      downloadUrl: null,
      releasePageUrl,
      updateCheckNote: null
    }
  }

  return { latestVersion: null }
}

export async function checkCliUpdate(
  entry: CliCatalogEntry,
  settings: ProxySettings,
  proxy: EffectiveProxyResolution,
  deps: AdapterDeps,
  options: { installedVersion?: string | null; installedPath?: string | null } = {}
): Promise<CheckUpdateOutcome> {
  if (entry.category === 'desktop') {
    return checkDesktopUpdate(entry, proxy, deps, options)
  }
  if (entry.readOnly) {
    return { latestVersion: null }
  }

  const childEnv = buildChildEnv(deps.env, proxy)

  if (entry.category === 'npm') {
    const registry = resolveNpmRegistry(settings)
    const url = `${registry}/${encodeNpmPackage(entry.packageOrRepo)}/latest`
    const res = await deps.fetch(url, {
      proxyUrl: proxy.proxyUrl,
      env: childEnv,
      timeoutMs: 12_000
    })
    if (!res.ok) {
      throw new PluginActionError(
        'action_failed',
        `npm registry check failed for ${entry.packageOrRepo} (HTTP ${res.status})`
      )
    }
    const payload = (await res.json()) as { version?: string }
    return {
      latestVersion: normalizeVersionString(payload.version ?? null)
    }
  }

  if (entry.category === 'uv') {
    const pypiIndex = resolvePypiIndex(settings)
    const origin = new URL(pypiIndex).origin
    const jsonCandidates =
      origin === 'https://pypi.org'
        ? [`https://pypi.org/pypi/${encodeURIComponent(entry.packageOrRepo)}/json`]
        : [
            `${origin}/pypi/${encodeURIComponent(entry.packageOrRepo)}/json`,
            `https://pypi.org/pypi/${encodeURIComponent(entry.packageOrRepo)}/json`
          ]

    let lastStatus = 0
    for (const url of jsonCandidates) {
      try {
        const res = await deps.fetch(url, {
          proxyUrl: proxy.proxyUrl,
          env: childEnv,
          timeoutMs: 12_000
        })
        lastStatus = res.status
        if (res.ok) {
          const payload = (await res.json()) as { info?: { version?: string } }
          return {
            latestVersion: normalizeVersionString(payload.info?.version ?? null)
          }
        }
      } catch {
        // Try fallback PyPI endpoint.
      }
    }
    throw new PluginActionError(
      'action_failed',
      `PyPI check failed for ${entry.packageOrRepo} (HTTP ${lastStatus})`
    )
  }

  if (entry.id === 'grok') {
    const manifest = await resolveGrokManifest('stable', proxy, deps)
    if (!manifest.version) {
      throw new PluginActionError('action_failed', 'Unable to fetch Grok CLI manifest from x.ai/cli or GCS')
    }
    return {
      latestVersion: manifest.version,
      downloadUrl: manifest.url,
      expectedSha256: manifest.sha256
    }
  }

  // GitHub release-based native CLIs (opencode, goose)
  const release = await fetchGithubRelease(entry.packageOrRepo, undefined, proxy, deps)
  const latestVersion = normalizeVersionString(release.tag_name ?? null)
  const asset = release.assets
    ? selectGithubReleaseAsset(release.assets, deps.platform, deps.arch)
    : null
  const expectedSha256 = asset?.digest?.startsWith('sha256:')
    ? asset.digest.slice('sha256:'.length)
    : null
  return {
    latestVersion,
    downloadUrl: asset?.browser_download_url ?? null,
    expectedSha256
  }
}

export interface NpmPackageArtifact {
  packageName: string
  depName: string
  version: string
  tarballUrl: string
  integrity: string | null
}

export interface NpmInstallPlan {
  main: NpmPackageArtifact
  optionalArtifacts: NpmPackageArtifact[]
}

interface NpmRegistryVersionMeta {
  name?: string
  version?: string
  os?: string[]
  cpu?: string[]
  dist?: {
    tarball?: string
    integrity?: string
  }
  optionalDependencies?: Record<string, string>
}

function matchesNpmOsCpu(
  meta: NpmRegistryVersionMeta,
  platform: NodeJS.Platform,
  arch: string
): boolean {
  if (Array.isArray(meta.os) && meta.os.length > 0) {
    const positive = meta.os.filter((o) => !o.startsWith('!'))
    const negated = meta.os.filter((o) => o.startsWith('!')).map((o) => o.slice(1))
    if (negated.includes(platform)) return false
    if (positive.length > 0 && !positive.includes(platform)) return false
  }
  if (Array.isArray(meta.cpu) && meta.cpu.length > 0) {
    const positive = meta.cpu.filter((c) => !c.startsWith('!'))
    const negated = meta.cpu.filter((c) => c.startsWith('!')).map((c) => c.slice(1))
    if (negated.includes(arch)) return false
    if (positive.length > 0 && !positive.includes(arch)) return false
  }
  return true
}

function cleanSemverRangeToVersion(spec: string): string {
  const trimmed = spec.trim()
  if (!trimmed || trimmed === '*' || trimmed === 'latest') return 'latest'
  const stripped = trimmed.replace(/^[~^>=<\s]+/, '')
  return /^\d+\.\d+\.\d+/.test(stripped) ? stripped : 'latest'
}

export async function resolveNpmInstallPlan(
  pkgName: string,
  versionOrLatest: string,
  registryUrl: string,
  proxy: EffectiveProxyResolution,
  deps: AdapterDeps,
  signal?: AbortSignal
): Promise<NpmInstallPlan> {
  const childEnv = buildChildEnv(deps.env, proxy)
  const mainUrl = `${registryUrl}/${encodeNpmPackage(pkgName)}/${encodeURIComponent(versionOrLatest)}`
  const mainRes = await deps.fetch(mainUrl, {
    proxyUrl: proxy.proxyUrl,
    env: childEnv,
    signal,
    timeoutMs: 15_000
  })
  if (!mainRes.ok) {
    throw new PluginActionError(
      'action_failed',
      `Failed to fetch npm metadata for ${pkgName}@${versionOrLatest} (HTTP ${mainRes.status})`
    )
  }
  const mainMeta = (await mainRes.json()) as NpmRegistryVersionMeta
  const mainVersion = mainMeta.version ?? versionOrLatest
  const mainTarball = mainMeta.dist?.tarball
  if (!mainTarball) {
    throw new PluginActionError(
      'action_failed',
      `npm metadata for ${pkgName}@${mainVersion} is missing dist.tarball`
    )
  }

  const optionalArtifacts: NpmPackageArtifact[] = []
  const optDeps = mainMeta.optionalDependencies ?? {}
  for (const [depName, rawSpec] of Object.entries(optDeps)) {
    const parsed = parseNpmDependencySpec(depName, rawSpec)
    if (!matchesPlatformTokens(`${depName} ${parsed.versionSpec}`, deps.platform, deps.arch)) {
      continue
    }
    const targetVer = cleanSemverRangeToVersion(parsed.versionSpec)
    const depUrl = `${registryUrl}/${encodeNpmPackage(parsed.actualPkg)}/${encodeURIComponent(targetVer)}`
    try {
      const depRes = await deps.fetch(depUrl, {
        proxyUrl: proxy.proxyUrl,
        env: childEnv,
        signal,
        timeoutMs: 15_000
      })
      if (!depRes.ok) continue
      const depMeta = (await depRes.json()) as NpmRegistryVersionMeta
      if (!matchesNpmOsCpu(depMeta, deps.platform, deps.arch)) continue
      if (!depMeta.dist?.tarball) continue
      optionalArtifacts.push({
        packageName: parsed.actualPkg,
        depName,
        version: depMeta.version ?? targetVer,
        tarballUrl: depMeta.dist.tarball,
        integrity: depMeta.dist.integrity ?? null
      })
    } catch {
      // Optional dependency metadata lookup failure shouldn't block if unavailable.
    }
  }

  return {
    main: {
      packageName: pkgName,
      depName: pkgName,
      version: mainVersion,
      tarballUrl: mainTarball,
      integrity: mainMeta.dist?.integrity ?? null
    },
    optionalArtifacts
  }
}

async function extractTarballToDir(
  tarballPath: string,
  destDir: string,
  deps: AdapterDeps,
  stripComponents = 1
): Promise<void> {
  await fs.mkdir(destDir, { recursive: true })
  const tarCmd = deps.platform === 'win32' ? 'tar.exe' : 'tar'
  const args = ['-xf', tarballPath, '-C', destDir]
  if (stripComponents > 0) {
    args.push(`--strip-components=${stripComponents}`)
  }
  const res = await deps.execFile(tarCmd, args, { env: deps.env, timeoutMs: 60_000 })
  if (res.exitCode !== 0) {
    if (deps.platform === 'win32' && tarballPath.toLowerCase().endsWith('.zip') && stripComponents === 0) {
      // Safe Expand-Archive fallback: paths are passed strictly via env vars (zero shell interpolation).
      const psRes = await deps.execFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Expand-Archive -LiteralPath $env:ORCA_ARCHIVE_SRC -DestinationPath $env:ORCA_ARCHIVE_DEST -Force'
        ],
        {
          env: {
            ...deps.env,
            ORCA_ARCHIVE_SRC: tarballPath,
            ORCA_ARCHIVE_DEST: destDir
          },
          timeoutMs: 60_000
        }
      )
      if (psRes.exitCode === 0) {
        return
      }
    }
    throw new PluginActionError(
      'action_failed',
      redactProxySecretsInText(
        `Failed to extract archive ${path.basename(tarballPath)}: ${res.stderr.trim() || res.stdout.trim()}`
      )
    )
  }
}

async function findExecutableRecursive(
  rootDir: string,
  candidates: readonly string[]
): Promise<string | null> {
  const lowerCandidates = new Set(candidates.map((c) => c.toLowerCase()))
  const queue: string[] = [rootDir]
  while (queue.length > 0) {
    const dir = queue.shift()!
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        queue.push(fullPath)
      } else if (entry.isFile() && lowerCandidates.has(entry.name.toLowerCase())) {
        return fullPath
      }
    }
  }
  return null
}

export async function executeCliAction(
  ctx: ActionExecutionContext,
  deps: AdapterDeps
): Promise<ActionExecutionResult> {
  const { entry, action, settings, proxy, signal } = ctx
  const childEnv = buildChildEnv(deps.env, proxy)

  if (entry.category === 'desktop') {
    if (action !== 'download-installer' && action !== 'resume') {
      throw new PluginActionError(
        'not_permitted',
        entry.readOnlyReason ?? `${entry.name} is app-managed and read-only`
      )
    }
    if (!ctx.downloadUrl) {
      throw new PluginActionError(
        'not_permitted',
        `${entry.name} has no verified downloadable installer URL`
      )
    }

    const url = validateHttpsInstallerUrl(ctx.downloadUrl)
    const parsedPath = new URL(url).pathname.toLowerCase()
    const ext = parsedPath.endsWith('.msi') ? '.msi' : '.exe'
    const targetVer = ctx.version ?? 'latest'
    const cacheId = `${entry.id}__installer__${targetVer}`
    const targetFileName = `${entry.id}-${targetVer}-installer${ext}`

    ctx.onPhase(`downloading ${targetFileName}`, 'downloading')
    ctx.onLog(`Downloading verified ${entry.name} installer from ${url}`)

    const dl = await deps.downloader.download({
      id: cacheId,
      cliId: entry.id,
      url,
      targetFileName,
      proxyUrl: proxy.proxyUrl,
      env: childEnv,
      expectedSha256: ctx.expectedSha256 ?? null,
      expectedIntegrity: ctx.expectedIntegrity ?? null,
      maxRetries: settings.maxRetries,
      timeoutSec: settings.timeoutSec,
      signal,
      onProgress: ctx.onProgress,
      onLog: ctx.onLog
    })

    return {
      installedVersion: null,
      installedPath: null,
      downloadedInstallerPath: dl.filePath,
      resumable: true
    }
  }

  if (entry.readOnly) {
    throw new PluginActionError(
      'not_permitted',
      entry.readOnlyReason ?? `${entry.name} is app-managed and read-only`
    )
  }

  const npmCmd = deps.platform === 'win32' ? 'npm.cmd' : 'npm'
  const uvCmd = deps.platform === 'win32' ? 'uv.exe' : 'uv'

  if (action === 'uninstall') {
    ctx.onPhase('uninstalling', 'installing')
    if (entry.category === 'npm') {
      ctx.onLog(`Running: npm uninstall -g ${entry.packageOrRepo}`)
      const res = await deps.execFile(npmCmd, ['uninstall', '-g', entry.packageOrRepo], {
        env: childEnv,
        signal,
        timeoutMs: settings.timeoutSec * 1000
      })
      if (res.exitCode !== 0) {
        throw new PluginActionError(
          'action_failed',
          redactProxySecretsInText(res.stderr.trim() || res.stdout.trim() || 'npm uninstall failed')
        )
      }
      return { installedVersion: null, installedPath: null, resumable: false }
    }

    if (entry.category === 'uv') {
      ctx.onLog(`Running: uv tool uninstall ${entry.packageOrRepo}`)
      const res = await deps.execFile(uvCmd, ['tool', 'uninstall', entry.packageOrRepo], {
        env: childEnv,
        signal,
        timeoutMs: settings.timeoutSec * 1000
      })
      if (res.exitCode !== 0) {
        throw new PluginActionError(
          'action_failed',
          redactProxySecretsInText(res.stderr.trim() || res.stdout.trim() || 'uv uninstall failed')
        )
      }
      return { installedVersion: null, installedPath: null, resumable: false }
    }

    if (entry.id === 'grok') {
      const binPath = getGrokBinPath(deps)
      await fs.rm(binPath, { force: true })
      await fs.rm(`${binPath}.old`, { force: true })
      await fs.rm(path.join(deps.homeDir, '.grok', 'version.json'), { force: true })
      ctx.onLog(`Removed ${binPath}`)
      return { installedVersion: null, installedPath: null, resumable: false }
    }

    const binPath = getLocalBinPath(deps, entry.binaryNames[0] ?? entry.id)
    await fs.rm(binPath, { force: true })
    await fs.rm(`${binPath}.old`, { force: true })
    ctx.onLog(`Removed ${binPath}`)
    return { installedVersion: null, installedPath: null, resumable: false }
  }

  // Install / Update / Reinstall / Resume
  if (entry.category === 'npm') {
    const registry = resolveNpmRegistry(settings)
    const targetVer = ctx.version ?? 'latest'
    ctx.onPhase('resolving npm metadata', 'downloading')
    ctx.onLog(`Resolving ${entry.packageOrRepo}@${targetVer} from ${registry}`)

    const plan = await resolveNpmInstallPlan(
      entry.packageOrRepo,
      targetVer,
      registry,
      proxy,
      deps,
      signal
    )

    const downloadedOptTarballs: { artifact: NpmPackageArtifact; filePath: string }[] = []

    const mainCacheId = `${entry.id}__main__${plan.main.version}`
    ctx.onPhase(`downloading ${plan.main.packageName}@${plan.main.version}`, 'downloading')
    const mainDownload = await deps.downloader.download({
      id: mainCacheId,
      cliId: entry.id,
      url: plan.main.tarballUrl,
      targetFileName: `${mainCacheId}.tgz`,
      proxyUrl: proxy.proxyUrl,
      env: childEnv,
      expectedIntegrity: plan.main.integrity,
      maxRetries: settings.maxRetries,
      timeoutSec: settings.timeoutSec,
      signal,
      onProgress: ctx.onProgress,
      onLog: ctx.onLog
    })

    for (const opt of plan.optionalArtifacts) {
      const optSafeKey = opt.depName.replace(/[^A-Za-z0-9._-]/g, '_')
      const optCacheId = `${entry.id}__opt_${optSafeKey}__${opt.version}`
      ctx.onPhase(`downloading ${opt.depName}@${opt.version}`, 'downloading')
      const optDownload = await deps.downloader.download({
        id: optCacheId,
        cliId: entry.id,
        url: opt.tarballUrl,
        targetFileName: `${optCacheId}.tgz`,
        proxyUrl: proxy.proxyUrl,
        env: childEnv,
        expectedIntegrity: opt.integrity,
        maxRetries: settings.maxRetries,
        timeoutSec: settings.timeoutSec,
        signal,
        onProgress: ctx.onProgress,
        onLog: ctx.onLog
      })
      downloadedOptTarballs.push({ artifact: opt, filePath: optDownload.filePath })
    }

    ctx.onPhase('installing npm package', 'installing')
    const installArgs = [
      'install',
      '-g',
      mainDownload.filePath,
      `--registry=${registry}`,
      '--fetch-retries=5',
      '--prefer-offline'
    ]
    if (downloadedOptTarballs.length > 0) {
      installArgs.push('--omit=optional')
    }
    ctx.onLog(`Running: npm ${installArgs.join(' ')}`)

    const installRes = await deps.execFile(npmCmd, installArgs, {
      env: childEnv,
      signal,
      timeoutMs: settings.timeoutSec * 1000
    })
    if (installRes.exitCode !== 0) {
      throw new PluginActionError(
        'action_failed',
        redactProxySecretsInText(
          installRes.stderr.trim() || installRes.stdout.trim() || 'npm install failed'
        )
      )
    }

    if (downloadedOptTarballs.length > 0) {
      const rootRes = await deps.execFile(npmCmd, ['root', '-g'], {
        env: childEnv,
        timeoutMs: 10_000
      })
      const globalRoot = rootRes.exitCode === 0 ? rootRes.stdout.trim() : ''
      if (globalRoot && (await fileExists(globalRoot))) {
        const pkgParts = entry.packageOrRepo.split('/')
        for (const item of downloadedOptTarballs) {
          if (!(await fileExists(item.filePath))) continue
          const depParts = item.artifact.depName.split('/')
          const destDir = path.join(globalRoot, ...pkgParts, 'node_modules', ...depParts)
          ctx.onLog(`Extracting verified optional dependency ${item.artifact.depName} into ${destDir}`)
          await extractTarballToDir(item.filePath, destDir, deps, 1)
        }
      }
    }

    const binPath = await findBinaryOnPath(entry.binaryNames, deps)
    return {
      installedVersion: plan.main.version,
      installedPath: binPath,
      resumable: true
    }
  }

  if (entry.category === 'uv') {
    const pypiIndex = resolvePypiIndex(settings)
    const pkgSpec = ctx.version ? `${entry.packageOrRepo}==${ctx.version}` : entry.packageOrRepo
    const uvArgs = ['tool', 'install', '--upgrade', pkgSpec, '--index-url', pypiIndex]
    if (action === 'reinstall') {
      uvArgs.push('--reinstall')
    }
    ctx.onPhase(`running uv tool install ${pkgSpec}`, 'installing')
    ctx.onLog(`Running: uv ${uvArgs.join(' ')}`)

    const res = await deps.execFile(uvCmd, uvArgs, {
      env: childEnv,
      signal,
      timeoutMs: settings.timeoutSec * 1000
    })
    if (res.exitCode !== 0) {
      throw new PluginActionError(
        'action_failed',
        redactProxySecretsInText(res.stderr.trim() || res.stdout.trim() || 'uv tool install failed')
      )
    }
    const uvList = await scanUvBatch(deps)
    const binPath = await findBinaryOnPath(entry.binaryNames, deps)
    return {
      installedVersion: uvList.get(entry.packageOrRepo.toLowerCase()) ?? ctx.version ?? null,
      installedPath: binPath,
      resumable: false
    }
  }

  if (entry.id === 'grok') {
    const cleaned = await cleanupGrokZeroByteTemps(deps)
    if (cleaned > 0) {
      ctx.onLog(`Cleaned ${cleaned} 0-byte .tmp file(s) in ~/.grok/downloads`)
    }

    const channel = ctx.channel ?? 'stable'
    ctx.onPhase(`resolving grok (${channel})`, 'downloading')
    const manifest = await resolveGrokManifest(channel, proxy, deps, signal, ctx.version)

    if (manifest.url) {
      const targetVer = ctx.version ?? manifest.version ?? channel
      const exeExt = deps.platform === 'win32' ? '.exe' : ''
      const cacheId = `grok__${channel}__${targetVer}`
      ctx.onPhase(`downloading grok ${targetVer}`, 'downloading')
      const dl = await deps.downloader.download({
        id: cacheId,
        cliId: entry.id,
        url: manifest.url,
        targetFileName: `${cacheId}${exeExt}`,
        proxyUrl: proxy.proxyUrl,
        env: childEnv,
        expectedSha256: manifest.sha256,
        maxRetries: settings.maxRetries,
        timeoutSec: settings.timeoutSec,
        signal,
        onProgress: ctx.onProgress,
        onLog: ctx.onLog
      })

      ctx.onPhase('swapping grok binary', 'installing')
      const targetBin = getGrokBinPath(deps)
      await atomicSwapBinary(dl.filePath, targetBin, deps.platform)

      const grokDir = path.join(deps.homeDir, '.grok')
      await fs.mkdir(grokDir, { recursive: true })
      await fs.writeFile(
        path.join(grokDir, 'version.json'),
        JSON.stringify({ version: targetVer, channel, updatedAt: Date.now() }, null, 2),
        'utf8'
      )

      return {
        installedVersion: targetVer,
        installedPath: targetBin,
        resumable: true
      }
    }

    // Fallback: proxy-injected in-place `grok update`
    const existing = await scanGrok(deps)
    if (!existing.installedPath) {
      throw new PluginActionError(
        'action_failed',
        'Unable to resolve Grok CLI download URL and no local grok binary found for in-place update'
      )
    }
    ctx.onPhase('running grok update', 'installing')
    ctx.onLog(`Running in-place update: ${existing.installedPath} update`)
    const res = await deps.execFile(existing.installedPath, ['update'], {
      env: childEnv,
      signal,
      timeoutMs: settings.timeoutSec * 1000
    })
    if (res.exitCode !== 0) {
      throw new PluginActionError(
        'action_failed',
        redactProxySecretsInText(res.stderr.trim() || res.stdout.trim() || 'grok update failed')
      )
    }
    const updated = await scanGrok(deps)
    return {
      installedVersion: updated.installedVersion,
      installedPath: updated.installedPath,
      resumable: false
    }
  }

  // Native GitHub Release CLIs (opencode, goose)
  ctx.onPhase(`resolving ${entry.name} release`, 'downloading')
  const release = await fetchGithubRelease(entry.packageOrRepo, ctx.version, proxy, deps, signal)
  const targetVer = ctx.version ?? normalizeVersionString(release.tag_name ?? null) ?? 'latest'
  const asset = release.assets
    ? selectGithubReleaseAsset(release.assets, deps.platform, deps.arch)
    : null

  if (!asset?.browser_download_url || !asset.name) {
    throw new PluginActionError(
      'action_failed',
      `No matching ${deps.platform}/${deps.arch} release asset found for ${entry.packageOrRepo}`
    )
  }

  const expectedSha256 = asset.digest?.startsWith('sha256:')
    ? asset.digest.slice('sha256:'.length)
    : null
  const cacheId = `${entry.id}__${targetVer}`
  const extMatch = asset.name.match(/(\.tar\.gz|\.tgz|\.zip|\.exe)$/i)
  const suffix = extMatch ? extMatch[1].toLowerCase() : ''

  ctx.onPhase(`downloading ${asset.name}`, 'downloading')
  const dl = await deps.downloader.download({
    id: cacheId,
    cliId: entry.id,
    url: asset.browser_download_url,
    targetFileName: `${cacheId}${suffix || '.bin'}`,
    proxyUrl: proxy.proxyUrl,
    env: childEnv,
    expectedSha256,
    maxRetries: settings.maxRetries,
    timeoutSec: settings.timeoutSec,
    signal,
    onProgress: ctx.onProgress,
    onLog: ctx.onLog
  })

  ctx.onPhase(`installing ${entry.name}`, 'installing')
  const binName = entry.binaryNames[0] ?? entry.id
  const targetBin = getLocalBinPath(deps, binName)
  const expectedExeNames = entry.binaryNames.map((n) =>
    deps.platform === 'win32' ? `${n}.exe` : n
  )

  if (suffix === '.zip' || suffix === '.tar.gz' || suffix === '.tgz') {
    const extractDir = path.join(deps.downloader.cacheDir, `extract_${cacheId}`)
    await fs.rm(extractDir, { recursive: true, force: true })
    try {
      await extractTarballToDir(dl.filePath, extractDir, deps, 0)
      const foundBin = await findExecutableRecursive(extractDir, expectedExeNames)
      if (!foundBin) {
        throw new PluginActionError(
          'action_failed',
          `Archive ${asset.name} did not contain expected binary (${expectedExeNames.join(', ')})`
        )
      }
      await atomicSwapBinary(foundBin, targetBin, deps.platform)
    } finally {
      await fs.rm(extractDir, { recursive: true, force: true }).catch(() => {})
    }
  } else {
    await atomicSwapBinary(dl.filePath, targetBin, deps.platform)
  }

  return {
    installedVersion: targetVer,
    installedPath: targetBin,
    resumable: true
  }
}
