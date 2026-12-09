/*
 * Pure statistics helpers for inventory refresh display.
 *
 * Reads only persisted fields already exposed by the API
 * (data-connections list, /:id/runs/latest, /allegro/inventory-refresh-runs).
 * No polling, no remote writes, no fabricated values: missing data renders
 * as unavailable ('—'), never as 0.
 */

export const UNAVAILABLE = '—'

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
}

export type InventoryRunLike = {
  id: string | null
  connectionId: string | null
  connectionName: string | null
  triggerType: string | null
  status: string | null
  importStatus: string | null
  rowsImported: number | null
  changedItemCount: number | null
  error: string | null
  automationDetails: InventoryAutomationDetailsLike | null
  relatedImport: {
    rowsImported: number | null
    changedItemCount: number | null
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
  importStatus: string | null,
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
export function isActualImport(importStatus: string | null): boolean {
  return (
    importStatus === 'SUCCESS' ||
    importStatus === 'NO_CHANGE' ||
    importStatus === 'FAILED'
  )
}

export function formatUnavailable(value: string | null): string {
  return value === null ? UNAVAILABLE : value
}

export function formatCounter(value: number | null): string {
  return value === null ? UNAVAILABLE : String(value)
}

export type ImportStatistics = {
  configuredSource: string | null
  lastSuccessfulAt: string | null
  lastSnapshotAppliedAt: string | null
  rowsImported: number | null
  changedItemCount: number | null
  latestImportStatus: string | null
  latestImportError: string | null
  snapshotValid: boolean
  latestRun: InventoryRunLike | null
}

export function deriveImportStatistics(
  connection: {
    sourceType: string
    lastSuccessfulAt: string | null
    lastError: string | null
  },
  config: { sheetName: string | null } | null,
  latestRun: InventoryRunLike | null,
): ImportStatistics {
  const lastSnapshotAppliedAt =
    latestRun !== null && latestRun.status === 'SUCCESS'
      ? latestRun.finishedAt
      : null

  /*
   * NO_CHANGE means the source was read without changes. The previously
   * applied snapshot stays valid: a missing or failed latest run does not
   * invalidate an older successful snapshot (connection.lastSuccessfulAt).
   */
  const snapshotValid =
    connection.lastSuccessfulAt !== null ||
    latestRun?.status === 'SUCCESS' ||
    latestRun?.importStatus === 'NO_CHANGE'

  return {
    configuredSource: config?.sheetName ?? null,
    lastSuccessfulAt: connection.lastSuccessfulAt,
    lastSnapshotAppliedAt,
    rowsImported: latestRun?.rowsImported ?? null,
    changedItemCount: latestRun?.changedItemCount ?? null,
    latestImportStatus: latestRun?.importStatus ?? null,
    latestImportError: latestRun?.error ?? connection.lastError ?? null,
    snapshotValid,
    latestRun,
  }
}

export type AllegroPlatformCounters = {
  platform: string | null
  processed: number | null   // attempted
  updated: number | null     // stockUpdated
  reactivated: number | null
  deactivated: number | null // autoPaused
  unchanged: number | null
  skipped: number | null
  pending: number | null
  failed: number | null
}

export function extractAllegroCounters(
  automationDetails: InventoryAutomationDetailsLike | null,
): AllegroPlatformCounters | null {
  const platform =
    automationDetails?.platforms?.find(
      (item) => (item.platform ?? '') === 'ALLEGRO',
    ) ?? null

  if (!platform) return null

  const field = (value: number | null | undefined): number | null =>
    value === undefined || value === null ? null : value

  return {
    platform: platform.platform,
    processed: field(platform.attempted),
    updated: field(platform.stockUpdated),
    reactivated: field(platform.reactivated),
    deactivated: field(platform.autoPaused),
    unchanged: field(platform.unchanged),
    skipped: field(platform.skipped),
    pending: field(platform.pending),
    failed: field(platform.failed),
  }
}

export type AllegroSyncStatistics = {
  availableSnapshotAt: string | null   // latest imported snapshot available to apply
  lastAttemptedAt: string | null       // newest run (attempted), any terminal/status
  lastCompletedAt: string | null       // newest COMPLETED run
  lastSnapshotIdentity: string | null  // run that applied the snapshot (latest completed)
  counters: AllegroPlatformCounters | null
  status: string | null
  error: string | null
}

export function deriveAllegroSyncStatistics(
  connectionLastSuccessfulAt: string | null,
  latestRun: InventoryRunLike | null,
  completedRun: InventoryRunLike | null,
): AllegroSyncStatistics {
  return {
    availableSnapshotAt: connectionLastSuccessfulAt,
    lastAttemptedAt:
      latestRun?.finishedAt ?? latestRun?.startedAt ?? null,
    lastCompletedAt: completedRun?.finishedAt ?? null,
    lastSnapshotIdentity: completedRun?.id ?? null,
    counters: extractAllegroCounters(
      completedRun?.automationDetails ?? null,
    ),
    status: latestRun?.status ?? null,
    error: latestRun?.error ?? null,
  }
}
