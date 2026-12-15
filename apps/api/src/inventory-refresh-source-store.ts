import { sql } from 'drizzle-orm'
import type { createDatabase } from '@karcher-commerce-hub/database'

import {
  inventorySourceEvidenceCtes,
} from './inventory-source-evidence.js'

import {
  evaluateInventoryRefreshSource,
  type InventoryRefreshSourceEvidence,
  type InventoryRefreshSourceSafety,
} from './inventory-refresh-source-safety.js'

type Database = ReturnType<typeof createDatabase>

const str = (value: unknown): string | null =>
  value === null || value === undefined
    ? null
    : String(value)

const flag = (value: unknown): boolean =>
  value === true || value === 't' || value === 'true'

export async function loadInventoryRefreshSourceEvidence(
  database: Database,
  connectionId: string,
  expectedSnapshotId: string | null,
) {
  const result = await database.execute(sql`
    with requested_connection as (
      select id, purpose, is_active
      from data_connections
      where id = ${connectionId}::uuid
    ),
    selected_connection as (
      select id
      from requested_connection
      where purpose = 'INVENTORY'
        and is_active = true
    ),
    ${inventorySourceEvidenceCtes()}
    select
      c.purpose::text as connection_purpose,
      c.is_active as connection_active,
      ie.id::text as import_id,
      ie.status::text as import_status,
      ie.started_at::text as import_started_at,
      ie.finished_at::text as import_finished_at,
      ie.rows_imported,
      ie.source_run_id::text as source_snapshot_id,
      coalesce(ie.chain_valid, false) as snapshot_complete,
      statement_timestamp()::text as evaluated_at
    from (select 1) anchor
    left join requested_connection c on true
    left join import_evidence ie on true
  `)

  const row = result.rows[0] as
    | Record<string, unknown>
    | undefined

  if (!row) {
    throw new Error('Inventory source evidence query returned no row')
  }

  const evidence: InventoryRefreshSourceEvidence = {
    connectionActive: flag(row.connection_active),
    connectionPurpose: str(row.connection_purpose),
    latestImportId: str(row.import_id),
    latestImportStatus: str(row.import_status),
    latestImportStartedAt: str(row.import_started_at),
    latestImportFinishedAt: str(row.import_finished_at),
    rowsImported: Number(row.rows_imported ?? 0),
    sourceSnapshotId: str(row.source_snapshot_id),
    snapshotComplete: flag(row.snapshot_complete),
    expectedSnapshotId,
  }

  return {
    evidence,
    evaluatedAt: Date.parse(str(row.evaluated_at) ?? ''),
  }
}

export async function validateInventoryRefreshSource(
  database: Database,
  connectionId: string,
  expectedSnapshotId: string | null,
): Promise<InventoryRefreshSourceSafety> {
  const { evidence, evaluatedAt } =
    await loadInventoryRefreshSourceEvidence(
      database,
      connectionId,
      expectedSnapshotId,
    )

  return evaluateInventoryRefreshSource(
    evidence,
    evaluatedAt,
  )
}

/**
 * Establish the source binding for a NEW refresh only.
 * Never use this to repair or rebind an existing cursor.
 */
export async function bindInventoryRefreshSource(
  database: Database,
  connectionId: string,
  expectedImportId: string,
): Promise<InventoryRefreshSourceSafety> {
  const { evidence, evaluatedAt } =
    await loadInventoryRefreshSourceEvidence(
      database,
      connectionId,
      null,
    )

  const result = evaluateInventoryRefreshSource(
    {
      ...evidence,
      expectedSnapshotId: evidence.sourceSnapshotId,
    },
    evaluatedAt,
  )

  if (!result.ok) return result

  if (
    !expectedImportId ||
    result.importId !== expectedImportId
  ) {
    return { ok: false, reason: 'SNAPSHOT_CHANGED' }
  }

  return result
}
