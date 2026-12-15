import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, describe, test } from 'orca/testing'
import {
  type AdapterDeps,
  type ExecResult,
  type FetchResponseLike,
  findBinaryOnPath,
  resolveNpmInstallPlan,
  resolveWindowsCommandInvocation,
  selectGithubReleaseAsset
} from './adapters.ts'
import { CLI_CATALOG } from './catalog.ts'
import { ResumableDownloader } from './downloader.ts'
import { CliManagerEngine } from './engine.ts'
import { PluginActionError } from './json.ts'
import { DEFAULT_PROXY_SETTINGS, resolveEffectiveProxy } from './proxy.ts'

async function withTempHome<T>(fn: (homeDir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-cli-eng-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

function makeJsonResponse(data: unknown, status = 200): FetchResponseLike {
  const textBody = JSON.stringify(data)
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return data
    },
    async text() {
      return textBody
    }
  }
}

describe('CliManagerEngine, catalog, and 4-category adapters', () => {
  test('catalog contains 24 CLIs across all 4 categories', () => {
    const counts = { native: 0, npm: 0, uv: 0, desktop: 0 }
    for (const item of CLI_CATALOG) {
      counts[item.category] += 1
    }
    assert.equal(counts.native, 3)
    assert.equal(counts.npm, 15)
    assert.equal(counts.uv, 2)
    assert.equal(counts.desktop, 4)
    assert.equal(CLI_CATALOG.length, 24)
  })

  test('scans npm (including VS Code copilot-shim non-installed), uv, grok, and desktop read-only dirs', async () => {
    await withTempHome(async (homeDir) => {
      const localAppData = path.join(homeDir, 'LocalAppData')
      const appData = path.join(homeDir, 'AppData')

      // Seed desktop dirs (cursor + orca-opencode)
      await fs.mkdir(path.join(localAppData, 'Programs', 'cursor', 'resources', 'app'), {
        recursive: true
      })
      await fs.writeFile(
        path.join(localAppData, 'Programs', 'cursor', 'resources', 'app', 'package.json'),
        JSON.stringify({ version: '1.2.3' })
      )
      const orcaOpenCodeDir = path.join(appData, 'orca', 'agent-runtimes', 'opencode')
      await fs.mkdir(orcaOpenCodeDir, { recursive: true })
      await fs.writeFile(path.join(orcaOpenCodeDir, 'package.json'), JSON.stringify({ version: '0.9.1' }))

      // Seed grok version.json
      await fs.mkdir(path.join(homeDir, '.grok'), { recursive: true })
      await fs.writeFile(path.join(homeDir, '.grok', 'version.json'), JSON.stringify({ version: '0.4.0' }))

      const dl = new ResumableDownloader({ cacheDir: path.join(homeDir, 'cache') })
      const engine = new CliManagerEngine({
        downloader: dl,
        detectSystemProxy: async () => ({
          enabled: true,
          proxyUrl: 'http://127.0.0.1:10808',
          source: 'windows-registry'
        }),
        adapterDeps: {
          platform: 'win32',
          arch: 'x64',
          homeDir,
          env: {
            LOCALAPPDATA: localAppData,
            APPDATA: appData
          },
          execFile: async (file, args): Promise<ExecResult> => {
            if (file === 'npm.cmd' && args[0] === 'list') {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  dependencies: {
                    '@openai/codex': { version: '0.177.0' },
                    '@anthropic-ai/claude-code': { version: '1.0.5' }
                  }
                }),
                stderr: ''
              }
            }
            if (file === 'uv.exe' && args[0] === 'tool' && args[1] === 'list') {
              return {
                exitCode: 0,
                stdout: 'aider-chat v0.82.0\n- aider.exe\n',
                stderr: ''
              }
            }
            if (file === 'where.exe') {
              if (args[0] === 'copilot') {
                return {
                  exitCode: 0,
                  stdout: 'C:\\Users\\Admin\\AppData\\Local\\Programs\\Microsoft VS Code\\copilot-shim\\copilot.cmd\r\n',
                  stderr: ''
                }
              }
              if (args[0] === 'codex') {
                return { exitCode: 0, stdout: 'C:\\npm\\codex.cmd\r\n', stderr: '' }
              }
              return { exitCode: 1, stdout: '', stderr: '' }
            }
            if (file.includes('copilot-shim')) {
              return {
                exitCode: 1,
                stdout: '',
                stderr: 'GitHub Copilot CLI was not found on your PATH.'
              }
            }
            return { exitCode: 1, stdout: '', stderr: '' }
          },
          fetch: async () => makeJsonResponse({}, 404)
        }
      })

      const state = await engine.scanInstalled()
      const byId = new Map(state.items.map((i) => [i.id, i]))

      assert.equal(byId.get('codex')?.installed, true)
      assert.equal(byId.get('codex')?.installedVersion, '0.177.0')
      assert.equal(byId.get('claude')?.installed, true)

      // VS Code fake copilot-shim must be marked NOT installed
      assert.equal(byId.get('copilot')?.installed, false)
      assert.equal(byId.get('copilot')?.installedVersion, null)
      assert.equal(byId.get('copilot')?.installedPath, null)

      // uv tool
      assert.equal(byId.get('aider')?.installed, true)
      assert.equal(byId.get('aider')?.installedVersion, '0.82.0')
      assert.equal(byId.get('kimi')?.installed, false)

      // grok
      assert.equal(byId.get('grok')?.installed, true)
      assert.equal(byId.get('grok')?.installedVersion, '0.4.0')

      // Desktop read-only items
      assert.equal(byId.get('cursor')?.installed, true)
      assert.equal(byId.get('cursor')?.installedVersion, '1.2.3')
      assert.equal(byId.get('cursor')?.status, 'app-managed')
      assert.equal(byId.get('cursor')?.readOnly, true)

      assert.equal(byId.get('orca-opencode')?.installed, true)
      assert.equal(byId.get('orca-opencode')?.installedVersion, '0.9.1')
      assert.equal(byId.get('orca-opencode')?.status, 'app-managed')

      // Desktop mutating action blocked
      await assert.rejects(
        engine.startAction({ cliId: 'orca-opencode', action: 'update' }),
        (err) => err instanceof PluginActionError && err.code === 'not_permitted'
      )
    })
  })

  test('npm two-stage optionalDependency alias resolution and resumable download + install', async () => {
    const mainBuf = Buffer.from('fake-codex-main-tarball')
    const winBuf = Buffer.from('fake-codex-win32-x64-binary-tarball')
    const mainSri = `sha512-${createHash('sha512').update(mainBuf).digest('base64')}`
    const winSri = `sha512-${createHash('sha512').update(winBuf).digest('base64')}`

    const srv = http.createServer((req, res) => {
      const body = req.url === '/codex-win32.tgz' ? winBuf : mainBuf
      res.setHeader('ETag', `"${req.url}"`)
      res.setHeader('Content-Length', String(body.length))
      res.writeHead(200)
      if (req.method === 'HEAD') res.end()
      else res.end(body)
    })
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
    const port = (srv.address() as { port: number }).port
    const baseUrl = `http://127.0.0.1:${port}`

    try {
      await withTempHome(async (homeDir) => {
        const globalRoot = path.join(homeDir, 'global_node_modules')
        await fs.mkdir(globalRoot, { recursive: true })

        const dl = new ResumableDownloader({
          cacheDir: path.join(homeDir, 'cache'),
          pollIntervalMs: 30,
          retryBaseDelayMs: 10
        })

        const execCalls: { file: string; args: readonly string[]; env?: NodeJS.ProcessEnv }[] = []

        const adapterDeps: AdapterDeps = {
          platform: 'win32',
          arch: 'x64',
          homeDir,
          env: {},
          downloader: dl,
          execFile: async (file, args, opts) => {
            execCalls.push({ file, args, env: opts?.env })
            if (file === 'npm.cmd' && args[0] === 'root') {
              return { exitCode: 0, stdout: globalRoot, stderr: '' }
            }
            if (file === 'npm.cmd' && args[0] === 'install') {
              return { exitCode: 0, stdout: 'added 1 package', stderr: '' }
            }
            if (file === 'tar.exe') {
              // Simulate extraction into destDir
              const cIdx = args.indexOf('-C')
              const destDir = cIdx >= 0 ? args[cIdx + 1] : ''
              if (destDir) {
                await fs.mkdir(destDir, { recursive: true })
                await fs.writeFile(path.join(destDir, 'codex.exe'), 'ok')
              }
              return { exitCode: 0, stdout: '', stderr: '' }
            }
            if (file === 'where.exe') {
              return { exitCode: 0, stdout: 'C:\\npm\\codex.cmd\r\n', stderr: '' }
            }
            return { exitCode: 1, stdout: '', stderr: '' }
          },
          fetch: async (url) => {
            if (url.includes('@openai%2Fcodex/0.177.4-win32-x64')) {
              return makeJsonResponse({
                name: '@openai/codex',
                version: '0.177.4-win32-x64',
                os: ['win32'],
                cpu: ['x64'],
                dist: {
                  tarball: `${baseUrl}/codex-win32.tgz`,
                  integrity: winSri
                }
              })
            }
            if (url.includes('@openai%2Fcodex/latest')) {
              return makeJsonResponse({
                name: '@openai/codex',
                version: '0.177.4',
                dist: {
                  tarball: `${baseUrl}/codex-main.tgz`,
                  integrity: mainSri
                },
                optionalDependencies: {
                  '@openai/codex-win32-x64': 'npm:@openai/codex@0.177.4-win32-x64',
                  '@openai/codex-darwin-arm64': 'npm:@openai/codex@0.177.4-darwin-arm64'
                }
              })
            }
            return makeJsonResponse({}, 404)
          }
        }

        const proxy = resolveEffectiveProxy(
          'codex',
          DEFAULT_PROXY_SETTINGS,
          { enabled: true, proxyUrl: 'http://127.0.0.1:10808', source: 'windows-registry' }
        )

        const plan = await resolveNpmInstallPlan(
          '@openai/codex',
          'latest',
          'https://registry.npmjs.org',
          proxy,
          adapterDeps
        )
        assert.equal(plan.main.version, '0.177.4')
        assert.equal(plan.optionalArtifacts.length, 1)
        assert.equal(plan.optionalArtifacts[0].depName, '@openai/codex-win32-x64')
        assert.equal(plan.optionalArtifacts[0].packageName, '@openai/codex')

        const engine = new CliManagerEngine({
          downloader: dl,
          detectSystemProxy: async () => ({
            enabled: true,
            proxyUrl: 'http://127.0.0.1:10808',
            source: 'windows-registry'
          }),
          adapterDeps
        })

        const { job } = await engine.startAction({ cliId: 'codex', action: 'install' })
        const finalJob = await engine.waitForJob(job.jobId)
        assert.equal(finalJob?.status, 'completed')

        const npmInstall = execCalls.find((c) => c.file === 'npm.cmd' && c.args[0] === 'install')
        assert.ok(npmInstall)
        assert.ok(npmInstall.args.includes('--fetch-retries=5'))
        assert.ok(npmInstall.args.includes('--prefer-offline'))
        assert.ok(npmInstall.args.includes('--omit=optional'))
        assert.ok(npmInstall.args.some((a) => a.endsWith('.tgz')))
        assert.equal(npmInstall.env?.npm_config_proxy, 'http://127.0.0.1:10808')

        // Verify optional tarball was extracted into nested node_modules
        const extractedMarker = path.join(
          globalRoot,
          '@openai',
          'codex',
          'node_modules',
          '@openai',
          'codex-win32-x64',
          'codex.exe'
        )
        assert.equal(await fs.readFile(extractedMarker, 'utf8'), 'ok')
      })
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  })

  test('Grok cleans 0-byte .tmp files, falls back to GCS, verifies SHA-256, and swaps with .old backup', async () => {
    const newGrokExe = Buffer.from('MZ-new-grok-binary-v0.5.0')
    const newSha256 = createHash('sha256').update(newGrokExe).digest('hex')

    const srv = http.createServer((req, res) => {
      res.setHeader('ETag', '"grok-050"')
      res.setHeader('Content-Length', String(newGrokExe.length))
      res.writeHead(200)
      if (req.method === 'HEAD') res.end()
      else res.end(newGrokExe)
    })
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
    const port = (srv.address() as { port: number }).port

    try {
      await withTempHome(async (homeDir) => {
        const downloadsDir = path.join(homeDir, '.grok', 'downloads')
        const binDir = path.join(homeDir, '.grok', 'bin')
        await fs.mkdir(downloadsDir, { recursive: true })
        await fs.mkdir(binDir, { recursive: true })

        // Create 0-byte .tmp and a non-zero file
        await fs.writeFile(path.join(downloadsDir, 'stuck1.tmp'), '')
        await fs.writeFile(path.join(downloadsDir, 'keep.tmp'), 'non-empty')
        await fs.writeFile(path.join(binDir, 'grok.exe'), 'old-grok-binary')

        const dl = new ResumableDownloader({ cacheDir: path.join(homeDir, 'cache') })
        const engine = new CliManagerEngine({
          downloader: dl,
          detectSystemProxy: async () => ({
            enabled: true,
            proxyUrl: 'http://alice:secret@127.0.0.1:10808',
            source: 'windows-registry'
          }),
          adapterDeps: {
            platform: 'win32',
            arch: 'x64',
            homeDir,
            env: {},
            fetch: async (url) => {
              if (url.startsWith('https://x.ai/cli')) {
                return makeJsonResponse({}, 503)
              }
              if (url.includes('storage.googleapis.com/grok-build-public-artifacts/cli/alpha/manifest.json')) {
                return makeJsonResponse({
                  version: '0.5.0-alpha.1',
                  platforms: {
                    'windows-x64': {
                      url: `http://127.0.0.1:${port}/grok-windows-x64.exe`,
                      sha256: newSha256
                    }
                  }
                })
              }
              return makeJsonResponse({}, 404)
            },
            execFile: async () => ({ exitCode: 1, stdout: '', stderr: '' })
          }
        })

        const { job } = await engine.startAction({
          cliId: 'grok',
          action: 'install',
          channel: 'alpha'
        })
        assert.equal(job.proxyUsed, 'http://***@127.0.0.1:10808')

        const finalJob = await engine.waitForJob(job.jobId)
        assert.equal(finalJob?.status, 'completed')

        // 0-byte .tmp cleaned, non-empty preserved
        const dlFiles = await fs.readdir(downloadsDir)
        assert.deepEqual(dlFiles, ['keep.tmp'])

        // .old backup and new binary swapped
        assert.equal(await fs.readFile(path.join(binDir, 'grok.exe.old'), 'utf8'), 'old-grok-binary')
        assert.equal((await fs.readFile(path.join(binDir, 'grok.exe'))).equals(newGrokExe), true)
      })
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  })

  test('validates inputs, blocks bad versions/channels/prototype keys, and redacts command previews & proxy tests', async () => {
    await withTempHome(async (homeDir) => {
      const dl = new ResumableDownloader({ cacheDir: path.join(homeDir, 'cache') })
      const engine = new CliManagerEngine({
        downloader: dl,
        detectSystemProxy: async () => ({
          enabled: true,
          proxyUrl: 'http://user:topsecret@127.0.0.1:10808',
          source: 'windows-registry'
        }),
        adapterDeps: {
          platform: 'win32',
          arch: 'x64',
          homeDir,
          env: {},
          execFile: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
          fetch: async () => makeJsonResponse({}, 200)
        }
      })

      // Input validations
      await assert.rejects(
        engine.startAction({ cliId: 'nonexistent', action: 'install' }),
        (err) => err instanceof PluginActionError && err.code === 'invalid_params'
      )
      await assert.rejects(
        engine.startAction({ cliId: 'codex', action: 'install', version: '1.0.0; rm -rf /' }),
        (err) => err instanceof PluginActionError && err.code === 'invalid_params'
      )
      await assert.rejects(
        engine.startAction({ cliId: 'codex', action: 'install', channel: 'alpha' }),
        (err) => err instanceof PluginActionError && err.code === 'invalid_params'
      )
      await assert.rejects(
        engine.saveSettings({ customProxyUrl: 'ftp://127.0.0.1:21' }),
        (err) => err instanceof PluginActionError && err.code === 'invalid_params'
      )
      const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}')
      await assert.rejects(
        engine.saveSettings(protoPayload),
        (err) => err instanceof PluginActionError && err.code === 'invalid_params'
      )

      // Command preview redacts credentials
      const preview = await engine.getCommandPreview({
        cliId: 'aider',
        action: 'install',
        version: '0.82.0'
      })
      assert.equal(preview.powershell.includes('topsecret'), false)
      assert.equal(preview.bash.includes('topsecret'), false)
      assert.ok(preview.powershell.includes('http://***@127.0.0.1:10808'))
      assert.ok(preview.bash.includes('aider-chat==0.82.0'))

      // testProxy redacts credentials
      const probe = await engine.testProxy({
        customProxyUrl: 'http://bob:hunter2@127.0.0.1:10808'
      })
      assert.equal(probe.proxyUrl, 'http://***@127.0.0.1:10808')
      assert.equal(probe.results.length, 4)

      // Cache list & clear
      await fs.mkdir(dl.cacheDir, { recursive: true })
      await fs.writeFile(path.join(dl.cacheDir, 'grok__stable.part'), 'partial-bytes')
      const listed = await engine.listCache()
      assert.equal(listed.cache.length, 1)
      assert.equal(listed.cache[0].kind, 'partial')

      await assert.rejects(
        engine.clearCache({ ids: ['../../etc/passwd'] }),
        (err) => err instanceof PluginActionError && err.code === 'invalid_params'
      )

      const cleared = await engine.clearCache({ ids: ['grok__stable.part'] })
      assert.equal(cleared.removedCount, 1)
      assert.equal(cleared.freedBytes, 'partial-bytes'.length)
      assert.equal(cleared.cache.length, 0)
    })
  })

  test('uv tool install/uninstall, GitHub release asset selection, and duplicate job conflict', async () => {
    // GitHub release asset selection
    const assets = [
      { name: 'opencode-darwin-arm64.tar.gz', browser_download_url: 'https://example.com/mac.tgz' },
      { name: 'opencode-windows-x64.zip', browser_download_url: 'https://example.com/win.zip', digest: 'sha256:abcd' },
      { name: 'checksums.txt', browser_download_url: 'https://example.com/sums.txt' }
    ]
    assert.equal(selectGithubReleaseAsset(assets, 'win32', 'x64')?.name, 'opencode-windows-x64.zip')
    assert.equal(selectGithubReleaseAsset(assets, 'darwin', 'arm64')?.name, 'opencode-darwin-arm64.tar.gz')

    await withTempHome(async (homeDir) => {
      const uvCalls: { args: readonly string[]; env?: NodeJS.ProcessEnv }[] = []
      const dl = new ResumableDownloader({ cacheDir: path.join(homeDir, 'cache') })
      const engine = new CliManagerEngine({
        downloader: dl,
        detectSystemProxy: async () => ({
          enabled: true,
          proxyUrl: 'http://127.0.0.1:10808',
          source: 'windows-registry'
        }),
        adapterDeps: {
          platform: 'win32',
          arch: 'x64',
          homeDir,
          env: {},
          execFile: async (file, args, opts) => {
            if (file === 'uv.exe' && args[0] === 'tool' && args[1] === 'install') {
              uvCalls.push({ args, env: opts?.env })
              // Simulate slow uv install so we can also test duplicate active job conflict
              await new Promise((r) => setTimeout(r, 40))
              return { exitCode: 0, stdout: 'Installed aider-chat v0.83.0', stderr: '' }
            }
            if (file === 'uv.exe' && args[0] === 'tool' && args[1] === 'list') {
              return { exitCode: 0, stdout: 'aider-chat v0.83.0\n', stderr: '' }
            }
            if (file === 'uv.exe' && args[0] === 'tool' && args[1] === 'uninstall') {
              return { exitCode: 0, stdout: 'Uninstalled', stderr: '' }
            }
            return { exitCode: 1, stdout: '', stderr: '' }
          },
          fetch: async () => makeJsonResponse({ info: { version: '0.83.0' } }, 200)
        }
      })

      const { job } = await engine.startAction({ cliId: 'aider', action: 'install' })
      await assert.rejects(
        engine.startAction({ cliId: 'aider', action: 'update' }),
        (err) => err instanceof PluginActionError && err.code === 'conflict'
      )

      const settled = await engine.waitForJob(job.jobId)
      assert.equal(settled?.status, 'completed')
      assert.equal(uvCalls.length, 1)
      assert.equal(uvCalls[0].env?.UV_HTTP_TIMEOUT, '120')
      assert.equal(uvCalls[0].env?.HTTPS_PROXY, 'http://127.0.0.1:10808')
      assert.ok(uvCalls[0].args.includes('--index-url'))

      const un = await engine.startAction({ cliId: 'aider', action: 'uninstall' })
      const settledUn = await engine.waitForJob(un.job.jobId)
      assert.equal(settledUn?.status, 'completed')
    })
  })

  test('Windows command resolution avoids EINVAL on .cmd/npm and blocks shell metacharacters', async () => {
    await withTempHome(async (dir) => {
      // 1) npm.cmd resolves directly to node + npm-cli.js when present alongside execPath
      const fakeNodeDir = path.join(dir, 'nodejs')
      const fakeNpmCli = path.join(fakeNodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
      await fs.mkdir(path.dirname(fakeNpmCli), { recursive: true })
      await fs.writeFile(fakeNpmCli, '// npm-cli')
      const fakeNodeExe = path.join(fakeNodeDir, 'node.exe')
      await fs.writeFile(fakeNodeExe, '')

      const npmInv = resolveWindowsCommandInvocation('npm.cmd', ['list', '-g', '--json'], {
        platform: 'win32',
        execPath: fakeNodeExe,
        env: {}
      })
      assert.equal(npmInv.file, fakeNodeExe)
      assert.deepEqual(npmInv.args, [fakeNpmCli, 'list', '-g', '--json'])
      assert.equal(npmInv.windowsVerbatimArguments, false)

      // 2) npm-generated .cmd shim resolves directly to node + target script
      const npmBinDir = path.join(dir, 'npm')
      const targetScript = path.join(npmBinDir, 'node_modules', 'openclaw', 'openclaw.mjs')
      await fs.mkdir(path.dirname(targetScript), { recursive: true })
      await fs.writeFile(targetScript, '// openclaw')
      const shimCmd = path.join(npmBinDir, 'openclaw.cmd')
      await fs.writeFile(
        shimCmd,
        '@ECHO off\r\nendLocal & "%_prog%"  "%dp0%\\node_modules\\openclaw\\openclaw.mjs" %*\r\n'
      )

      const shimInv = resolveWindowsCommandInvocation(shimCmd, ['--version'], {
        platform: 'win32',
        execPath: fakeNodeExe,
        env: {}
      })
      assert.equal(shimInv.file, fakeNodeExe)
      assert.deepEqual(shimInv.args, [targetScript, '--version'])

      // 3) Generic .cmd falls back to ComSpec with strict metacharacter rejection
      const customCmd = path.join(dir, 'custom tool.cmd')
      await fs.writeFile(customCmd, '@echo ok\r\n')
      const cmdInv = resolveWindowsCommandInvocation(customCmd, ['--version'], {
        platform: 'win32',
        execPath: fakeNodeExe,
        comSpec: 'C:\\Windows\\System32\\cmd.exe',
        env: {}
      })
      assert.equal(cmdInv.file, 'C:\\Windows\\System32\\cmd.exe')
      assert.equal(cmdInv.windowsVerbatimArguments, true)
      assert.equal(cmdInv.args[0], '/d')
      assert.equal(cmdInv.args[1], '/s')
      assert.equal(cmdInv.args[2], '/c')

      for (const dangerous of ['foo&calc', 'foo|whoami', '%TEMP%', 'a>b', 'a"b', 'a\nb']) {
        assert.throws(
          () =>
            resolveWindowsCommandInvocation(customCmd, [dangerous], {
              platform: 'win32',
              execPath: fakeNodeExe,
              env: {}
            }),
          (err) => err instanceof PluginActionError && err.code === 'invalid_params'
        )
      }
    })
  })

  test('Windows binary ranking, desktop version files/subdirs, Grok x.ai/cli/stable pointer, and state proxy redaction', async () => {
    await withTempHome(async (homeDir) => {
      const localAppData = path.join(homeDir, 'LocalAppData')
      const appData = path.join(homeDir, 'AppData')

      // Antigravity plain text `version` file + orca-opencode versioned subdir `2.5.1`
      await fs.mkdir(path.join(localAppData, 'Programs', 'antigravity'), { recursive: true })
      await fs.writeFile(path.join(localAppData, 'Programs', 'antigravity', 'version'), '44.9.1\n')
      await fs.mkdir(path.join(appData, 'orca', 'agent-runtimes', 'opencode', '2.5.1'), {
        recursive: true
      })

      const dl = new ResumableDownloader({ cacheDir: path.join(homeDir, 'cache') })
      const deps: AdapterDeps = {
        platform: 'win32',
        arch: 'x64',
        homeDir,
        env: { LOCALAPPDATA: localAppData, APPDATA: appData },
        downloader: dl,
        execFile: async (file, args) => {
          if (file === 'where.exe' && args[0] === 'openclaw') {
            return {
              exitCode: 0,
              stdout:
                'C:\\Users\\Admin\\AppData\\Roaming\\npm\\openclaw\r\nC:\\Users\\Admin\\AppData\\Roaming\\npm\\openclaw.cmd\r\n',
              stderr: ''
            }
          }
          if (file === 'where.exe' && args[0] === 'copilot') {
            return {
              exitCode: 0,
              stdout:
                'C:\\VSCode\\bin\\copilot-shim\\copilot\r\nC:\\VSCode\\bin\\copilot-shim\\copilot.exe\r\n',
              stderr: ''
            }
          }
          return { exitCode: 1, stdout: '', stderr: '' }
        },
        fetch: async (url) => {
          if (url === 'https://x.ai/cli/stable') {
            return {
              ok: true,
              status: 200,
              json: async () => ({}),
              text: async () => '1.0.112\n'
            }
          }
          return makeJsonResponse({}, 404)
        }
      }

      // where.exe prefers .cmd over extensionless bash shim on Windows
      const openclawBin = await findBinaryOnPath(['openclaw'], deps)
      assert.equal(openclawBin, 'C:\\Users\\Admin\\AppData\\Roaming\\npm\\openclaw.cmd')

      const engine = new CliManagerEngine({
        downloader: dl,
        detectSystemProxy: async () => ({
          enabled: true,
          proxyUrl: 'http://secretuser:secretpass@127.0.0.1:10808',
          source: 'env'
        }),
        adapterDeps: deps
      })

      const state = await engine.scanInstalled()
      // systemProxy in IPC state must be redacted
      assert.equal(state.systemProxy.proxyUrl, 'http://***@127.0.0.1:10808')

      const byId = new Map(state.items.map((i) => [i.id, i]))
      assert.equal(byId.get('antigravity')?.installedVersion, '44.9.1')
      assert.equal(byId.get('orca-opencode')?.installedVersion, '2.5.1')
      assert.equal(byId.get('copilot')?.installed, false)

      // Grok update check resolves official x.ai/cli/stable pointer
      const checked = await engine.checkUpdates({ cliIds: ['grok'] })
      assert.equal(checked.warnings.length, 0)
      const grokItem = checked.state.items.find((i) => i.id === 'grok')
      assert.equal(grokItem?.latestVersion, '1.0.112')

      // Reject dotted path-like prerelease version strings
      await assert.rejects(
        engine.startAction({ cliId: 'grok', action: 'install', version: '1.0.0-..bad' }),
        (err) => err instanceof PluginActionError && err.code === 'invalid_params'
      )
    })
  })

  test('cold-start getState() and checkUpdates() auto-scan once and deduplicate in-flight/cached scans', async () => {
    await withTempHome(async (homeDir) => {
      let npmListCalls = 0
      const stateChangedReasons: string[] = []
      const dl = new ResumableDownloader({ cacheDir: path.join(homeDir, 'cache') })

      const makeEngine = () =>
        new CliManagerEngine({
          downloader: dl,
          detectSystemProxy: async () => ({
            enabled: false,
            proxyUrl: null,
            source: 'none'
          }),
          events: {
            onStateChanged: (reason) => {
              stateChangedReasons.push(reason)
            }
          },
          adapterDeps: {
            platform: 'win32',
            arch: 'x64',
            homeDir,
            env: {},
            execFile: async (file, args): Promise<ExecResult> => {
              if (file === 'npm.cmd' && args[0] === 'list') {
                npmListCalls += 1
                await new Promise((r) => setTimeout(r, 25))
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({
                    dependencies: {
                      '@openai/codex': { version: '0.177.0' }
                    }
                  }),
                  stderr: ''
                }
              }
              return { exitCode: 1, stdout: '', stderr: '' }
            },
            fetch: async (url) => {
              if (url.includes('@openai%2Fcodex/latest')) {
                return makeJsonResponse({ version: '0.178.0' }, 200)
              }
              return makeJsonResponse({}, 404)
            }
          }
        })

      // 1) Concurrent cold-start getState() calls deduplicate into a single scan without emitting 'scan'
      const engine1 = makeEngine()
      const [s1, s2] = await Promise.all([engine1.getState(), engine1.getState()])
      assert.equal(npmListCalls, 1)
      assert.deepEqual(stateChangedReasons, [])
      assert.equal(s1.items.find((i) => i.id === 'codex')?.installed, true)
      assert.equal(s1.items.find((i) => i.id === 'codex')?.installedVersion, '0.177.0')
      assert.equal(s2.items.find((i) => i.id === 'codex')?.installed, true)

      // Subsequent getState() reuses cached scan without re-running scanAllCatalog
      const s3 = await engine1.getState()
      assert.equal(npmListCalls, 1)
      assert.equal(s3.items.find((i) => i.id === 'codex')?.installed, true)

      // Explicit scanInstalled() forces a fresh scan and emits 'scan'
      await engine1.scanInstalled()
      assert.equal(npmListCalls, 2)
      assert.deepEqual(stateChangedReasons, ['scan'])

      // 2) Cold-start checkUpdates() runs initial scan before comparing versions
      npmListCalls = 0
      stateChangedReasons.length = 0
      const engine2 = makeEngine()
      const checked = await engine2.checkUpdates({ cliIds: ['codex'] })
      assert.equal(npmListCalls, 1)
      assert.equal(checked.checkedCount, 1)
      assert.equal(checked.updatesFound, 1)
      assert.equal(checked.state.items.find((i) => i.id === 'codex')?.installed, true)
      assert.equal(checked.state.items.find((i) => i.id === 'codex')?.status, 'update-available')
      assert.deepEqual(stateChangedReasons, ['check'])
    })
  })
})
