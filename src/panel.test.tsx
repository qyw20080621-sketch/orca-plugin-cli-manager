import { assert, mockHost, mount, test } from 'orca/testing'
import { CLI_CATALOG } from './core/catalog.ts'
import { DEFAULT_PROXY_SETTINGS } from './core/proxy.ts'
import * as panel from './panel.tsx'
import type { CliItemState, CliManagerState } from './protocol.ts'

function makeSampleState(overrides: Partial<CliManagerState> = {}): CliManagerState {
  const items: CliItemState[] = CLI_CATALOG.map((entry, idx) => ({
    id: entry.id,
    name: entry.name,
    category: entry.category,
    description: entry.description,
    homepage: entry.homepage,
    packageOrRepo: entry.packageOrRepo,
    installed: idx === 0,
    installedVersion: idx === 0 ? '0.1.0' : null,
    latestVersion: idx === 0 ? '0.2.0' : null,
    installedPath: idx === 0 ? 'C:\\Users\\Admin\\.grok\\bin\\grok.exe' : null,
    status: entry.readOnly
      ? 'not-installed'
      : idx === 0
        ? 'update-available'
        : 'not-installed',
    readOnly: entry.readOnly,
    readOnlyReason: entry.readOnlyReason,
    supportsDirectChinaMirror: entry.supportsDirectChinaMirror,
    channelOptions: [...entry.channelOptions],
    checkedAt: null,
    checkError: null,
    proxyOverride: 'inherit',
    hasPartialDownload: false,
    partialBytes: 0,
    totalBytes: null,
    activeJobId: null
  }))

  return {
    items,
    jobs: [],
    settings: { ...DEFAULT_PROXY_SETTINGS, perCliProxy: {} },
    systemProxy: { enabled: true, proxyUrl: 'http://127.0.0.1:10808', source: 'windows-registry' },
    cache: [],
    ...overrides
  }
}

test('renders CLI Manager catalog and handles scan/check/progress events', async () => {
  const initialState = makeSampleState()
  const scannedState = makeSampleState({
    items: initialState.items.map((item) =>
      item.id === 'codex'
        ? { ...item, installed: true, installedVersion: '0.177.0', status: 'up-to-date' }
        : item
    )
  })

  const host = mockHost({
    requests: {
      'cli.getState': () => initialState,
      'cli.scanInstalled': () => scannedState,
      'cli.checkUpdates': () => ({
        state: scannedState,
        checkedCount: 20,
        updatesFound: 1,
        warnings: []
      })
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'CLI Manager' }))
  assert.ok(view.find({ text: `1/${CLI_CATALOG.length} installed` }))
  assert.ok(view.find({ text: '1 updates' }))

  await view.press({ text: 'Scan' })
  assert.ok(view.find({ text: `2/${CLI_CATALOG.length} installed` }))

  await view.post('cli.job.progress', {
    job: {
      jobId: 'job_1',
      cliId: 'grok',
      action: 'update',
      status: 'downloading',
      phase: 'downloading grok 0.2.0',
      downloadedBytes: 500,
      totalBytes: 1000,
      percent: 50,
      speedBytesPerSec: 250,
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
  })

  assert.ok(view.find({ text: /Job: grok/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
