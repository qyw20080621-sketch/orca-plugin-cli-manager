import {
  Badge,
  Button,
  Callout,
  Heading,
  read,
  Row,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  type PanelContext
} from 'orca'
import { formatProxySummary, getStrings } from './ui/i18n.ts'
import {
  activeTab,
  checkAllUpdates,
  checkSummaryNote,
  checkWarnings,
  getEffectiveLocale,
  headerBusy,
  headerError,
  managerState,
  scanInstalled,
  setupPanelSubscriptions,
  type TabId,
  toggleLocale
} from './ui/state.ts'
import { CatalogTab } from './ui/tabs/CatalogTab.tsx'
import { InstalledTab } from './ui/tabs/InstalledTab.tsx'
import { ProxyCacheTab } from './ui/tabs/ProxyCacheTab.tsx'

export function setup(ctx: PanelContext): void {
  setupPanelSubscriptions(ctx)
}

export default function Panel() {
  const locale = getEffectiveLocale()
  const t = getStrings(locale)
  const state = read(managerState)
  const isBusy = read(headerBusy)
  const error = read(headerError)
  const summary = read(checkSummaryNote)
  const warnings = read(checkWarnings)
  const currentTab = read(activeTab)

  if (!state) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading>{t.title}</Heading>
          <Row gap="xs" align="center">
            <Button key="locale-toggle" size="xs" variant="outline" onPress={toggleLocale}>
              中/EN
            </Button>
            <Spinner label={t.loadingLabel} />
          </Row>
        </Row>
        {error ? (
          <Callout tone="danger" title={t.errorTitle}>
            {error}
          </Callout>
        ) : (
          <Text muted size="sm">
            {t.loading}
          </Text>
        )}
      </Stack>
    )
  }

  const installedCount = state.items.filter((i) => i.installed).length
  const updatesCount = state.items.filter((i) => i.status === 'update-available').length
  const proxySummary = formatProxySummary(state.settings, state.systemProxy, locale)

  return (
    <Stack gap="md">
      <Row justify="between" align="center" wrap gap="xs">
        <Row gap="xs" align="center" wrap>
          <Heading>{t.title}</Heading>
          <Badge tone="neutral">{t.installedCount(installedCount, state.items.length)}</Badge>
          {updatesCount > 0 ? (
            <Badge tone="accent">{t.updatesCount(updatesCount)}</Badge>
          ) : null}
        </Row>
        <Button key="locale-toggle" size="xs" variant="outline" onPress={toggleLocale}>
          中/EN
        </Button>
      </Row>

      <Row justify="between" align="center" wrap gap="xs">
        <Badge key="proxy-summary-pill" tone="neutral">
          {proxySummary}
        </Badge>
        <Row gap="xs" wrap>
          <Button
            key="scan-btn"
            size="sm"
            variant="outline"
            icon="refresh"
            disabled={isBusy}
            onPress={() => void scanInstalled()}
          >
            {t.scan}
          </Button>
          <Button
            key="check-updates-btn"
            size="sm"
            variant="solid"
            tone="accent"
            icon="download"
            disabled={isBusy}
            onPress={() => void checkAllUpdates()}
          >
            {t.checkUpdates}
          </Button>
        </Row>
      </Row>

      {error ? (
        <Callout tone="danger" title={t.errorTitle}>
          {error}
        </Callout>
      ) : null}

      {summary ? (
        <Callout tone="accent">
          {summary}
        </Callout>
      ) : null}

      {warnings.length > 0 ? (
        <Callout tone="warning" title={t.warningsTitle}>
          {warnings.slice(0, 3).join(' · ')}
        </Callout>
      ) : null}

      <Tabs
        key="main-tabs"
        label={t.tabsLabel}
        value={currentTab}
        onChange={(val) => set(activeTab, val as TabId)}
      >
        <Tab value="updates" label={t.tabUpdates} icon="package">
          <InstalledTab state={state} locale={locale} />
        </Tab>
        <Tab value="catalog" label={t.tabCatalog} icon="add">
          <CatalogTab state={state} locale={locale} />
        </Tab>
        <Tab value="proxy" label={t.tabProxy} icon="settings">
          <ProxyCacheTab state={state} locale={locale} />
        </Tab>
      </Tabs>
    </Stack>
  )
}
