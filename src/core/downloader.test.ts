import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, describe, test } from 'orca/testing'
import {
  DownloadCancelledError,
  parseCurlHeaders,
  ResumableDownloader,
  validateDownloadUrl
} from './downloader.ts'

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-cli-dl-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

interface RangeServerHandle {
  url: (pathname: string) => string
  requests: { method: string; url: string; range?: string }[]
  close: () => Promise<void>
}

async function startRangeServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    info: { rangeStart: number | null }
  ) => void
): Promise<RangeServerHandle> {
  const requests: { method: string; url: string; range?: string }[] = []
  const server = http.createServer((req, res) => {
    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined
    requests.push({
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      range: rangeHeader
    })
    let rangeStart: number | null = null
    if (rangeHeader) {
      const m = rangeHeader.match(/bytes=(\d+)-/)
      if (m) rangeStart = Number.parseInt(m[1], 10)
    }
    handler(req, res, { rangeStart })
  })

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address() as { port: number }
  return {
    url: (pathname: string) => `http://127.0.0.1:${addr.port}${pathname}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
  }
}

describe('ResumableDownloader (real curl + local HTTP Range server)', () => {
  test('parses redirected HTTP header blocks cleanly', () => {
    const raw = [
      'HTTP/1.1 302 Found',
      'Location: https://cdn.example.com/file.bin',
      '',
      'HTTP/1.1 200 OK',
      'Content-Length: 1048576',
      'ETag: "abc-123"',
      'Accept-Ranges: bytes',
      ''
    ].join('\r\n')
    assert.deepEqual(parseCurlHeaders(raw), {
      totalBytes: 1048576,
      etag: '"abc-123"',
      acceptRanges: true
    })

    // Proxy CONNECT + 206 Partial Content where Content-Range precedes Content-Length: 1
    const range206 = [
      'HTTP/1.1 200 Connection established',
      '',
      'HTTP/1.1 206 Partial Content',
      'Content-Range: bytes 0-0/191944336',
      'Content-Length: 1',
      'ETag: "grok-etag"',
      ''
    ].join('\r\n')
    assert.deepEqual(parseCurlHeaders(range206), {
      totalBytes: 191944336,
      etag: '"grok-etag"',
      acceptRanges: true
    })
  })

  test('fresh download verifies SHA-256 and promotes .part to verified file', async () => {
    const payload = Buffer.alloc(64 * 1024, 0x41)
    const sha256 = createHash('sha256').update(payload).digest('hex')
    const srv = await startRangeServer((req, res, { rangeStart }) => {
      res.setHeader('ETag', '"v1"')
      res.setHeader('Accept-Ranges', 'bytes')
      if (req.method === 'HEAD') {
        res.setHeader('Content-Length', String(payload.length))
        res.writeHead(200)
        res.end()
        return
      }
      const start = rangeStart ?? 0
      const slice = payload.subarray(start)
      res.setHeader('Content-Length', String(slice.length))
      res.writeHead(rangeStart !== null ? 206 : 200)
      res.end(slice)
    })

    try {
      await withTempDir(async (dir) => {
        const dl = new ResumableDownloader({ cacheDir: dir, pollIntervalMs: 50, retryBaseDelayMs: 10, allowLocalHttp: true })
        const res = await dl.download({
          id: 'grok__stable__0.1.0',
          cliId: 'grok',
          url: srv.url('/grok.exe'),
          targetFileName: 'grok.exe',
          expectedSha256: sha256
        })
        assert.equal(res.bytes, payload.length)
        assert.equal(res.sha256, sha256)
        assert.equal(res.resumedFromBytes, 0)
        const disk = await fs.readFile(res.filePath)
        assert.equal(disk.equals(payload), true)

        const cache = await dl.listCache()
        assert.equal(cache.length, 1)
        assert.equal(cache[0].kind, 'verified')
        assert.equal(cache[0].cliId, 'grok')
      })
    } finally {
      await srv.close()
    }
  })

  test('resumes from existing .part when ETag matches and resets on ETag mismatch', async () => {
    const payload = Buffer.from('0123456789'.repeat(1000))
    const sha256 = createHash('sha256').update(payload).digest('hex')

    const srv = await startRangeServer((req, res, { rangeStart }) => {
      res.setHeader('ETag', '"etag-v2"')
      res.setHeader('Accept-Ranges', 'bytes')
      if (req.method === 'HEAD') {
        res.setHeader('Content-Length', String(payload.length))
        res.writeHead(200)
        res.end()
        return
      }
      if (rangeStart !== null && rangeStart > 0) {
        const slice = payload.subarray(rangeStart)
        res.setHeader('Content-Range', `bytes ${rangeStart}-${payload.length - 1}/${payload.length}`)
        res.setHeader('Content-Length', String(slice.length))
        res.writeHead(206)
        res.end(slice)
        return
      }
      res.setHeader('Content-Length', String(payload.length))
      res.writeHead(200)
      res.end(payload)
    })

    try {
      await withTempDir(async (dir) => {
        const dl = new ResumableDownloader({ cacheDir: dir, pollIntervalMs: 50, retryBaseDelayMs: 10, allowLocalHttp: true })

        // 1) Matching ETag resume
        const partBytes = 4000
        await fs.writeFile(path.join(dir, 'item1.part'), payload.subarray(0, partBytes))
        await fs.writeFile(
          path.join(dir, 'item1.meta.json'),
          JSON.stringify({
            id: 'item1',
            cliId: 'opencode',
            url: srv.url('/bin'),
            fileName: 'item1.bin',
            etag: '"etag-v2"',
            totalBytes: payload.length,
            expectedSha256: null,
            expectedIntegrity: null,
            status: 'partial',
            updatedAt: Date.now()
          })
        )

        const resumed = await dl.download({
          id: 'item1',
          cliId: 'opencode',
          url: srv.url('/bin'),
          expectedSha256: sha256
        })
        assert.equal(resumed.resumedFromBytes, partBytes)
        assert.equal(resumed.bytes, payload.length)
        const getReq = srv.requests.find((r) => r.method === 'GET')
        assert.equal(getReq?.range, `bytes=${partBytes}-`)

        // 2) ETag mismatch resets .part to byte 0
        await fs.writeFile(path.join(dir, 'item2.part'), Buffer.from('stale-corrupt-prefix'))
        await fs.writeFile(
          path.join(dir, 'item2.meta.json'),
          JSON.stringify({
            id: 'item2',
            cliId: 'opencode',
            url: srv.url('/bin'),
            fileName: 'item2.bin',
            etag: '"old-etag-v1"',
            totalBytes: payload.length,
            expectedSha256: null,
            expectedIntegrity: null,
            status: 'partial',
            updatedAt: Date.now()
          })
        )

        const fresh = await dl.download({
          id: 'item2',
          cliId: 'opencode',
          url: srv.url('/bin'),
          expectedSha256: sha256
        })
        assert.equal(fresh.resumedFromBytes, 0)
        assert.equal(fresh.bytes, payload.length)
        assert.equal(fresh.sha256, sha256)
      })
    } finally {
      await srv.close()
    }
  })

  test('retries mid-stream network drop and resumes from grown .part file', async () => {
    const payload = Buffer.alloc(128 * 1024, 0x5a)
    const sha512B64 = createHash('sha512').update(payload).digest('base64')
    const sri = `sha512-${sha512B64}`

    let getAttempts = 0
    const srv = await startRangeServer((req, res, { rangeStart }) => {
      res.setHeader('ETag', '"drop-test"')
      res.setHeader('Accept-Ranges', 'bytes')
      if (req.method === 'HEAD') {
        res.setHeader('Content-Length', String(payload.length))
        res.writeHead(200)
        res.end()
        return
      }
      getAttempts += 1
      const start = rangeStart ?? 0
      if (getAttempts === 1) {
        // Send first 32 KiB with full Content-Length, then destroy socket mid-stream!
        res.setHeader('Content-Length', String(payload.length - start))
        res.writeHead(200)
        res.write(payload.subarray(0, 32 * 1024), () => {
          req.socket.destroy()
        })
        return
      }
      const slice = payload.subarray(start)
      res.setHeader('Content-Range', `bytes ${start}-${payload.length - 1}/${payload.length}`)
      res.setHeader('Content-Length', String(slice.length))
      res.writeHead(206)
      res.end(slice)
    })

    try {
      await withTempDir(async (dir) => {
        const dl = new ResumableDownloader({ cacheDir: dir, pollIntervalMs: 40, retryBaseDelayMs: 20, allowLocalHttp: true })
        const res = await dl.download({
          id: 'codex__tarball',
          cliId: 'codex',
          url: srv.url('/codex.tgz'),
          targetFileName: 'codex.tgz',
          expectedIntegrity: sri,
          maxRetries: 3
        })
        assert.equal(res.attempts, 2)
        assert.equal(res.bytes, payload.length)
        assert.equal(getAttempts, 2)
        // Verify second request asked for Range from ~32KiB
        const secondGet = srv.requests.filter((r) => r.method === 'GET')[1]
        assert.ok(secondGet?.range && secondGet.range.startsWith('bytes='))
      })
    } finally {
      await srv.close()
    }
  })

  test('cancel aborts curl and preserves .part + .meta.json for later resume', async () => {
    const payload = Buffer.alloc(64 * 1024, 0x33)
    const sha256 = createHash('sha256').update(payload).digest('hex')
    let slowTimer: NodeJS.Timeout | null = null

    const srv = await startRangeServer((req, res, { rangeStart }) => {
      res.setHeader('ETag', '"cancel-test"')
      res.setHeader('Accept-Ranges', 'bytes')
      if (req.method === 'HEAD') {
        res.setHeader('Content-Length', String(payload.length))
        res.writeHead(200)
        res.end()
        return
      }
      const start = rangeStart ?? 0
      if (start === 0) {
        res.setHeader('Content-Length', String(payload.length))
        res.writeHead(200)
        res.write(payload.subarray(0, 16 * 1024))
        slowTimer = setTimeout(() => {
          if (!res.destroyed) res.end(payload.subarray(16 * 1024))
        }, 5000)
        slowTimer.unref()
        req.on('close', () => {
          if (slowTimer) clearTimeout(slowTimer)
        })
        return
      }
      const slice = payload.subarray(start)
      res.setHeader('Content-Range', `bytes ${start}-${payload.length - 1}/${payload.length}`)
      res.setHeader('Content-Length', String(slice.length))
      res.writeHead(206)
      res.end(slice)
    })

    try {
      await withTempDir(async (dir) => {
        const dl = new ResumableDownloader({ cacheDir: dir, pollIntervalMs: 30, retryBaseDelayMs: 10, allowLocalHttp: true })
        const ac = new AbortController()
        let cancelled = false

        const progressPromise = dl.download({
          id: 'cancel_pkg',
          cliId: 'goose',
          url: srv.url('/goose.zip'),
          targetFileName: 'goose.zip',
          expectedSha256: sha256,
          signal: ac.signal,
          onProgress: (p) => {
            if (!cancelled && p.downloadedBytes > 0) {
              cancelled = true
              ac.abort()
            }
          }
        })

        // Fallback abort in case curl buffers before poll tick
        const fallback = setTimeout(() => {
          if (!cancelled) {
            cancelled = true
            ac.abort()
          }
        }, 250)
        fallback.unref()

        await assert.rejects(progressPromise, (err) => err instanceof DownloadCancelledError)
        clearTimeout(fallback)

        const cacheAfterCancel = await dl.listCache()
        assert.equal(cacheAfterCancel.length, 1)
        assert.equal(cacheAfterCancel[0].kind, 'partial')
        assert.ok(cacheAfterCancel[0].bytes > 0)

        // Now resume to completion
        const resumed = await dl.download({
          id: 'cancel_pkg',
          cliId: 'goose',
          url: srv.url('/goose.zip'),
          targetFileName: 'goose.zip',
          expectedSha256: sha256
        })
        assert.equal(resumed.bytes, payload.length)
        assert.equal(resumed.sha256, sha256)
      })
    } finally {
      if (slowTimer) clearTimeout(slowTimer)
      await srv.close()
    }
  })

  test('checksum failure removes corrupt .part and clearCache enforces path containment', async () => {
    const payload = Buffer.from('corrupt-payload-data')
    const srv = await startRangeServer((req, res) => {
      res.setHeader('ETag', '"bad-hash"')
      res.setHeader('Content-Length', String(payload.length))
      res.writeHead(200)
      if (req.method === 'HEAD') res.end()
      else res.end(payload)
    })

    try {
      await withTempDir(async (dir) => {
        const dl = new ResumableDownloader({ cacheDir: dir, pollIntervalMs: 30, retryBaseDelayMs: 10, allowLocalHttp: true })
        await assert.rejects(
          dl.download({
            id: 'bad_sha',
            cliId: 'grok',
            url: srv.url('/bad'),
            expectedSha256: '0'.repeat(64)
          }),
          /SHA-256 verification failed/
        )
        assert.deepEqual(await dl.listCache(), [])

        // Path traversal rejected
        await assert.rejects(dl.clearCache({ ids: ['../outside.txt'] }), /Unsafe cache file name/)

        // Stray unsafe filename does not break listCache, and clearAll removes orphaned .meta.json
        await fs.writeFile(path.join(dir, 'stray file with spaces.txt'), 'ignore')
        await fs.writeFile(path.join(dir, 'valid.part'), 'abc')
        await fs.writeFile(
          path.join(dir, 'orphan.meta.json'),
          JSON.stringify({ id: 'orphan', cliId: 'grok', fileName: 'orphan.bin' })
        )
        const listed = await dl.listCache()
        assert.equal(listed.length, 1)
        assert.equal(listed[0].fileName, 'valid.part')

        await dl.clearCache({ clearAll: true })
        const remaining = await fs.readdir(dir)
        assert.equal(remaining.includes('orphan.meta.json'), false)
        assert.equal(remaining.includes('valid.part'), false)
      })
    } finally {
      await srv.close()
    }
  })

  test('enforces strict HTTPS public hosts by default and passes curl --proto =https --proto-redir =https', async () => {
    for (const bad of [
      'http://downloads.cursor.com/setup.exe',
      'http://127.0.0.1:8080/setup.exe',
      'file:///C:/Windows/System32/calc.exe',
      'javascript:alert(1)',
      'https://127.0.0.1/setup.exe',
      'https://localhost/setup.exe',
      'https://localhost./setup.exe',
      'https://[::1]/setup.exe',
      'https://[::ffff:127.0.0.1]/setup.exe',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.5/setup.exe',
      'https://192.168.1.10/setup.exe',
      'https://172.16.0.1/setup.exe',
      'https://metadata/setup.exe',
      'https://user:pass@downloads.cursor.com/setup.exe'
    ]) {
      assert.throws(() => validateDownloadUrl(bad))
    }

    assert.equal(
      validateDownloadUrl('https://downloads.cursor.com/setup.exe'),
      'https://downloads.cursor.com/setup.exe'
    )

    await withTempDir(async (dir) => {
      const seenCurlArgs: (readonly string[])[] = []
      const payload = Buffer.from('MZ-https-only')
      const dl = new ResumableDownloader({
        cacheDir: dir,
        runCurl: async (args) => {
          seenCurlArgs.push(args)
          if (args.includes('--head')) {
            return {
              exitCode: 0,
              stdout: `HTTP/1.1 200 OK\r\nContent-Length: ${payload.length}\r\nETag: "ok"\r\n\r\n`,
              stderr: ''
            }
          }
          const outIdx = args.indexOf('--output')
          if (outIdx >= 0) await fs.writeFile(args[outIdx + 1], payload)
          return { exitCode: 0, stdout: '', stderr: '' }
        }
      })

      await assert.rejects(
        dl.download({
          id: 'bad_local',
          cliId: 'cursor',
          url: 'http://127.0.0.1:9999/setup.exe'
        }),
        /Unsupported or insecure download protocol/i
      )

      const ok = await dl.download({
        id: 'good_https',
        cliId: 'cursor',
        url: 'https://downloads.cursor.com/setup.exe',
        targetFileName: 'cursor-1.0.0-installer.exe'
      })
      assert.equal(ok.bytes, payload.length)
      assert.ok(seenCurlArgs.length >= 2)
      for (const args of seenCurlArgs) {
        const protoIdx = args.indexOf('--proto')
        const redirIdx = args.indexOf('--proto-redir')
        assert.ok(protoIdx >= 0 && args[protoIdx + 1] === '=https')
        assert.ok(redirIdx >= 0 && args[redirIdx + 1] === '=https')
      }
    })
  })
})
