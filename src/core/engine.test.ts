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
  parseAppUpdateYml,
  parseElectronUpdaterYml,
  resolveNpmInstallPlan,
  resolveWindowsCommandInvocation,
  selectGithubReleaseAsset,
  validateHttpsInstallerUrl,
  validateHttpsWebUrl
} from './adapters.ts'
import { CLI_CATALOG } from './catalog.ts'
import { ResumableDownloader } from './downloader.ts'
import { CliManagerEngine } from './engine.ts'
import { compareVersions, normalizeVersionString, PluginActionError } from './json.ts'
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
  test('catalog contains 25 CLIs across all 4 categories', () => {
    const counts = { native: 0, npm: 0, uv: 0, desktop: 0 }
    for (const item of CLI_CATALOG) {
      counts[item.category] += 1
    }
    assert.equal(counts.native, 3)
    assert.equal(counts.npm, 15)
    assert.equal(counts.uv, 2)
    assert.equal(counts.desktop, 5)
    assert.equal(CLI_CATALOG.length, 25)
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
          retryBaseDelayMs: 10,
          allowLocalHttp: true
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

        const dl = new ResumableDownloader({
          cacheDir: path.join(homeDir, 'cache'),
          allowLocalHttp: true
        })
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

      // Antigravity Electron `version` file (44.9.1) is ignored in favor of real Antigravity.exe FileVersion (2.40.1)
      const antigravityDir = path.join(localAppData, 'Programs', 'antigravity')
      const antigravityExe = path.join(antigravityDir, 'Antigravity.exe')
      await fs.mkdir(antigravityDir, { recursive: true })
      await fs.writeFile(path.join(antigravityDir, 'version'), '44.9.1\n')
      await fs.writeFile(antigravityExe, 'MZ-antigravity')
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
        execFile: async (file, args, opts) => {
          if (file === 'powershell.exe' && opts?.env?.ORCA_VERSION_EXE === antigravityExe) {
            return { exitCode: 0, stdout: '2.40.1\r\n', stderr: '' }
          }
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
      assert.equal(byId.get('antigravity')?.installedVersion, '2.40.1')
      assert.equal(byId.get('antigravity')?.installedPath, antigravityExe)
      assert.equal(byId.get('antigravity')?.canLaunchApp, true)
      assert.equal(byId.get('orca-opencode')?.installedVersion, '2.5.1')
      assert.equal(byId.get('orca-opencode')?.canLaunchApp, false)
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

  test('compareVersions handles prerelease vs final release and numeric prerelease tokens', () => {
    assert.ok(compareVersions('0.178.0-alpha.5', '0.178.0') < 0)
    assert.ok(compareVersions('0.178.0', '0.178.0-alpha.5') > 0)
    assert.equal(compareVersions('0.3.0-rc.3', '0.3.0-rc.3'), 0)
    assert.ok(compareVersions('0.3.0-rc.3', '0.3.0-rc.10') < 0)
    assert.ok(compareVersions('3.27.22', '3.35.4') < 0)
  })

  test('parses DSH app-update.yml and folded-scalar develop.yml cleanly', () => {
    const appUpdate = parseAppUpdateYml(`
provider: generic
url: https://download.deepseek.com/dsh-desk/feeds/win-x64/
channel: develop
updaterCacheDirName: '@deepseek-aidsh-desktop-updater'
`)
    assert.equal(appUpdate.url, 'https://download.deepseek.com/dsh-desk/feeds/win-x64/')
    assert.equal(appUpdate.channel, 'develop')

    const parsed = parseElectronUpdaterYml(`
version: 0.3.0-rc.3
files:
  - url: >-
      https://download.deepseek.com/dsh-desk/bin/win-x64/develop/deepseek-harness-0.3.0-rc.3-win-x64.exe
    sha512: >-
      8vjzBEcfNt7WKklA+vGba7qv/wID+muSCS/488vH2urmnznb/4AA5KNCZxTB3HqUUWpQB5qxnyw/QDjX352gDQ==
    size: 312768616
path: >-
  https://download.deepseek.com/dsh-desk/bin/win-x64/develop/deepseek-harness-0.3.0-rc.3-win-x64.exe
sha512: >-
  8vjzBEcfNt7WKklA+vGba7qv/wID+muSCS/488vH2urmnznb/4AA5KNCZxTB3HqUUWpQB5qxnyw/QDjX352gDQ==
releaseDate: '2026-12-16T08:12:49.377Z'
stagingPercentage: 100
`)
    assert.equal(parsed.version, '0.3.0-rc.3')
    assert.equal(
      parsed.url,
      'https://download.deepseek.com/dsh-desk/bin/win-x64/develop/deepseek-harness-0.3.0-rc.3-win-x64.exe'
    )
    assert.equal(
      parsed.sha512,
      '8vjzBEcfNt7WKklA+vGba7qv/wID+muSCS/488vH2urmnznb/4AA5KNCZxTB3HqUUWpQB5qxnyw/QDjX352gDQ=='
    )
    assert.equal(parsed.size, 312768616)
  })

  test('desktop detection (WindowsApps Codex, Cursor, DSH, Antigravity), live feeds, HTTPS validation, resumable download-installer, and safe launch RPCs', async () => {
    await withTempHome(async (homeDir) => {
      const localAppData = path.join(homeDir, 'LocalAppData')
      const appData = path.join(homeDir, 'AppData')

      // 1) Cursor with product.json 3.27.22 + Cursor.exe
      const cursorDir = path.join(localAppData, 'Programs', 'cursor')
      await fs.mkdir(path.join(cursorDir, 'resources', 'app'), { recursive: true })
      await fs.writeFile(
        path.join(cursorDir, 'resources', 'app', 'product.json'),
        JSON.stringify({ version: '3.27.22' })
      )
      const cursorExe = path.join(cursorDir, 'Cursor.exe')
      await fs.writeFile(cursorExe, 'MZ-cursor')

      // 2) DeepSeek Harness with Electron `version` (44.11.5 - must be ignored), DeepSeek Harness.exe (0.3.0-rc.3), and app-update.yml
      const dshDir = path.join(localAppData, 'Programs', 'DeepSeek Harness')
      await fs.mkdir(path.join(dshDir, 'resources'), { recursive: true })
      await fs.writeFile(path.join(dshDir, 'version'), '44.11.5\n')
      const dshExe = path.join(dshDir, 'DeepSeek Harness.exe')
      await fs.writeFile(dshExe, 'MZ-dsh')
      await fs.writeFile(
        path.join(dshDir, 'resources', 'app-update.yml'),
        'provider: generic\nurl: https://download.deepseek.com/dsh-desk/feeds/win-x64/\nchannel: develop\n'
      )

      // 3) Fake WindowsApps OpenAI.Codex MSIX install location
      const msixDir = path.join(homeDir, 'WindowsApps', 'OpenAI.Codex_26.1212.2500.0_x64')
      await fs.mkdir(path.join(msixDir, 'app', 'resources'), { recursive: true })
      const codexCliExe = path.join(msixDir, 'app', 'resources', 'codex.exe')
      const codexGuiExe = path.join(msixDir, 'app', 'Codex.exe')
      await fs.writeFile(codexCliExe, 'MZ-codex-cli')
      await fs.writeFile(codexGuiExe, 'MZ-codex-gui')

      // 4) Antigravity + Orca OpenCode
      const agDir = path.join(localAppData, 'Programs', 'antigravity')
      await fs.mkdir(agDir, { recursive: true })
      await fs.writeFile(path.join(agDir, 'version'), '44.9.1\n')
      const agExe = path.join(agDir, 'Antigravity.exe')
      await fs.writeFile(agExe, 'MZ-antigravity')

      const orcaOcDir = path.join(appData, 'orca', 'agent-runtimes', 'opencode', '2.5.1')
      await fs.mkdir(orcaOcDir, { recursive: true })
      await fs.writeFile(path.join(orcaOcDir, 'opencode.exe'), 'MZ-opencode')

      // Prepare fake Cursor installer bytes + SHA-512 for resumable download test
      const installerPayload = Buffer.from('MZ-verified-cursor-installer-3.35.4')
      const installerSha512B64 = createHash('sha512').update(installerPayload).digest('base64')
      let returnBadCursorUrl = false
      let partialSent = false

      const dl = new ResumableDownloader({
        cacheDir: path.join(homeDir, 'cache'),
        pollIntervalMs: 20,
        retryBaseDelayMs: 5,
        runCurl: async (args) => {
          const urlArg = args[args.length - 1]
          if (args.includes('--head')) {
            return {
              exitCode: 0,
              stdout: `HTTP/1.1 200 OK\r\nContent-Length: ${installerPayload.length}\r\nETag: "cursor-3354"\r\nAccept-Ranges: bytes\r\n\r\n`,
              stderr: ''
            }
          }
          const outIdx = args.indexOf('--output')
          const outPath = outIdx >= 0 ? args[outIdx + 1] : ''
          if (!outPath || !urlArg.includes('CursorUserSetup-x64-3.35.4.exe')) {
            return { exitCode: 22, stdout: '', stderr: 'HTTP 404' }
          }
          if (!partialSent) {
            partialSent = true
            await fs.writeFile(outPath, installerPayload.subarray(0, 10))
            return { exitCode: 18, stdout: '', stderr: 'transfer closed with outstanding read data remaining' }
          }
          // Verify resume (`-C -`) resumes from partial .part and finishes the rest
          const existing = await fs.readFile(outPath)
          assert.equal(args.includes('-C'), true)
          assert.equal(existing.length, 10)
          await fs.writeFile(outPath, installerPayload)
          return { exitCode: 0, stdout: '', stderr: '' }
        }
      })

      const launchedCalls: { file: string; args: readonly string[] }[] = []

      const engine = new CliManagerEngine({
        downloader: dl,
        detectSystemProxy: async () => ({ enabled: false, proxyUrl: null, source: 'none' }),
        launchDetached: async (file, args) => {
          launchedCalls.push({ file, args })
        },
        adapterDeps: {
          platform: 'win32',
          arch: 'x64',
          homeDir,
          env: { LOCALAPPDATA: localAppData, APPDATA: appData },
          execFile: async (file, args, opts) => {
            if (file === 'powershell.exe') {
              const cmd = args.join(' ')
              if (cmd.includes('Get-AppxPackage')) {
                return { exitCode: 0, stdout: `${msixDir}\r\n`, stderr: '' }
              }
              if (opts?.env?.ORCA_VERSION_EXE === dshExe) {
                return { exitCode: 0, stdout: '0.3.0-rc.3\r\n', stderr: '' }
              }
              if (opts?.env?.ORCA_VERSION_EXE === agExe) {
                return { exitCode: 0, stdout: '2.40.1\r\n', stderr: '' }
              }
            }
            if (file === codexCliExe && args[0] === '--version') {
              return { exitCode: 0, stdout: 'codex-cli 0.178.0-alpha.5\r\n', stderr: '' }
            }
            return { exitCode: 1, stdout: '', stderr: '' }
          },
          fetch: async (url) => {
            if (url.startsWith('https://api2.cursor.sh/updates/api/update/win32-x64-user/cursor/3.27.22/stable')) {
              return makeJsonResponse({
                version: '3.35.4',
                productVersion: '3.35.4',
                url: returnBadCursorUrl
                  ? 'http://evil.example.com/CursorSetup.exe'
                  : 'https://downloads.cursor.com/production/abc/win32/x64/user-setup/CursorUserSetup-x64-3.35.4.exe'
              })
            }
            if (url === 'https://download.deepseek.com/dsh-desk/feeds/win-x64/develop.yml') {
              const yml = `version: 0.4.0-rc.1\nfiles:\n  - url: >-\n      https://download.deepseek.com/dsh-desk/bin/win-x64/develop/deepseek-harness-0.4.0-rc.1-win-x64.exe\n    sha512: >-\n      ${installerSha512B64}\n    size: 312768616\n`
              return { ok: true, status: 200, json: async () => ({}), text: async () => yml }
            }
            if (url === 'https://api.github.com/repos/openai/codex/releases/latest') {
              return makeJsonResponse({
                tag_name: 'rust-v0.178.0',
                html_url: 'https://github.com/openai/codex/releases/tag/rust-v0.178.0'
              })
            }
            if (url === 'https://api.github.com/repos/anomalyco/opencode/releases/latest') {
              return makeJsonResponse({
                tag_name: 'v2.5.1',
                html_url: 'https://github.com/anomalyco/opencode/releases/tag/v2.5.1'
              })
            }
            return makeJsonResponse({}, 404)
          }
        }
      })

      // Scan detects all 5 desktop items with real versions & .exe paths
      const scanned = await engine.scanInstalled()
      const byScan = new Map(scanned.items.map((i) => [i.id, i]))
      assert.equal(byScan.get('cursor')?.installedVersion, '3.27.22')
      assert.equal(byScan.get('cursor')?.installedPath, cursorExe)
      assert.equal(byScan.get('dsh')?.installedVersion, '0.3.0-rc.3')
      assert.equal(byScan.get('dsh')?.installedPath, dshExe)
      assert.equal(byScan.get('antigravity')?.installedVersion, '2.40.1')
      assert.equal(byScan.get('codex-desktop')?.installed, true)
      assert.equal(byScan.get('codex-desktop')?.installedVersion, '0.178.0-alpha.5')
      assert.equal(byScan.get('codex-desktop')?.installedPath, codexGuiExe)
      assert.equal(byScan.get('codex-desktop')?.canLaunchApp, true)
      assert.equal(byScan.get('orca-opencode')?.installedVersion, '2.5.1')

      // Check updates for all 5 desktop feeds
      const checked = await engine.checkUpdates({
        cliIds: ['cursor', 'dsh', 'codex-desktop', 'orca-opencode', 'antigravity']
      })
      assert.equal(checked.checkedCount, 5)
      assert.equal(checked.updatesFound, 3) // cursor, dsh, codex-desktop (0.178.0-alpha.5 < 0.178.0)
      assert.equal(checked.warnings.length, 0)

      const byCheck = new Map(checked.state.items.map((i) => [i.id, i]))
      assert.equal(byCheck.get('cursor')?.latestVersion, '3.35.4')
      assert.equal(byCheck.get('cursor')?.status, 'update-available')
      assert.equal(byCheck.get('cursor')?.canDownloadInstaller, true)
      assert.equal(byCheck.get('cursor')?.releasePageUrl, 'https://cursor.com/downloads')

      assert.equal(byCheck.get('dsh')?.latestVersion, '0.4.0-rc.1')
      assert.equal(byCheck.get('dsh')?.status, 'update-available')
      assert.equal(byCheck.get('dsh')?.canDownloadInstaller, true)

      assert.equal(byCheck.get('codex-desktop')?.latestVersion, '0.178.0')
      assert.equal(byCheck.get('codex-desktop')?.status, 'update-available')
      assert.equal(
        byCheck.get('codex-desktop')?.releasePageUrl,
        'https://github.com/openai/codex/releases/tag/rust-v0.178.0'
      )
      assert.equal(byCheck.get('codex-desktop')?.canDownloadInstaller, false)

      assert.equal(byCheck.get('orca-opencode')?.latestVersion, '2.5.1')
      assert.equal(byCheck.get('orca-opencode')?.status, 'app-managed')

      assert.equal(byCheck.get('antigravity')?.latestVersion, null)
      assert.equal(
        byCheck.get('antigravity')?.updateCheckNote,
        'Managed by in-app updater (no public unauthenticated feed).'
      )

      // Mutating actions (install/update/reinstall/uninstall) remain strictly blocked on desktop entries
      for (const blockedAction of ['install', 'update', 'reinstall', 'uninstall'] as const) {
        await assert.rejects(
          engine.startAction({ cliId: 'cursor', action: blockedAction }),
          (err) => err instanceof PluginActionError && err.code === 'not_permitted'
        )
      }

      // Download Cursor installer via ResumableDownloader (tests mid-stream retry + resume)
      const dlJob = await engine.startAction({ cliId: 'cursor', action: 'download-installer' })
      const settledDl = await engine.waitForJob(dlJob.job.jobId)
      assert.equal(settledDl?.status, 'completed')
      assert.equal(settledDl?.resumable, true)

      const stateAfterDl = await engine.getState()
      const expectedCachedInstaller = path.join(dl.cacheDir, 'cursor-3.35.4-installer.exe')
      const cursorAfterDl = stateAfterDl.items.find((i) => i.id === 'cursor')
      assert.equal(cursorAfterDl?.downloadedInstallerPath, expectedCachedInstaller)
      // Downloading installer does NOT overwrite installedVersion/installedPath
      assert.equal(cursorAfterDl?.installedVersion, '3.27.22')
      assert.equal(cursorAfterDl?.installedPath, cursorExe)

      // Launch downloaded installer & desktop apps
      const instLaunch = await engine.launchInstaller({ cliId: 'cursor' })
      assert.equal(instLaunch.launched, true)
      assert.equal(instLaunch.installerPath, expectedCachedInstaller)

      const codexLaunch = await engine.launchDesktopApp({ cliId: 'codex-desktop' })
      assert.equal(codexLaunch.launched, true)
      assert.equal(codexLaunch.appPath, codexGuiExe)

      const agLaunch = await engine.launchDesktopApp({ cliId: 'antigravity' })
      assert.equal(agLaunch.launched, true)
      assert.equal(agLaunch.appPath, agExe)

      assert.deepEqual(
        launchedCalls.map((c) => c.file),
        [expectedCachedInstaller, codexGuiExe, agExe]
      )

      // Non-GUI desktop runtime (orca-opencode) and non-desktop items cannot launch via launchDesktopApp
      await assert.rejects(
        engine.launchDesktopApp({ cliId: 'orca-opencode' }),
        (err) => err instanceof PluginActionError && err.code === 'not_permitted'
      )

      // Clearing cache clears downloadedInstallerPath and blocks launchInstaller
      await engine.clearCache({ clearAll: true })
      const afterClear = await engine.getState()
      assert.equal(afterClear.items.find((i) => i.id === 'cursor')?.downloadedInstallerPath, null)
      await assert.rejects(
        engine.launchInstaller({ cliId: 'cursor' }),
        (err) => err instanceof PluginActionError && err.code === 'action_failed'
      )

      // Reject non-HTTPS download URL from feed
      returnBadCursorUrl = true
      const badCheck = await engine.checkUpdates({ cliIds: ['cursor'] })
      assert.equal(badCheck.warnings.length, 1)
      assert.match(badCheck.warnings[0], /Untrusted or non-HTTPS URL/i)
    })
  })

  test('DSH download-installer enforces SRI SHA-512 verification and launchInstaller rejects non-regular/escaped files', async () => {
    await withTempHome(async (homeDir) => {
      const localAppData = path.join(homeDir, 'LocalAppData')
      const dshDir = path.join(localAppData, 'Programs', 'DeepSeek Harness')
      await fs.mkdir(path.join(dshDir, 'resources'), { recursive: true })
      await fs.writeFile(path.join(dshDir, 'DeepSeek Harness.exe'), 'MZ-dsh')
      await fs.writeFile(
        path.join(dshDir, 'resources', 'app-update.yml'),
        'provider: generic\nurl: https://download.deepseek.com/dsh-desk/feeds/win-x64/\nchannel: develop\n'
      )

      const goodBytes = Buffer.from('MZ-dsh-installer-0.4.0-rc.1')
      const goodSha512 = createHash('sha512').update(goodBytes).digest('base64')
      let serveCorruptBytes = true

      const dl = new ResumableDownloader({
        cacheDir: path.join(homeDir, 'cache'),
        pollIntervalMs: 20,
        retryBaseDelayMs: 5,
        runCurl: async (args) => {
          if (args.includes('--head')) {
            return {
              exitCode: 0,
              stdout: `HTTP/1.1 200 OK\r\nContent-Length: ${goodBytes.length}\r\nETag: "dsh-040"\r\n\r\n`,
              stderr: ''
            }
          }
          const outIdx = args.indexOf('--output')
          const outPath = outIdx >= 0 ? args[outIdx + 1] : ''
          await fs.writeFile(
            outPath,
            serveCorruptBytes ? Buffer.from('CORRUPT-BYTES-DO-NOT-MATCH') : goodBytes
          )
          return { exitCode: 0, stdout: '', stderr: '' }
        }
      })

      const engine = new CliManagerEngine({
        downloader: dl,
        detectSystemProxy: async () => ({ enabled: false, proxyUrl: null, source: 'none' }),
        launchDetached: async () => {},
        adapterDeps: {
          platform: 'win32',
          arch: 'x64',
          homeDir,
          env: { LOCALAPPDATA: localAppData },
          execFile: async (file, _args, opts) => {
            if (file === 'powershell.exe' && opts?.env?.ORCA_VERSION_EXE?.endsWith('DeepSeek Harness.exe')) {
              return { exitCode: 0, stdout: '0.3.0-rc.3\r\n', stderr: '' }
            }
            return { exitCode: 1, stdout: '', stderr: '' }
          },
          fetch: async (url) => {
            if (url === 'https://download.deepseek.com/dsh-desk/feeds/win-x64/develop.yml') {
              const yml = `version: 0.4.0-rc.1\nfiles:\n  - url: >-\n      https://download.deepseek.com/dsh-desk/bin/win-x64/develop/deepseek-harness-0.4.0-rc.1-win-x64.exe\n    sha512: >-\n      ${goodSha512}\n    size: ${goodBytes.length}\n`
              return { ok: true, status: 200, json: async () => ({}), text: async () => yml }
            }
            return makeJsonResponse({}, 404)
          }
        }
      })

      await engine.checkUpdates({ cliIds: ['dsh'] })

      // 1) Corrupt payload fails SRI sha512 verification
      const failJob = await engine.startAction({ cliId: 'dsh', action: 'download-installer' })
      const settledFail = await engine.waitForJob(failJob.job.jobId)
      assert.equal(settledFail?.status, 'failed')
      assert.match(settledFail?.error ?? '', /SRI sha512 verification failed/i)

      // 2) Valid payload passes SRI sha512 verification and populates downloadedInstallerPath
      serveCorruptBytes = false
      const okJob = await engine.startAction({ cliId: 'dsh', action: 'download-installer' })
      const settledOk = await engine.waitForJob(okJob.job.jobId)
      assert.equal(settledOk?.status, 'completed')

      const state = await engine.getState()
      const expectedExe = path.join(dl.cacheDir, 'dsh-0.4.0-rc.1-installer.exe')
      assert.equal(state.items.find((i) => i.id === 'dsh')?.downloadedInstallerPath, expectedExe)

      const launched = await engine.launchInstaller({ cliId: 'dsh' })
      assert.equal(launched.launched, true)
      assert.equal(launched.installerPath, expectedExe)

      // Non-desktop CLI cannot invoke launchInstaller
      await assert.rejects(
        engine.launchInstaller({ cliId: 'codex' }),
        (err) => err instanceof PluginActionError && err.code === 'not_permitted'
      )
    })
  })

  test('audit hardening: SSRF/private HTTPS rejection, YAML edge cases, external cache deletion reconciliation, MSI launch, and WindowsApps MSIX AUMID launch', async () => {
    // 1) Strict HTTPS & private/loopback host rejection
    for (const bad of [
      'http://downloads.cursor.com/setup.exe',
      'file:///C:/Windows/win.ini',
      'javascript:alert(1)',
      'https://127.0.0.1/setup.exe',
      'https://localhost/setup.exe',
      'https://localhost./setup.exe',
      'https://[::1]/setup.exe',
      'https://[::ffff:127.0.0.1]/setup.exe',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.1/setup.exe',
      'https://192.168.1.2/setup.exe',
      'https://172.16.0.5/setup.exe',
      'https://intranet/setup.exe',
      'https://user:pass@downloads.cursor.com/setup.exe'
    ]) {
      assert.throws(() => validateHttpsWebUrl(bad))
      assert.throws(() => validateHttpsInstallerUrl(bad))
    }
    assert.throws(() => validateHttpsInstallerUrl('https://downloads.cursor.com/readme.txt'))
    assert.equal(
      validateHttpsInstallerUrl('https://downloads.cursor.com/CursorSetup.msi'),
      'https://downloads.cursor.com/CursorSetup.msi'
    )

    // 2) YAML parser edge cases: UTF-8 BOM, CRLF, quotes, inline comments, relative path with spaces, multiple files
    const bomAppUpdate = parseAppUpdateYml(
      "\uFEFFprovider: generic\r\nurl: 'https://download.deepseek.com/dsh-desk/feeds/win-x64/' # feed\r\nchannel: \"develop\"\r\n"
    )
    assert.equal(bomAppUpdate.url, 'https://download.deepseek.com/dsh-desk/feeds/win-x64/')
    assert.equal(bomAppUpdate.channel, 'develop')

    const complexFeed = parseElectronUpdaterYml(
      "\uFEFFversion: '0.3.0-rc.3' # latest\r\nfiles:\r\n  -\r\n    url: app.blockmap\r\n    size: 1234\r\n  - url: 'DeepSeek Harness Setup 0.3.0-rc.3.exe'\r\n    sha512: >-\r\n      abcd\r\n      efgh==\r\n    size: 98765\r\n"
    )
    assert.equal(complexFeed.version, '0.3.0-rc.3')
    assert.equal(complexFeed.url, 'DeepSeek Harness Setup 0.3.0-rc.3.exe')
    assert.equal(complexFeed.sha512, 'abcdefgh==')
    assert.equal(complexFeed.size, 98765)

    // 3) SemVer prerelease & trailing period normalization
    assert.equal(normalizeVersionString('codex-cli 0.178.0-alpha.5.'), '0.178.0-alpha.5')
    assert.ok(compareVersions('0.3.0-rc.2', '0.3.0-rc.3') < 0)
    assert.equal(compareVersions('0.3.0-rc.3', '0.3.0-rc.3'), 0)

    await withTempHome(async (homeDir) => {
      const localAppData = path.join(homeDir, 'LocalAppData')
      const cacheDir = path.join(homeDir, 'cache')
      await fs.mkdir(cacheDir, { recursive: true })

      // Seed WindowsApps MSIX OpenAI.Codex with PackageFamilyName + AppxManifest.xml
      const msixDir = path.join(
        homeDir,
        'WindowsApps',
        'OpenAI.Codex_26.1212.2500.0_x64__2p2nqsd0c76g0'
      )
      await fs.mkdir(path.join(msixDir, 'app', 'resources'), { recursive: true })
      const codexCliExe = path.join(msixDir, 'app', 'resources', 'codex.exe')
      const chatGptExe = path.join(msixDir, 'app', 'ChatGPT.exe')
      await fs.writeFile(codexCliExe, 'MZ-cli')
      await fs.writeFile(chatGptExe, 'MZ-gui')
      await fs.writeFile(
        path.join(msixDir, 'AppxManifest.xml'),
        '<Package><Applications><Application Id="App" Executable="app/ChatGPT.exe" /></Applications></Package>'
      )

      // Seed Cursor directory with MSI cached installer
      const cursorDir = path.join(localAppData, 'Programs', 'cursor')
      await fs.mkdir(path.join(cursorDir, 'resources', 'app'), { recursive: true })
      await fs.writeFile(
        path.join(cursorDir, 'resources', 'app', 'product.json'),
        JSON.stringify({ version: '3.27.22' })
      )
      await fs.writeFile(path.join(cursorDir, 'Cursor.exe'), 'MZ-cursor')
      const cachedMsi = path.join(cacheDir, 'cursor-3.35.4-installer.msi')
      await fs.writeFile(cachedMsi, 'MSI-payload')

      const launchedCalls: { file: string; args: readonly string[] }[] = []
      const dl = new ResumableDownloader({ cacheDir })
      const engine = new CliManagerEngine({
        downloader: dl,
        detectSystemProxy: async () => ({ enabled: false, proxyUrl: null, source: 'none' }),
        launchDetached: async (file, args) => {
          launchedCalls.push({ file, args })
        },
        adapterDeps: {
          platform: 'win32',
          arch: 'x64',
          homeDir,
          env: { LOCALAPPDATA: localAppData },
          execFile: async (file, args) => {
            if (file === 'powershell.exe' && args.join(' ').includes('Get-AppxPackage')) {
              return {
                exitCode: 0,
                stdout: `${msixDir}\tOpenAI.Codex_2p2nqsd0c76g0\r\n`,
                stderr: ''
              }
            }
            if (file === codexCliExe && args[0] === '--version') {
              return { exitCode: 0, stdout: 'codex-cli 0.178.0-alpha.5\r\n', stderr: '' }
            }
            return { exitCode: 1, stdout: '', stderr: '' }
          },
          fetch: async (url) => {
            if (url.includes('api2.cursor.sh')) {
              return makeJsonResponse({
                version: '3.35.4',
                productVersion: '3.35.4',
                url: 'https://downloads.cursor.com/production/win32/x64/CursorSetup-3.35.4.msi'
              })
            }
            return makeJsonResponse({}, 404)
          }
        }
      })

      const checked = await engine.checkUpdates({ cliIds: ['cursor'] })
      assert.equal(
        checked.state.items.find((i) => i.id === 'cursor')?.downloadedInstallerPath,
        cachedMsi
      )

      // Desktop download-installer rejects spoofed version parameter
      await assert.rejects(
        engine.startAction({ cliId: 'cursor', action: 'download-installer', version: '9.9.9' }),
        (err) => err instanceof PluginActionError && err.code === 'invalid_params'
      )

      // Launching .msi installer on win32 uses msiexec.exe /i <path> without shell:true
      const msiLaunch = await engine.launchInstaller({ cliId: 'cursor' })
      assert.equal(msiLaunch.launched, true)
      assert.equal(launchedCalls[0].file, 'msiexec.exe')
      assert.deepEqual(launchedCalls[0].args, ['/i', cachedMsi])

      // WindowsApps MSIX Codex Desktop launches via explorer.exe shell:AppsFolder\<PFN>!<AppId>
      const codexLaunch = await engine.launchDesktopApp({ cliId: 'codex-desktop' })
      assert.equal(codexLaunch.launched, true)
      assert.equal(codexLaunch.appPath, 'shell:AppsFolder\\OpenAI.Codex_2p2nqsd0c76g0!App')
      assert.equal(launchedCalls[1].file, 'explorer.exe')
      assert.deepEqual(launchedCalls[1].args, [
        'shell:AppsFolder\\OpenAI.Codex_2p2nqsd0c76g0!App'
      ])

      // External deletion of cached installer is reconciled by getState() AND scanInstalled()
      await fs.rm(cachedMsi, { force: true })
      const stateAfterExternalDelete = await engine.getState()
      assert.equal(
        stateAfterExternalDelete.items.find((i) => i.id === 'cursor')?.downloadedInstallerPath,
        null
      )
      await assert.rejects(
        engine.launchInstaller({ cliId: 'cursor' }),
        (err) => err instanceof PluginActionError && err.code === 'action_failed'
      )

      // Non-GUI .plugin-appserver/codex.exe fallback is NOT launchable as a GUI desktop app
      const appServerDir = path.join(homeDir, '.codex', 'plugins', '.plugin-appserver')
      await fs.mkdir(appServerDir, { recursive: true })
      const appServerExe = path.join(appServerDir, 'codex.exe')
      await fs.writeFile(appServerExe, 'MZ-cli-only')

      const cliOnlyEngine = new CliManagerEngine({
        downloader: dl,
        detectSystemProxy: async () => ({ enabled: false, proxyUrl: null, source: 'none' }),
        launchDetached: async () => {},
        adapterDeps: {
          platform: 'win32',
          arch: 'x64',
          homeDir,
          env: { LOCALAPPDATA: path.join(homeDir, 'EmptyLocal') },
          execFile: async (file, args) => {
            if (file === appServerExe && args[0] === '--version') {
              return { exitCode: 0, stdout: 'codex-cli 0.178.0-alpha.5\r\n', stderr: '' }
            }
            return { exitCode: 1, stdout: '', stderr: '' }
          },
          fetch: async () => makeJsonResponse({}, 404)
        }
      })
      const cliOnlyState = await cliOnlyEngine.scanInstalled()
      const cliOnlyCodex = cliOnlyState.items.find((i) => i.id === 'codex-desktop')
      assert.equal(cliOnlyCodex?.installed, true)
      assert.equal(cliOnlyCodex?.canLaunchApp, false)
      await assert.rejects(
        cliOnlyEngine.launchDesktopApp({ cliId: 'codex-desktop' }),
        (err) => err instanceof PluginActionError && err.code === 'not_permitted'
      )
    })
  })
})
