import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import {
  createEmptyFixtureState,
  createFixtureLaunchHandlers,
  createRichFixtureState,
  FIXTURE_PROXY_DIAGNOSTICS
} from './fixtures.ts'
import * as panel from './panel.tsx'
import type { CliJobState, CliManagerState, ProxySettings } from './protocol.ts'

test('bilingual header auto-detects zh locale, toggles 中/EN, scans, and checks updates', async () => {
  const initialState = createRichFixtureState()
  const updatedState = createRichFixtureState({
    items: initialState.items.map((item) =>
      item.id === 'codebuddy'
        ? { ...item, latestVersion: '1.4.0', status: 'update-available' }
        : item
    )
  })

  let checkCalls = 0
  let scanCalls = 0

  const host = mockHost({
    requests: {
      'cli.getState': () => (checkCalls > 0 ? updatedState : initialState),
      'cli.scanInstalled': () => {
        scanCalls += 1
        return initialState
      },
      'cli.checkUpdates': () => {
        checkCalls += 1
        return {
          state: updatedState,
          checkedCount: 20,
          updatesFound: 6,
          warnings: ['goose: rate limited']
        }
      }
    }
  })

  const view = await mount(panel, { host, locale: 'zh-CN' })
  assert.ok(view.find({ text: 'CLI Manager' }))
  assert.ok(view.find({ text: '已装 10/25' }))
  assert.ok(view.find({ text: '5 个可更新' }))
  assert.ok(view.find({ text: '系统代理 http://127.0.0.1:10808' }))

  await view.press({ testId: 'locale-toggle' })
  assert.ok(view.find({ text: '10/25 installed' }))
  assert.ok(view.find({ text: '5 updates' }))
  assert.ok(view.find({ text: 'System proxy http://127.0.0.1:10808' }))

  await view.press({ testId: 'scan-btn' })
  assert.equal(scanCalls, 1)

  await view.press({ testId: 'check-updates-btn' })
  assert.equal(checkCalls, 1)
  assert.ok(view.find({ text: '6 updates' }))
  assert.ok(view.find({ text: /Checked 20 CLIs/ }))
  assert.ok(view.find({ text: /goose: rate limited/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('Tab 1 groups installed CLIs, filters by search/category, and runs in-place commands, proxy override, uninstall, and live job progress without closing drawers', async () => {
  let state = createRichFixtureState()
  const savedPerCliCalls: Record<string, string>[] = []
  const startedActions: unknown[] = []
  const cancelledJobs: string[] = []

  const host = mockHost({
    requests: {
      'cli.getState': () => state,
      'cli.saveSettings': (input) => {
        if (input?.perCliProxy) {
          savedPerCliCalls.push(input.perCliProxy as Record<string, string>)
          const nextSettings: ProxySettings = {
            ...state.settings,
            perCliProxy: {
              ...state.settings.perCliProxy,
              ...input.perCliProxy
            }
          }
          state = {
            ...state,
            settings: nextSettings,
            items: state.items.map((item) => ({
              ...item,
              proxyOverride: nextSettings.perCliProxy[item.id] ?? 'inherit'
            }))
          }
        }
        return { settings: state.settings, state }
      },
      'cli.getCommandPreview': (input) => ({
        powershell: `$env:HTTPS_PROXY='http://127.0.0.1:10808'\nnpm install -g '${input.cliId}'`,
        bash: `export HTTPS_PROXY='http://127.0.0.1:10808'\nnpm install -g '${input.cliId}'`,
        proxyNote: 'Uses proxy http://127.0.0.1:10808 (credentials redacted if present).'
      }),
      'cli.startAction': (input) => {
        startedActions.push(input)
        const job: CliJobState = {
          jobId: `job_${input.cliId}_${input.action}`,
          cliId: input.cliId,
          action: input.action,
          status: 'downloading',
          phase: `running ${input.action} for ${input.cliId}`,
          downloadedBytes: 5_242_880,
          totalBytes: 10_485_760,
          percent: 50,
          speedBytesPerSec: 1_048_576,
          attempt: 1,
          maxAttempts: 5,
          proxyUsed: 'http://127.0.0.1:10808',
          resumable: true,
          logs: [`[${input.action}] started`],
          error: null,
          startedAt: 1000,
          updatedAt: 2000,
          finishedAt: null
        }
        state = {
          ...state,
          jobs: [job, ...state.jobs.filter((j) => j.jobId !== job.jobId)],
          items: state.items.map((item) =>
            item.id === input.cliId ? { ...item, activeJobId: job.jobId } : item
          )
        }
        return { job, state }
      },
      'cli.cancelJob': (input) => {
        cancelledJobs.push(input.jobId)
        const existing = state.jobs.find((j) => j.jobId === input.jobId) ?? null
        const cancelled: CliJobState | null = existing
          ? {
              ...existing,
              status: 'cancelled',
              phase: 'cancelled (partial cache preserved)',
              speedBytesPerSec: null,
              updatedAt: 1765772000000,
              finishedAt: 1765772000000
            }
          : null
        if (cancelled) {
          state = {
            ...state,
            jobs: state.jobs.map((j) => (j.jobId === cancelled.jobId ? cancelled : j))
          }
        }
        return { cancelled: true, job: cancelled }
      }
    }
  })

  const view = await mount(panel, { host, locale: 'en-US' })

  // Verify 3 groups and readOnly item hidden uninstall
  assert.ok(view.find({ text: 'Updates available (5)' }))
  assert.ok(view.find({ text: 'Installed / Up to date (2)' }))
  assert.ok(view.find({ text: 'App-managed · Read-only (3)' }))
  assert.ok(view.find({ type: 'Card', label: 'OpenClaw CLI' }))
  assert.ok(view.find({ type: 'Card', label: 'Grok Build CLI' }))
  assert.ok(view.find({ type: 'Card', label: 'Cursor' }))
  assert.ok(view.find({ type: 'Card', label: 'Codex Desktop (MSIX)' }))
  assert.ok(view.find({ type: 'Card', label: 'Antigravity' }))
  assert.equal(view.find({ testId: 'uninstall-antigravity' }), null)
  assert.equal(view.find({ testId: 'uninstall-cursor' }), null)
  assert.equal(view.find({ testId: 'uninstall-codex-desktop' }), null)

  // Open in-place command preview on openclaw
  await view.press({ testId: 'commands-openclaw' })
  assert.ok(view.find({ testId: 'command-drawer-openclaw' }))
  assert.ok(view.find({ label: 'OpenClaw CLI PowerShell' }))
  assert.ok(view.find({ label: 'OpenClaw CLI Bash' }))

  // Receive live job progress + state.changed: open command drawer MUST remain open
  await view.post('cli.job.progress', {
    job: {
      jobId: 'job_opencode_active_1',
      cliId: 'opencode',
      action: 'update',
      status: 'downloading',
      phase: 'Downloading chunk 2',
      downloadedBytes: 24_000_000,
      totalBytes: 33_554_432,
      percent: 72,
      speedBytesPerSec: 4_194_304,
      attempt: 1,
      maxAttempts: 5,
      proxyUsed: 'http://127.0.0.1:10808',
      resumable: true,
      logs: ['line 1', 'line 2'],
      error: null,
      startedAt: 1765771000000,
      updatedAt: 1765771500000,
      finishedAt: null
    }
  })
  await view.post('cli.state.changed', { reason: 'job' })
  assert.ok(view.find({ testId: 'command-drawer-openclaw' }))
  assert.ok(view.find({ text: 'Downloading chunk 2' }))
  assert.ok(view.find({ text: '72%' }))

  // Cancel active job on opencode
  await view.press({ testId: 'cancel-job-opencode' })
  assert.deepEqual(cancelledJobs, ['job_opencode_active_1'])
  assert.ok(view.find({ text: 'Cancelled' }))

  // Per-CLI proxy override persists via cli.saveSettings
  await view.select({ testId: 'proxy-select-openclaw' }, 'direct')
  assert.deepEqual(savedPerCliCalls, [{ openclaw: 'direct' }])

  // Resume partial download on grok
  await view.press({ testId: 'resume-grok' })
  assert.deepEqual(startedActions[0], { cliId: 'grok', action: 'resume' })
  assert.ok(view.find({ testId: 'job-box-grok' }))

  // Inline uninstall confirmation on openclaw
  await view.press({ testId: 'uninstall-openclaw' })
  assert.ok(view.find({ testId: 'uninstall-confirm-openclaw' }))
  await view.press({ testId: 'confirm-uninstall-openclaw' })
  assert.deepEqual(startedActions[1], { cliId: 'openclaw', action: 'uninstall' })

  // Category filter & search
  await view.press({ testId: 'installed-chip-uv' })
  assert.ok(view.find({ type: 'Card', label: 'Aider' }))
  assert.equal(view.find({ type: 'Card', label: 'OpenClaw CLI' }), null)
  await view.press({ testId: 'installed-chip-all' })
  await view.type({ testId: 'installed-search' }, 'CodeBuddy', { replace: true })
  assert.ok(view.find({ type: 'Card', label: 'CodeBuddy CLI' }))
  assert.equal(view.find({ type: 'Card', label: 'Aider' }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('Tab 2 Catalog filters, hides desktop entries even when Show all is toggled, and opens in-place install drawer with version, channel, commands, and live job progress', async () => {
  const state = createRichFixtureState({ jobs: [] })
  const previewCalls: unknown[] = []
  const startCalls: unknown[] = []

  const host = mockHost({
    requests: {
      'cli.getState': () => state,
      'cli.getCommandPreview': (input) => {
        previewCalls.push(input)
        return {
          powershell: `npm install -g '@openai/codex@${input.version ?? 'latest'}'`,
          bash: `npm install -g '@openai/codex@${input.version ?? 'latest'}'`,
          proxyNote: 'Uses proxy http://127.0.0.1:10808.'
        }
      },
      'cli.startAction': (input) => {
        startCalls.push(input)
        const job: CliJobState = {
          jobId: `job_${input.cliId}_install`,
          cliId: input.cliId,
          action: input.action,
          status: 'installing',
          phase: `Installing ${input.cliId}`,
          downloadedBytes: 1024,
          totalBytes: 2048,
          percent: 50,
          speedBytesPerSec: 512,
          attempt: 1,
          maxAttempts: 5,
          proxyUsed: 'http://127.0.0.1:10808',
          resumable: true,
          logs: ['installing...'],
          error: null,
          startedAt: 1000,
          updatedAt: 2000,
          finishedAt: null
        }
        return { job, state: { ...state, jobs: [job] } }
      }
    }
  })

  const view = await mount(panel, { host, locale: 'en-US' })
  await view.select({ testId: 'main-tabs' }, 'catalog')

  // Not-installed catalog items visible; installed items hidden until Show all 24 CLIs toggled
  assert.ok(view.find({ type: 'Card', label: 'OpenAI Codex CLI' }))
  assert.ok(view.find({ type: 'Card', label: 'Claude Code' }))
  assert.equal(view.find({ type: 'Card', label: 'Grok Build CLI' }), null)

  // Expand in-place install drawer on codex with custom version
  await view.press({ testId: 'install-toggle-codex' })
  assert.ok(view.find({ testId: 'install-drawer-codex' }))
  await view.type({ testId: 'install-version-codex' }, '0.180.0', { replace: true })
  await view.press({ testId: 'install-commands-codex' })
  assert.deepEqual(previewCalls[0], {
    cliId: 'codex',
    action: 'install',
    version: '0.180.0'
  })
  assert.ok(view.find({ testId: 'command-drawer-codex' }))

  await view.press({ testId: 'start-install-codex' })
  assert.deepEqual(startCalls[0], {
    cliId: 'codex',
    action: 'install',
    version: '0.180.0'
  })
  assert.ok(view.find({ testId: 'job-box-codex' }))

  // Toggle Show all installable CLIs to inspect grok channel selector; desktop entries stay hidden
  await view.toggle({ testId: 'catalog-show-all' })
  assert.ok(view.find({ type: 'Card', label: 'Grok Build CLI' }))
  assert.equal(view.find({ type: 'Card', label: 'Codex Desktop (MSIX)' }), null)
  assert.equal(view.find({ type: 'Card', label: 'Cursor' }), null)
  assert.equal(view.find({ type: 'Card', label: 'Antigravity' }), null)
  assert.equal(view.find({ type: 'Card', label: 'DeepSeek Harness' }), null)
  assert.equal(view.find({ type: 'Card', label: 'Orca Built-in OpenCode' }), null)
  await view.press({ testId: 'install-toggle-grok' })
  await view.select({ testId: 'install-channel-grok' }, 'alpha')
  await view.press({ testId: 'start-install-grok' })
  assert.deepEqual(startCalls[1], {
    cliId: 'grok',
    action: 'install',
    channel: 'alpha'
  })

  // China mirror badge visible on qwen-code
  assert.ok(view.find({ type: 'Card', label: 'Qwen Code CLI' }))
  assert.ok(view.find({ text: 'China Mirror' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('Tab 3 saves proxy settings, shows validation error, renders diagnostics table, and manages cache', async () => {
  let state: CliManagerState = createRichFixtureState()
  const savePayloads: unknown[] = []
  const clearCalls: unknown[] = []
  const resumeCalls: unknown[] = []

  const host = mockHost({
    requests: {
      'cli.getState': () => state,
      'cli.saveSettings': (input) => {
        savePayloads.push(input)
        if (input.mode === 'custom' && !String(input.customProxyUrl ?? '').trim()) {
          throw hostError('invalid_params', 'customProxyUrl is required when proxy mode is "custom"')
        }
        state = {
          ...state,
          settings: {
            ...state.settings,
            ...input
          }
        }
        return { settings: state.settings, state }
      },
      'cli.testProxy': () => FIXTURE_PROXY_DIAGNOSTICS,
      'cli.startAction': (input) => {
        resumeCalls.push(input)
        const job: CliJobState = {
          jobId: 'job_resume_from_cache',
          cliId: input.cliId,
          action: input.action,
          status: 'downloading',
          phase: 'Resuming from cache',
          downloadedBytes: 15_000_000,
          totalBytes: 31_457_280,
          percent: 48,
          speedBytesPerSec: 2_000_000,
          attempt: 1,
          maxAttempts: 5,
          proxyUsed: 'http://127.0.0.1:10808',
          resumable: true,
          logs: [],
          error: null,
          startedAt: 1000,
          updatedAt: 2000,
          finishedAt: null
        }
        return { job, state: { ...state, jobs: [job] } }
      },
      'cli.clearCache': (input) => {
        clearCalls.push(input)
        if (input?.clearAll) {
          state = { ...state, cache: [] }
          return { removedCount: 2, freedBytes: 35_000_000, cache: [] }
        }
        const ids = new Set(input?.ids ?? [])
        const removed = state.cache.filter((c) => ids.has(c.id))
        state = { ...state, cache: state.cache.filter((c) => !ids.has(c.id)) }
        return {
          removedCount: removed.length,
          freedBytes: removed.reduce((s, r) => s + r.bytes, 0),
          cache: state.cache
        }
      }
    }
  })

  const view = await mount(panel, { host, locale: 'en-US' })
  await view.select({ testId: 'main-tabs' }, 'proxy')

  // Save custom proxy settings
  await view.select({ testId: 'proxy-mode-radio' }, 'custom')
  await view.type({ testId: 'custom-proxy-url' }, 'socks5://127.0.0.1:10808', { replace: true })
  await view.select({ testId: 'npm-mirror-select' }, 'custom')
  await view.type({ testId: 'custom-npm-registry' }, 'https://registry.npmmirror.com', {
    replace: true
  })
  await view.type({ testId: 'max-retries-input' }, '6', { replace: true })
  await view.press({ testId: 'save-settings-btn' })

  assert.equal(savePayloads.length, 1)
  assert.ok(view.find({ text: 'Proxy & mirror settings saved.' }))
  assert.ok(view.find({ text: 'Custom proxy socks5://127.0.0.1:10808' }))

  // Validation failure when clearing customProxyUrl in custom mode
  await view.type({ testId: 'custom-proxy-url' }, '', { replace: true })
  await view.press({ testId: 'save-settings-btn' })
  assert.ok(view.find({ text: /customProxyUrl is required/ }))

  // Run proxy diagnostics table
  await view.press({ testId: 'test-proxy-btn' })
  const table = view.find({ testId: 'proxy-diagnostics-table' })
  assert.ok(table)
  assert.deepEqual(view.rowsOf(table), ['github', 'npm', 'pypi', 'xai'])

  // Resume partial cache item, delete one item, then clear all with confirmation
  await view.press({ testId: 'cache-resume-grok-cli-win-x64.exe.part' })
  assert.deepEqual(resumeCalls[0], { cliId: 'grok', action: 'resume' })
  assert.ok(view.find({ text: 'Resumed download job for grok.' }))

  await view.press({ testId: 'cache-delete-openclaw-2.1.0.tgz' })
  assert.deepEqual(clearCalls[0], { ids: ['openclaw-2.1.0.tgz'] })

  await view.press({ testId: 'clear-all-cache-btn' })
  assert.ok(view.find({ testId: 'clear-all-cache-confirm' }))
  await view.press({ testId: 'confirm-clear-all-btn' })
  assert.deepEqual(clearCalls[1], { clearAll: true })
  assert.ok(view.find({ type: 'EmptyState', label: 'Cache is empty' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('shows EmptyState when no CLIs are installed and navigates to Catalog on CTA press', async () => {
  const emptyState = createEmptyFixtureState()
  const host = mockHost({
    requests: {
      'cli.getState': () => emptyState
    }
  })

  const view = await mount(panel, { host, locale: 'en-US' })
  assert.ok(view.find({ type: 'EmptyState', label: 'No installed CLIs found' }))
  assert.ok(view.find({ text: 'Direct' }))

  await view.press({ testId: 'empty-browse-catalog' })
  assert.equal(view.valueOf({ testId: 'main-tabs' }), 'catalog')
  assert.ok(view.find({ type: 'Card', label: 'OpenAI Codex CLI' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('redacts proxy credentials in UI, refreshes open command preview on proxy override change, and resets stale proxy diagnostics', async () => {
  let state = createRichFixtureState({
    settings: {
      mode: 'custom',
      customProxyUrl: 'http://alice:topsecret@127.0.0.1:10808',
      noProxy: 'localhost,127.0.0.1,::1',
      npmMirror: 'official',
      customNpmRegistry: '',
      pypiMirror: 'official',
      customPypiIndexUrl: '',
      perCliProxy: { codebuddy: 'direct', grok: 'proxy' },
      maxRetries: 4,
      timeoutSec: 300
    },
    systemProxy: {
      enabled: true,
      proxyUrl: 'http://bob:hunter2@127.0.0.1:10808',
      source: 'env'
    }
  })

  let failNextProxyTest = false
  let previewCount = 0

  const host = mockHost({
    requests: {
      'cli.getState': () => state,
      'cli.saveSettings': (input) => {
        const nextSettings: ProxySettings = {
          ...state.settings,
          ...input,
          perCliProxy: input.perCliProxy
            ? { ...state.settings.perCliProxy, ...input.perCliProxy }
            : { ...state.settings.perCliProxy }
        }
        state = {
          ...state,
          settings: nextSettings,
          items: state.items.map((item) => ({
            ...item,
            proxyOverride: nextSettings.perCliProxy[item.id] ?? 'inherit'
          }))
        }
        return { settings: state.settings, state }
      },
      'cli.getCommandPreview': (input) => {
        previewCount += 1
        const override = state.settings.perCliProxy[input.cliId] ?? 'inherit'
        const note =
          override === 'direct'
            ? 'Direct connection (proxy env variables cleared).'
            : 'Uses proxy http://***@127.0.0.1:10808.'
        return {
          powershell: `# preview #${previewCount} (${override})`,
          bash: `# preview #${previewCount} (${override})`,
          proxyNote: note
        }
      },
      'cli.testProxy': () => {
        if (failNextProxyTest) {
          throw hostError('invalid_params', 'Invalid proxy URL')
        }
        return FIXTURE_PROXY_DIAGNOSTICS
      }
    }
  })

  const view = await mount(panel, { host, locale: 'en-US' })

  // Header badge must redact credentials
  assert.ok(view.find({ text: 'Custom proxy http://***@127.0.0.1:10808' }))
  assert.equal(view.find({ text: /topsecret/ }), null)

  // Open command preview on openclaw, then change openclaw proxy override -> drawer refreshes automatically
  await view.press({ testId: 'commands-openclaw' })
  assert.ok(view.find({ text: 'Uses proxy http://***@127.0.0.1:10808.' }))
  await view.select({ testId: 'proxy-select-openclaw' }, 'direct')
  assert.ok(view.find({ text: 'Direct connection (proxy env variables cleared).' }))
  // Other CLIs' overrides preserved
  assert.equal(state.settings.perCliProxy.codebuddy, 'direct')
  assert.equal(state.settings.perCliProxy.grok, 'proxy')
  assert.equal(state.settings.perCliProxy.openclaw, 'direct')

  // Switch to Tab 3: system proxy description must also redact credentials
  await view.select({ testId: 'main-tabs' }, 'proxy')
  assert.equal(view.find({ text: /hunter2/ }), null)
  assert.ok(view.find({ text: /http:\/\/\*\*\*@127\.0\.0\.1:10808/ }))

  // Run proxy test -> table shown; then failing proxy test clears stale table
  await view.press({ testId: 'test-proxy-btn' })
  assert.ok(view.find({ testId: 'proxy-diagnostics-table' }))
  failNextProxyTest = true
  await view.press({ testId: 'test-proxy-btn' })
  assert.equal(view.find({ testId: 'proxy-diagnostics-table' }), null)
  assert.ok(view.find({ text: /Invalid proxy URL/ }))

  // Successful test then saving settings clears stale diagnostics table
  failNextProxyTest = false
  await view.press({ testId: 'test-proxy-btn' })
  assert.ok(view.find({ testId: 'proxy-diagnostics-table' }))
  await view.select({ testId: 'proxy-mode-radio' }, 'direct')
  await view.press({ testId: 'save-settings-btn' })
  assert.equal(view.find({ testId: 'proxy-diagnostics-table' }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('desktop updates promote into Updates available and support Download Installer, Run Installer, Open Release, Launch App, and updateCheckNote', async () => {
  let state = createRichFixtureState()
  const startedActions: unknown[] = []
  const launchInstallerCalls: unknown[] = []
  const launchAppCalls: unknown[] = []
  const installerPath = 'C:\\Users\\Admin\\.orca\\cli-manager\\cache\\cursor-3.35.4-installer.exe'

  const baseLaunchHandlers = createFixtureLaunchHandlers(() => state)

  const host = mockHost({
    requests: {
      'cli.getState': () => state,
      'cli.startAction': (input) => {
        startedActions.push(input)
        const job: CliJobState = {
          jobId: `job_${input.cliId}_${input.action}`,
          cliId: input.cliId,
          action: input.action,
          status: 'downloading',
          phase: `Downloading ${input.cliId} installer`,
          downloadedBytes: 50_000_000,
          totalBytes: 120_000_000,
          percent: 42,
          speedBytesPerSec: 5_000_000,
          attempt: 1,
          maxAttempts: 5,
          proxyUsed: 'http://127.0.0.1:10808',
          resumable: true,
          logs: ['[download-installer] started'],
          error: null,
          startedAt: 1000,
          updatedAt: 2000,
          finishedAt: null
        }
        state = {
          ...state,
          jobs: [job, ...state.jobs],
          items: state.items.map((item) =>
            item.id === input.cliId ? { ...item, activeJobId: job.jobId } : item
          )
        }
        return { job, state }
      },
      'cli.launchInstaller': (input) => {
        launchInstallerCalls.push(input)
        return baseLaunchHandlers['cli.launchInstaller'](input)
      },
      'cli.launchDesktopApp': (input) => {
        launchAppCalls.push(input)
        return baseLaunchHandlers['cli.launchDesktopApp'](input)
      }
    }
  })

  const view = await mount(panel, { host, locale: 'en-US' })

  // Desktop updates appear in Updates available without Uninstall/Update/Install/Reinstall buttons
  assert.ok(view.find({ text: 'Updates available (5)' }))
  assert.ok(view.find({ text: /Installed: 3\.27\.22 → 3\.35\.4/ }))
  assert.ok(view.find({ text: /Installed: 0\.178\.0-alpha\.5 → 0\.178\.0/ }))
  assert.equal(view.find({ testId: 'uninstall-cursor' }), null)
  assert.equal(view.find({ testId: 'update-cursor' }), null)
  assert.equal(view.find({ testId: 'reinstall-cursor' }), null)
  assert.equal(view.find({ testId: 'install-toggle-cursor' }), null)

  // Antigravity renders updateCheckNote and omits proxy override selector (in-app-only)
  assert.ok(view.find({ text: 'Managed by in-app updater (no public unauthenticated feed).' }))
  assert.equal(view.find({ testId: 'proxy-select-antigravity' }), null)
  // Network-feed desktop items keep per-CLI proxy selector
  assert.ok(view.find({ testId: 'proxy-select-cursor' }))
  assert.ok(view.find({ testId: 'proxy-select-codex-desktop' }))

  // Click Download Installer on Cursor
  await view.press({ testId: 'download-installer-cursor' })
  assert.deepEqual(startedActions[0], { cliId: 'cursor', action: 'download-installer' })
  assert.ok(view.find({ testId: 'job-box-cursor' }))
  assert.ok(view.find({ testId: 'cancel-job-cursor' }))

  // Simulate installer download completion -> Run Installer & Re-download Installer appear
  const completedJob: CliJobState = {
    jobId: 'job_cursor_download-installer',
    cliId: 'cursor',
    action: 'download-installer',
    status: 'completed',
    phase: 'Installer verified and cached',
    downloadedBytes: 120_000_000,
    totalBytes: 120_000_000,
    percent: 100,
    speedBytesPerSec: null,
    attempt: 1,
    maxAttempts: 5,
    proxyUsed: 'http://127.0.0.1:10808',
    resumable: true,
    logs: ['[verify] SHA-256 matched'],
    error: null,
    startedAt: 1000,
    updatedAt: 3000,
    finishedAt: 3000
  }
  state = {
    ...state,
    jobs: state.jobs.map((j) => (j.jobId === completedJob.jobId ? completedJob : j)),
    items: state.items.map((item) =>
      item.id === 'cursor'
        ? { ...item, activeJobId: null, downloadedInstallerPath: installerPath }
        : item
    )
  }
  await view.post('cli.job.progress', { job: completedJob })
  await view.post('cli.state.changed', { reason: 'job' })

  assert.ok(view.find({ testId: 'launch-installer-cursor' }))
  assert.ok(view.find({ testId: 'redownload-installer-cursor' }))

  // Click Run Installer -> calls cli.launchInstaller and displays inline feedback
  await view.press({ testId: 'launch-installer-cursor' })
  assert.deepEqual(launchInstallerCalls, [{ cliId: 'cursor' }])
  assert.ok(view.find({ text: `Launched installer: ${installerPath}` }))

  // Click Open Release on Codex Desktop -> calls shell.openExternal
  await view.press({ testId: 'open-release-codex-desktop' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [
    { url: 'https://github.com/openai/codex/releases/tag/rust-v0.178.0' }
  ])

  // Click Launch App on Antigravity -> calls cli.launchDesktopApp and displays inline feedback
  await view.press({ testId: 'launch-app-antigravity' })
  assert.deepEqual(launchAppCalls, [{ cliId: 'antigravity' }])
  assert.ok(
    view.find({
      text: 'Launched app: C:\\Users\\Admin\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe'
    })
  )

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('desktop partial installer resumes and Cache tab offers Run Installer shortcut for verified desktop installers', async () => {
  const installerPath = 'C:\\Users\\Admin\\.orca\\cli-manager\\cache\\cursor-3.35.4-installer.exe'
  const base = createRichFixtureState()
  const state: CliManagerState = {
    ...base,
    items: base.items.map((item) => {
      if (item.id === 'cursor') {
        return { ...item, downloadedInstallerPath: installerPath }
      }
      if (item.id === 'dsh') {
        return {
          ...item,
          latestVersion: '0.4.0',
          status: 'update-available',
          updateDownloadUrl: 'https://example.com/dsh-0.4.0-installer.exe',
          canDownloadInstaller: true,
          hasPartialDownload: true,
          partialBytes: 4_194_304,
          totalBytes: 20_971_520
        }
      }
      return item
    }),
    cache: [
      ...base.cache,
      {
        id: 'dsh-0.4.0-installer.exe.part',
        cliId: 'dsh',
        fileName: 'dsh-0.4.0-installer.exe.part',
        path: 'C:\\Users\\Admin\\.orca\\cli-manager\\cache\\dsh-0.4.0-installer.exe.part',
        bytes: 4_194_304,
        totalBytes: 20_971_520,
        kind: 'partial',
        modifiedAt: 1765770500000
      },
      {
        id: 'cursor-3.35.4-installer.exe',
        cliId: 'cursor',
        fileName: 'cursor-3.35.4-installer.exe',
        path: installerPath,
        bytes: 120_000_000,
        totalBytes: 120_000_000,
        kind: 'verified',
        modifiedAt: 1765770600000
      }
    ]
  }

  const startedActions: unknown[] = []
  const launchInstallerCalls: unknown[] = []

  const host = mockHost({
    requests: {
      'cli.getState': () => state,
      'cli.startAction': (input) => {
        startedActions.push(input)
        const job: CliJobState = {
          jobId: `job_${input.cliId}_resume`,
          cliId: input.cliId,
          action: input.action,
          status: 'downloading',
          phase: 'Resuming installer',
          downloadedBytes: 6_000_000,
          totalBytes: 20_971_520,
          percent: 29,
          speedBytesPerSec: 1_500_000,
          attempt: 1,
          maxAttempts: 5,
          proxyUsed: null,
          resumable: true,
          logs: [],
          error: null,
          startedAt: 1000,
          updatedAt: 2000,
          finishedAt: null
        }
        return { job, state: { ...state, jobs: [job] } }
      },
      'cli.launchInstaller': (input) => {
        launchInstallerCalls.push(input)
        return { launched: true, installerPath }
      }
    }
  })

  const view = await mount(panel, { host, locale: 'en-US' })

  // Tab 1 shows Resume Installer for DSH partial download
  await view.press({ testId: 'resume-installer-dsh' })
  assert.deepEqual(startedActions[0], { cliId: 'dsh', action: 'resume' })

  // Switch to Proxy & Cache tab: Resume partial DSH installer and Run verified Cursor installer
  await view.select({ testId: 'main-tabs' }, 'proxy')
  await view.press({ testId: 'cache-resume-dsh-0.4.0-installer.exe.part' })
  assert.deepEqual(startedActions[1], { cliId: 'dsh', action: 'resume' })

  await view.press({ testId: 'cache-launch-cursor-3.35.4-installer.exe' })
  assert.deepEqual(launchInstallerCalls, [{ cliId: 'cursor' }])
  assert.ok(view.find({ text: `Launched installer: ${installerPath}` }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('UI security & state hygiene: blocks unsafe external URLs, handles openExternal failure, clears launch feedback, prevents duplicate desktop cards, and clears stale Run Installer on cache delete', async () => {
  const installerPath = 'C:\\Users\\Admin\\.orca\\cli-manager\\cache\\cursor-3.35.4-installer.exe'
  const base = createRichFixtureState()
  let state: CliManagerState = {
    ...base,
    items: base.items.map((item) => {
      if (item.id === 'cursor') {
        return {
          ...item,
          downloadedInstallerPath: installerPath,
          releasePageUrl: 'javascript:alert(1)'
        }
      }
      if (item.id === 'codex-desktop') {
        return {
          ...item,
          installed: false,
          installedVersion: null,
          installedPath: null,
          status: 'not-installed'
        }
      }
      return item
    }),
    cache: [
      ...base.cache,
      {
        id: 'cursor-3.35.4-installer.exe',
        cliId: 'cursor',
        fileName: 'cursor-3.35.4-installer.exe',
        path: installerPath,
        bytes: 120_000_000,
        totalBytes: 120_000_000,
        kind: 'verified',
        modifiedAt: 1765770600000
      }
    ]
  }

  let openExternalBlocked = false
  const host = mockHost({
    requests: {
      'cli.getState': () => state,
      'cli.scanInstalled': () => state,
      'cli.launchInstaller': () => ({ launched: true, installerPath }),
      'cli.launchDesktopApp': () => {
        throw hostError('action_failed', 'Executable missing')
      },
      'cli.clearCache': (input) => {
        const ids = new Set(input?.ids ?? [])
        const removed = state.cache.filter((c) => ids.has(c.id))
        state = {
          ...state,
          cache: state.cache.filter((c) => !ids.has(c.id))
        }
        return {
          removedCount: removed.length,
          freedBytes: removed.reduce((sum, c) => sum + c.bytes, 0),
          cache: state.cache
        }
      }
    },
    results: {
      'shell.openExternal': () => {
        if (openExternalBlocked) return { opened: false }
        return { opened: true }
      }
    }
  })

  const view = await mount(panel, { host, locale: 'en-US' })

  // 1) Cursor promoted into Updates available and NOT duplicated in App-managed
  assert.equal(view.findAll({ type: 'Card', label: 'Cursor' }).length, 1)
  assert.equal(view.find({ testId: 'uninstall-cursor' }), null)

  // 2) Launch installer shows success feedback, then unsafe javascript: release URL is blocked before shell.openExternal and replaces feedback with error
  await view.press({ testId: 'launch-installer-cursor' })
  assert.ok(view.find({ text: `Launched installer: ${installerPath}` }))

  await view.press({ testId: 'open-release-cursor' })
  assert.equal(host.callsOf('shell.openExternal').length, 0)
  assert.equal(view.find({ text: `Launched installer: ${installerPath}` }), null)
  assert.ok(view.find({ text: /Unable to open external release link\./ }))

  // 3) Scan clears card errors/feedback cleanly
  await view.press({ testId: 'scan-btn' })
  assert.equal(view.find({ text: /Unable to open external release link\./ }), null)

  // 4) Switch to Catalog tab: not-installed codex-desktop MUST NOT be offered in Catalog
  await view.select({ testId: 'main-tabs' }, 'catalog')
  assert.equal(view.find({ type: 'Card', label: 'Codex Desktop (MSIX)' }), null)
  await view.toggle({ testId: 'catalog-show-all' })
  assert.equal(view.find({ type: 'Card', label: 'Codex Desktop (MSIX)' }), null)

  // 5) Delete cached cursor installer in Proxy & Cache tab -> immediately clears Run Installer on Tab 1
  await view.select({ testId: 'main-tabs' }, 'proxy')
  await view.press({ testId: 'cache-delete-cursor-3.35.4-installer.exe' })
  await view.select({ testId: 'main-tabs' }, 'updates')
  assert.equal(view.find({ testId: 'launch-installer-cursor' }), null)
  assert.ok(view.find({ testId: 'download-installer-cursor' }))

  // 6) openExternal returning { opened: false } without reason surfaces error gracefully
  openExternalBlocked = true
  state = {
    ...state,
    items: state.items.map((item) =>
      item.id === 'cursor' ? { ...item, releasePageUrl: 'https://cursor.com/downloads' } : item
    )
  }
  await view.press({ testId: 'scan-btn' })
  await view.press({ testId: 'open-release-cursor' })
  assert.equal(host.callsOf('shell.openExternal').length, 1)
  assert.ok(view.find({ text: /Unable to open external release link\./ }))

  // 7) Subsequent launch failure clears previous error and shows new error
  await view.press({ testId: 'launch-app-cursor' })
  assert.ok(view.find({ text: /Executable missing/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
