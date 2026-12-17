import type { OrcaWorkerApi } from 'orca/worker'
import './protocol.ts'
import { CliManagerEngine, type EngineDeps } from './core/engine.ts'
import { toStrictJson } from './core/json.ts'

let activeEngine: CliManagerEngine | null = null
let testDepsOverride: (() => EngineDeps) | null = null

/** Test-only hook so worker.test.ts can inject isolated deps into mountWorker(main). */
export function setWorkerEngineDepsForTest(factory: (() => EngineDeps) | null): void {
  testDepsOverride = factory
}

export function registerWorkerHandlers(orca: OrcaWorkerApi, engine: CliManagerEngine): void {
  orca.panels.handle('cli.getState', async () => toStrictJson(await engine.getState()))

  orca.panels.handle('cli.scanInstalled', async () => toStrictJson(await engine.scanInstalled()))

  orca.panels.handle('cli.checkUpdates', async (input) =>
    toStrictJson(await engine.checkUpdates(input))
  )

  orca.panels.handle('cli.startAction', async (input) =>
    toStrictJson(await engine.startAction(input))
  )

  orca.panels.handle('cli.cancelJob', async (input) =>
    toStrictJson(await engine.cancelJob(input))
  )

  orca.panels.handle('cli.getCommandPreview', async (input) =>
    toStrictJson(await engine.getCommandPreview(input))
  )

  orca.panels.handle('cli.saveSettings', async (input) =>
    toStrictJson(await engine.saveSettings(input))
  )

  orca.panels.handle('cli.testProxy', async (input) =>
    toStrictJson(await engine.testProxy(input))
  )

  orca.panels.handle('cli.listCache', async () => toStrictJson(await engine.listCache()))

  orca.panels.handle('cli.clearCache', async (input) =>
    toStrictJson(await engine.clearCache(input))
  )

  orca.panels.handle('cli.launchInstaller', async (input) =>
    toStrictJson(await engine.launchInstaller(input))
  )

  orca.panels.handle('cli.launchDesktopApp', async (input) =>
    toStrictJson(await engine.launchDesktopApp(input))
  )
}

export default function activate(orca: OrcaWorkerApi): void {
  const lastPostByJob = new Map<string, { time: number; status: string; phase: string }>()

  const baseDeps: EngineDeps = testDepsOverride ? testDepsOverride() : {}
  const engine = new CliManagerEngine({
    ...baseDeps,
    storage: baseDeps.storage ?? {
      get: (key) => orca.storage.get(key),
      set: (key, value) => orca.storage.set(key, value)
    },
    events: {
      onJobProgress: (job) => {
        const now = Date.now()
        const prev = lastPostByJob.get(job.jobId)
        const isTransition =
          !prev ||
          prev.status !== job.status ||
          prev.phase !== job.phase ||
          job.status === 'completed' ||
          job.status === 'failed' ||
          job.status === 'cancelled'
        if (!isTransition && now - prev.time < 150) {
          return
        }
        lastPostByJob.set(job.jobId, { time: now, status: job.status, phase: job.phase })
        orca.panels.post('cli.job.progress', toStrictJson({ job }))
        baseDeps.events?.onJobProgress?.(job)
      },
      onStateChanged: (reason) => {
        orca.panels.post('cli.state.changed', toStrictJson({ reason }))
        baseDeps.events?.onStateChanged?.(reason)
      },
      onLog: (msg) => {
        orca.log(msg)
        baseDeps.events?.onLog?.(msg)
      }
    }
  })

  activeEngine = engine
  registerWorkerHandlers(orca, engine)
}

export async function deactivate(): Promise<void> {
  if (activeEngine) {
    await activeEngine.dispose()
    activeEngine = null
  }
}
