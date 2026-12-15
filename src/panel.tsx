import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Heading,
  List,
  ListItem,
  plugin,
  Progress,
  read,
  Row,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import type { CliJobState, CliManagerState } from './protocol.ts'

const managerState = atom<CliManagerState | null>(null)
const activeJob = atom<CliJobState | null>(null)
const busy = atom<boolean>(false)
const lastError = atom<string | null>(null)

async function refreshState(): Promise<void> {
  try {
    set(lastError, null)
    const state = await plugin.request('cli.getState')
    set(managerState, state)
  } catch (err) {
    set(lastError, err instanceof Error ? err.message : String(err))
  }
}

async function scanInstalled(): Promise<void> {
  set(busy, true)
  set(lastError, null)
  try {
    const state = await plugin.request('cli.scanInstalled')
    set(managerState, state)
  } catch (err) {
    set(lastError, err instanceof Error ? err.message : String(err))
  } finally {
    set(busy, false)
  }
}

async function checkUpdates(): Promise<void> {
  set(busy, true)
  set(lastError, null)
  try {
    const res = await plugin.request('cli.checkUpdates')
    set(managerState, res.state)
  } catch (err) {
    set(lastError, err instanceof Error ? err.message : String(err))
  } finally {
    set(busy, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('cli.job.progress', ({ job }) => {
      set(activeJob, job)
    }),
    plugin.on('cli.state.changed', () => {
      void refreshState()
    })
  )
  void refreshState()
}

export default function Panel() {
  const state = read(managerState)
  const job = read(activeJob)
  const isBusy = read(busy)
  const error = read(lastError)

  if (!state) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading>CLI Manager</Heading>
          <Spinner label="Loading CLI Manager state" />
        </Row>
        {error ? (
          <Callout tone="danger" title="Error">
            {error}
          </Callout>
        ) : (
          <Text muted size="sm">
            Loading catalog, proxy settings, and cache...
          </Text>
        )}
      </Stack>
    )
  }

  const installedCount = state.items.filter((i) => i.installed).length
  const updatesCount = state.items.filter((i) => i.status === 'update-available').length
  const proxyLabel = state.systemProxy.enabled
    ? state.systemProxy.proxyUrl ?? 'System Proxy'
    : state.settings.mode === 'custom' && state.settings.customProxyUrl
      ? state.settings.customProxyUrl
      : 'Direct'

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>CLI Manager</Heading>
        <Row gap="xs">
          <Badge tone="accent">{`${installedCount}/${state.items.length} installed`}</Badge>
          {updatesCount > 0 ? <Badge tone="warning">{`${updatesCount} updates`}</Badge> : null}
        </Row>
      </Row>

      <Row gap="xs" wrap>
        <Button icon="refresh" disabled={isBusy} onPress={scanInstalled}>
          Scan
        </Button>
        <Button variant="outline" icon="download" disabled={isBusy} onPress={checkUpdates}>
          Check Updates
        </Button>
      </Row>

      {error ? (
        <Callout tone="danger" title="Request Failed">
          {error}
        </Callout>
      ) : null}

      {job ? (
        <Card title={`Job: ${job.cliId} (${job.action})`} description={job.phase}>
          <Stack gap="xs">
            <Progress label={`${job.cliId} progress`} value={job.percent ?? undefined} />
            <Text size="xs" muted>
              {`${job.status} · ${job.downloadedBytes} bytes${job.totalBytes ? ` / ${job.totalBytes}` : ''}`}
            </Text>
          </Stack>
        </Card>
      ) : null}

      <Card title="Network & Cache" description={`Proxy: ${proxyLabel}`}>
        <Row gap="sm" wrap>
          <Badge tone="neutral">{`Mode: ${state.settings.mode}`}</Badge>
          <Badge tone="neutral">{`npm: ${state.settings.npmMirror}`}</Badge>
          <Badge tone="neutral">{`PyPI: ${state.settings.pypiMirror}`}</Badge>
          <Badge tone="neutral">{`Cache: ${state.cache.length}`}</Badge>
        </Row>
      </Card>

      <List label="Managed CLIs">
        {state.items.map((item) => (
          <ListItem
            key={item.id}
            title={item.name}
            description={`${item.category} · ${item.installedVersion ?? 'not installed'}${item.latestVersion ? ` → ${item.latestVersion}` : ''} · ${item.status}`}
            icon={item.readOnly ? 'info' : 'terminal'}
          />
        ))}
      </List>
    </Stack>
  )
}
