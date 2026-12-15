export const INVENTORY_REFRESH_SOURCE_MAX_AGE_MS =
  60 * 60 * 1000

export type InventoryRefreshSourceEvidence = {
  connectionActive: boolean
  connectionPurpose: string | null
  latestImportId: string | null
  latestImportStatus: string | null
  latestImportStartedAt: string | null
  latestImportFinishedAt: string | null
  rowsImported: number
  sourceSnapshotId: string | null
  snapshotComplete: boolean
  expectedSnapshotId: string | null
}

export type InventoryRefreshSourceSafety =
  | { ok: true; snapshotId: string; importId: string }
  | {
      ok: false
      reason:
        | 'INVALID_CONNECTION'
        | 'IMPORT_NOT_COMPLETE'
        | 'INVALID_IMPORT_TIMESTAMP'
        | 'IMPORT_STALE'
        | 'SNAPSHOT_INCOMPLETE'
        | 'SNAPSHOT_BINDING_MISSING'
        | 'SNAPSHOT_CHANGED'
    }

export function evaluateInventoryRefreshSource(
  evidence: InventoryRefreshSourceEvidence,
  now = Date.now(),
): InventoryRefreshSourceSafety {
  if (
    !evidence.connectionActive ||
    evidence.connectionPurpose !== 'INVENTORY'
  ) {
    return { ok: false, reason: 'INVALID_CONNECTION' }
  }

  if (
    !evidence.latestImportId ||
    !['SUCCESS', 'NO_CHANGE'].includes(
      evidence.latestImportStatus ?? '',
    ) ||
    !Number.isInteger(evidence.rowsImported) ||
    evidence.rowsImported <= 0
  ) {
    return { ok: false, reason: 'IMPORT_NOT_COMPLETE' }
  }

  const startedAt = Date.parse(
    evidence.latestImportStartedAt ?? '',
  )
  const finishedAt = Date.parse(
    evidence.latestImportFinishedAt ?? '',
  )

  if (
    !Number.isFinite(now) ||
    !Number.isFinite(startedAt) ||
    !Number.isFinite(finishedAt) ||
    finishedAt < startedAt ||
    finishedAt > now
  ) {
    return { ok: false, reason: 'INVALID_IMPORT_TIMESTAMP' }
  }

  if (
    now - finishedAt >
    INVENTORY_REFRESH_SOURCE_MAX_AGE_MS
  ) {
    return { ok: false, reason: 'IMPORT_STALE' }
  }

  if (
    !evidence.snapshotComplete ||
    !evidence.sourceSnapshotId
  ) {
    return { ok: false, reason: 'SNAPSHOT_INCOMPLETE' }
  }

  if (!evidence.expectedSnapshotId) {
    return { ok: false, reason: 'SNAPSHOT_BINDING_MISSING' }
  }

  if (
    evidence.expectedSnapshotId !==
    evidence.sourceSnapshotId
  ) {
    return { ok: false, reason: 'SNAPSHOT_CHANGED' }
  }

  return {
    ok: true,
    snapshotId: evidence.sourceSnapshotId,
    importId: evidence.latestImportId,
  }
}
