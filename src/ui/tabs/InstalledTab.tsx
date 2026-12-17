import { Button, EmptyState, Heading, Input, read, Row, set, Stack } from 'orca'
import type { CliItemState, CliManagerState } from '../../protocol.ts'
import { CliCard } from '../components/CliCard.tsx'
import { getStrings, type Locale } from '../i18n.ts'
import {
  activeTab,
  getLatestJobForCli,
  installedCategory,
  type InstalledFilterCategory,
  installedSearch
} from '../state.ts'

export interface InstalledTabProps {
  state: CliManagerState
  locale: Locale
}

function matchesSearch(item: CliItemState, query: string): boolean {
  if (!query) return true
  const q = query.toLowerCase()
  return (
    item.name.toLowerCase().includes(q) ||
    item.id.toLowerCase().includes(q) ||
    item.packageOrRepo.toLowerCase().includes(q) ||
    item.description.toLowerCase().includes(q)
  )
}

export function InstalledTab({ state, locale }: InstalledTabProps) {
  const t = getStrings(locale)
  const query = read(installedSearch).trim()
  const category = read(installedCategory)

  const relevantItems = state.items.filter((item) => {
    const hasJob = getLatestJobForCli(item.id, state) !== null
    return item.installed || item.hasPartialDownload || hasJob
  })

  const filteredItems = relevantItems.filter(
    (item) => (category === 'all' || item.category === category) && matchesSearch(item, query)
  )

  const updatesGroup = filteredItems.filter((item) => item.status === 'update-available')
  const installedGroup = filteredItems.filter(
    (item) => !item.readOnly && item.status !== 'update-available'
  )
  const appManagedGroup = filteredItems.filter(
    (item) => item.readOnly && item.status !== 'update-available'
  )

  const chips: readonly { id: InstalledFilterCategory; label: string }[] = [
    { id: 'all', label: t.filterAll },
    { id: 'native', label: t.filterNative },
    { id: 'npm', label: t.filterNpm },
    { id: 'uv', label: t.filterUv },
    { id: 'desktop', label: t.filterDesktop }
  ]

  return (
    <Stack gap="md">
      <Input
        key="installed-search"
        label={t.searchLabel}
        labelHidden
        type="search"
        value={read(installedSearch)}
        placeholder={t.searchPlaceholderInstalled}
        onChange={(v) => set(installedSearch, v)}
      />

      <Row gap="xs" wrap>
        {chips.map((chip) => {
          const active = category === chip.id
          return (
            <Button
              key={`installed-chip-${chip.id}`}
              size="xs"
              variant={active ? 'solid' : 'outline'}
              tone={active ? 'accent' : 'neutral'}
              onPress={() => set(installedCategory, chip.id)}
            >
              {chip.label}
            </Button>
          )
        })}
      </Row>

      {relevantItems.length === 0 ? (
        <EmptyState
          title={t.emptyInstalledTitle}
          description={t.emptyInstalledDesc}
          icon="package"
        >
          <Button
            key="empty-browse-catalog"
            variant="solid"
            tone="accent"
            icon="add"
            onPress={() => set(activeTab, 'catalog')}
          >
            {t.goToCatalog}
          </Button>
        </EmptyState>
      ) : filteredItems.length === 0 ? (
        <EmptyState
          title={t.emptyFilteredTitle}
          description={t.emptyFilteredDesc}
          icon="search"
        />
      ) : (
        <Stack gap="md">
          {updatesGroup.length > 0 ? (
            <Stack gap="sm">
              <Heading level={3}>{`${t.groupUpdates} (${updatesGroup.length})`}</Heading>
              {updatesGroup.map((item) => (
                <CliCard
                  key={`cli-card-${item.id}`}
                  item={item}
                  job={getLatestJobForCli(item.id, state)}
                  locale={locale}
                  mode="installed"
                />
              ))}
            </Stack>
          ) : null}

          {installedGroup.length > 0 ? (
            <Stack gap="sm">
              <Heading level={3}>{`${t.groupInstalled} (${installedGroup.length})`}</Heading>
              {installedGroup.map((item) => (
                <CliCard
                  key={`cli-card-${item.id}`}
                  item={item}
                  job={getLatestJobForCli(item.id, state)}
                  locale={locale}
                  mode="installed"
                />
              ))}
            </Stack>
          ) : null}

          {appManagedGroup.length > 0 ? (
            <Stack gap="sm">
              <Heading level={3}>{`${t.groupAppManaged} (${appManagedGroup.length})`}</Heading>
              {appManagedGroup.map((item) => (
                <CliCard
                  key={`cli-card-${item.id}`}
                  item={item}
                  job={getLatestJobForCli(item.id, state)}
                  locale={locale}
                  mode="installed"
                />
              ))}
            </Stack>
          ) : null}
        </Stack>
      )}
    </Stack>
  )
}
