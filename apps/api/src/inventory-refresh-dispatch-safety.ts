import { sql } from 'drizzle-orm'
import type { createDatabase } from '@karcher-commerce-hub/database'

import {
  assertInventoryExecutionLease,
  inventoryExecutionLeaseName,
  type InventoryExecutionLease,
} from './inventory-execution-lease.js'

import {
  readInventoryRefreshCursor,
} from './inventory-refresh-slice.js'

import {
  validateInventoryRefreshSource,
} from './inventory-refresh-source-store.js'

type Database = ReturnType<typeof createDatabase>

export type InventoryDispatchScope = {
  connectionId: string
  runId: string
  sourceSnapshotId: string
  accountId: string
  listingId: string
  executionLease: InventoryExecutionLease
}

export function requiresInventoryDispatchGuard(input: {
  executionMode?: string
  sourceSnapshotId?: unknown
  executionLease?: unknown
  runId?: unknown
}): boolean {
  return (
    input.executionMode === 'SLICED' ||
    input.sourceSnapshotId !== undefined ||
    input.executionLease != null ||
    input.runId !== undefined
  )
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function validateInventoryDispatch(
  database: Database,
  scope: InventoryDispatchScope,
): Promise<string | null> {
  const {
    connectionId,
    runId,
    sourceSnapshotId,
    accountId,
    listingId,
    executionLease,
  } = scope

  if (
    typeof connectionId !== 'string' ||
    !UUID_PATTERN.test(connectionId) ||
    typeof runId !== 'string' ||
    !UUID_PATTERN.test(runId) ||
    typeof sourceSnapshotId !== 'string' ||
    !UUID_PATTERN.test(sourceSnapshotId) ||
    typeof accountId !== 'string' ||
    !UUID_PATTERN.test(accountId) ||
    typeof listingId !== 'string' ||
    !UUID_PATTERN.test(listingId)
  ) {
    return 'INVENTORY_DISPATCH_SCOPE_INVALID'
  }

  if (
    !executionLease ||
    executionLease.name !==
      inventoryExecutionLeaseName(connectionId) ||
    typeof executionLease.ownerId !== 'string' ||
    !UUID_PATTERN.test(executionLease.ownerId)
  ) {
    return 'INVENTORY_DISPATCH_LEASE_INVALID'
  }

  await assertInventoryExecutionLease(
    database,
    connectionId,
    executionLease,
  )

  const result = await database.execute(sql`
    select
      r.automation_details_json
    from data_connection_runs r
    where r.id = ${runId}::uuid
      and r.connection_id = ${connectionId}::uuid
      and r.status = 'RUNNING'
      and exists (
        select 1
        from scheduler_leases l
        where l.name = ${executionLease.name}
          and l.owner_id = ${executionLease.ownerId}::uuid
          and l.locked_until > clock_timestamp()
      )
    limit 1
  `)

  const row = result.rows[0]

  if (!row) {
    return 'INVENTORY_DISPATCH_RUN_NOT_ACTIVE'
  }

  const cursor = readInventoryRefreshCursor(
    typeof row.automation_details_json === 'string'
      ? row.automation_details_json
      : null,
  )

  if (
    !cursor ||
    cursor.runId !== runId ||
    cursor.connectionId !== connectionId ||
    cursor.phase !== 'AUTOMATION'
  ) {
    return 'INVENTORY_DISPATCH_CURSOR_INVALID'
  }

  if (!cursor.sourceSnapshotId) {
    return 'INVENTORY_DISPATCH_SNAPSHOT_MISSING'
  }

  if (cursor.sourceSnapshotId !== sourceSnapshotId) {
    return 'INVENTORY_DISPATCH_SNAPSHOT_MISMATCH'
  }

  const plan = cursor.plans[cursor.planIndex]

  if (
    !plan ||
    plan.kind !== 'ALLEGRO' ||
    plan.accountId !== accountId
  ) {
    return 'INVENTORY_DISPATCH_ACCOUNT_MISMATCH'
  }

  const batch = plan.batches[plan.batchIndex]

  if (
    !Array.isArray(batch) ||
    !batch.includes(listingId)
  ) {
    return 'INVENTORY_DISPATCH_LISTING_OUTSIDE_BATCH'
  }

  if (plan.completedListingIds.includes(listingId)) {
    return 'INVENTORY_DISPATCH_LISTING_ALREADY_COMPLETED'
  }

  const source = await validateInventoryRefreshSource(
    database,
    connectionId,
    cursor.sourceSnapshotId,
  )

  await assertInventoryExecutionLease(
    database,
    connectionId,
    executionLease,
  )

  if (!source.ok) {
    return `INVENTORY_SOURCE_${source.reason}`
  }

  return null
}

export function createInventoryDispatchGuard(
  database: Database,
  scope: InventoryDispatchScope,
): () => Promise<string | null> {
  return () => validateInventoryDispatch(database, scope)
}