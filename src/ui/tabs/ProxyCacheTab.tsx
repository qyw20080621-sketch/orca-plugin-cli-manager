import {
  Badge,
  Box,
  Button,
  Callout,
  Card,
  EmptyState,
  Input,
  RadioGroup,
  read,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Table,
  type TableColumn,
  type TableRow,
  Text,
  type Tone
} from 'orca'
import type {
  CacheEntryInfo,
  CliManagerState,
  NpmMirrorPreset,
  ProxyMode,
  ProxyProbeResult,
  PypiMirrorPreset
} from '../../protocol.ts'
import {
  cacheKindLabel,
  formatBytes,
  getStrings,
  type Locale,
  npmMirrorLabel,
  proxyModeLabel,
  pypiMirrorLabel,
  redactDisplayProxyUrl
} from '../i18n.ts'
import {
  cacheBusy,
  cacheFeedback,
  clearAllCache,
  confirmClearAllCache,
  launchInstallerFromCache,
  proxyTestError,
  proxyTesting,
  proxyTestOutput,
  removeCacheEntry,
  resumeCacheEntry,
  runProxyTest,
  saveProxySettings,
  settingsDraft,
  settingsFeedback,
  settingsSaving,
  updateSettingsDraft
} from '../state.ts'

export interface ProxyCacheTabProps {
  state: CliManagerState
  locale: Locale
}

function formatProbeCell(
  ok: boolean,
  status: number | null,
  ms: number | null,
  error: string | null
): string {
  if (ok) {
    const statusText = status !== null ? String(status) : 'OK'
    const msText = ms !== null ? `${ms} ms` : '-'
    return `${statusText} · ${msText}`
  }
  const reason = error ?? (status !== null ? `HTTP ${status}` : 'Failed')
  return ms !== null ? `ERR (${ms} ms) · ${reason}` : `ERR · ${reason}`
}

function cacheTone(kind: CacheEntryInfo['kind']): Tone {
  switch (kind) {
    case 'partial':
      return 'warning'
    case 'verified':
      return 'success'
    case 'backup':
      return 'neutral'
  }
}

export function ProxyCacheTab({ state, locale }: ProxyCacheTabProps) {
  const t = getStrings(locale)
  const draft = read(settingsDraft)
  const saving = read(settingsSaving)
  const feedback = read(settingsFeedback)

  const testing = read(proxyTesting)
  const testErr = read(proxyTestError)
  const testOut = read(proxyTestOutput)

  const isCacheBusy = read(cacheBusy)
  const confirmClearAll = read(confirmClearAllCache)
  const cFeedback = read(cacheFeedback)

  const proxyModeOptions = (['system', 'custom', 'direct'] as const).map((m) => ({
    value: m,
    label: proxyModeLabel(m, locale)
  }))

  const npmOptions = (['official', 'npmmirror', 'custom'] as const).map((p) => ({
    value: p,
    label: npmMirrorLabel(p, locale)
  }))

  const pypiOptions = (['official', 'tsinghua', 'custom'] as const).map((p) => ({
    value: p,
    label: pypiMirrorLabel(p, locale)
  }))

  const probeColumns: readonly TableColumn[] = [
    { key: 'target', label: t.tableColTarget, width: 'xs' },
    { key: 'direct', label: t.tableColDirect, width: 'auto' },
    { key: 'proxy', label: t.tableColProxy, width: 'auto' }
  ]

  const probeRows: readonly TableRow[] = (testOut?.results ?? []).map((r: ProxyProbeResult) => ({
    key: r.target,
    cells: {
      target: r.target,
      direct: formatProbeCell(r.directOk, r.directStatus, r.directMs, r.directError),
      proxy: formatProbeCell(r.proxyOk, r.proxyStatus, r.proxyMs, r.proxyError)
    }
  }))

  return (
    <Stack gap="md">
      <Card
        key="proxy-settings-card"
        title={t.proxySettingsTitle}
        description={t.systemProxyDetected(
          redactDisplayProxyUrl(state.systemProxy.proxyUrl),
          state.systemProxy.source,
          state.systemProxy.enabled
        )}
      >
        {draft ? (
          <Stack gap="sm">
            <RadioGroup
              key="proxy-mode-radio"
              label={t.proxyModeField}
              value={draft.mode}
              options={proxyModeOptions}
              orientation="horizontal"
              onChange={(val) => updateSettingsDraft({ mode: val as ProxyMode })}
            />

            <Input
              key="custom-proxy-url"
              label={t.customProxyLabel}
              value={draft.customProxyUrl}
              placeholder={t.customProxyPlaceholder}
              onChange={(val) => updateSettingsDraft({ customProxyUrl: val })}
            />

            <Input
              key="no-proxy-input"
              label={t.noProxyLabel}
              value={draft.noProxy}
              placeholder={t.noProxyPlaceholder}
              onChange={(val) => updateSettingsDraft({ noProxy: val })}
            />

            <Select
              key="npm-mirror-select"
              label={t.npmMirrorLabel}
              value={draft.npmMirror}
              options={npmOptions}
              onChange={(val) => updateSettingsDraft({ npmMirror: val as NpmMirrorPreset })}
            />

            {draft.npmMirror === 'custom' ? (
              <Input
                key="custom-npm-registry"
                label={t.customNpmLabel}
                value={draft.customNpmRegistry}
                placeholder="https://registry.example.com"
                onChange={(val) => updateSettingsDraft({ customNpmRegistry: val })}
              />
            ) : null}

            <Select
              key="pypi-mirror-select"
              label={t.pypiMirrorLabel}
              value={draft.pypiMirror}
              options={pypiOptions}
              onChange={(val) => updateSettingsDraft({ pypiMirror: val as PypiMirrorPreset })}
            />

            {draft.pypiMirror === 'custom' ? (
              <Input
                key="custom-pypi-index"
                label={t.customPypiLabel}
                value={draft.customPypiIndexUrl}
                placeholder="https://pypi.example.com/simple"
                onChange={(val) => updateSettingsDraft({ customPypiIndexUrl: val })}
              />
            ) : null}

            <Row gap="sm" wrap>
              <Input
                key="max-retries-input"
                label={t.maxRetriesLabel}
                value={draft.maxRetriesText}
                onChange={(val) => updateSettingsDraft({ maxRetriesText: val })}
              />
              <Input
                key="timeout-sec-input"
                label={t.timeoutSecLabel}
                value={draft.timeoutSecText}
                onChange={(val) => updateSettingsDraft({ timeoutSecText: val })}
              />
            </Row>

            {feedback ? (
              <Callout tone={feedback.tone}>
                {feedback.message}
              </Callout>
            ) : null}

            <Row gap="xs">
              <Button
                key="save-settings-btn"
                variant="solid"
                tone="accent"
                icon="check"
                disabled={saving}
                onPress={() => void saveProxySettings()}
              >
                {t.saveSettings}
              </Button>
            </Row>
          </Stack>
        ) : null}
      </Card>

      <Card key="proxy-diagnostics-card" title={t.diagnosticsTitle}>
        <Stack gap="sm">
          <Row gap="xs" align="center" wrap>
            <Button
              key="test-proxy-btn"
              variant="outline"
              icon="activity"
              disabled={testing}
              onPress={() => void runProxyTest()}
            >
              {t.testProxyBtn}
            </Button>
            {testing ? <Spinner label={t.testingProxy} /> : null}
            {testOut ? (
              <Text size="xs" muted>
                {t.testedProxyUrl(testOut.proxyUrl)}
              </Text>
            ) : null}
          </Row>

          {testErr ? (
            <Callout tone="danger" title={t.errorTitle}>
              {testErr}
            </Callout>
          ) : null}

          {testOut ? (
            <Table
              key="proxy-diagnostics-table"
              label={t.diagnosticsTitle}
              columns={probeColumns}
              rows={probeRows}
              emptyText={t.diagnosticsEmpty}
            />
          ) : (
            <Text size="xs" muted>
              {t.diagnosticsEmpty}
            </Text>
          )}
        </Stack>
      </Card>

      <Card key="cache-management-card" title={`${t.cacheTitle} (${state.cache.length})`}>
        <Stack gap="sm">
          {cFeedback ? (
            <Callout tone={cFeedback.tone}>
              {cFeedback.message}
            </Callout>
          ) : null}

          {state.cache.length > 0 ? (
            <Row gap="xs" align="center" wrap>
              <Button
                key="clear-all-cache-btn"
                size="xs"
                variant="outline"
                tone="danger"
                icon="delete"
                disabled={isCacheBusy}
                onPress={() => set(confirmClearAllCache, !confirmClearAll)}
              >
                {t.clearAllCache}
              </Button>
            </Row>
          ) : null}

          {confirmClearAll ? (
            <Box
              key="clear-all-cache-confirm"
              border="danger"
              padding="sm"
              radius="md"
              background="danger"
              gap="xs"
            >
              <Text size="sm" weight="medium">
                {t.confirmClearAllText}
              </Text>
              <Row gap="xs">
                <Button
                  key="confirm-clear-all-btn"
                  size="xs"
                  variant="solid"
                  tone="danger"
                  disabled={isCacheBusy}
                  onPress={() => void clearAllCache()}
                >
                  {t.confirmClearAllBtn}
                </Button>
                <Button
                  key="cancel-clear-all-btn"
                  size="xs"
                  variant="outline"
                  onPress={() => set(confirmClearAllCache, false)}
                >
                  {t.cancel}
                </Button>
              </Row>
            </Box>
          ) : null}

          {state.cache.length === 0 ? (
            <EmptyState
              title={t.cacheEmptyTitle}
              description={t.cacheEmptyDesc}
              icon="database"
            />
          ) : (
            <Stack gap="xs">
              {state.cache.map((entry) => {
                const matchingItem = state.items.find((i) => i.id === entry.cliId) ?? null
                const canRunCachedInstaller =
                  entry.kind === 'verified' &&
                  matchingItem !== null &&
                  matchingItem.category === 'desktop' &&
                  matchingItem.downloadedInstallerPath === entry.path &&
                  (entry.fileName.toLowerCase().endsWith('.exe') ||
                    entry.fileName.toLowerCase().endsWith('.msi'))
                return (
                  <Box
                    key={`cache-entry-${entry.id}`}
                    border
                    padding="sm"
                    radius="md"
                    background="muted"
                    gap="xs"
                  >
                    <Row justify="between" align="center" gap="xs" wrap>
                      <Row gap="xs" align="center" wrap>
                        <Badge tone={cacheTone(entry.kind)}>
                          {cacheKindLabel(entry.kind, locale)}
                        </Badge>
                        <Text size="sm" weight="medium">
                          {entry.fileName}
                        </Text>
                      </Row>
                      <Text size="xs" muted>
                        {`${entry.cliId} · ${formatBytes(entry.bytes)}${
                          entry.totalBytes ? ` / ${formatBytes(entry.totalBytes)}` : ''
                        }`}
                      </Text>
                    </Row>

                    <Row gap="xs" wrap>
                      {entry.kind === 'partial' ? (
                        <Button
                          key={`cache-resume-${entry.id}`}
                          size="xs"
                          variant="solid"
                          tone="accent"
                          icon="play"
                          disabled={isCacheBusy}
                          onPress={() => void resumeCacheEntry(entry.cliId)}
                        >
                          {t.resume}
                        </Button>
                      ) : null}
                      {canRunCachedInstaller ? (
                        <Button
                          key={`cache-launch-${entry.id}`}
                          size="xs"
                          variant="solid"
                          tone="accent"
                          icon="play"
                          disabled={isCacheBusy}
                          onPress={() => void launchInstallerFromCache(entry.cliId)}
                        >
                          {t.runInstaller}
                        </Button>
                      ) : null}
                      <Button
                        key={`cache-delete-${entry.id}`}
                        size="xs"
                        variant="outline"
                        tone="danger"
                        icon="delete"
                        disabled={isCacheBusy}
                        onPress={() => void removeCacheEntry(entry.id)}
                      >
                        {t.deleteCacheItem}
                      </Button>
                    </Row>
                  </Box>
                )
              })}
            </Stack>
          )}
        </Stack>
      </Card>
    </Stack>
  )
}
