/*
 * Pure statistics helpers for inventory refresh display.
 *
 * Reads only persisted fields already exposed by the API
 * (data-connections list, /:id/runs/latest, /allegro/inventory-refresh-runs).
 * No polling, no remote writes, no fabricated values: missing data renders
 * as unavailable ('—'), never as 0.
 */

export const UNAVAILABLE = '—'

export type InventoryCursorPlanLike = {
  kind?: string | null
  accountId?: string | null
  historyGroupId?: string | null
  batches?: string[][] | null
  batchIndex?: number | null
  completedListingIds?: string[] | null
  partial?: {
    pendingListingIds?: string[] | null
    results?: unknown[] | null
    summary?: Record<string, unknown> | null
  } | null
  completedBatches?: Array<{
    batchNumber?: number | null
    listingCount?: number | null
    ok?: boolean | null
    status?: number | null
    details?: {
      results?: unknown[] | null
    } | null
  }> | null
  skippedReason?: string | null
}

export type InventoryCursorLike = {
  version?: number | null
  runId?: string | null
  connectionId?: string | null
  phase?: string | null
  planIndex?: number | null
  plans?: InventoryCursorPlanLike[] | null
  nextAdvanceAt?: number | null
}

export type InventoryAutomationDetailsLike = {
  version: number
  platforms: Array<{
    platform: string | null
    historyGroupId: string | null
    transportStatus: number | null
    totalListings: number
    batchCount: number
    successfulBatches: number
    failedBatches: number
    attempted: number | null
    stockUpdated: number | null
    reactivated: number | null
    autoPaused: number | null
    unchanged: number | null
    skipped: number | null
    pending: number | null
    failed: number | null
    skipBreakdown: Record<string, unknown> | null
    failedListings: {
      total: number
      returned: number
      truncated: boolean
      items: unknown[]
    } | null
  }> | null
  cursor?: InventoryCursorLike | null
}

export type IndependentImportLike = {
  id?: string | null
  status: string | null
  rowsImported: number | null
  rowsNormalizedToZero: number | null
  changedItemCount: number | null
  error: string | null
  startedAt: string | null
  finishedAt: string | null
}

export type InventoryRunLike = {
  id: string | null
  connectionId: string | null
  connectionName: string | null
  triggerType: string | null
  status: string | null
  importStatus: string | null
  rowsImported: number | null
  rowsNormalizedToZero?: number | null
  changedItemCount: number | null
  error: string | null
  automationDetails: InventoryAutomationDetailsLike | null
  automationDetailsJson?: string | null
  latestImportRun?: IndependentImportLike | null
  relatedImport: {
    rowsImported: number | null
    changedItemCount: number | null
    startedAt?: string | null
    finishedAt: string | null
  } | null
  startedAt: string | null
  finishedAt: string | null
}

export type ImportStatusKind =
  | 'NONE'
  | 'SUCCESS'
  | 'NO_CHANGE'
  | 'FAILED'
  | 'ALLEGRO_ONLY'
  | 'UNKNOWN'

export function classifyImportStatus(
  importStatus: string | null | undefined,
): ImportStatusKind {
  switch (importStatus) {
    case 'SUCCESS':
      return 'SUCCESS'
    case 'NO_CHANGE':
      return 'NO_CHANGE'
    case 'FAILED':
      return 'FAILED'
    case 'ALLEGRO_ONLY':
      return 'ALLEGRO_ONLY'
    case null:
    case undefined:
      return 'NONE'
    default:
      return 'UNKNOWN'
  }
}

/*
 * A real source import only happened when importStatus is one of the import
 * outcomes. ALLEGRO_ONLY runs run the Allegro automation against an existing
 * snapshot and never import, so they must not show import metrics.
 */
export function isActualImport(
  importStatus: string | null | undefined,
): boolean {
  return (
    importStatus === 'SUCCESS' ||
    importStatus === 'NO_CHANGE' ||
    importStatus === 'FAILED'
  )
}

export const isActualImportStatus = isActualImport

export function formatUnavailable(
  value: string | null | undefined,
): string {
  return value === null || value === undefined ? UNAVAILABLE : value
}

export function formatCounter(
  value: number | null | undefined,
): string {
  return value === null || value === undefined ? UNAVAILABLE : String(value)
}

export function hungarianRunStatusLabel(
  status: string | null | undefined,
): string {
  if (!status) return UNAVAILABLE
  switch (status) {
    case 'RUNNING':
      return 'Folyamatban'
    case 'COMPLETED':
      return 'Befejeződött'
    case 'READY_WITH_WARNINGS':
      return 'Figyelmeztetés'
    case 'FAILED':
      return 'Sikertelen'
    case 'SUCCESS':
      return 'Sikeres'
    case 'IMPORT_ONLY':
      return 'Csak beolvasás'
    case 'INTERRUPTED':
      return 'Megszakadt'
    default:
      return status
  }
}

export function hungarianImportStatusLabel(
  importStatus: string | null | undefined,
): string {
  if (!importStatus) return UNAVAILABLE
  switch (importStatus) {
    case 'SUCCESS':
      return 'Sikeres'
    case 'NO_CHANGE':
      return 'Nincs változás'
    case 'FAILED':
      return 'Sikertelen'
    case 'RUNNING':
      return 'Folyamatban'
    case 'ALLEGRO_ONLY':
      return 'Csak Allegro szinkron'
    default:
      return importStatus
  }
}

export function formatPercent(
  value: number | null | undefined,
): string {
  if (value === null || value === undefined) return UNAVAILABLE
  const formatted = Number.isInteger(value)
    ? String(value)
    : String(value).replace('.', ',')
  return `${formatted}%`
}

export type ImportStatistics = {
  configuredSource: string | null
  lastSuccessfulAt: string | null
  lastSnapshotAppliedAt: string | null
  rowsImported: number | null
  rowsNormalizedToZero: number | null
  changedItemCount: number | null
  latestImportStatus: string | null
  latestImportError: string | null
  latestAttemptStatus: string | null
  latestAttemptAt: string | null
  latestAttemptError: string | null
  independentImport: IndependentImportLike | null
  snapshotValid: boolean
  latestRun: InventoryRunLike | null
}

export function deriveImportStatistics(
  connection: {
    sourceType?: string
    lastSuccessfulAt: string | null
    lastError: string | null
  } | null,
  config: {
    sheetName?: string | null
    sourceLabel?: string | null
  } | null,
  latestRun: InventoryRunLike | null,
  latestImportRun?: IndependentImportLike | null,
): ImportStatistics {
  const independentImport = latestImportRun !== undefined
    ? latestImportRun ?? null
    : latestRun?.latestImportRun ?? null
  const independentStatus = independentImport?.status ?? null
  const independentTerminal = independentStatus === 'SUCCESS' ||
    independentStatus === 'NO_CHANGE' ||
    independentStatus === 'FAILED'
  const actualLatest = isActualImport(latestRun?.importStatus)

  let rowsImported: number | null = null
  let rowsNormalizedToZero: number | null = null
  let changedItemCount: number | null = null
  let latestImportStatus: string | null = null
  let latestImportError: string | null = null
  let lastSnapshotAppliedAt: string | null = null

  const legacyAppliedAt = latestRun !== null && latestRun.status === 'SUCCESS'
    ? latestRun.finishedAt
    : null

  if (independentImport && independentTerminal) {
    rowsImported = independentImport.rowsImported
    rowsNormalizedToZero = independentImport.rowsNormalizedToZero
    changedItemCount = independentImport.changedItemCount
    latestImportStatus = independentStatus
    latestImportError = independentImport.error ??
      connection?.lastError ??
      null
    lastSnapshotAppliedAt = independentStatus === 'SUCCESS' ||
        independentStatus === 'NO_CHANGE'
      ? independentImport.finishedAt
      : null
  } else if (independentImport) {
    latestImportStatus = independentStatus
    latestImportError = independentImport.error ?? null
    lastSnapshotAppliedAt = legacyAppliedAt
  } else if (latestRun && actualLatest) {
    rowsImported = latestRun.rowsImported
    rowsNormalizedToZero = latestRun.rowsNormalizedToZero ?? null
    changedItemCount = latestRun.changedItemCount
    latestImportStatus = latestRun.importStatus
    latestImportError = latestRun.error ??
      connection?.lastError ??
      null
    lastSnapshotAppliedAt = legacyAppliedAt
  } else {
    latestImportError = latestRun
      ? null
      : connection?.lastError ?? null
    lastSnapshotAppliedAt = legacyAppliedAt
  }

  /*
   * NO_CHANGE means the source was read without changes. The previously
   * applied snapshot stays valid: a missing or failed latest run does not
   * invalidate an older successful snapshot (connection.lastSuccessfulAt).
   */
  const snapshotValid =
    connection?.lastSuccessfulAt !== null &&
      connection?.lastSuccessfulAt !== undefined ||
    latestRun?.status === 'SUCCESS' ||
    latestRun?.importStatus === 'NO_CHANGE' ||
    independentStatus === 'SUCCESS' ||
    independentStatus === 'NO_CHANGE'

  return {
    configuredSource: config?.sheetName ?? config?.sourceLabel ?? null,
    lastSuccessfulAt: connection?.lastSuccessfulAt ?? null,
    lastSnapshotAppliedAt,
    rowsImported,
    rowsNormalizedToZero,
    changedItemCount,
    latestImportStatus,
    latestImportError,
    latestAttemptStatus: latestRun?.status ?? null,
    latestAttemptAt: latestRun?.finishedAt ?? latestRun?.startedAt ?? null,
    latestAttemptError: latestRun && !actualLatest
      ? latestRun.error ?? null
      : null,
    independentImport,
    snapshotValid: Boolean(snapshotValid),
    latestRun,
  }
}

export type AllegroPlatformCounters = {
  platform: string | null
  totalListings: number | null
  batchCount: number | null
  successfulBatches: number | null
  failedBatches: number | null
  processed: number | null   // attempted
  updated: number | null     // stockUpdated
  reactivated: number | null
  deactivated: number | null // autoPaused
  unchanged: number | null
  skipped: number | null
  pending: number | null
  failed: number | null
}

export type AllegroFailedListingLike = {
  listingId: string | null
  sku: string | null
  offerId: string | null
  action: string | null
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

export type AllegroFailedListingsSummary = {
  total: number
  returned: number
  truncated: boolean
  items: AllegroFailedListingLike[]
}

export type ReconciliationTimeoutListing = {
  listingId: string | null
  sku: string | null
  offerId: string | null
  action: string | null
}

export type ReconciliationTimeoutSummary = {
  count: number
  listings: ReconciliationTimeoutListing[]
}

export type InventoryLiveProgress = {
  available: boolean
  final: boolean
  phase: string | null
  totalListings: number | null
  completedListings: number | null
  currentBatchHandled: number | null
  handledListings: number | null
  remainingListings: number | null
  completedBatches: number | null
  totalBatches: number | null
  percent: number | null
  pendingListings: number | null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : null
}

function nonNegativeInteger(value: unknown): number | null {
  const number = finiteNumber(value)
  return number === null ? null : Math.max(0, Math.trunc(number))
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function resolveAutomationDetails(
  input: unknown,
): InventoryAutomationDetailsLike | null {
  if (input === null || input === undefined) return null

  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (!trimmed) return null
    try {
      return resolveAutomationDetails(JSON.parse(trimmed) as unknown)
    } catch {
      return null
    }
  }

  const record = asRecord(input)
  if (!record) return null

  if (record.automationDetails !== null &&
    record.automationDetails !== undefined) {
    return resolveAutomationDetails(record.automationDetails)
  }

  if (typeof record.automationDetailsJson === 'string') {
    return resolveAutomationDetails(record.automationDetailsJson)
  }

  if (Array.isArray(record.plans)) {
    return {
      version: 1,
      platforms: [],
      cursor: record as unknown as InventoryCursorLike,
    }
  }

  const cursor = asRecord(record.cursor)
  if (!Array.isArray(record.platforms) &&
    !(cursor && Array.isArray(cursor.plans))) {
    return null
  }

  return record as unknown as InventoryAutomationDetailsLike
}

export function getInventoryAutomationCursor(
  input: unknown,
): InventoryCursorLike | null {
  const details = resolveAutomationDetails(input)
  const cursor = asRecord(details?.cursor)
  if (!cursor || !Array.isArray(cursor.plans)) return null
  return cursor as unknown as InventoryCursorLike
}

function allegroPlatformEntries(
  details: InventoryAutomationDetailsLike | null,
): Array<Record<string, unknown>> {
  if (!details || !Array.isArray(details.platforms)) return []
  return details.platforms
    .map((platform) => asRecord(platform))
    .filter(
      (platform): platform is Record<string, unknown> =>
        platform?.platform === 'ALLEGRO',
    )
}

function sumCounter(
  entries: Array<Record<string, unknown>>,
  key: string,
): number | null {
  let found = false
  let total = 0
  for (const entry of entries) {
    const value = nonNegativeInteger(entry[key])
    if (value === null) continue
    found = true
    total += value
  }
  return found ? total : null
}

export function extractAllegroCounters(
  automationDetails: unknown,
): AllegroPlatformCounters | null {
  const details = resolveAutomationDetails(automationDetails)
  const entries = allegroPlatformEntries(details)
  if (entries.length === 0) return null

  return {
    platform: 'ALLEGRO',
    totalListings: sumCounter(entries, 'totalListings'),
    batchCount: sumCounter(entries, 'batchCount'),
    successfulBatches: sumCounter(entries, 'successfulBatches'),
    failedBatches: sumCounter(entries, 'failedBatches'),
    processed: sumCounter(entries, 'attempted'),
    updated: sumCounter(entries, 'stockUpdated'),
    reactivated: sumCounter(entries, 'reactivated'),
    deactivated: sumCounter(entries, 'autoPaused'),
    unchanged: sumCounter(entries, 'unchanged'),
    skipped: sumCounter(entries, 'skipped'),
    pending: sumCounter(entries, 'pending'),
    failed: sumCounter(entries, 'failed'),
  }
}

function toFailedListingLike(
  value: unknown,
): AllegroFailedListingLike | null {
  const record = asRecord(value)
  if (!record) return null
  return {
    listingId: stringOrNull(record.listingId),
    sku: stringOrNull(record.sku),
    offerId: stringOrNull(record.offerId),
    action: stringOrNull(record.action),
    remoteStock: finiteNumber(record.remoteStock),
    targetStock: finiteNumber(record.targetStock),
    remotePublicationStatus: stringOrNull(record.remotePublicationStatus),
    desiredPublicationStatus: stringOrNull(
      record.desiredPublicationStatus,
    ),
    historyGroupId: stringOrNull(record.historyGroupId),
    batchIndex: finiteNumber(record.batchIndex),
    httpStatus: finiteNumber(record.httpStatus),
    taskStatus: stringOrNull(record.taskStatus),
    commandId: stringOrNull(record.commandId),
    taskMessage: stringOrNull(record.taskMessage),
    taskField: stringOrNull(record.taskField),
  }
}

export function extractAllegroFailedListings(
  automationDetails: unknown,
): AllegroFailedListingsSummary | null {
  const details = resolveAutomationDetails(automationDetails)
  const entries = allegroPlatformEntries(details)
  if (entries.length === 0) return null

  const items: AllegroFailedListingLike[] = []
  let total = 0
  for (const entry of entries) {
    const failedListings = asRecord(entry.failedListings)
    const rawItems = Array.isArray(failedListings?.items)
      ? failedListings.items
      : []
    total += nonNegativeInteger(failedListings?.total) ?? rawItems.length
    for (const item of rawItems) {
      const listing = toFailedListingLike(item)
      if (listing) items.push(listing)
    }
  }

  return {
    total,
    returned: items.length,
    truncated: total > items.length,
    items,
  }
}

function isReconciliationTimeoutRecord(
  record: Record<string, unknown>,
): boolean {
  for (const marker of [
    record.status,
    record.taskStatus,
    record.reason,
    record.outcome,
  ]) {
    if (marker === 'RECONCILIATION_TIMEOUT') return true
  }
  for (const field of [
    record.taskMessage,
    record.taskField,
    record.message,
  ]) {
    if (typeof field === 'string' &&
      field.includes('RECONCILIATION_TIMEOUT')) {
      return true
    }
  }
  return false
}

export function extractReconciliationTimeouts(
  automationDetails: unknown,
): ReconciliationTimeoutSummary | null {
  const details = resolveAutomationDetails(automationDetails)
  if (!details) return null

  const entries = allegroPlatformEntries(details)
  const cursor = getInventoryAutomationCursor(details)
  if (entries.length === 0 && !cursor) return null

  const byKey = new Map<string, ReconciliationTimeoutListing>()
  const collect = (value: unknown) => {
    const record = asRecord(value)
    if (!record || !isReconciliationTimeoutRecord(record)) return
    const listing: ReconciliationTimeoutListing = {
      listingId: stringOrNull(record.listingId),
      sku: stringOrNull(record.sku),
      offerId: stringOrNull(record.offerId),
      action: stringOrNull(record.action),
    }
    const key = listing.listingId ??
      listing.sku ??
      JSON.stringify(record)
    if (!byKey.has(key)) byKey.set(key, listing)
  }

  for (const entry of entries) {
    const failedListings = asRecord(entry.failedListings)
    const items = Array.isArray(failedListings?.items)
      ? failedListings.items
      : []
    for (const item of items) collect(item)
  }

  if (cursor && Array.isArray(cursor.plans)) {
    for (const plan of cursor.plans) {
      if (!plan || (plan.kind && plan.kind !== 'ALLEGRO')) continue
      const completedBatches = Array.isArray(plan.completedBatches)
        ? plan.completedBatches
        : []
      for (const batch of completedBatches) {
        const results = batch?.details?.results
        if (!Array.isArray(results)) continue
        for (const result of results) collect(result)
      }
      const partialResults = plan.partial?.results
      if (Array.isArray(partialResults)) {
        for (const result of partialResults) collect(result)
      }
    }
  }

  const listings = [...byKey.values()]
  return { count: listings.length, listings }
}

export function createUnavailableLiveProgress(): InventoryLiveProgress {
  return {
    available: false,
    final: false,
    phase: null,
    totalListings: null,
    completedListings: null,
    currentBatchHandled: null,
    handledListings: null,
    remainingListings: null,
    completedBatches: null,
    totalBatches: null,
    percent: null,
    pendingListings: null,
  }
}

export function deriveLiveProgress(
  automationDetails: unknown,
): InventoryLiveProgress {
  const cursor = getInventoryAutomationCursor(automationDetails)
  if (!cursor || !Array.isArray(cursor.plans)) {
    return createUnavailableLiveProgress()
  }

  let totalListings = 0
  let completedListings = 0
  let currentBatchHandled = 0
  let completedBatches = 0
  let totalBatches = 0
  let pendingListings = 0

  for (const planValue of cursor.plans) {
    const plan = asRecord(planValue)
    if (!plan) continue
    if (typeof plan.kind === 'string' && plan.kind !== 'ALLEGRO') continue

    const batches = (Array.isArray(plan.batches) ? plan.batches : [])
      .filter((batch) => Array.isArray(batch)) as unknown[][]
    totalListings += batches.reduce(
      (sum, batch) => sum + batch.length,
      0,
    )
    totalBatches += batches.length

    const batchIndex = nonNegativeInteger(plan.batchIndex) ?? 0
    const completed = Array.isArray(plan.completedBatches)
      ? plan.completedBatches
      : null

    if (completed) {
      completedBatches += completed.length
      for (const batchValue of completed) {
        const batch = asRecord(batchValue)
        const listingCount = nonNegativeInteger(batch?.listingCount)
        if (listingCount !== null) {
          completedListings += listingCount
          continue
        }
        const batchNumber = nonNegativeInteger(batch?.batchNumber)
        const fallback = batchNumber !== null && batchNumber > 0
          ? batches[batchNumber - 1]
          : undefined
        completedListings += fallback ? fallback.length : 0
      }
    } else {
      const doneCount = Math.min(batchIndex, batches.length)
      completedBatches += doneCount
      for (let index = 0; index < doneCount; index += 1) {
        completedListings += batches[index]?.length ?? 0
      }
    }

    const currentBatch = batchIndex < batches.length
      ? batches[batchIndex]
      : null
    if (currentBatch) {
      const currentSet = new Set(
        currentBatch.filter(
          (id): id is string => typeof id === 'string',
        ),
      )
      const handledIds = Array.isArray(plan.completedListingIds)
        ? plan.completedListingIds
        : []
      currentBatchHandled += new Set(
        handledIds.filter(
          (id): id is string =>
            typeof id === 'string' && currentSet.has(id),
        ),
      ).size
    }

    const partial = asRecord(plan.partial)
    const pendingIds = Array.isArray(partial?.pendingListingIds)
      ? partial.pendingListingIds
      : []
    pendingListings += new Set(
      pendingIds.filter((id) => typeof id === 'string'),
    ).size
  }

  const handledListings = Math.min(
    completedListings + currentBatchHandled,
    totalListings,
  )
  const percent = totalListings > 0
    ? Math.round((handledListings / totalListings) * 1000) / 10
    : null

  return {
    available: true,
    final: false,
    phase: typeof cursor.phase === 'string' ? cursor.phase : null,
    totalListings,
    completedListings,
    currentBatchHandled,
    handledListings,
    remainingListings: Math.max(0, totalListings - handledListings),
    completedBatches,
    totalBatches,
    percent,
    pendingListings,
  }
}

function finalProgressFromCounters(
  counters: AllegroPlatformCounters | null,
): InventoryLiveProgress {
  if (!counters || counters.totalListings === null) {
    return createUnavailableLiveProgress()
  }

  const totalListings = counters.totalListings
  const completedBatches =
    counters.successfulBatches !== null &&
      counters.failedBatches !== null
      ? counters.successfulBatches + counters.failedBatches
      : counters.batchCount

  return {
    available: true,
    final: true,
    phase: null,
    totalListings,
    completedListings: totalListings,
    currentBatchHandled: 0,
    handledListings: totalListings,
    remainingListings: 0,
    completedBatches,
    totalBatches: counters.batchCount,
    percent: totalListings > 0 ? 100 : null,
    pendingListings: counters.pending,
  }
}

export function resolveInventoryProgress(
  localRun: {
    automationDetailsJson?: string | null
    automationDetails?: InventoryAutomationDetailsLike | null
  } | null | undefined,
  statistics: AllegroSyncStatistics | null | undefined,
): InventoryLiveProgress {
  const localInput = localRun?.automationDetailsJson ??
    localRun?.automationDetails ??
    null
  const localProgress = deriveLiveProgress(localInput)
  if (localProgress.available) return localProgress
  return statistics?.progress ?? createUnavailableLiveProgress()
}

export type AllegroSyncStatistics = {
  availableSnapshotAt: string | null   // latest imported snapshot available to apply
  lastAttemptedAt: string | null       // newest run (attempted), any terminal/status
  lastCompletedAt: string | null       // newest COMPLETED run
  lastSnapshotIdentity: string | null  // run that applied the snapshot (latest completed)
  counters: AllegroPlatformCounters | null
  attemptCounters: AllegroPlatformCounters | null
  liveProgress: InventoryLiveProgress
  progress: InventoryLiveProgress
  reconciliationTimeouts: ReconciliationTimeoutSummary | null
  status: string | null
  error: string | null
}

export function deriveAllegroSyncStatistics(
  connectionLastSuccessfulAt: string | null,
  latestRun: InventoryRunLike | null,
  completedRun: InventoryRunLike | null,
): AllegroSyncStatistics {
  const counters = extractAllegroCounters(
    completedRun?.automationDetails ?? null,
  )
  const attemptCounters = extractAllegroCounters(
    latestRun?.automationDetails ?? latestRun?.automationDetailsJson ?? null,
  )
  const liveProgress = deriveLiveProgress(
    latestRun?.automationDetails ?? latestRun?.automationDetailsJson ?? null,
  )
  const progress = liveProgress.available
    ? liveProgress
    : finalProgressFromCounters(counters)
  const reconciliationTimeouts =
    extractReconciliationTimeouts(
      latestRun?.automationDetails ??
        latestRun?.automationDetailsJson ??
        null,
    ) ??
      extractReconciliationTimeouts(completedRun?.automationDetails ?? null)

  return {
    availableSnapshotAt: connectionLastSuccessfulAt,
    lastAttemptedAt:
      latestRun?.finishedAt ?? latestRun?.startedAt ?? null,
    lastCompletedAt: completedRun?.finishedAt ?? null,
    lastSnapshotIdentity: completedRun?.id ?? null,
    counters,
    attemptCounters,
    liveProgress,
    progress,
    reconciliationTimeouts,
    status: latestRun?.status ?? null,
    error: latestRun?.error ?? null,
  }
}
