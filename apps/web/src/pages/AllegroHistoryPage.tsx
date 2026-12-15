import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { API_BASE_URL } from '../config/api'
import {
  aggregateListingStories,
  attachRelatedDayEvents,
  describeStoryDetail,
  summarizeRefreshRun,
  summarizeStories,
  type ListingStory,
  type StoryEventInput,
} from '../utils/inventoryRefreshStories'
import {
  deriveLiveProgress,
  extractAllegroCounters,
  extractAllegroFailedListings,
  extractReconciliationTimeouts,
  formatCounter,
  formatPercent,
  isActualImport,
  type InventoryCursorLike,
} from '../utils/inventoryStats'
import { hasFastPollEligibleHistoryWork, startHistoryPolling } from '../utils/historyPolling'
import {
  hasActiveHistoryRows,
  mergeHistoryEvents,
  mergeHistoryRuns,
} from '../utils/historyMerge'
const DAY_MS = 24 * 60 * 60 * 1000

type AllegroHistoryEvent = {
  id: string
  eventType: 'PRICE' | 'STOCK' | 'STATUS' | 'CAMPAIGN' | string
  source: string
  oldValue: string | null
  newValue: string | null
  currency: string | null
  externalCampaignId: string | null
  metadataJson: string | null
  occurredAt: string
  listingId: string
  offerId: string
  sku: string
  listingName: string
}

type AllegroHistoryResponse = {
  status: 'ok'
  period: {
    from: string
    to: string
    timeZone: string
  }
  count: number
  truncated: boolean
  data: AllegroHistoryEvent[]
}

type CatalogSyncRun = {
  id: string
  trigger: 'AUTOMATIC' | 'MANUAL'
  status:
    | 'RUNNING'
    | 'SUCCESS'
    | 'FAILED'
    | 'SKIPPED'
    | 'INTERRUPTED'
  totalOffers: number
  newOffers: number
  renamedOffers: number
  offersWithoutSku: number
  syncedOffers: number
  initializedBaselines: number
  error: string | null
  startedAt: string
  finishedAt: string | null
}

type CatalogSyncRunsResponse = {
  status: 'ok'
  runs: CatalogSyncRun[]
}

type RelatedInventoryImport = {
  id: string
  status: string
  rowsRead: number | null
  rowsImported: number | null
  changedItemCount: number | null
  error: string | null
  startedAt: string
  finishedAt: string | null
}

type InventoryRefreshRun = {
  id: string
  connectionName: string
  triggerType: string
  status:
    | 'RUNNING'
    | 'COMPLETED'
    | 'IMPORT_ONLY'
    | 'SUCCESS'
    | 'FAILED'
    | 'INTERRUPTED'
  importStatus: string | null
  rowsImported: number
  changedItemCount: number
  error: string | null
  automationDetails: InventoryAutomationDetails | null
  relatedImport: RelatedInventoryImport | null
  startedAt: string
  finishedAt: string | null
}

type FailedInventoryListingDiagnostic = {
  listingId: string | null
  sku: string | null
  offerId: string | null
  action: string
  remoteStock: number | null
  targetStock: number | null
  remotePublicationStatus: string | null
  desiredPublicationStatus: string | null
  historyGroupId: string | null
  batchIndex: number | null
  httpStatus: number | null
  taskStatus: string | null
  commandId: string | null
  taskMessage: string | null
  taskField: string | null
}

type InventoryAutomationPlatformDetails = {
  platform: string
  historyGroupId: string | null
  transportStatus: number | null
  totalListings: number
  batchCount: number
  successfulBatches: number
  failedBatches: number
  attempted: number
  stockUpdated: number
  reactivated: number
  autoPaused: number
  unchanged: number
  skipped: number
  pending: number
  failed: number
  skipBreakdown: {
    stockLocked: number
    duplicateSkuSkipped: number
    manuallyInactive: number
    other: number
  }
  failedListings: {
    total: number
    returned: number
    truncated: boolean
    items: FailedInventoryListingDiagnostic[]
  }
}

type InventoryAutomationDetails = {
  version: 1
  platforms: InventoryAutomationPlatformDetails[]
  cursor?: InventoryCursorLike | null
}

function formatInventoryFailureAction(action: string) {
  switch (action) {
    case 'STOCK_UPDATE':
      return 'Készletfrissítés'
    case 'ACTIVATE':
      return 'Aktiválás'
    case 'END':
      return 'Automatikus lekapcsolás'
    default:
      return action
  }
}

type InventoryRefreshRunsResponse = {
  status: 'ok'
  runs: InventoryRefreshRun[]
}

type SyncMetadata = {
  historyGroupId?: string | null
  publicationStatus?: string | null
  targetStock?: number | null
  remoteStock?: number | null
  fromStock?: number | null
  toStock?: number | null
  confirmedRemoteStock?: number | null
  confirmedPublicationStatus?: string | null
  reconciled?: boolean | null
  taskMessage?: string | null
  taskStatus?: string | null
  commandId?: string | null
  httpStatus?: number | null
}

type HistoryDayItem =
  | {
      kind: 'event-group'
      occurredAt: string
      events: AllegroHistoryEvent[]
    }
  | {
      kind: 'sync-group'
      occurredAt: string
      groupId: string
      events: AllegroHistoryEvent[]
      relatedEvents: AllegroHistoryEvent[]
    }
  | {
      kind: 'catalog-sync'
      occurredAt: string
      run: CatalogSyncRun
    }
  | {
      kind: 'inventory-refresh'
      occurredAt: string
      run: InventoryRefreshRun
    }

function groupDayEvents(
  items: AllegroHistoryEvent[],
  catalogSyncRuns: CatalogSyncRun[],
  inventoryRefreshRuns: InventoryRefreshRun[],
): HistoryDayItem[] {
  const regularEvents: AllegroHistoryEvent[] = []
  const syncGroups = new Map<string, AllegroHistoryEvent[]>()

  for (const event of items) {
    const historyGroupId = getSyncMetadata(event)?.historyGroupId

    if (event.eventType !== 'SYNC' || !historyGroupId) {
      regularEvents.push(event)
      continue
    }

    const group = syncGroups.get(historyGroupId) ?? []
    group.push(event)
    syncGroups.set(historyGroupId, group)
  }

  regularEvents.sort(
    (left, right) =>
      new Date(right.occurredAt).getTime() -
      new Date(left.occurredAt).getTime(),
  )

  const syncGroupInputs = [...syncGroups.entries()].map(
    ([groupId, groupEvents]) => ({
      groupId,
      occurredAt: groupEvents[0].occurredAt,
      listingIds: [
        ...new Set(
          groupEvents.map(
            (event) => event.listingId,
          ),
        ),
      ],
    }),
  )
  const { attachments, leftover } =
    attachRelatedDayEvents(
      syncGroupInputs,
      regularEvents,
    )

  return [
    ...(leftover.length > 0
      ? [{
          kind: 'event-group' as const,
          occurredAt: leftover[0].occurredAt,
          events: leftover,
        }]
      : []),
    ...[...syncGroups.entries()].map(
      ([groupId, events]): HistoryDayItem => ({
        kind: 'sync-group',
        occurredAt: events[0].occurredAt,
        groupId,
        events,
        relatedEvents:
          attachments.get(groupId) ?? [],
      }),
    ),
    ...catalogSyncRuns.map((run): HistoryDayItem => ({
      kind: 'catalog-sync',
      occurredAt: run.startedAt,
      run,
    })),
    ...inventoryRefreshRuns.map((run): HistoryDayItem => ({
      kind: 'inventory-refresh',
      occurredAt: run.startedAt,
      run,
    })),
  ].sort(
    (left, right) =>
      new Date(right.occurredAt).getTime() -
      new Date(left.occurredAt).getTime(),
  )
}

function getSyncMetadata(event: AllegroHistoryEvent): SyncMetadata | null {
  if (event.eventType !== 'SYNC' || !event.metadataJson) return null

  try {
    return JSON.parse(event.metadataJson) as SyncMetadata
  } catch {
    return null
  }
}

function getBudapestDateInputValue(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Budapest',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  const value = (type: string) =>
    parts.find((part) => part.type === type)?.value

  return `${value('year')}-${value('month')}-${value('day')}`
}

function shiftDateInput(value: string, days: number) {
  const date = new Date(`${value}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

function getInitialDates() {
  const today = getBudapestDateInputValue()

  return {
    from: shiftDateInput(today, -14),
    to: today,
    minimum: shiftDateInput(today, -29),
    today,
  }
}

function getDayDifference(from: string, to: string) {
  const fromDate = new Date(`${from}T00:00:00Z`)
  const toDate = new Date(`${to}T00:00:00Z`)

  return Math.round((toDate.getTime() - fromDate.getTime()) / DAY_MS)
}

function getEventDay(value: string) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Budapest',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(value))
}

function formatDay(value: string) {
  return new Intl.DateTimeFormat('hu-HU', {
    timeZone: 'Europe/Budapest',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    weekday: 'long',
  }).format(new Date(`${value}T12:00:00Z`))
}

function formatTime(value: string) {
  return new Intl.DateTimeFormat('hu-HU', {
    timeZone: 'Europe/Budapest',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value))
}

function formatMoneyMinor(value: string | null, currency: string | null) {
  if (value === null) return '—'

  const amount = Number(value) / 100

  if (!Number.isFinite(amount)) return value

  return new Intl.NumberFormat('hu-HU', {
    style: 'currency',
    currency: currency ?? 'HUF',
    maximumFractionDigits: 0,
  }).format(amount)
}

const STATUS_LABELS: Record<string, string> = {
  ACTIVE: 'Aktív',
  ACTIVATING: 'Aktiválás alatt',
  INACTIVE: 'Inaktív',
  ENDED: 'Lezárt',
  UNKNOWN: 'Ismeretlen',
  FINISHED: 'Lezárva',
  DECLINED: 'Elutasítva',
  IN_VERIFICATION: 'Ellenőrzés alatt',
  WAITING_FOR_PUBLICATION: 'Publikálásra vár',
  AWAITING_BADGE: 'Kampányjelvényre vár',
  FINISHING: 'Lezárás alatt',
}

const SYNC_ACTION_LABELS: Record<string, string> = {
  NONE: 'Ellenőrzés',
  SKIP: 'Kihagyás',
  STOCK_UPDATE: 'Készletfrissítés',
  END: 'Inaktiválás',
  ACTIVATE: 'Aktiválás',
  ADOPT_AUTO_PAUSE: 'Automatikus szüneteltetés',
  STOCK_UPDATE_AND_ACTIVATE: 'Készletfrissítés és aktiválás',
  STOCK_UPDATE_AND_REACTIVATION_CONFIRMED: 'Készletfrissítés és aktiválás',
  REACTIVATION_CONFIRMED: 'Aktiválás megerősítve',
}

const SYNC_STATUS_LABELS: Record<string, string> = {
  SUCCESS: 'Sikeres',
  NO_CHANGE: 'Nem változott',
  PENDING: 'Feldolgozás alatt',
  FAILED: 'Sikertelen',
  REACTIVATION_IN_PROGRESS: 'Aktiválás alatt',
  ALREADY_AUTO_PAUSED: 'Már inaktív',
  MANUAL_INACTIVE: 'Kézzel inaktiválva',
  STOCK_LOCKED: 'Készlet zárolva',
  DUPLICATE_SKU: 'Duplikált SKU',
  TARGET_STOCK_UNKNOWN: 'Nincs célkészlet',
  REMOTE_STOCK_UNKNOWN: 'Az Allegro-készlet ismeretlen',
  UNSUPPORTED_PUBLICATION_STATE: 'Nem támogatott állapot',
  REMOTE_UNVERIFIED: 'Az Allegro-állapot nem ellenőrizhető',
}

function formatEventValue(event: AllegroHistoryEvent, value: string | null) {
  if (event.eventType === 'PRICE') {
    return formatMoneyMinor(value, event.currency)
  }

  if (event.eventType === 'STATUS' || event.eventType === 'CAMPAIGN') {
    return value ? STATUS_LABELS[value] ?? value : '—'
  }

  if (event.eventType === 'PUBLICATION_OPERATION' && value === 'RESOLVED_REMOTE_STATE_ONLY') {
    return 'Lezárva (csak távoli állapot)'
  }

  if (event.eventType === 'LEGACY_OWNERSHIP_ADOPTED' || event.eventType === 'LEGACY_OWNERSHIP_ADOPTION_REVERTED') {
    if (value === 'LEGACY_AUTO_PAUSED') return 'Régi szüneteltetés (tulajdonos nélkül)'
    if (value === 'ADOPTED_AUTOMATIC_INTENT') return 'Átvéve (jövőbeli automatikus kezelés)'
  }

  if (event.eventType === 'SYNC') {
    if (!value) return '—'

    return (
      SYNC_ACTION_LABELS[value] ??
      SYNC_STATUS_LABELS[value] ??
      value
    )
  }

  return value ?? '—'
}

function getEventPresentation(event: AllegroHistoryEvent) {
  switch (event.eventType) {
    case 'PRICE':
      return { label: 'Ár', title: 'Az ajánlat ára megváltozott', tone: 'price' }
    case 'STOCK':
      return { label: 'Készlet', title: 'A készlet megváltozott', tone: 'stock' }
    case 'STATUS':
      return { label: 'Állapot', title: 'Az ajánlat állapota megváltozott', tone: 'status' }
    case 'CAMPAIGN':
      return { label: 'Kampány', title: 'A kampánystátusz megváltozott', tone: 'campaign' }
    case 'SYNC': {
      const action = event.oldValue ?? ''
      const status = event.newValue ?? ''
      const metadata = getSyncMetadata(event)
      const hasStockChange =
        metadata?.fromStock !== null &&
        metadata?.fromStock !== undefined &&
        metadata?.toStock !== null &&
        metadata?.toStock !== undefined &&
        metadata.fromStock !== metadata.toStock
      const baseTitle =
        status === 'NO_CHANGE'
          ? 'Nem igényelt frissítést'
          : status === 'FAILED'
            ? 'A frissítés sikertelen'
            : status === 'PENDING' ||
                status === 'REACTIVATION_IN_PROGRESS'
              ? 'Allegro feldolgozás alatt'
              : status === 'SUCCESS' &&
                  (action === 'END' || action === 'ADOPT_AUTO_PAUSE')
                ? 'Sikeresen inaktiválva'
                : status === 'SUCCESS' &&
                    (action.includes('ACTIVATE') ||
                      action.includes('REACTIVATION'))
                  ? 'Sikeresen aktiválva'
                  : action === 'SKIP'
                    ? 'Kimaradt a frissítésből'
                    : 'Sikeresen frissült'
      const title =
        metadata?.reconciled === true
          ? `${baseTitle} — utólag megerősítve`
          : baseTitle

      return {
        label: hasStockChange ? 'Készlet' : 'Szinkron',
        title,
        tone: hasStockChange ? 'stock' : 'sync',
      }
    }
    case 'PUBLICATION_OPERATION':
      return event.newValue === 'RESOLVED_REMOTE_STATE_ONLY'
        ? { label: 'Állapot', title: 'Lezárva (csak távoli állapot alapján, nem Allegro-feladat)', tone: 'status' }
        : { label: 'Változás', title: 'Az ajánlat adata megváltozott', tone: 'default' }
    case 'LEGACY_OWNERSHIP_ADOPTED':
      return { label: 'Tulajdonjog', title: 'Régi szüneteltetés átvéve: a készletautomatika újra kezelheti (Allegro-művelet nem történt)', tone: 'status' }
    case 'LEGACY_OWNERSHIP_ADOPTION_REVERTED':
      return { label: 'Tulajdonjog', title: 'Az átvétel visszavonva (az eredeti állapot helyreállítva)', tone: 'status' }
    default:
      return { label: 'Változás', title: 'Az ajánlat adata megváltozott', tone: 'default' }
  }
}

function formatSource(source: string) {
  if (source === 'ALLEGRO_CAMPAIGN_SYNC') return 'Kampányszinkron'
  if (source === 'ALLEGRO_CAMPAIGN') return 'Allegro-kampány'
  if (source === 'ALLEGRO_SYNC') return 'Allegro-szinkron'
  if (source === 'AUTOMATION') return 'Automatika'
  if (source === 'INVENTORY_AUTOMATION') return 'Készletautomatika'
  if (source === 'MANUAL') return 'Kézi művelet'
  if (source === 'COMMERCE_HUB_PUBLICATION_RECOVERY') return 'Publikációs helyreállítás'

  return source
}

function HistoryEventRow({ event }: { event: AllegroHistoryEvent }) {
  const presentation = getEventPresentation(event)
  const syncMetadata = getSyncMetadata(event)
  const hasStockChange =
    syncMetadata?.fromStock !== null &&
    syncMetadata?.fromStock !== undefined &&
    syncMetadata?.toStock !== null &&
    syncMetadata?.toStock !== undefined &&
    syncMetadata.fromStock !== syncMetadata.toStock
  const oldValue = hasStockChange
    ? String(syncMetadata.fromStock)
    : formatEventValue(event, event.oldValue)
  const newValue = hasStockChange
    ? String(syncMetadata.toStock)
    : formatEventValue(event, event.newValue)

  return (
    <article className="allegro-history-event">
      <time>{formatTime(event.occurredAt)}</time>
      <span
        className={`allegro-history-event-type is-${presentation.tone}`}
      >
        {presentation.label}
      </span>
      <div className="allegro-history-event-main">
        <strong>{presentation.title}</strong>
        <span>{event.listingName}</span>
        <small>SKU: {event.sku} · Ajánlat: {event.offerId}</small>
      </div>
      <div className="allegro-history-event-change">
        <span>{oldValue}</span>
        <b>→</b>
        <strong>{newValue}</strong>
      </div>
      <span className="allegro-history-event-source">
        {formatSource(event.source)}
      </span>
    </article>
  )
}

type HistoryRunTone = 'success' | 'failed' | 'pending' | 'neutral'

function HistoryRunSummary({
  title,
  subtitle,
  status,
  tone,
  changeLabel,
}: {
  title: string
  subtitle: string
  status: string
  tone: HistoryRunTone
  changeLabel: string
}) {
  return (
    <summary className="allegro-history-run-summary">
      <div className="allegro-history-run-title">
        <strong>{title}</strong>
        <span>{subtitle}</span>
      </div>
      <div className="allegro-history-run-overview">
        <span className={`allegro-history-run-status is-${tone}`}>
          {status}
        </span>
        <strong>{changeLabel}</strong>
        <span className="allegro-history-run-toggle">Részletek</span>
      </div>
    </summary>
  )
}

type StoryFilter =
  | 'CHANGED'
  | 'ALL'
  | 'ACTIVATED'
  | 'AUTO_PAUSED'
  | 'STOCK_CHANGED'
  | 'SKIPPED'
  | 'FAILED'

const STORY_FILTER_LABELS: Record<StoryFilter, string> = {
  CHANGED: 'Módosult',
  ALL: 'Összes',
  ACTIVATED: 'Aktivált',
  AUTO_PAUSED: 'Lekapcsolt',
  STOCK_CHANGED: 'Készletváltozás',
  SKIPPED: 'Kihagyott',
  FAILED: 'Hibás',
}

function toStoryInput(
  event: AllegroHistoryEvent,
): StoryEventInput {
  const metadata = getSyncMetadata(event)

  return {
    id: event.id,
    listingId: event.listingId,
    offerId: event.offerId,
    sku: event.sku,
    listingName: event.listingName,
    action: event.oldValue ?? '',
    status: event.newValue ?? '',
    occurredAt: event.occurredAt,
    metadata: metadata
      ? {
          historyGroupId:
            metadata.historyGroupId ?? null,
          publicationStatus:
            metadata.publicationStatus ?? null,
          targetStock:
            metadata.targetStock ?? null,
          remoteStock:
            metadata.remoteStock ?? null,
          fromStock:
            metadata.fromStock ?? null,
          toStock: metadata.toStock ?? null,
          confirmedRemoteStock:
            metadata.confirmedRemoteStock ??
            null,
          confirmedPublicationStatus:
            metadata.confirmedPublicationStatus ??
            null,
          reconciled:
            metadata.reconciled ?? null,
          taskMessage:
            metadata.taskMessage ?? null,
          taskStatus:
            metadata.taskStatus ?? null,
          commandId:
            metadata.commandId ?? null,
          httpStatus:
            metadata.httpStatus ?? null,
        }
      : null,
  }
}

function storyMatchesFilter(
  story: ListingStory,
  filter: StoryFilter,
): boolean {
  switch (filter) {
    case 'ALL':
      return true
    case 'ACTIVATED':
      return story.businessResult === 'ACTIVATED'
    case 'AUTO_PAUSED':
      return story.businessResult === 'AUTO_PAUSED'
    case 'STOCK_CHANGED':
      return story.stockChanged
    case 'SKIPPED':
      return (
        story.businessResult === 'SKIPPED' ||
        story.businessResult === 'MANUAL_SKIPPED'
      )
    case 'FAILED':
      return story.businessResult === 'FAILED'
    case 'CHANGED':
      return story.businessResult !== 'NO_ACTION'
  }
}

function storyMatchesSearch(
  story: ListingStory,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase()

  if (needle === '') return true

  return (
    story.sku.toLowerCase().includes(needle) ||
    story.listingName
      .toLowerCase()
      .includes(needle)
  )
}

function ListingStoryRow({
  story,
  eventById,
  expanded,
  onToggle,
}: {
  story: ListingStory
  eventById: Map<string, AllegroHistoryEvent>
  expanded: boolean
  onToggle: () => void
}) {
  const statusClass =
    story.status === 'success'
      ? 'is-success'
      : story.status === 'failed'
        ? 'is-failed'
        : story.status === 'pending'
          ? 'is-pending'
          : ''
  const detailLines = describeStoryDetail(story)
  const failureDetail =
    story.businessResult === 'FAILED'
      ? story.events
          .map(
            (input) =>
              input.metadata?.taskMessage ??
              null,
          )
          .find(
            (message) => message !== null,
          ) ?? null
      : null

  return (
    <article className="allegro-history-story">
      <button
        type="button"
        className="allegro-history-story-main"
        aria-expanded={expanded}
        onClick={onToggle}
      >
        <span className="allegro-history-story-identity">
          <strong>{story.sku}</strong>
          <span>{story.listingName}</span>
          <small>
            {story.eventCount} esemény
          </small>
        </span>
        <span className="allegro-history-story-stock">
          {story.stockFrom !== null &&
          story.stockTo !== null
            ? `${story.stockFrom} → ${story.stockTo}`
            : '–'}
        </span>
        <span className="allegro-history-story-result">
          {story.resultLabel}
          {detailLines.map((line) => (
            <small key={line}>{line}</small>
          ))}
          {failureDetail !== null && (
            <small>{failureDetail}</small>
          )}
        </span>
        <span
          className={`allegro-history-run-status ${statusClass}`}
        >
          {story.statusLabel}
        </span>
      </button>

      {expanded && (
        <div className="allegro-history-story-details">
          <dl className="allegro-history-story-meta">
            <div>
              <dt>Ajánlat</dt>
              <dd>{story.offerId || '–'}</dd>
            </div>
            <div>
              <dt>Listing</dt>
              <dd>{story.listingId}</dd>
            </div>
            <div>
              <dt>Csoport</dt>
              <dd>
                {story.events[0]?.metadata
                  ?.historyGroupId ?? '–'}
              </dd>
            </div>
          </dl>

          {story.events.map((input) => {
            const event = eventById.get(input.id)

            return event ? (
              <HistoryEventRow
                event={event}
                key={event.id}
              />
            ) : null
          })}

          <details className="allegro-history-tech">
            <summary>Nyers metaadatok</summary>
            <pre>
              {JSON.stringify(
                story.events.map(
                  (input) => input.metadata,
                ),
                null,
                2,
              )}
            </pre>
          </details>
        </div>
      )}
    </article>
  )
}

function SyncHistoryGroup({
  events,
  relatedEvents,
}: {
  events: AllegroHistoryEvent[]
  relatedEvents: AllegroHistoryEvent[]
}) {
  const [search, setSearch] = useState('')
  const [appliedSearch, setAppliedSearch] =
    useState('')
  const [filter, setFilter] =
    useState<StoryFilter>('CHANGED')
  const [expanded, setExpanded] = useState<
    Set<string>
  >(new Set())

  const stories = useMemo(
    () =>
      aggregateListingStories(
        events.map(toStoryInput),
      ),
    [events],
  )
  const eventById = useMemo(
    () =>
      new Map(
        events.map((event) => [
          event.id,
          event,
        ]),
      ),
    [events],
  )
  const summary = useMemo(
    () => summarizeStories(stories),
    [stories],
  )
  const visibleStories = stories.filter(
    (story) =>
      storyMatchesFilter(story, filter) &&
      storyMatchesSearch(story, appliedSearch),
  )

  function toggleStory(listingId: string) {
    setExpanded((current) => {
      const next = new Set(current)

      if (next.has(listingId)) {
        next.delete(listingId)
      } else {
        next.add(listingId)
      }

      return next
    })
  }

  function applySearch() {
    setAppliedSearch(search.trim())
  }

  const tone: HistoryRunTone =
    summary.failed > 0
      ? summary.failed < summary.affected
        ? 'pending'
        : 'failed'
      : summary.pending > 0
        ? 'pending'
        : 'success'
  const status =
    summary.failed > 0
      ? summary.failed < summary.affected
        ? 'Részben sikeres'
        : 'Sikertelen'
      : summary.pending > 0
        ? 'Függőben'
        : 'Sikeres'
  /*
   * Action-oriented counters, each story counted exactly
   * once by its business result. PENDING means the newest
   * event is still processing; reconciled or superseded
   * pendings no longer inflate it.
   */
  const metrics = [
    ['Érintett ajánlat', summary.affected, 'total'],
    [
      'Készlet frissítve',
      summary.stockUpdated,
      'neutral',
    ],
    ['Lekapcsolva', summary.autoPaused, 'warning'],
    ['Visszakapcsolva', summary.activated, 'positive'],
    ['Feldolgozás alatt', summary.pending, 'warning'],
    ['Nincs teendő', summary.noAction, 'neutral'],
    ['Kihagyva', summary.skipped, 'warning'],
    ['Hibás', summary.failed, 'negative'],
  ] as const

  return (
    <details className="allegro-history-run allegro-history-sync-group">
      <HistoryRunSummary
        title="Készletautomatika eseményei"
        subtitle={formatTime(events[0].occurredAt)}
        status={status}
        tone={tone}
        changeLabel={`${summary.affected} érintett ajánlat`}
      />
      <div className="allegro-history-run-details">
        <div className="allegro-history-sync-metrics">
          {metrics.map(([label, value, metricTone]) =>
            value > 0 ||
            metricTone === 'total' ? (
              <span
                className={`allegro-history-sync-metric is-${metricTone}`}
                key={label}
              >
                {label}: <strong>{value}</strong>
              </span>
            ) : null,
          )}
          {summary.pending > 0 && (
            <span className="allegro-history-sync-metric is-warning">
              Függőben:{' '}
              <strong>{summary.pending}</strong>
            </span>
          )}
          {summary.noAction > 0 && (
            <span className="allegro-history-sync-metric is-neutral">
              Nincs teendő:{' '}
              <strong>{summary.noAction}</strong>
            </span>
          )}
        </div>

        <div className="allegro-history-story-filters">
          <input
            type="search"
            value={search}
            placeholder="SKU vagy termék keresése…"
            onChange={(event) =>
              setSearch(event.target.value)
            }
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                applySearch()
              }
            }}
          />
          <select
            value={filter}
            onChange={(event) =>
              setFilter(
                event.target.value as StoryFilter,
              )
            }
            aria-label="Eredményszűrő"
          >
            {(
              Object.keys(
                STORY_FILTER_LABELS,
              ) as StoryFilter[]
            ).map((option) => (
              <option
                key={option}
                value={option}
              >
                {STORY_FILTER_LABELS[option]}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="secondary-button"
            onClick={applySearch}
          >
            Szűrés
          </button>
        </div>

        <div className="allegro-history-stories">
          {visibleStories.length === 0 ? (
            <p className="allegro-history-run-note">
              Nincs a szűrőknek megfelelő ajánlat.
            </p>
          ) : (
            visibleStories.map((story) => (
              <ListingStoryRow
                key={story.listingId}
                story={story}
                eventById={eventById}
                expanded={expanded.has(
                  story.listingId,
                )}
                onToggle={() =>
                  toggleStory(story.listingId)
                }
              />
            ))
          )}
        </div>

        {relatedEvents.length > 0 && (
          <div className="allegro-history-related">
            <span className="allegro-settings-eyebrow">
              KAPCSOLÓDÓ TÁVOLI VÁLTOZÁSOK
            </span>
            <div className="allegro-history-events">
              {relatedEvents.map((event) => (
                <HistoryEventRow
                  event={event}
                  key={event.id}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    </details>
  )
}

function EventHistoryGroup({ events }: { events: AllegroHistoryEvent[] }) {
  return (
    <details className="allegro-history-run">
      <HistoryRunSummary
        title="Részletes ajánlatváltozások"
        subtitle={formatTime(events[0].occurredAt)}
        status="Rögzítve"
        tone="neutral"
        changeLabel={`${events.length} változás`}
      />
      <div className="allegro-history-run-details allegro-history-events">
        {events.map((event) => (
          <HistoryEventRow event={event} key={event.id} />
        ))}
      </div>
    </details>
  )
}

function CatalogSyncHistoryGroup({ run }: { run: CatalogSyncRun }) {
  const tone: HistoryRunTone =
    run.status === 'SUCCESS'
      ? 'success'
      : run.status === 'FAILED' ||
          run.status === 'INTERRUPTED'
        ? 'failed'
        : run.status === 'RUNNING'
          ? 'pending'
          : 'neutral'
  const status =
    run.status === 'SUCCESS'
      ? 'Sikeres'
      : run.status === 'FAILED'
        ? 'Sikertelen'
        : run.status === 'INTERRUPTED'
          ? 'Megszakadt'
          : run.status === 'RUNNING'
            ? 'Folyamatban'
            : 'Kihagyva'
  const metrics = [
    ['Allegro-ajánlat', run.totalOffers],
    ['Új ajánlat', run.newOffers],
    ['Átnevezve', run.renamedOffers],
    ['Szinkronizálva', run.syncedOffers],
    ['Cikkszám nélkül', run.offersWithoutSku],
    ['Alapállapot rögzítve', run.initializedBaselines],
  ] as const

  return (
    <details className="allegro-history-run">
      <HistoryRunSummary
        title="Katalógusszinkron"
        subtitle={`${formatTime(run.startedAt)} · ${run.trigger === 'MANUAL' ? 'kézi' : 'automatikus'}`}
        status={status}
        tone={tone}
        changeLabel={
          run.status === 'SUCCESS'
            ? `${run.newOffers + run.renamedOffers} változás`
            : 'változás nem ismert'
        }
      />
      <div className="allegro-history-run-details">
        {run.status === 'SUCCESS' ? (
          <div className="allegro-history-sync-metrics">
            {metrics.map(([label, value]) => (
              <span className="allegro-history-sync-metric" key={label}>
                {label}: <strong>{value}</strong>
              </span>
            ))}
          </div>
        ) : !run.error ? (
          <p className="allegro-history-run-note">
            Ehhez a futáshoz nincs végleges változásösszesítés.
          </p>
        ) : null}
        {run.error && (
          <p className="allegro-history-run-error">{run.error}</p>
        )}
      </div>
    </details>
  )
}

function InventoryRefreshHistoryGroup({
  run,
  now,
}: {
  run: InventoryRefreshRun
  now: number
}) {
  const isStale =
    run.status === 'RUNNING' &&
    now - new Date(run.startedAt).getTime() > 2 * 60 * 60 * 1000
  // The overall state below derives ONLY from this run's own
  // persisted fields. The backend already folds the Allegro
  // automation outcome into run.status (FAILED on automation
  // failure), so no cross-referencing with sync groups by
  // day or timestamp is used — a run is never matched to a
  // sync result it does not own. No persisted run→sync link
  // exists (historyGroupId lives only in SYNC event
  // metadata), hence source import and Allegro sync stay
  // separate truthful blocks. Newer runs carry their own
  // persisted automation details and historyGroupId; older
  // runs intentionally keep the legacy fallback below.
  const overall = summarizeRefreshRun({
    status: run.status,
    importStatus: run.importStatus,
  })
  const tone: HistoryRunTone =
    isStale ||
    overall.overall === 'failed' ||
    overall.overall === 'interrupted'
      ? 'failed'
      : overall.overall === 'success'
        ? 'success'
        : overall.overall === 'partial' ||
            overall.overall === 'running'
          ? 'pending'
          : 'neutral'
  const status =
    isStale || overall.overall === 'interrupted'
      ? 'Megszakadt'
      : overall.overall === 'success'
        ? 'Sikeres'
        : overall.overall === 'partial'
          ? 'Részben sikeres'
          : overall.overall === 'failed'
            ? 'Sikertelen'
            : overall.overall === 'import-only'
              ? 'Csak beolvasás'
              : overall.overall === 'legacy'
                ? 'Nem ellenőrizhető'
                : 'Folyamatban'
  const allegroSyncNote =
    overall.overall === 'success'
      ? 'Az Allegro szinkron sikeres.'
      : overall.overall === 'partial'
        ? 'Az Allegro szinkron részben sikerült.'
        : overall.overall === 'failed' &&
            (run.importStatus === 'SUCCESS' ||
              run.importStatus === 'NO_CHANGE')
          ? 'Az Allegro szinkron nem futott le.'
          : null
  const allegroCounters = extractAllegroCounters(run.automationDetails)
  const failedListingsSummary = extractAllegroFailedListings(
    run.automationDetails,
  )
  const reconciliationTimeouts = extractReconciliationTimeouts(
    run.automationDetails,
  )
  const liveProgress = deriveLiveProgress(run.automationDetails)
  const automationMetrics = allegroCounters
    ? [
        ['Vizsgált', allegroCounters.totalListings],
        ['Megkísérelt', allegroCounters.processed],
        ['Készlet frissítve', allegroCounters.updated],
        ['Aktiválva', allegroCounters.reactivated],
        ['Lekapcsolva', allegroCounters.deactivated],
        ['Változatlan', allegroCounters.unchanged],
        ['Kihagyva', allegroCounters.skipped],
        ['Függőben', allegroCounters.pending],
        ['Sikertelen', allegroCounters.failed],
        ['Sikeres batch', allegroCounters.successfulBatches],
        ['Hibás batch', allegroCounters.failedBatches],
      ] as const
    : []
  const isAllegroOnly = run.importStatus === 'ALLEGRO_ONLY'
  const hasImport = isActualImport(run.importStatus)

  return (
    <details className="allegro-history-run">
      <HistoryRunSummary
        title="Készletfrissítés"
        subtitle={`${formatTime(run.startedAt)} · ${run.triggerType === 'SCHEDULED' ? 'automatikus' : 'kézi'}`}
        status={status}
        tone={tone}
        changeLabel={
          isAllegroOnly
            ? 'Nincs forrásimport'
            : hasImport
              ? `${run.changedItemCount} változás`
              : 'változás nem ismert'
        }
      />
      <div className="allegro-history-run-details">
        {overall.helper && (
          <p className="allegro-history-run-note allegro-history-run-lead">
            {overall.helper}
          </p>
        )}

        <div className="allegro-history-stage">
          <span className="allegro-settings-eyebrow">
            FORRÁSIMPORT
          </span>
          {isAllegroOnly ? (
            <p className="allegro-history-run-note">
              Nincs forrásimport ebben a futásban (csak Allegro szinkron).
            </p>
          ) : (
            <div className="allegro-history-sync-metrics">
              <span className="allegro-history-sync-metric">
                Importált sor:{' '}
                <strong>{hasImport ? run.rowsImported : '—'}</strong>
              </span>
              <span className="allegro-history-sync-metric">
                Forrásváltozás:{' '}
                <strong>{hasImport ? run.changedItemCount : '—'}</strong>
              </span>
              {hasImport && (
                <span className="allegro-history-sync-metric">
                  Import:{' '}
                  <strong>{run.importStatus}</strong>
                </span>
              )}
              <span className="allegro-history-sync-metric">
                Befejezés:{' '}
                <strong>{run.finishedAt ? formatTime(run.finishedAt) : 'nincs rögzítve'}</strong>
              </span>
            </div>
          )}
          {run.relatedImport !== null &&
            run.relatedImport !== undefined &&
            (overall.overall === 'interrupted' ||
              isStale) && (
              <div className="allegro-history-sync-metrics">
                <span className="allegro-history-sync-metric">
                  Hiteles import:{' '}
                  <strong>
                    {run.relatedImport.rowsImported ??
                      '–'}{' '}
                    sor
                  </strong>
                </span>
                <span className="allegro-history-sync-metric">
                  Forrásváltozás:{' '}
                  <strong>
                    {run.relatedImport
                      .changedItemCount ?? '–'}
                  </strong>
                </span>
                <span className="allegro-history-sync-metric">
                  Import befejezve:{' '}
                  <strong>
                    {run.relatedImport
                      .finishedAt !== null
                      ? formatTime(
                          run.relatedImport
                            .finishedAt,
                        )
                      : 'nincs rögzítve'}
                  </strong>
                </span>
              </div>
            )}
        </div>

        <div className="allegro-history-stage">
          <span className="allegro-settings-eyebrow">
            ALLEGRO SZINKRON
          </span>
          {allegroSyncNote ? (
            <p className="allegro-history-run-note">
              {allegroSyncNote}
            </p>
          ) : (
            <p className="allegro-history-run-note">
              Az Allegro szinkron ebben a futásban
              nem volt értelmezhető.
            </p>
          )}
          {allegroCounters && (
            <>
              <div className="allegro-history-sync-metrics">
                {automationMetrics.map(([label, value]) => (
                  <span
                    className="allegro-history-sync-metric"
                    key={label}
                  >
                    {label}: <strong>{formatCounter(value)}</strong>
                  </span>
                ))}
              </div>

              {run.status === 'RUNNING' && (
                <p className="allegro-history-run-note">
                  {liveProgress.available &&
                  liveProgress.totalListings !== null &&
                  liveProgress.totalListings > 0
                    ? `Folyamatban: ${formatCounter(liveProgress.handledListings)} / ${formatCounter(liveProgress.totalListings)} ajánlat · batch-ek: ${formatCounter(liveProgress.completedBatches)} / ${formatCounter(liveProgress.totalBatches)} · hátralévő: ${formatCounter(liveProgress.remainingListings)} · ${formatPercent(liveProgress.percent)}. A számlálók a lezárt batch-eket mutatják.`
                    : 'Folyamatban — a számlálók a lezárt batch-eket mutatják; a folyamatban lévő batch még nem szerepel bennük.'}
                </p>
              )}

              {reconciliationTimeouts !== null &&
                reconciliationTimeouts.count > 0 && (
                  <p className="allegro-history-run-note">
                    Egyeztetési időtúllépés (RECONCILIATION_TIMEOUT):{' '}
                    {reconciliationTimeouts.count} ajánlat egyeztetése
                    nem zárult le.
                  </p>
                )}

              {run.error && (
                <p className="allegro-history-run-error">
                  {run.error}
                </p>
              )}

              {failedListingsSummary !== null &&
                failedListingsSummary.items.length > 0 && (
                <div className="allegro-history-failed-listings">
                  {failedListingsSummary.items.map(
                    (failure, index) => (
                      <article
                        className="allegro-history-failed-listing"
                        key={`${failure.listingId ?? failure.sku ?? 'failure'}-${index}`}
                      >
                        <div className="allegro-history-failed-listing-heading">
                          <strong>
                            {failure.sku ?? 'Ismeretlen SKU'}
                          </strong>
                          <span>
                            {formatInventoryFailureAction(
                              failure.action ?? '',
                            )}
                          </span>
                        </div>
                        <p>
                          {failure.taskMessage ??
                            'Az Allegro nem hajtotta végre a műveletet.'}
                        </p>
                        <details className="allegro-history-tech">
                          <summary>Technikai részletek</summary>
                          <dl className="allegro-history-failure-meta">
                            <div>
                              <dt>Listing ID</dt>
                              <dd>{failure.listingId ?? '–'}</dd>
                            </div>
                            <div>
                              <dt>Offer ID</dt>
                              <dd>{failure.offerId ?? '–'}</dd>
                            </div>
                            <div>
                              <dt>Készlet</dt>
                              <dd>
                                {failure.remoteStock ?? '–'} →{' '}
                                {failure.targetStock ?? '–'}
                              </dd>
                            </div>
                            <div>
                              <dt>Távoli állapot</dt>
                              <dd>
                                {failure.remotePublicationStatus ?? '–'}
                              </dd>
                            </div>
                            <div>
                              <dt>Kívánt állapot</dt>
                              <dd>
                                {failure.desiredPublicationStatus ?? '–'}
                              </dd>
                            </div>
                            <div>
                              <dt>Batch</dt>
                              <dd>{failure.batchIndex ?? '–'}</dd>
                            </div>
                            <div>
                              <dt>HTTP / task</dt>
                              <dd>
                                {failure.httpStatus ?? '–'} /{' '}
                                {failure.taskStatus ?? '–'}
                              </dd>
                            </div>
                            <div>
                              <dt>Command ID</dt>
                              <dd>{failure.commandId ?? '–'}</dd>
                            </div>
                            <div>
                              <dt>Mező</dt>
                              <dd>{failure.taskField ?? '–'}</dd>
                            </div>
                          </dl>
                        </details>
                      </article>
                    ),
                  )}
                  {failedListingsSummary.truncated && (
                    <p className="allegro-history-run-note">
                      További{' '}
                      {failedListingsSummary.total -
                        failedListingsSummary.returned}{' '}
                      hibás ajánlat nincs megjelenítve.
                    </p>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {(run.error || run.automationDetails) && (
          <details className="allegro-history-tech">
            <summary>Technikai részletek</summary>
            {run.error && (
              <p className="allegro-history-run-note">
                {run.error}
              </p>
            )}
            {run.automationDetails && (
              <pre>
                {JSON.stringify(run.automationDetails, null, 2)}
              </pre>
            )}
          </details>
        )}
      </div>
    </details>
  )
}

function AllegroHistoryPage() {
  const initialDates = useMemo(() => getInitialDates(), [])
  const [from, setFrom] = useState(initialDates.from)
  const [to, setTo] = useState(initialDates.to)
  const [events, setEvents] = useState<AllegroHistoryEvent[]>([])
  const [catalogSyncRuns, setCatalogSyncRuns] = useState<CatalogSyncRun[]>([])
  const [inventoryRefreshRuns, setInventoryRefreshRuns] =
    useState<InventoryRefreshRun[]>([])
  const [loadedAt, setLoadedAt] = useState(() => Date.now())
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [warning, setWarning] = useState<string | null>(null)
  const [truncated, setTruncated] = useState(false)
  const latestRequestId = useRef(0)
  const requestInFlight = useRef(false)

  const validationError = useMemo(() => {
    if (!from || !to) return 'Add meg a kezdő és záró dátumot.'

    const difference = getDayDifference(from, to)

    if (difference < 0) return 'A kezdő dátum nem lehet későbbi a záró dátumnál.'
    if (difference > 29) return 'Legfeljebb 30 napos időszak választható.'
    if (from < initialDates.minimum) return 'Csak az elmúlt 30 nap előzményei érhetők el.'
    if (to > initialDates.today) return 'A záró dátum nem lehet későbbi a mai napnál.'

    return null
  }, [from, initialDates, to])

  const loadHistory = useCallback(
    async (options?: { silent?: boolean }) => {
      if (requestInFlight.current) {
        return
      }

      requestInFlight.current = true

      const requestId = latestRequestId.current + 1
      latestRequestId.current = requestId
      const silent = options?.silent === true

      if (validationError) {
        setEvents([])
        setCatalogSyncRuns([])
        setInventoryRefreshRuns([])
        setTruncated(false)
        setError(null)
        setWarning(null)
        setLoading(false)
        requestInFlight.current = false
        return
      }

      // Silent background refreshes overwrite state in
      // place instead of flashing an empty list.
      if (!silent) {
        setLoading(true)
        setEvents([])
        setCatalogSyncRuns([])
        setInventoryRefreshRuns([])
        setTruncated(false)
      }

      setError(null)
      setWarning(null)

      try {
        const params = new URLSearchParams({ from, to })
        const supplementalRequests =
          Promise.allSettled([
            fetch(
              `${API_BASE_URL}/allegro/catalog-sync-runs?${params.toString()}`,
            ),
            fetch(
              `${API_BASE_URL}/allegro/inventory-refresh-runs?${params.toString()}`,
            ),
          ])

        const response = await fetch(
          `${API_BASE_URL}/allegro/history?${params.toString()}`,
        )
        const body = (await response.json()) as
          | AllegroHistoryResponse
          | { message?: string }

        if (
          !response.ok ||
          !('status' in body) ||
          body.status !== 'ok'
        ) {
          throw new Error(
            'message' in body && body.message
              ? body.message
              : 'Nem sikerült betölteni az Allegro-előzményeket.',
          )
        }

        let nextCatalogRuns: CatalogSyncRun[] = []
        let nextInventoryRuns: InventoryRefreshRun[] =
          []
        let hasSupplementalError = false

        if (requestId !== latestRequestId.current)
          return

        setEvents(body.data)
        setTruncated(body.truncated)
        setLoadedAt(Date.now())
        setLoading(false)

        const [catalogRequest, inventoryRequest] =
          await supplementalRequests

        if (
          catalogRequest.status === 'fulfilled' &&
          catalogRequest.value.ok
        ) {
          try {
            const catalogBody =
              (await catalogRequest.value.json()) as CatalogSyncRunsResponse

            if (
              catalogBody.status === 'ok' &&
              Array.isArray(catalogBody.runs)
            ) {
              nextCatalogRuns = catalogBody.runs
            } else {
              hasSupplementalError = true
            }
          } catch {
            hasSupplementalError = true
          }
        } else {
          hasSupplementalError = true
        }

        if (
          inventoryRequest.status === 'fulfilled' &&
          inventoryRequest.value.ok
        ) {
          try {
            const inventoryBody =
              (await inventoryRequest.value
                .json()) as InventoryRefreshRunsResponse

            if (
              inventoryBody.status === 'ok' &&
              Array.isArray(inventoryBody.runs)
            ) {
              nextInventoryRuns = inventoryBody.runs
            } else {
              hasSupplementalError = true
            }
          } catch {
            hasSupplementalError = true
          }
        } else {
          hasSupplementalError = true
        }

        if (requestId !== latestRequestId.current)
          return

        setCatalogSyncRuns(nextCatalogRuns)
        setInventoryRefreshRuns(nextInventoryRuns)
        setWarning(
          hasSupplementalError
            ? 'Az események betöltődtek, de egyes futásösszesítések nem érhetők el.'
            : null,
        )
      } catch (loadError) {
        if (requestId !== latestRequestId.current)
          return

        setError(
          loadError instanceof Error
            ? loadError.message
            : 'Nem sikerült betölteni az Allegro-előzményeket.',
        )
      } finally {
        if (requestId === latestRequestId.current) {
          setLoading(false)
        }

        requestInFlight.current = false
      }
    },
    [from, to, validationError],
  )

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      void loadHistory()
    }, 0)

    return () => {
      window.clearTimeout(timeoutId)
      latestRequestId.current += 1
    }
  }, [loadHistory])

  // Overlap margin so rows committed around the previous
  // receipt are re-fetched once; duplicates merge by id.
  // Receipt time of the last successful full or active
  // load; active merges advance it without a full reload.
  const lastActivePollAt = useRef<number | null>(null)

  const loadActiveUpdates = useCallback(async () => {
    // Active rows live in the present. A historical or
    // invalid range cannot gain new ones, so there is
    // nothing to poll.
    if (validationError || to < initialDates.today) {
      return
    }

    if (requestInFlight.current) {
      return
    }

    requestInFlight.current = true

    // loadHistory manages the shared in-flight flag
    // itself, so release it before delegating.
    const release = () => {
      requestInFlight.current = false
    }

    try {
      const baseline =
        lastActivePollAt.current ?? loadedAt
      const params = new URLSearchParams({
        from,
        to,
        since: new Date(
          baseline - 60_000,
        ).toISOString(),
      })
      const [historyResponse, catalogResponse, inventoryResponse] =
        await Promise.all([
          fetch(
            `${API_BASE_URL}/allegro/history?${params.toString()}`,
          ),
          fetch(
            `${API_BASE_URL}/allegro/catalog-sync-runs?${params.toString()}`,
          ),
          fetch(
            `${API_BASE_URL}/allegro/inventory-refresh-runs?${params.toString()}`,
          ),
        ])
      const historyBody =
        (await historyResponse.json()) as
          | AllegroHistoryResponse
          | { message?: string }
      const catalogBody =
        (await catalogResponse.json()) as
          | CatalogSyncRunsResponse
          | { message?: string }
      const inventoryBody =
        (await inventoryResponse.json()) as
          | InventoryRefreshRunsResponse
          | { message?: string }

      if (
        !historyResponse.ok ||
        !catalogResponse.ok ||
        !inventoryResponse.ok ||
        !('status' in historyBody) ||
        historyBody.status !== 'ok' ||
        !('status' in catalogBody) ||
        catalogBody.status !== 'ok' ||
        !('status' in inventoryBody) ||
        inventoryBody.status !== 'ok' ||
        historyBody.truncated
      ) {
        // Cannot reconcile safely from a partial or
        // truncated answer: one silent full reload.
        release()
        await loadHistory({ silent: true })
        lastActivePollAt.current = Date.now()

        return
      }

      setEvents((previous) =>
        mergeHistoryEvents(previous, historyBody.data),
      )
      setCatalogSyncRuns((previous) =>
        mergeHistoryRuns(previous, catalogBody.runs),
      )
      setInventoryRefreshRuns((previous) =>
        mergeHistoryRuns(
          previous,
          inventoryBody.runs,
        ),
      )
      lastActivePollAt.current = Date.now()
    } catch {
      // Network-level failure: one silent full reload
      // restores a consistent state.
      release()

      try {
        await loadHistory({ silent: true })
        lastActivePollAt.current = Date.now()
      } catch {
        // loadHistory already surfaces its own error.
      }
    } finally {
      release()
    }
  }, [
    from,
    to,
    initialDates.today,
    loadedAt,
    loadHistory,
    validationError,
  ])

  /*
   * Lightweight auto-refresh: while the loaded result
   * still contains recent unresolved work, silently
   * fetch only active/recently changed rows about every
   * 60 seconds (?since=) and merge them into the loaded
   * state, so completions appear without manual
   * Retry/date switching — but only while the tab is
   * visible. Hidden tabs skip ticks without enqueueing
   * missed refreshes; becoming visible again triggers
   * one immediate small refresh even for stale unresolved work.
   * Stale records remain displayed but no longer maintain a timer.
   * Unreconciliable answers fall back to one
   * silent full reload. The in-flight guard prevents
   * overlapping requests; timers/listeners are cleared
   * on unmount and the date range is never touched.
   */
  const hasProcessingRows = hasActiveHistoryRows({
    events,
    catalogRuns: catalogSyncRuns,
    inventoryRuns: inventoryRefreshRuns,
  })

  useEffect(() => {
    if (!hasProcessingRows) {
      return
    }

    return startHistoryPolling({
      eligible: () => hasFastPollEligibleHistoryWork({
        events, catalogRuns: catalogSyncRuns, inventoryRuns: inventoryRefreshRuns,
      }),
      refresh: loadActiveUpdates,
      visibility: () => document.visibilityState,
      subscribe: listener => {
        document.addEventListener('visibilitychange', listener)
        return () => document.removeEventListener('visibilitychange', listener)
      },
      schedule: (callback, delay) => window.setTimeout(callback, delay),
      cancel: timer => window.clearTimeout(timer),
    })
  }, [hasProcessingRows, loadActiveUpdates, events, catalogSyncRuns, inventoryRefreshRuns])

  const dayGroups = useMemo(() => {
    const groups = new Map<
      string,
      {
        events: AllegroHistoryEvent[]
        catalogSyncRuns: CatalogSyncRun[]
        inventoryRefreshRuns: InventoryRefreshRun[]
      }
    >()

    const getGroup = (day: string) => {
      const existing = groups.get(day)

      if (existing) return existing

      const created = {
        events: [],
        catalogSyncRuns: [],
        inventoryRefreshRuns: [],
      }
      groups.set(day, created)
      return created
    }

    for (const event of events) {
      const day = getEventDay(event.occurredAt)
      getGroup(day).events.push(event)
    }

    for (const run of catalogSyncRuns) {
      const day = getEventDay(run.startedAt)

      if (day >= from && day <= to) {
        getGroup(day).catalogSyncRuns.push(run)
      }
    }

    for (const run of inventoryRefreshRuns) {
      const day = getEventDay(run.startedAt)

      if (day >= from && day <= to) {
        getGroup(day).inventoryRefreshRuns.push(run)
      }
    }

    return [...groups.entries()].sort(([left], [right]) =>
      right.localeCompare(left),
    )
  }, [catalogSyncRuns, events, from, inventoryRefreshRuns, to])

  const historyEntryCount = useMemo(
    () =>
      dayGroups.reduce(
        (total, [, group]) =>
          total +
          groupDayEvents(
            group.events,
            group.catalogSyncRuns,
            group.inventoryRefreshRuns,
          ).length,
        0,
      ),
    [dayGroups],
  )

  return (
    <div className="allegro-history-page">
      <section className="allegro-history-heading">
        <div>
          <p className="section-label">ALLEGRO</p>
          <h2>Előzmények</h2>
          <p>Frissítési összesítések; a tételes változások kattintásra nyithatók meg.</p>
        </div>

        <div className="allegro-history-filter">
          <label>
            <span>Kezdő dátum</span>
            <input
              type="date"
              min={initialDates.minimum}
              max={to || initialDates.today}
              value={from}
              onChange={(event) => setFrom(event.target.value)}
            />
          </label>
          <span className="allegro-history-filter-separator">–</span>
          <label>
            <span>Záró dátum</span>
            <input
              type="date"
              min={from || initialDates.minimum}
              max={initialDates.today}
              value={to}
              onChange={(event) => setTo(event.target.value)}
            />
          </label>
        </div>
      </section>

      {validationError && (
        <div className="allegro-overview-message allegro-overview-message-error">
          {validationError}
        </div>
      )}

      {error && (
        <div className="allegro-overview-message allegro-overview-message-error">
          <span>{error}</span>
          <button type="button" onClick={() => void loadHistory()}>
            Újrapróbálás
          </button>
        </div>
      )}

      {warning && (
        <div className="allegro-overview-message allegro-overview-message-warning">
          {warning}
        </div>
      )}

      <section className="allegro-history-content">
        <div className="allegro-history-summary">
          <strong>{loading ? 'Betöltés…' : `${historyEntryCount} bejegyzés`}</strong>
          <span>{from} – {to}</span>
          <button type="button" className="secondary-button" disabled={loading || Boolean(validationError)}
            onClick={() => void loadHistory()}>
            Frissítés
          </button>
        </div>

        {!loading && !error && dayGroups.length === 0 && (
          <div className="allegro-history-empty">
            Ebben az időszakban még nincs rögzített változás.
          </div>
        )}

        {dayGroups.map(([day, group]) => {
          const grouped = groupDayEvents(
            group.events,
            group.catalogSyncRuns,
            group.inventoryRefreshRuns,
          )

          return (
            <div className="allegro-history-day" key={day}>
              <div className="allegro-history-day-heading">
                <h3>{formatDay(day)}</h3>
                <span>{grouped.length} bejegyzés</span>
              </div>

              {grouped.map((item) => {
                if (item.kind === 'event-group') {
                  return (
                    <EventHistoryGroup
                      events={item.events}
                      key={`events-${item.occurredAt}`}
                    />
                  )
                }

                if (item.kind === 'sync-group') {
                  return (
                    <SyncHistoryGroup
                      events={item.events}
                      relatedEvents={
                        item.relatedEvents
                      }
                      key={item.groupId}
                    />
                  )
                }

                if (item.kind === 'catalog-sync') {
                  return (
                    <CatalogSyncHistoryGroup
                      run={item.run}
                      key={`catalog-${item.run.id}`}
                    />
                  )
                }

                return (
                  <InventoryRefreshHistoryGroup
                    run={item.run}
                    now={loadedAt}
                    key={`inventory-${item.run.id}`}
                  />
                )
              })}
            </div>
          )
        })}

        {truncated && (
          <div className="allegro-history-limit-note">
            Az időszak első 20 000, legfrissebb változása látható.
          </div>
        )}
      </section>
    </div>
  )
}

export default AllegroHistoryPage
