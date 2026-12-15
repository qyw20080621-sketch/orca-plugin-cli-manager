import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import { ResumableDownloader } from './core/downloader.ts'
import * as main from './worker.ts'
import { setWorkerEngineDepsForTest } from './worker.ts'

function assertStrictJson(value: unknown, pathLabel = 'root'): void {
  assert.notEqual(value, undefined, `${pathLabel} must not be undefined`)
  if (value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertStrictJson(value[i], `${pathLabel}[${i}]`)
    }
    return
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    assert.notEqual(v, undefined, `${pathLabel}.${k} must not be undefined`)
    assertStrictJson(v, `${pathLabel}.${k}`)
  }
}

let tempDir: string | null = null

afterEach(async () => {
  setWorkerEngineDepsForTest(null)
  if (tempDir) {
    await fs.rm(tempDir, { recursive: true, force: true })
    tempDir = null
  }
})

test('worker RPC handlers validate inputs, persist settings, emit events, and return strict JSON', async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-cli-worker-'))
  const cacheDir = path.join(tempDir, 'cache')

  let npmListCalls = 0
  setWorkerEngineDepsForTest(() => ({
    downloader: new ResumableDownloader({ cacheDir }),
    detectSystemProxy: async () => ({
      enabled: true,
      proxyUrl: 'http://127.0.0.1:10808',
      source: 'windows-registry'
    }),
    adapterDeps: {
      platform: 'win32',
      arch: 'x64',
      homeDir: tempDir!,
      env: {},
      execFile: async (file, args) => {
        if (file === 'npm.cmd' && args[0] === 'list') {
          npmListCalls += 1
          return {
            exitCode: 0,
            stdout: JSON.stringify({ dependencies: { '@openai/codex': { version: '0.177.0' } } }),
            stderr: ''
          }
        }
        return { exitCode: 1, stdout: '', stderr: '' }
      },
      fetch: async (url) => {
        const data = url.includes('codex')
          ? { version: '0.178.0' }
          : { version: '1.0.0', info: { version: '1.0.0' }, tag_name: 'v1.0.0', assets: [] }
        const text = JSON.stringify(data)
        return {
          ok: true,
          status: 200,
          json: async () => data,
          text: async () => text
        }
      }
    }
  }))

  const host = mockHost()
  const worker = await mountWorker(main, { host })

  const state = await worker.request('cli.getState')
  assertStrictJson(state, 'cli.getState')
  assert.equal(state.items.length, 24)
  assert.equal(state.systemProxy.proxyUrl, 'http://127.0.0.1:10808')
  const coldCodex = state.items.find((i) => i.id === 'codex')
  assert.equal(coldCodex?.installed, true)
  assert.equal(coldCodex?.installedVersion, '0.177.0')
  assert.equal(npmListCalls, 1)
  assert.equal(worker.posts.some((p) => p.event === 'cli.state.changed'), false)

  // Second cli.getState reuses cached scan without re-running scanAllCatalog
  const cachedState = await worker.request('cli.getState')
  assert.equal(cachedState.items.find((i) => i.id === 'codex')?.installed, true)
  assert.equal(npmListCalls, 1)

  const scanned = await worker.request('cli.scanInstalled')
  assertStrictJson(scanned, 'cli.scanInstalled')
  assert.equal(npmListCalls, 2)
  const codex = scanned.items.find((i) => i.id === 'codex')
  assert.equal(codex?.installed, true)
  assert.equal(codex?.installedVersion, '0.177.0')

  const checked = await worker.request('cli.checkUpdates', { cliIds: ['codex'] })
  assertStrictJson(checked, 'cli.checkUpdates')
  assert.equal(checked.checkedCount, 1)
  assert.equal(checked.updatesFound, 1)

  const saved = await worker.request('cli.saveSettings', {
    mode: 'custom',
    customProxyUrl: 'socks5://127.0.0.1:10808',
    npmMirror: 'npmmirror',
    perCliProxy: { qoder: 'direct' }
  })
  assertStrictJson(saved, 'cli.saveSettings')
  assert.equal(saved.settings.mode, 'custom')
  assert.equal(saved.settings.npmMirror, 'npmmirror')
  assert.ok(host.data().storage.cli_manager_settings_v1)

  const preview = await worker.request('cli.getCommandPreview', {
    cliId: 'codex',
    action: 'update'
  })
  assertStrictJson(preview, 'cli.getCommandPreview')
  assert.ok(preview.powershell.includes('https://registry.npmmirror.com'))

  const probe = await worker.request('cli.testProxy')
  assertStrictJson(probe, 'cli.testProxy')
  assert.equal(probe.proxyUrl, 'socks5://127.0.0.1:10808')
  assert.equal(probe.results.length, 4)

  const cacheList = await worker.request('cli.listCache')
  assertStrictJson(cacheList, 'cli.listCache')
  assert.deepEqual(cacheList.cache, [])

  const cleared = await worker.request('cli.clearCache', { clearAll: true })
  assertStrictJson(cleared, 'cli.clearCache')
  assert.equal(cleared.removedCount, 0)

  const cancelMissing = await worker.request('cli.cancelJob', { jobId: 'missing' })
  assertStrictJson(cancelMissing, 'cli.cancelJob')
  assert.equal(cancelMissing.cancelled, false)

  // Error code propagation checks
  await assert.rejects(
    worker.request('cli.startAction', { cliId: 'orca-opencode', action: 'uninstall' }),
    (err: unknown) => (err as { code?: string })?.code === 'not_permitted'
  )
  await assert.rejects(
    worker.request('cli.saveSettings', { customProxyUrl: 'http://bad\nproxy' }),
    (err: unknown) => (err as { code?: string })?.code === 'invalid_params'
  )

  assert.ok(worker.posts.some((p) => p.event === 'cli.state.changed'))
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worker cli.checkUpdates auto-scans on cold start so installed updates are counted', async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-cli-worker-cold-check-'))
  const cacheDir = path.join(tempDir, 'cache')

  setWorkerEngineDepsForTest(() => ({
    downloader: new ResumableDownloader({ cacheDir }),
    detectSystemProxy: async () => ({
      enabled: false,
      proxyUrl: null,
      source: 'none'
    }),
    adapterDeps: {
      platform: 'win32',
      arch: 'x64',
      homeDir: tempDir!,
      env: {},
      execFile: async (file, args) => {
        if (file === 'npm.cmd' && args[0] === 'list') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ dependencies: { '@openai/codex': { version: '0.177.0' } } }),
            stderr: ''
          }
        }
        return { exitCode: 1, stdout: '', stderr: '' }
      },
      fetch: async (url) => {
        const data = url.includes('codex')
          ? { version: '0.178.0' }
          : { version: '1.0.0', info: { version: '1.0.0' }, tag_name: 'v1.0.0', assets: [] }
        const text = JSON.stringify(data)
        return {
          ok: true,
          status: 200,
          json: async () => data,
          text: async () => text
        }
      }
    }
  }))

  const host = mockHost()
  const worker = await mountWorker(main, { host })
  const checked = await worker.request('cli.checkUpdates', { cliIds: ['codex'] })
  assertStrictJson(checked, 'cli.checkUpdates')
  assert.equal(checked.checkedCount, 1)
  assert.equal(checked.updatesFound, 1)
  const codex = checked.state.items.find((i) => i.id === 'codex')
  assert.equal(codex?.installed, true)
  assert.equal(codex?.status, 'update-available')
  await worker.deactivate()
})
