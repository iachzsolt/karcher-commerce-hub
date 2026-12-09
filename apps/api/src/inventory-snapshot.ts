import { and, desc, eq } from 'drizzle-orm'
import { dataConnections, inventoryImportRuns, inventorySourceItems } from '@karcher-commerce-hub/database'

export type InventorySnapshotItem = {
  sku: string
  stock: number
  sourceStockValue: string | null
  normalizedToZero: boolean
  observedAt: string
  connectionId: string
  lastImportRunId: string
}

export type InventorySnapshot = {
  connectionId: string
  runId: string
  status: 'SUCCESS'
  rowsRead: number
  rowsImported: number
  rowsNormalizedToZero: number
  changedItemCount: number
  sourceFingerprint: string | null
  startedAt: string
  finishedAt: string | null
  items: InventorySnapshotItem[]
}

export type SnapshotValidationResult =
  | { ok: true; snapshot: InventorySnapshot }
  | { ok: false; reason:
      | 'CONNECTION_NOT_FOUND'
      | 'CONNECTION_NOT_INVENTORY'
      | 'CONNECTION_INACTIVE'
      | 'NO_SUCCESSFUL_SNAPSHOT'
      | 'RUN_CONNECTION_MISMATCH'
      | 'ITEM_CONNECTION_MISMATCH'
      | 'ITEM_RUN_MISMATCH'
      | 'ROW_COUNT_MISMATCH'
    }

export function validateInventorySnapshot(input: {
  connection: { id: string; purpose: string; isActive: boolean } | null
  latestRun: {
    id: string
    connectionId: string
    status: string
    rowsRead: number
    rowsImported: number
    rowsNormalizedToZero: number
    changedItemCount: number
    removedItemCount: number
    sourceFingerprint: string | null
    startedAt: string
    finishedAt: string | null
  } | null
  items: Array<{
    sku: string
    stock: number
    sourceStockValue: string | null
    normalizedToZero: boolean
    observedAt: string
    connectionId: string
    lastImportRunId: string
  }>
}): SnapshotValidationResult {
  if (!input.connection) return { ok: false, reason: 'CONNECTION_NOT_FOUND' }
  if (input.connection.purpose !== 'INVENTORY') return { ok: false, reason: 'CONNECTION_NOT_INVENTORY' }
  if (!input.connection.isActive) return { ok: false, reason: 'CONNECTION_INACTIVE' }
  if (!input.latestRun || input.latestRun.status !== 'SUCCESS') return { ok: false, reason: 'NO_SUCCESSFUL_SNAPSHOT' }
  if (input.latestRun.connectionId !== input.connection.id) return { ok: false, reason: 'RUN_CONNECTION_MISMATCH' }

  for (const item of input.items) {
    if (item.connectionId !== input.connection.id) return { ok: false, reason: 'ITEM_CONNECTION_MISMATCH' }
    if (item.lastImportRunId !== input.latestRun.id) return { ok: false, reason: 'ITEM_RUN_MISMATCH' }
  }

  if (input.items.length !== input.latestRun.rowsImported) return { ok: false, reason: 'ROW_COUNT_MISMATCH' }

  return {
    ok: true,
    snapshot: {
      connectionId: input.connection.id,
      runId: input.latestRun.id,
      status: 'SUCCESS',
      rowsRead: input.latestRun.rowsRead,
      rowsImported: input.latestRun.rowsImported,
      rowsNormalizedToZero: input.latestRun.rowsNormalizedToZero,
      changedItemCount: input.latestRun.changedItemCount,
      sourceFingerprint: input.latestRun.sourceFingerprint,
      startedAt: input.latestRun.startedAt,
      finishedAt: input.latestRun.finishedAt,
      items: input.items.map((item) => ({
        sku: item.sku,
        stock: item.stock,
        sourceStockValue: item.sourceStockValue,
        normalizedToZero: item.normalizedToZero,
        observedAt: item.observedAt,
        connectionId: item.connectionId,
        lastImportRunId: item.lastImportRunId,
      })),
    },
  }
}

export async function loadLatestValidInventorySnapshot(
  database: any,
  connectionId: string,
): Promise<InventorySnapshot> {
  const [connection] = await database
    .select({ id: dataConnections.id, purpose: dataConnections.purpose, isActive: dataConnections.isActive })
    .from(dataConnections)
    .where(eq(dataConnections.id, connectionId))
    .limit(1)

  const [latestRun] = await database
    .select({
      id: inventoryImportRuns.id,
      connectionId: inventoryImportRuns.connectionId,
      status: inventoryImportRuns.status,
      rowsRead: inventoryImportRuns.rowsRead,
      rowsImported: inventoryImportRuns.rowsImported,
      rowsNormalizedToZero: inventoryImportRuns.rowsNormalizedToZero,
      changedItemCount: inventoryImportRuns.changedItemCount,
      sourceFingerprint: inventoryImportRuns.sourceFingerprint,
      startedAt: inventoryImportRuns.startedAt,
      finishedAt: inventoryImportRuns.finishedAt,
    })
    .from(inventoryImportRuns)
    .where(and(eq(inventoryImportRuns.connectionId, connectionId), eq(inventoryImportRuns.status, 'SUCCESS')))
    .orderBy(desc(inventoryImportRuns.startedAt))
    .limit(1)

  const items = latestRun
    ? await database
        .select({
          sku: inventorySourceItems.sku,
          stock: inventorySourceItems.stock,
          sourceStockValue: inventorySourceItems.sourceStockValue,
          normalizedToZero: inventorySourceItems.normalizedToZero,
          observedAt: inventorySourceItems.observedAt,
          connectionId: inventorySourceItems.connectionId,
          lastImportRunId: inventorySourceItems.lastImportRunId,
        })
        .from(inventorySourceItems)
        .where(eq(inventorySourceItems.lastImportRunId, latestRun.id))
    : []

  const result = validateInventorySnapshot({ connection, latestRun, items })
  if (!result.ok) {
    throw new Error(`Invalid inventory snapshot: ${result.reason}`)
  }
  return result.snapshot
}