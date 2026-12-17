import {
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Code,
  CodeView,
  Collapsible,
  Input,
  Progress,
  read,
  Row,
  Select,
  Spinner,
  Stack,
  Text,
  type Tone
} from 'orca'
import type { CliItemState, CliJobState, CliProxyOverride, DownloadJobStatus } from '../../protocol.ts'
import {
  categoryLabel,
  formatMb,
  formatSpeed,
  getStrings,
  jobStatusLabel,
  proxyOverrideLabel,
  type Locale
} from '../i18n.ts'
import {
  cancelCliJob,
  cardActionBusyByCli,
  cardActionErrorByCli,
  cardActionFeedbackByCli,
  commandErrorByCli,
  commandLoadingCliIds,
  commandPreviewsByCli,
  confirmUninstallCliIds,
  dismissJob,
  getInstallOptions,
  launchDesktopApp,
  launchInstaller,
  openCommandCliIds,
  openExternalUrl,
  openInstallCliIds,
  openLogJobIds,
  setConfirmUninstall,
  setJobLogsOpen,
  startCliAction,
  toggleCommandPreview,
  toggleInstallDrawer,
  updateInstallOptions,
  updatePerCliProxy
} from '../state.ts'

const DESKTOP_NETWORK_FEED_IDS = new Set(['cursor', 'dsh', 'codex-desktop', 'orca-opencode'])

const ACTIVE_JOB_STATUSES = new Set<DownloadJobStatus>([
  'queued',
  'downloading',
  'verifying',
  'installing'
])

function jobTone(status: DownloadJobStatus): Tone {
  switch (status) {
    case 'completed':
      return 'success'
    case 'failed':
      return 'danger'
    case 'cancelled':
    case 'paused':
      return 'warning'
    default:
      return 'accent'
  }
}

export interface CliCardProps {
  item: CliItemState
  job: CliJobState | null
  locale: Locale
  mode: 'installed' | 'catalog'
}

export function CliCard({ item, job, locale, mode }: CliCardProps) {
  const t = getStrings(locale)
  const busyMap = read(cardActionBusyByCli)
  const errorMap = read(cardActionErrorByCli)
  const feedbackMap = read(cardActionFeedbackByCli)
  const openCmdMap = read(openCommandCliIds)
  const cmdLoadingMap = read(commandLoadingCliIds)
  const cmdPreviewMap = read(commandPreviewsByCli)
  const cmdErrorMap = read(commandErrorByCli)
  const openInstallMap = read(openInstallCliIds)
  const confirmUninstallMap = read(confirmUninstallCliIds)
  const openLogsMap = read(openLogJobIds)

  const isBusy = Boolean(busyMap[item.id])
  const actionError = errorMap[item.id] ?? null
  const actionFeedback = feedbackMap[item.id] ?? null
  const isCmdOpen = Boolean(openCmdMap[item.id])
  const isCmdLoading = Boolean(cmdLoadingMap[item.id])
  const cmdPreview = cmdPreviewMap[item.id] ?? null
  const cmdError = cmdErrorMap[item.id] ?? null
  const isInstallOpen = Boolean(openInstallMap[item.id])
  const isUninstallConfirmOpen = Boolean(confirmUninstallMap[item.id])
  const installDraft = getInstallOptions(item)

  const isJobActive = job !== null && ACTIVE_JOB_STATUSES.has(job.status)
  const previewAction: 'install' | 'update' | 'uninstall' =
    mode === 'catalog'
      ? 'install'
      : item.status === 'update-available'
        ? 'update'
        : 'install'

  const proxyOptions = (['inherit', 'proxy', 'direct'] as const).map((value) => ({
    value,
    label: proxyOverrideLabel(value, locale)
  }))

  const channelOptions = item.channelOptions.map((ch) => ({
    value: ch,
    label: ch
  }))

  const versionLine = item.installed
    ? `${t.versionLabel}: ${item.installedVersion ?? '?'}${
        item.latestVersion
          ? item.status === 'update-available'
            ? ` → ${item.latestVersion}`
            : ` (${t.latestLabel}: ${item.latestVersion})`
          : ''
      }`
    : item.latestVersion
      ? `${t.latestLabel}: ${item.latestVersion}`
      : null

  const releaseUrl = item.releasePageUrl ?? item.updateDownloadUrl
  const showDesktopProxySelect = DESKTOP_NETWORK_FEED_IDS.has(item.id)
  const hasDesktopActions =
    isJobActive ||
    item.canDownloadInstaller ||
    Boolean(item.downloadedInstallerPath) ||
    Boolean(releaseUrl) ||
    item.canLaunchApp ||
    showDesktopProxySelect

  return (
    <Card title={item.name} description={item.description}>
      <Stack gap="sm">
        <Row gap="xs" wrap align="center">
          <Badge tone="neutral">{categoryLabel(item.category, locale)}</Badge>
          {item.readOnly ? <Badge tone="neutral">{t.readOnlyBadge}</Badge> : null}
          {item.status === 'update-available' ? (
            <Badge tone="accent">{t.updateAvailable}</Badge>
          ) : null}
          {(item.status === 'up-to-date' ||
            (item.readOnly && item.status === 'app-managed' && Boolean(item.latestVersion))) &&
          item.installed ? (
            <Badge tone="success">{t.upToDate}</Badge>
          ) : null}
          {item.supportsDirectChinaMirror ? (
            <Badge tone="success">{t.chinaMirrorBadge}</Badge>
          ) : null}
          {item.hasPartialDownload ? (
            <Badge tone="warning">{t.partialBadge(item.partialBytes)}</Badge>
          ) : null}
        </Row>

        <Stack gap="xs">
          <Row gap="sm" wrap align="center">
            <Code>{item.packageOrRepo}</Code>
            {versionLine ? (
              <Text size="xs" weight="medium">
                {versionLine}
              </Text>
            ) : null}
          </Row>
          {item.installedPath ? (
            <Text size="xs" muted>
              {`${t.pathLabel}: ${item.installedPath}`}
            </Text>
          ) : null}
          {item.readOnly && item.readOnlyReason ? (
            <Text size="xs" muted>
              {item.readOnlyReason}
            </Text>
          ) : null}
          {item.updateCheckNote ? (
            <Text size="xs" muted>
              {item.updateCheckNote}
            </Text>
          ) : null}
          {item.checkError ? (
            <Callout tone="warning" title={t.errorTitle}>
              {item.checkError}
            </Callout>
          ) : null}
        </Stack>

        {!item.readOnly && item.category !== 'desktop' ? (
          <Row gap="xs" wrap align="center" justify="between">
            <Row gap="xs" wrap align="center">
              {isJobActive && job ? (
                <Button
                  key={`cancel-job-${item.id}`}
                  size="xs"
                  variant="outline"
                  tone="danger"
                  icon="stop"
                  disabled={isBusy}
                  onPress={() => void cancelCliJob(item.id, job.jobId)}
                >
                  {t.cancelJob}
                </Button>
              ) : null}
              {isJobActive && job ? (
                <Text size="xs" muted>
                  {t.cancelPreservesPart}
                </Text>
              ) : null}

              {!isJobActive && item.hasPartialDownload ? (
                <Button
                  key={`resume-${item.id}`}
                  size="xs"
                  variant="solid"
                  tone="accent"
                  icon="play"
                  disabled={isBusy}
                  onPress={() => void startCliAction({ cliId: item.id, action: 'resume' })}
                >
                  {t.resume}
                </Button>
              ) : null}

              {!isJobActive && mode === 'installed' && item.status === 'update-available' ? (
                <Button
                  key={`update-${item.id}`}
                  size="xs"
                  variant="solid"
                  tone="accent"
                  icon="download"
                  disabled={isBusy}
                  onPress={() => void startCliAction({ cliId: item.id, action: 'update' })}
                >
                  {t.update}
                </Button>
              ) : null}

              {!isJobActive &&
              mode === 'installed' &&
              item.status !== 'update-available' &&
              item.installed ? (
                <Button
                  key={`reinstall-${item.id}`}
                  size="xs"
                  variant="outline"
                  icon="refresh"
                  disabled={isBusy}
                  onPress={() => void startCliAction({ cliId: item.id, action: 'reinstall' })}
                >
                  {t.reinstall}
                </Button>
              ) : null}

              {!isJobActive && mode === 'catalog' ? (
                <Button
                  key={`install-toggle-${item.id}`}
                  size="xs"
                  variant={isInstallOpen ? 'outline' : 'solid'}
                  tone="accent"
                  icon="add"
                  onPress={() => toggleInstallDrawer(item)}
                >
                  {t.install}
                </Button>
              ) : null}

              {!isJobActive ? (
                <Button
                  key={`commands-${item.id}`}
                  size="xs"
                  variant="outline"
                  icon="terminal"
                  onPress={() =>
                    void toggleCommandPreview({
                      cliId: item.id,
                      action: mode === 'catalog' ? 'install' : previewAction,
                      version: mode === 'catalog' ? installDraft.version : undefined,
                      channel:
                        mode === 'catalog' && channelOptions.length > 0
                          ? installDraft.channel
                          : undefined
                    })
                  }
                >
                  {isCmdOpen ? t.hideCommands : t.commands}
                </Button>
              ) : null}

              {!isJobActive && mode === 'installed' && item.installed ? (
                <Button
                  key={`uninstall-${item.id}`}
                  size="xs"
                  variant="ghost"
                  tone="danger"
                  icon="delete"
                  disabled={isBusy}
                  onPress={() => setConfirmUninstall(item.id, !isUninstallConfirmOpen)}
                >
                  {t.uninstall}
                </Button>
              ) : null}
            </Row>

            <Select
              key={`proxy-select-${item.id}`}
              label={`${t.proxyOverrideLabel} ${item.name}`}
              labelHidden
              value={item.proxyOverride}
              options={proxyOptions}
              onChange={(val) => void updatePerCliProxy(item.id, val as CliProxyOverride)}
            />
          </Row>
        ) : hasDesktopActions ? (
          <Row gap="xs" wrap align="center" justify="between">
            <Row gap="xs" wrap align="center">
              {isJobActive && job ? (
                <Button
                  key={`cancel-job-${item.id}`}
                  size="xs"
                  variant="outline"
                  tone="danger"
                  icon="stop"
                  disabled={isBusy}
                  onPress={() => void cancelCliJob(item.id, job.jobId)}
                >
                  {t.cancelJob}
                </Button>
              ) : null}
              {isJobActive && job ? (
                <Text size="xs" muted>
                  {t.cancelPreservesPart}
                </Text>
              ) : null}

              {!isJobActive && item.downloadedInstallerPath ? (
                <Button
                  key={`launch-installer-${item.id}`}
                  size="xs"
                  variant="solid"
                  tone="accent"
                  icon="play"
                  disabled={isBusy}
                  onPress={() => void launchInstaller(item.id)}
                >
                  {t.runInstaller}
                </Button>
              ) : null}

              {!isJobActive && item.canDownloadInstaller && item.downloadedInstallerPath ? (
                <Button
                  key={`redownload-installer-${item.id}`}
                  size="xs"
                  variant="outline"
                  icon="refresh"
                  disabled={isBusy}
                  onPress={() =>
                    void startCliAction({ cliId: item.id, action: 'download-installer' })
                  }
                >
                  {t.redownloadInstaller}
                </Button>
              ) : null}

              {!isJobActive &&
              item.canDownloadInstaller &&
              !item.downloadedInstallerPath &&
              item.hasPartialDownload ? (
                <Button
                  key={`resume-installer-${item.id}`}
                  size="xs"
                  variant="solid"
                  tone="accent"
                  icon="play"
                  disabled={isBusy}
                  onPress={() => void startCliAction({ cliId: item.id, action: 'resume' })}
                >
                  {t.resumeInstaller}
                </Button>
              ) : null}

              {!isJobActive &&
              item.canDownloadInstaller &&
              !item.downloadedInstallerPath &&
              !item.hasPartialDownload ? (
                <Button
                  key={`download-installer-${item.id}`}
                  size="xs"
                  variant="solid"
                  tone="accent"
                  icon="download"
                  disabled={isBusy}
                  onPress={() =>
                    void startCliAction({ cliId: item.id, action: 'download-installer' })
                  }
                >
                  {t.downloadInstaller}
                </Button>
              ) : null}

              {!isJobActive && releaseUrl ? (
                <Button
                  key={`open-release-${item.id}`}
                  size="xs"
                  variant="outline"
                  icon="open-external"
                  disabled={isBusy}
                  onPress={() => void openExternalUrl(item.id, releaseUrl)}
                >
                  {t.openRelease}
                </Button>
              ) : null}

              {!isJobActive && item.canLaunchApp ? (
                <Button
                  key={`launch-app-${item.id}`}
                  size="xs"
                  variant="outline"
                  icon="rocket"
                  disabled={isBusy}
                  onPress={() => void launchDesktopApp(item.id)}
                >
                  {t.launchApp}
                </Button>
              ) : null}
            </Row>

            {showDesktopProxySelect ? (
              <Select
                key={`proxy-select-${item.id}`}
                label={`${t.proxyOverrideLabel} ${item.name}`}
                labelHidden
                value={item.proxyOverride}
                options={proxyOptions}
                onChange={(val) => void updatePerCliProxy(item.id, val as CliProxyOverride)}
              />
            ) : null}
          </Row>
        ) : null}

        {actionFeedback ? (
          <Callout key={`action-feedback-${item.id}`} tone="success">
            {actionFeedback}
          </Callout>
        ) : null}

        {actionError ? (
          <Callout tone="danger" title={t.errorTitle}>
            {actionError}
          </Callout>
        ) : null}

        {!item.readOnly && item.category !== 'desktop' && mode === 'catalog' && isInstallOpen ? (
          <Box
            key={`install-drawer-${item.id}`}
            border
            padding="sm"
            radius="md"
            background="muted"
            gap="sm"
          >
            <Row gap="sm" wrap align="end">
              <Input
                key={`install-version-${item.id}`}
                label={`${t.versionInputLabel} (${item.name})`}
                value={installDraft.version}
                placeholder={t.versionInputPlaceholder}
                onChange={(val) => updateInstallOptions(item.id, { version: val })}
              />
              {channelOptions.length > 0 ? (
                <Select
                  key={`install-channel-${item.id}`}
                  label={`${t.channelSelectLabel} (${item.name})`}
                  value={installDraft.channel || item.channelOptions[0]}
                  options={channelOptions}
                  onChange={(val) => updateInstallOptions(item.id, { channel: val })}
                />
              ) : null}
            </Row>
            <Row gap="xs" wrap>
              <Button
                key={`install-commands-${item.id}`}
                size="xs"
                variant="outline"
                icon="terminal"
                onPress={() =>
                  void toggleCommandPreview({
                    cliId: item.id,
                    action: 'install',
                    version: installDraft.version,
                    channel: channelOptions.length > 0 ? installDraft.channel : undefined,
                    forceOpen: true
                  })
                }
              >
                {t.commands}
              </Button>
              <Button
                key={`start-install-${item.id}`}
                size="xs"
                variant="solid"
                tone="accent"
                icon="download"
                disabled={isBusy || isJobActive}
                onPress={() =>
                  void startCliAction({
                    cliId: item.id,
                    action: 'install',
                    version: installDraft.version,
                    channel: channelOptions.length > 0 ? installDraft.channel : undefined
                  })
                }
              >
                {t.startInstall}
              </Button>
            </Row>
          </Box>
        ) : null}

        {!item.readOnly && item.category !== 'desktop' && isUninstallConfirmOpen ? (
          <Box
            key={`uninstall-confirm-${item.id}`}
            border="danger"
            padding="sm"
            radius="md"
            background="danger"
            gap="xs"
          >
            <Text size="sm" weight="medium">
              {t.confirmUninstallTitle(item.name)}
            </Text>
            <Row gap="xs">
              <Button
                key={`confirm-uninstall-${item.id}`}
                size="xs"
                variant="solid"
                tone="danger"
                icon="delete"
                disabled={isBusy}
                onPress={() => void startCliAction({ cliId: item.id, action: 'uninstall' })}
              >
                {t.confirmUninstallBtn}
              </Button>
              <Button
                key={`cancel-uninstall-${item.id}`}
                size="xs"
                variant="outline"
                onPress={() => setConfirmUninstall(item.id, false)}
              >
                {t.cancel}
              </Button>
            </Row>
          </Box>
        ) : null}

        {isCmdOpen ? (
          <Box
            key={`command-drawer-${item.id}`}
            border
            padding="sm"
            radius="md"
            background="muted"
            gap="xs"
          >
            {isCmdLoading ? (
              <Row gap="xs" align="center">
                <Spinner label={t.commandPreviewLoading} />
                <Text size="xs" muted>
                  {t.commandPreviewLoading}
                </Text>
              </Row>
            ) : cmdError ? (
              <Callout tone="danger" title={t.errorTitle}>
                {cmdError}
              </Callout>
            ) : cmdPreview ? (
              <Stack gap="xs">
                <Text size="xs" muted>
                  {cmdPreview.proxyNote}
                </Text>
                <CodeView
                  label={`${item.name} ${t.commandPreviewPs}`}
                  code={cmdPreview.powershell}
                  language="powershell"
                  maxHeight="sm"
                  wrap
                />
                <CodeView
                  label={`${item.name} ${t.commandPreviewBash}`}
                  code={cmdPreview.bash}
                  language="bash"
                  maxHeight="sm"
                  wrap
                />
              </Stack>
            ) : null}
          </Box>
        ) : null}

        {job ? (
          <Box
            key={`job-box-${item.id}`}
            border={jobTone(job.status)}
            padding="sm"
            radius="md"
            background="card"
            gap="xs"
          >
            <Row justify="between" align="center" gap="xs">
              <Row gap="xs" align="center" wrap>
                <Badge tone={jobTone(job.status)}>{jobStatusLabel(job.status, locale)}</Badge>
                <Text size="xs" weight="medium">
                  {job.phase}
                </Text>
              </Row>
              {!isJobActive ? (
                <Button
                  key={`dismiss-job-${job.jobId}`}
                  size="xs"
                  variant="ghost"
                  onPress={() => dismissJob(job.jobId)}
                >
                  {t.dismissJob}
                </Button>
              ) : null}
            </Row>

            <Progress
              label={t.jobProgressLabel(item.name)}
              labelHidden
              value={job.percent ?? undefined}
            />

            <Row gap="sm" wrap>
              <Text size="xs" muted>
                {`${formatMb(job.downloadedBytes)}${
                  job.totalBytes !== null ? ` / ${formatMb(job.totalBytes)}` : ''
                }`}
              </Text>
              {job.percent !== null ? (
                <Text size="xs" muted>
                  {`${Math.round(job.percent)}%`}
                </Text>
              ) : null}
              {formatSpeed(job.speedBytesPerSec) ? (
                <Text size="xs" muted>
                  {formatSpeed(job.speedBytesPerSec)}
                </Text>
              ) : null}
              <Text size="xs" muted>
                {t.attemptLabel(job.attempt, job.maxAttempts)}
              </Text>
              <Text size="xs" muted>
                {job.proxyUsed ? `${t.proxyUsedLabel}: ${job.proxyUsed}` : t.directLabel}
              </Text>
            </Row>

            {job.error ? (
              <Callout tone="danger" title={t.errorTitle}>
                {job.error}
              </Callout>
            ) : null}

            {job.logs.length > 0 ? (
              <Collapsible
                title={t.logsTitle(job.logs.length)}
                open={Boolean(openLogsMap[job.jobId])}
                onChange={(open) => setJobLogsOpen(job.jobId, open)}
              >
                <CodeView
                  label={t.jobLogsLabel(item.name)}
                  code={job.logs.join('\n')}
                  language="text"
                  maxHeight="sm"
                  wrap
                />
              </Collapsible>
            ) : null}
          </Box>
        ) : null}
      </Stack>
    </Card>
  )
}
