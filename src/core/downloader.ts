import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fsSync from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { clearInterval, clearTimeout, setInterval, setTimeout } from 'node:timers'
import type { CacheEntryInfo } from '../protocol.ts'
import { PluginActionError } from './json.ts'
import { redactProxySecretsInText } from './proxy.ts'
import { isLoopbackOnlyHost, parseSafePublicHttpsUrl } from './url.ts'

const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/
const CONTROL_OR_WS_RE = /[\u0000-\u0020\u007f]/

export interface DownloadProgressInfo {
  downloadedBytes: number
  totalBytes: number | null
  percent: number | null
  speedBytesPerSec: number | null
  attempt: number
}

export interface DownloadRequest {
  id: string
  cliId: string
  url: string
  targetFileName?: string
  proxyUrl?: string | null
  env?: NodeJS.ProcessEnv
  expectedSha256?: string | null
  expectedIntegrity?: string | null
  maxRetries?: number
  timeoutSec?: number
  signal?: AbortSignal
  onProgress?: (info: DownloadProgressInfo) => void
  onLog?: (line: string) => void
}

export interface DownloadResult {
  filePath: string
  fileName: string
  bytes: number
  sha256: string
  resumedFromBytes: number
  attempts: number
}

export interface RemoteHeadInfo {
  totalBytes: number | null
  etag: string | null
  acceptRanges: boolean
}

export interface PartMetaRecord {
  id: string
  cliId: string
  url: string
  fileName: string
  etag: string | null
  totalBytes: number | null
  expectedSha256: string | null
  expectedIntegrity: string | null
  status: 'partial' | 'verified'
  updatedAt: number
}

export class DownloadCancelledError extends PluginActionError {
  readonly partialBytes: number

  constructor(partialBytes: number, message = 'Download cancelled; partial file preserved') {
    super('cancelled', message)
    this.name = 'DownloadCancelledError'
    this.partialBytes = partialBytes
  }
}

export interface CurlExecResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface DownloaderDeps {
  cacheDir?: string
  curlBinary?: string
  platform?: NodeJS.Platform
  pollIntervalMs?: number
  retryBaseDelayMs?: number
  /** Test-only override to permit local loopback http://127.0.0.1 range servers. */
  allowLocalHttp?: boolean
  runCurl?: (
    args: readonly string[],
    options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal }
  ) => Promise<CurlExecResult>
}

export function sanitizeSafeId(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, '_').replace(/\.{2,}/g, '_')
  if (!cleaned || !SAFE_ID_RE.test(cleaned) || cleaned === '.' || cleaned === '..') {
    throw new PluginActionError('invalid_params', `Invalid cache identifier: ${raw}`)
  }
  return cleaned
}

export function assertSafeFileName(fileName: string): string {
  if (!fileName || !SAFE_ID_RE.test(fileName) || fileName === '.' || fileName === '..') {
    throw new PluginActionError('invalid_params', `Unsafe cache file name: ${fileName}`)
  }
  return fileName
}

export function resolveContainedPath(baseDir: string, fileName: string): string {
  const safeName = assertSafeFileName(fileName)
  const resolvedBase = path.resolve(baseDir)
  const resolvedTarget = path.resolve(resolvedBase, safeName)
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new PluginActionError('invalid_params', `Path escapes cache directory: ${fileName}`)
  }
  return resolvedTarget
}

export function validateDownloadUrl(
  rawUrl: string,
  options: { allowLocalHttp?: boolean } = {}
): string {
  if (!rawUrl || typeof rawUrl !== 'string' || CONTROL_OR_WS_RE.test(rawUrl.trim())) {
    throw new PluginActionError('invalid_params', 'Invalid download URL')
  }
  const trimmed = rawUrl.trim()
  const safeHttps = parseSafePublicHttpsUrl(trimmed)
  if (safeHttps) {
    return safeHttps.toString()
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new PluginActionError('invalid_params', `Invalid download URL: ${rawUrl}`)
  }

  if (
    options.allowLocalHttp &&
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    !parsed.username &&
    !parsed.password &&
    isLoopbackOnlyHost(parsed.hostname)
  ) {
    return parsed.toString()
  }

  if (parsed.protocol !== 'https:') {
    throw new PluginActionError('invalid_params', `Unsupported or insecure download protocol: ${parsed.protocol}`)
  }
  throw new PluginActionError('invalid_params', `Untrusted download host or URL: ${rawUrl}`)
}

/** Parses final HTTP response headers from `curl -L -I` or `curl -L -D -`. */
export function parseCurlHeaders(rawHeaders: string): RemoteHeadInfo {
  const blocks = rawHeaders
    .split(/\r?\n\r?\n/)
    .map((b) => b.trim())
    .filter((b) => /^HTTP\/\d(?:\.\d)?\s+\d{3}/i.test(b))

  const finalBlock = blocks.length > 0 ? blocks[blocks.length - 1] : rawHeaders
  let contentLength: number | null = null
  let contentRangeTotal: number | null = null
  let etag: string | null = null
  let acceptRanges = false

  for (const line of finalBlock.split(/\r?\n/)) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()
    if (key === 'content-length') {
      const n = Number.parseInt(value, 10)
      if (Number.isFinite(n) && n >= 0) contentLength = n
    } else if (key === 'content-range') {
      // e.g. bytes 0-0/186432000 — always takes precedence over Content-Length on 206 responses.
      const match = value.match(/\/(\d+)$/)
      if (match) {
        const n = Number.parseInt(match[1], 10)
        if (Number.isFinite(n) && n >= 0) contentRangeTotal = n
        acceptRanges = true
      }
    } else if (key === 'etag') {
      etag = value
    } else if (key === 'accept-ranges') {
      if (value.toLowerCase().includes('bytes')) acceptRanges = true
    }
  }

  return { totalBytes: contentRangeTotal ?? contentLength, etag, acceptRanges }
}

export async function computeFileDigest(
  filePath: string,
  algorithm: 'sha256' | 'sha512'
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const hash = createHash(algorithm)
    const stream = fsSync.createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', (err) => reject(err))
    stream.on('end', () => resolve(hash.digest()))
  })
}

export async function verifyFileChecksums(
  filePath: string,
  options: { expectedSha256?: string | null; expectedIntegrity?: string | null }
): Promise<{ sha256: string }> {
  const sha256Buf = await computeFileDigest(filePath, 'sha256')
  const actualSha256 = sha256Buf.toString('hex').toLowerCase()

  if (options.expectedSha256) {
    const expected = options.expectedSha256.trim().toLowerCase().replace(/^sha256:/, '')
    if (actualSha256 !== expected) {
      throw new PluginActionError(
        'action_failed',
        `SHA-256 verification failed: expected ${expected}, got ${actualSha256}`
      )
    }
  }

  if (options.expectedIntegrity) {
    const tokens = options.expectedIntegrity.trim().split(/\s+/)
    let matchedAny = false
    for (const token of tokens) {
      const dash = token.indexOf('-')
      if (dash <= 0) continue
      const algo = token.slice(0, dash).toLowerCase()
      const expectedB64 = token.slice(dash + 1)
      if (algo === 'sha256') {
        const actualB64 = sha256Buf.toString('base64')
        if (actualB64 !== expectedB64) {
          throw new PluginActionError(
            'action_failed',
            `SRI sha256 verification failed: expected ${expectedB64}, got ${actualB64}`
          )
        }
        matchedAny = true
      } else if (algo === 'sha512') {
        const sha512Buf = await computeFileDigest(filePath, 'sha512')
        const actualB64 = sha512Buf.toString('base64')
        if (actualB64 !== expectedB64) {
          throw new PluginActionError(
            'action_failed',
            `SRI sha512 verification failed: expected ${expectedB64}, got ${actualB64}`
          )
        }
        matchedAny = true
      }
    }
    if (!matchedAny) {
      throw new PluginActionError(
        'action_failed',
        `Unsupported SRI integrity format: ${options.expectedIntegrity}`
      )
    }
  }

  return { sha256: actualSha256 }
}

function defaultRunCurl(
  curlBin: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal }
): Promise<CurlExecResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      resolve({ exitCode: 130, stdout: '', stderr: 'Aborted' })
      return
    }

    const child: ChildProcess = spawn(curlBin, [...args], {
      shell: false,
      windowsHide: true,
      env: options.env ?? process.env
    })

    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
    })

    const onAbort = () => {
      try {
        child.kill('SIGTERM')
        setTimeout(() => {
          if (!child.killed) {
            try {
              child.kill('SIGKILL')
            } catch {
              // Ignore if already exited.
            }
          }
        }, 250).unref()
      } catch {
        // Ignore kill error if process already exited.
      }
    }

    options.signal?.addEventListener('abort', onAbort, { once: true })

    child.on('error', (err) => {
      options.signal?.removeEventListener('abort', onAbort)
      reject(err)
    })

    child.on('close', (code) => {
      options.signal?.removeEventListener('abort', onAbort)
      resolve({
        exitCode: code ?? 1,
        stdout,
        stderr
      })
    })
  })
}

async function statSize(filePath: string): Promise<number> {
  try {
    const st = await fs.stat(filePath)
    return st.isFile() ? st.size : 0
  } catch {
    return 0
  }
}

async function readMetaFile(metaPath: string): Promise<PartMetaRecord | null> {
  try {
    const raw = await fs.readFile(metaPath, 'utf8')
    const parsed = JSON.parse(raw) as PartMetaRecord
    if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string') {
      return parsed
    }
    return null
  } catch {
    return null
  }
}

async function writeMetaFile(metaPath: string, meta: PartMetaRecord): Promise<void> {
  await fs.writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf8')
}

export class ResumableDownloader {
  readonly cacheDir: string
  private readonly curlBinary: string
  private readonly platform: NodeJS.Platform
  private readonly pollIntervalMs: number
  private readonly retryBaseDelayMs: number
  private readonly allowLocalHttp: boolean
  private readonly runCurl: (
    args: readonly string[],
    options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal }
  ) => Promise<CurlExecResult>

  constructor(deps: DownloaderDeps = {}) {
    this.platform = deps.platform ?? process.platform
    this.cacheDir = path.resolve(
      deps.cacheDir ?? path.join(os.homedir(), '.orca-cli-manager', 'cache')
    )
    this.curlBinary = deps.curlBinary ?? (this.platform === 'win32' ? 'curl.exe' : 'curl')
    this.pollIntervalMs = deps.pollIntervalMs ?? 300
    this.retryBaseDelayMs = deps.retryBaseDelayMs ?? 1000
    this.allowLocalHttp = Boolean(deps.allowLocalHttp)
    this.runCurl =
      deps.runCurl ?? ((args, options) => defaultRunCurl(this.curlBinary, args, options))
  }

  private async ensureCacheDir(): Promise<void> {
    await fs.mkdir(this.cacheDir, { recursive: true })
  }

  private getPaths(id: string, targetFileName?: string): {
    safeId: string
    partFileName: string
    metaFileName: string
    verifiedFileName: string
    partPath: string
    metaPath: string
    verifiedPath: string
  } {
    const safeId = sanitizeSafeId(id)
    const partFileName = `${safeId}.part`
    const metaFileName = `${safeId}.meta.json`
    const verifiedFileName = assertSafeFileName(targetFileName ?? `${safeId}.bin`)
    return {
      safeId,
      partFileName,
      metaFileName,
      verifiedFileName,
      partPath: resolveContainedPath(this.cacheDir, partFileName),
      metaPath: resolveContainedPath(this.cacheDir, metaFileName),
      verifiedPath: resolveContainedPath(this.cacheDir, verifiedFileName)
    }
  }

  private buildProxyArgs(proxyUrl?: string | null): string[] {
    return proxyUrl ? ['--proxy', proxyUrl] : ['--noproxy', '*']
  }

  private buildProtoArgs(): string[] {
    const protos = this.allowLocalHttp ? '=http,https' : '=https'
    return ['--proto', protos, '--proto-redir', protos]
  }

  async inspectRemote(
    url: string,
    options: { proxyUrl?: string | null; env?: NodeJS.ProcessEnv; signal?: AbortSignal }
  ): Promise<RemoteHeadInfo> {
    const proxyArgs = this.buildProxyArgs(options.proxyUrl)
    const protoArgs = this.buildProtoArgs()
    const headArgs = [
      '--head',
      '--location',
      '--silent',
      '--show-error',
      '--connect-timeout',
      '15',
      '--max-time',
      '30',
      ...protoArgs,
      ...proxyArgs,
      '--',
      url
    ]
    const headRes = await this.runCurl(headArgs, {
      env: options.env,
      signal: options.signal
    })
    if (headRes.exitCode === 0 && headRes.stdout) {
      const parsed = parseCurlHeaders(headRes.stdout)
      if (parsed.totalBytes !== null || parsed.etag !== null) {
        return parsed
      }
    }

    // Fallback to a 1-byte Range GET when servers reject HEAD or omit Content-Length.
    const nullDev = this.platform === 'win32' ? 'NUL' : '/dev/null'
    const rangeArgs = [
      '-r',
      '0-0',
      '-D',
      '-',
      '-o',
      nullDev,
      '--location',
      '--silent',
      '--show-error',
      '--connect-timeout',
      '15',
      '--max-time',
      '30',
      ...protoArgs,
      ...proxyArgs,
      '--',
      url
    ]
    const rangeRes = await this.runCurl(rangeArgs, {
      env: options.env,
      signal: options.signal
    })
    if (rangeRes.exitCode === 0 && rangeRes.stdout) {
      return parseCurlHeaders(rangeRes.stdout)
    }
    return { totalBytes: null, etag: null, acceptRanges: false }
  }

  async download(request: DownloadRequest): Promise<DownloadResult> {
    const url = validateDownloadUrl(request.url, { allowLocalHttp: this.allowLocalHttp })
    await this.ensureCacheDir()

    const paths = this.getPaths(request.id, request.targetFileName)
    const maxRetries = Math.max(0, Math.min(10, request.maxRetries ?? 4))
    const timeoutSec = Math.max(10, Math.min(3600, request.timeoutSec ?? 300))

    if (request.signal?.aborted) {
      throw new DownloadCancelledError(await statSize(paths.partPath))
    }

    const remote = await this.inspectRemote(url, {
      proxyUrl: request.proxyUrl,
      env: request.env,
      signal: request.signal
    })

    if (request.signal?.aborted) {
      throw new DownloadCancelledError(await statSize(paths.partPath))
    }

    const existingMeta = await readMetaFile(paths.metaPath)
    let partBytes = await statSize(paths.partPath)

    if (partBytes > 0) {
      const etagMismatch = Boolean(
        existingMeta?.etag && remote.etag && existingMeta.etag !== remote.etag
      )
      const urlMismatch = Boolean(existingMeta?.url && existingMeta.url !== url)
      const sizeOverflow = remote.totalBytes !== null && partBytes > remote.totalBytes

      if (etagMismatch || urlMismatch || sizeOverflow) {
        request.onLog?.(
          `Existing .part invalidated (${etagMismatch ? 'ETag changed' : urlMismatch ? 'URL changed' : 'size overflow'}); restarting from byte 0.`
        )
        await fs.rm(paths.partPath, { force: true })
        partBytes = 0
      } else {
        request.onLog?.(`Resuming ${paths.partFileName} from ${partBytes} bytes.`)
      }
    }

    const meta: PartMetaRecord = {
      id: paths.safeId,
      cliId: request.cliId,
      url,
      fileName: paths.verifiedFileName,
      etag: remote.etag ?? existingMeta?.etag ?? null,
      totalBytes: remote.totalBytes ?? existingMeta?.totalBytes ?? null,
      expectedSha256: request.expectedSha256 ?? null,
      expectedIntegrity: request.expectedIntegrity ?? null,
      status: 'partial',
      updatedAt: Date.now()
    }
    await writeMetaFile(paths.metaPath, meta)

    const resumedFromBytes = partBytes
    const totalBytes = meta.totalBytes
    let attempts = 0

    if (!(totalBytes !== null && totalBytes > 0 && partBytes === totalBytes)) {
      let lastErrorMsg = 'Download failed'
      let completed = false

      for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
        attempts = attempt
        if (request.signal?.aborted) {
          throw new DownloadCancelledError(await statSize(paths.partPath))
        }

        const currentPartBytes = await statSize(paths.partPath)
        const useContinue = currentPartBytes > 0

        const args = [
          ...(useContinue ? ['-C', '-'] : []),
          '--location',
          '--fail',
          '--silent',
          '--show-error',
          '--connect-timeout',
          '15',
          '--max-time',
          String(timeoutSec),
          ...this.buildProtoArgs(),
          ...this.buildProxyArgs(request.proxyUrl),
          '--output',
          paths.partPath,
          '--',
          url
        ]

        let lastSampleBytes = currentPartBytes
        let lastSampleTime = Date.now()

        const pollTimer = setInterval(() => {
          void statSize(paths.partPath).then((bytes) => {
            const now = Date.now()
            const dtSec = Math.max(0.05, (now - lastSampleTime) / 1000)
            const deltaBytes = Math.max(0, bytes - lastSampleBytes)
            const speedBytesPerSec = Math.round(deltaBytes / dtSec)
            lastSampleBytes = bytes
            lastSampleTime = now
            const percent =
              totalBytes && totalBytes > 0
                ? Math.min(100, Math.round((bytes / totalBytes) * 1000) / 10)
                : null
            request.onProgress?.({
              downloadedBytes: bytes,
              totalBytes,
              percent,
              speedBytesPerSec,
              attempt
            })
          })
        }, this.pollIntervalMs)
        pollTimer.unref?.()

        let curlRes: CurlExecResult
        try {
          curlRes = await this.runCurl(args, {
            env: request.env,
            signal: request.signal
          })
        } finally {
          clearInterval(pollTimer)
        }

        if (request.signal?.aborted) {
          throw new DownloadCancelledError(await statSize(paths.partPath))
        }

        const latestBytes = await statSize(paths.partPath)
        request.onProgress?.({
          downloadedBytes: latestBytes,
          totalBytes,
          percent:
            totalBytes && totalBytes > 0
              ? Math.min(100, Math.round((latestBytes / totalBytes) * 1000) / 10)
              : null,
          speedBytesPerSec: null,
          attempt
        })

        if (curlRes.exitCode === 0) {
          completed = true
          break
        }

        lastErrorMsg = redactProxySecretsInText(
          curlRes.stderr.trim() || `curl exited with code ${curlRes.exitCode}`
        )
        request.onLog?.(
          `Attempt ${attempt}/${maxRetries + 1} interrupted (${lastErrorMsg}); .part at ${latestBytes} bytes.`
        )

        // curl exit code 33 = CURLE_RANGE_ERROR (server refused byte range)
        if (curlRes.exitCode === 33) {
          await fs.rm(paths.partPath, { force: true })
          request.onLog?.('Server rejected byte-range resume; cleared .part for clean retry.')
        }

        if (attempt <= maxRetries) {
          const delayMs = this.retryBaseDelayMs * 2 ** (attempt - 1)
          try {
            await sleepWithSignal(delayMs, request.signal)
          } catch (err) {
            if (err instanceof DownloadCancelledError) {
              throw new DownloadCancelledError(await statSize(paths.partPath))
            }
            throw err
          }
        }
      }

      if (!completed) {
        throw new PluginActionError(
          'action_failed',
          `Download failed after ${attempts} attempt(s): ${lastErrorMsg}`
        )
      }
    }

    // Verify SHA-256 / SRI integrity before promoting .part
    let sha256 = ''
    try {
      const verified = await verifyFileChecksums(paths.partPath, {
        expectedSha256: request.expectedSha256,
        expectedIntegrity: request.expectedIntegrity
      })
      sha256 = verified.sha256
    } catch (err) {
      await fs.rm(paths.partPath, { force: true })
      await fs.rm(paths.metaPath, { force: true })
      throw err
    }

    // Atomic promotion to verified cache file
    await fs.rm(paths.verifiedPath, { force: true })
    await fs.rename(paths.partPath, paths.verifiedPath)

    const finalBytes = await statSize(paths.verifiedPath)
    await writeMetaFile(paths.metaPath, {
      ...meta,
      totalBytes: finalBytes,
      status: 'verified',
      updatedAt: Date.now()
    })

    request.onProgress?.({
      downloadedBytes: finalBytes,
      totalBytes: finalBytes,
      percent: 100,
      speedBytesPerSec: null,
      attempt: Math.max(1, attempts)
    })

    return {
      filePath: paths.verifiedPath,
      fileName: paths.verifiedFileName,
      bytes: finalBytes,
      sha256,
      resumedFromBytes,
      attempts: Math.max(1, attempts)
    }
  }

  async listCache(): Promise<CacheEntryInfo[]> {
    try {
      const entries = await fs.readdir(this.cacheDir, { withFileTypes: true })
      const metasByBase = new Map<string, PartMetaRecord>()
      const metasByVerifiedFile = new Map<string, PartMetaRecord>()

      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.meta.json')) continue
        const meta = await readMetaFile(path.join(this.cacheDir, entry.name))
        if (meta) {
          metasByBase.set(meta.id, meta)
          metasByVerifiedFile.set(meta.fileName, meta)
        }
      }

      const items: CacheEntryInfo[] = []
      for (const entry of entries) {
        if (!entry.isFile() || entry.name.endsWith('.meta.json')) continue
        let fullPath: string
        try {
          fullPath = resolveContainedPath(this.cacheDir, entry.name)
        } catch {
          continue
        }
        const st = await fs.stat(fullPath)
        const isPart = entry.name.endsWith('.part')
        const isBackup = entry.name.endsWith('.old') || entry.name.endsWith('.backup')

        const baseId = isPart ? entry.name.slice(0, -'.part'.length) : entry.name
        const meta = metasByBase.get(baseId) ?? metasByVerifiedFile.get(entry.name) ?? null
        const cliId = meta?.cliId ?? inferCliIdFromFileName(entry.name)

        items.push({
          id: entry.name,
          cliId,
          fileName: entry.name,
          path: fullPath,
          bytes: st.size,
          totalBytes: meta?.totalBytes ?? null,
          kind: isPart ? 'partial' : isBackup ? 'backup' : 'verified',
          modifiedAt: Math.round(st.mtimeMs)
        })
      }

      items.sort((a, b) => b.modifiedAt - a.modifiedAt)
      return items
    } catch {
      return []
    }
  }

  async clearCache(options: { ids?: string[]; clearAll?: boolean }): Promise<{
    removedCount: number
    freedBytes: number
    cache: CacheEntryInfo[]
  }> {
    const existing = await this.listCache()
    const targets = options.clearAll
      ? existing
      : existing.filter((item) => options.ids?.includes(item.id))

    if (!options.clearAll && options.ids) {
      for (const id of options.ids) {
        resolveContainedPath(this.cacheDir, id)
      }
    }

    let removedCount = 0
    let freedBytes = 0

    for (const item of targets) {
      const targetPath = resolveContainedPath(this.cacheDir, item.fileName)
      try {
        const st = await fs.stat(targetPath)
        await fs.rm(targetPath, { force: true })
        removedCount += 1
        freedBytes += st.size

        // Also clean matching .meta.json if removing a .part or verified file
        const baseId = item.fileName.endsWith('.part')
          ? item.fileName.slice(0, -'.part'.length)
          : item.fileName
        const candidateMetaNames = new Set<string>([`${baseId}.meta.json`])
        for (const metaFile of await fs.readdir(this.cacheDir).catch(() => [])) {
          if (!metaFile.endsWith('.meta.json')) continue
          const meta = await readMetaFile(path.join(this.cacheDir, metaFile))
          if (meta && (meta.fileName === item.fileName || `${meta.id}.part` === item.fileName)) {
            candidateMetaNames.add(metaFile)
          }
        }
        for (const metaName of candidateMetaNames) {
          const metaPath = resolveContainedPath(this.cacheDir, metaName)
          await fs.rm(metaPath, { force: true })
        }
      } catch {
        // Ignore already-deleted files.
      }
    }

    if (options.clearAll) {
      for (const metaFile of await fs.readdir(this.cacheDir).catch(() => [])) {
        if (!metaFile.endsWith('.meta.json')) continue
        try {
          const metaPath = resolveContainedPath(this.cacheDir, metaFile)
          await fs.rm(metaPath, { force: true })
        } catch {
          // Ignore unsafe or already-deleted meta files.
        }
      }
    }

    return {
      removedCount,
      freedBytes,
      cache: await this.listCache()
    }
  }
}

function inferCliIdFromFileName(fileName: string): string {
  const idx = fileName.indexOf('__')
  if (idx > 0) return fileName.slice(0, idx)
  const installerMatch = fileName.match(
    /^([a-z0-9-]+)-\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?-installer\.(?:exe|msi)$/i
  )
  if (installerMatch) return installerMatch[1]
  const dot = fileName.indexOf('.')
  return dot > 0 ? fileName.slice(0, dot) : fileName
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DownloadCancelledError(0))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DownloadCancelledError(0))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
