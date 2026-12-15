import { execFile as nodeExecFile } from 'node:child_process'
import { promisify } from 'node:util'
import type {
  CliProxyOverride,
  DetectedSystemProxy,
  NpmMirrorPreset,
  ProxyMode,
  ProxySettings,
  PypiMirrorPreset
} from '../protocol.ts'
import { PluginActionError } from './json.ts'

const execFileAsync = promisify(nodeExecFile)

const CONTROL_OR_WS_RE = /[\u0000-\u0020\u007f]/
const ALLOWED_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:'])

export const DEFAULT_NO_PROXY = 'localhost,127.0.0.1,::1'

export const DEFAULT_PROXY_SETTINGS: ProxySettings = {
  mode: 'system',
  customProxyUrl: '',
  noProxy: DEFAULT_NO_PROXY,
  npmMirror: 'official',
  customNpmRegistry: '',
  pypiMirror: 'official',
  customPypiIndexUrl: '',
  perCliProxy: {},
  maxRetries: 4,
  timeoutSec: 300
}

export const PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'npm_config_proxy',
  'npm_config_https_proxy',
  'GROK_PROXY_URL'
] as const

export interface EffectiveProxyResolution {
  isDirect: boolean
  proxyUrl: string | null
  redactedProxyUrl: string | null
  noProxy: string
  envPatch: Record<string, string>
}

export interface DetectSystemProxyDeps {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  execFile?: (
    file: string,
    args: readonly string[],
    options?: { windowsHide?: boolean; timeout?: number }
  ) => Promise<{ stdout: string; stderr: string }>
}

/** Validates a proxy URL strictly: http/https/socks5/socks5h with valid host, no control chars or whitespace. */
export function validateProxyUrl(raw: string): string {
  if (typeof raw !== 'string') {
    throw new PluginActionError('invalid_params', 'Proxy URL must be a string')
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new PluginActionError('invalid_params', 'Proxy URL cannot be empty')
  }
  if (CONTROL_OR_WS_RE.test(trimmed)) {
    throw new PluginActionError(
      'invalid_params',
      'Proxy URL cannot contain whitespace, newlines, or control characters'
    )
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new PluginActionError('invalid_params', `Invalid proxy URL: ${redactProxyUrl(trimmed)}`)
  }

  if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new PluginActionError(
      'invalid_params',
      `Unsupported proxy protocol "${parsed.protocol}"; expected http:, https:, socks5:, or socks5h:`
    )
  }
  if (!parsed.hostname) {
    throw new PluginActionError('invalid_params', 'Proxy URL must include a valid hostname')
  }

  // Normalize trailing slash when path is empty/root so URLs stay clean.
  return parsed.pathname === '/' && !parsed.search && !parsed.hash
    ? parsed.toString().replace(/\/$/, '')
    : parsed.toString()
}

/** Validates a custom npm or PyPI mirror URL (https:// only, no whitespace or control chars). */
export function validateMirrorUrl(raw: string, label = 'Mirror URL'): string {
  if (typeof raw !== 'string') {
    throw new PluginActionError('invalid_params', `${label} must be a string`)
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new PluginActionError('invalid_params', `${label} cannot be empty`)
  }
  if (CONTROL_OR_WS_RE.test(trimmed)) {
    throw new PluginActionError(
      'invalid_params',
      `${label} cannot contain whitespace, newlines, or control characters`
    )
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new PluginActionError('invalid_params', `Invalid ${label}`)
  }

  if (parsed.protocol !== 'https:') {
    throw new PluginActionError('invalid_params', `${label} must use https://`)
  }
  if (!parsed.hostname) {
    throw new PluginActionError('invalid_params', `${label} must include a valid hostname`)
  }
  if (parsed.username || parsed.password) {
    throw new PluginActionError('invalid_params', `${label} must not embed credentials`)
  }

  return parsed.toString().replace(/\/+$/, '')
}

/** Redacts embedded credentials (user:pass@ or user@) from any proxy URL before logging or display. */
export function redactProxyUrl(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.username || parsed.password) {
      const prefix = `${parsed.protocol}//***@`
      const rest = `${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`
      const joined = `${prefix}${rest}`
      return parsed.pathname === '/' && !parsed.search && !parsed.hash
        ? joined.replace(/\/$/, '')
        : joined
    }
    return parsed.pathname === '/' && !parsed.search && !parsed.hash
      ? parsed.toString().replace(/\/$/, '')
      : parsed.toString()
  } catch {
    return trimmed.replace(/([a-zA-Z0-9+.-]+:\/\/)([^/@\s]+)@/g, '$1***@')
  }
}

/** Redacts any proxy credentials embedded inside arbitrary log/error text. */
export function redactProxySecretsInText(text: string): string {
  return text.replace(/(https?|socks5h?):\/\/([^/@\s]+)@/gi, '$1://***@')
}

function normalizeRegistryProxyServer(rawServer: string): string | null {
  const server = rawServer.trim()
  if (!server) return null

  let candidate = server
  if (server.includes('=')) {
    const pairs = new Map<string, string>()
    for (const part of server.split(';')) {
      const eqIdx = part.indexOf('=')
      if (eqIdx <= 0) continue
      const scheme = part.slice(0, eqIdx).trim().toLowerCase()
      const addr = part.slice(eqIdx + 1).trim()
      if (addr) pairs.set(scheme, addr)
    }
    const httpsTarget = pairs.get('https')
    const httpTarget = pairs.get('http')
    const socksTarget = pairs.get('socks')
    if (httpsTarget) {
      candidate = httpsTarget.includes('://') ? httpsTarget : `http://${httpsTarget}`
    } else if (httpTarget) {
      candidate = httpTarget.includes('://') ? httpTarget : `http://${httpTarget}`
    } else if (socksTarget) {
      candidate = socksTarget.includes('://') ? socksTarget : `socks5://${socksTarget}`
    } else {
      return null
    }
  } else if (!candidate.includes('://')) {
    candidate = `http://${candidate}`
  }

  try {
    return validateProxyUrl(candidate)
  } catch {
    return null
  }
}

/** Parses `reg.exe query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings"` output. */
export function parseWindowsProxyRegistry(stdout: string): {
  enabled: boolean
  proxyUrl: string | null
} {
  let enabled = false
  let rawServer: string | null = null

  for (const line of stdout.split(/\r?\n/)) {
    const enableMatch = line.match(/^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)/i)
    if (enableMatch) {
      const val = enableMatch[1].startsWith('0x')
        ? Number.parseInt(enableMatch[1], 16)
        : Number.parseInt(enableMatch[1], 10)
      enabled = val === 1
      continue
    }
    const serverMatch = line.match(/^\s*ProxyServer\s+REG_SZ\s+(.+)$/i)
    if (serverMatch) {
      rawServer = serverMatch[1].trim()
    }
  }

  if (!enabled || !rawServer) {
    return { enabled: false, proxyUrl: null }
  }
  const normalized = normalizeRegistryProxyServer(rawServer)
  if (!normalized) {
    return { enabled: false, proxyUrl: null }
  }
  return { enabled: true, proxyUrl: normalized }
}

export async function detectSystemProxy(
  deps: DetectSystemProxyDeps = {}
): Promise<DetectedSystemProxy> {
  const platform = deps.platform ?? process.platform
  const env = deps.env ?? process.env
  const execFile =
    deps.execFile ??
    (async (file, args, options) => {
      const res = await execFileAsync(file, [...args], {
        encoding: 'utf8',
        windowsHide: options?.windowsHide ?? true,
        timeout: options?.timeout ?? 5000
      })
      return { stdout: res.stdout, stderr: res.stderr }
    })

  if (platform === 'win32') {
    try {
      const { stdout } = await execFile(
        'reg.exe',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { windowsHide: true, timeout: 5000 }
      )
      const parsed = parseWindowsProxyRegistry(stdout)
      if (parsed.enabled && parsed.proxyUrl) {
        return {
          enabled: true,
          proxyUrl: parsed.proxyUrl,
          source: 'windows-registry'
        }
      }
    } catch {
      // Fall through to environment variable detection.
    }
  }

  const envCandidates = [
    env.HTTPS_PROXY,
    env.https_proxy,
    env.HTTP_PROXY,
    env.http_proxy,
    env.ALL_PROXY,
    env.all_proxy
  ]
  for (const raw of envCandidates) {
    if (!raw || !raw.trim()) continue
    try {
      const candidate = raw.includes('://') ? raw.trim() : `http://${raw.trim()}`
      const validated = validateProxyUrl(candidate)
      return {
        enabled: true,
        proxyUrl: validated,
        source: 'env'
      }
    } catch {
      // Ignore invalid ambient env var and try next.
    }
  }

  return {
    enabled: false,
    proxyUrl: null,
    source: 'none'
  }
}

export function resolveEffectiveProxy(
  cliId: string,
  settings: ProxySettings,
  systemProxy: DetectedSystemProxy
): EffectiveProxyResolution {
  const override: CliProxyOverride = settings.perCliProxy[cliId] ?? 'inherit'
  const noProxy = (settings.noProxy || DEFAULT_NO_PROXY).trim()

  let proxyUrl: string | null = null
  if (override === 'direct') {
    proxyUrl = null
  } else if (override === 'proxy') {
    if (settings.mode === 'custom' && settings.customProxyUrl.trim()) {
      proxyUrl = validateProxyUrl(settings.customProxyUrl)
    } else if (systemProxy.enabled && systemProxy.proxyUrl) {
      proxyUrl = validateProxyUrl(systemProxy.proxyUrl)
    } else if (settings.customProxyUrl.trim()) {
      proxyUrl = validateProxyUrl(settings.customProxyUrl)
    }
  } else {
    // 'inherit'
    if (settings.mode === 'direct') {
      proxyUrl = null
    } else if (settings.mode === 'custom') {
      proxyUrl = settings.customProxyUrl.trim() ? validateProxyUrl(settings.customProxyUrl) : null
    } else {
      proxyUrl = systemProxy.enabled && systemProxy.proxyUrl ? systemProxy.proxyUrl : null
    }
  }

  if (proxyUrl) {
    return {
      isDirect: false,
      proxyUrl,
      redactedProxyUrl: redactProxyUrl(proxyUrl),
      noProxy,
      envPatch: {
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        ALL_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        https_proxy: proxyUrl,
        all_proxy: proxyUrl,
        NO_PROXY: noProxy,
        no_proxy: noProxy,
        npm_config_proxy: proxyUrl,
        npm_config_https_proxy: proxyUrl,
        GROK_PROXY_URL: proxyUrl,
        UV_HTTP_TIMEOUT: '120'
      }
    }
  }

  return {
    isDirect: true,
    proxyUrl: null,
    redactedProxyUrl: null,
    noProxy,
    envPatch: {
      HTTP_PROXY: '',
      HTTPS_PROXY: '',
      ALL_PROXY: '',
      http_proxy: '',
      https_proxy: '',
      all_proxy: '',
      npm_config_proxy: '',
      npm_config_https_proxy: '',
      GROK_PROXY_URL: '',
      UV_HTTP_TIMEOUT: '120'
    }
  }
}

/** Builds a clean child-process environment, unsetting ambient proxy vars when direct. */
export function buildChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  resolution: EffectiveProxyResolution
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnv }
  if (resolution.isDirect) {
    for (const key of PROXY_ENV_KEYS) {
      delete next[key]
    }
    // Explicitly neutralize user ~/.npmrc proxy configuration when direct mode is chosen.
    next.npm_config_proxy = ''
    next.npm_config_https_proxy = ''
    next.UV_HTTP_TIMEOUT = '120'
    return next
  }

  for (const [key, val] of Object.entries(resolution.envPatch)) {
    next[key] = val
  }
  return next
}

export function resolveNpmRegistry(settings: ProxySettings): string {
  switch (settings.npmMirror) {
    case 'official':
      return 'https://registry.npmjs.org'
    case 'npmmirror':
      return 'https://registry.npmmirror.com'
    case 'custom':
      return validateMirrorUrl(settings.customNpmRegistry, 'Custom npm registry URL')
  }
}

export function resolvePypiIndex(settings: ProxySettings): string {
  switch (settings.pypiMirror) {
    case 'official':
      return 'https://pypi.org/simple'
    case 'tsinghua':
      return 'https://pypi.tuna.tsinghua.edu.cn/simple'
    case 'custom':
      return validateMirrorUrl(settings.customPypiIndexUrl, 'Custom PyPI index URL')
  }
}

export function isValidProxyMode(mode: unknown): mode is ProxyMode {
  return mode === 'system' || mode === 'custom' || mode === 'direct'
}

export function isValidCliProxyOverride(val: unknown): val is CliProxyOverride {
  return val === 'inherit' || val === 'proxy' || val === 'direct'
}

export function isValidNpmMirror(val: unknown): val is NpmMirrorPreset {
  return val === 'official' || val === 'npmmirror' || val === 'custom'
}

export function isValidPypiMirror(val: unknown): val is PypiMirrorPreset {
  return val === 'official' || val === 'tsinghua' || val === 'custom'
}
