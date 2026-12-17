import { Button, EmptyState, Input, read, Row, set, Stack, Switch } from 'orca'
import type { CliItemState, CliManagerState } from '../../protocol.ts'
import { CliCard } from '../components/CliCard.tsx'
import { getStrings, type Locale } from '../i18n.ts'
import {
  catalogCategory,
  type CatalogFilterCategory,
  catalogSearch,
  catalogShowAll,
  getLatestJobForCli
} from '../state.ts'

export interface CatalogTabProps {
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

export function CatalogTab({ state, locale }: CatalogTabProps) {
  const t = getStrings(locale)
  const query = read(catalogSearch).trim()
  const category = read(catalogCategory)
  const showAll = read(catalogShowAll)

  const installableItems = state.items.filter(
    (item) => item.category !== 'desktop' && !item.readOnly
  )
  const baseItems = showAll
    ? installableItems
    : installableItems.filter((item) => !item.installed)

  const filteredItems = baseItems.filter(
    (item) => (category === 'all' || item.category === category) && matchesSearch(item, query)
  )

  const chips: readonly { id: CatalogFilterCategory; label: string }[] = [
    { id: 'all', label: t.filterAll },
    { id: 'native', label: t.filterNative },
    { id: 'npm', label: t.filterNpm },
    { id: 'uv', label: t.filterUv }
  ]

  return (
    <Stack gap="md">
      <Input
        key="catalog-search"
        label={t.searchLabel}
        labelHidden
        type="search"
        value={read(catalogSearch)}
        placeholder={t.searchPlaceholderCatalog}
        onChange={(v) => set(catalogSearch, v)}
      />

      <Row justify="between" align="center" wrap gap="sm">
        <Row gap="xs" wrap>
          {chips.map((chip) => {
            const active = category === chip.id
            return (
              <Button
                key={`catalog-chip-${chip.id}`}
                size="xs"
                variant={active ? 'solid' : 'outline'}
                tone={active ? 'accent' : 'neutral'}
                onPress={() => set(catalogCategory, chip.id)}
              >
                {chip.label}
              </Button>
            )
          })}
        </Row>

        <Switch
          key="catalog-show-all"
          label={t.showAllInstallable(installableItems.length)}
          checked={showAll}
          onChange={(checked) => set(catalogShowAll, checked)}
        />
      </Row>

      {filteredItems.length === 0 ? (
        <EmptyState
          title={t.emptyFilteredTitle}
          description={t.emptyFilteredDesc}
          icon="search"
        />
      ) : (
        <Stack gap="sm">
          {filteredItems.map((item) => (
            <CliCard
              key={`cli-card-${item.id}`}
              item={item}
              job={getLatestJobForCli(item.id, state)}
              locale={locale}
              mode="catalog"
            />
          ))}
        </Stack>
      )}
    </Stack>
  )
}
