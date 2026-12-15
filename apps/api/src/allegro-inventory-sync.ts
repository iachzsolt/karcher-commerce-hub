import {
  and,
  desc,
  eq,
  inArray,
  isNull,
  sql,
} from 'drizzle-orm'

import {
  allegroChangeEvents,
  createDatabase,
  dataConnections,
  inventorySourceItems,
  listingDesiredStates,
  listingRemoteStates,
  platformListings,
  platforms,
  products,
} from '@karcher-commerce-hub/database'

import {
  extractFailedInventoryListingDiagnostic,
} from './inventory-automation-diagnostics.js'
import { observedStockMatches } from './allegro-stock-policy.js'
import {
  PENDING_RECONCILIATION_COOLDOWN_MS,
  compactBatchResults,
  sliceMutationGate,
  sliceNextAdvanceAt,
  sliceNoteRateLimit,
  sliceRefundMutationAttempt,
  sliceReserveMutationAttempt,
  type InventorySliceBudget,
  type InventorySliceReport,
} from './inventory-refresh-slice.js'
import { STOCK_RATE_LIMIT_FALLBACK_MS, reconcileUnresolvedStockCommands } from './inventory-mutation-journal.js'
import {
  beginAutomaticActivateIntent,
  beginAutomaticEndIntent,
  classifyPublicationOwnership,
  confirmAutomaticEndOwnership,
  recoverStaleAutoPauseForZeroStockBound,
  revertAutomaticEndIntent,
  type OwnershipScope,
  type ZeroStockRecoveryResult,
  type ZeroStockRecoverySnapshot,
} from './allegro-publication-intent.js'
import {
  mapPublicationResultToPushStatus,
  withPublicationLease,
  type PublicationLease,
  type PublicationLeaseStore,
  type PublicationResult,
  type PublicationTarget,
} from './allegro-publication-operation.js'

type Database =
  ReturnType<typeof createDatabase>

export type AllegroInventorySyncRow = {
  sku: string
  listingId: string
  offerId: string | null

  targetStock: number | null
  remoteStock: number | null
  desiredStock: number | null

  stockLocked: boolean
  stockAutoPaused: boolean
  autoStockSync?: boolean

  publicationStatus:
    string | null

  desiredPublicationStatus:
    string

  /* Durable publication intent (0029); absent/null for legacy rows. */
  publicationIntentSource?: string | null
  publicationIntentId?: string | null

  duplicateOfferCount: number

  sourceMissing: boolean

  /** When set, the listing is soft-archived and must not be mutated. */
  archivedAt: Date | null

  /** When set and archivedAt is null, the listing is confirmed remotely missing and mutations are blocked. */
  verifiedMissingAt: Date | null
  verifiedMissingReason: string | null
}

type ResolveInventoryInput = {
  connectionId: string
  accountId: string
}

/*
 * Still-open history states: a newer identical event
 * would add no information. Anything else (including a
 * terminal SUCCESS/FAILED) re-enables emission, so a
 * genuinely new pending is never suppressed.
 */
const OPEN_INVENTORY_SYNC_STATUSES = new Set([
  'PENDING',
  'REACTIVATION_IN_PROGRESS',
])

export function isDuplicateOpenPendingSyncEvent(
  latestEvent: {
    oldValue: string | null
    newValue: string | null
  } | null,
  action: string,
  status: string,
): boolean {
  if (!latestEvent) {
    return false
  }

  if (
    latestEvent.oldValue !== action ||
    latestEvent.newValue !== status
  ) {
    return false
  }

  return OPEN_INVENTORY_SYNC_STATUSES.has(status)
}

export async function resolveAllegroInventoryRows(
  database: Database,
  input: ResolveInventoryInput,
) {
  const [connection] =
    await database
      .select({
        id: dataConnections.id,
        name: dataConnections.name,
        isActive:
          dataConnections.isActive,
      })
      .from(dataConnections)
      .where(
        and(
          eq(
            dataConnections.id,
            input.connectionId,
          ),
          eq(
            dataConnections.purpose,
            'INVENTORY',
          ),
        ),
      )
      .limit(1)

  if (!connection) {
    return {
      ok: false as const,
      reason:
        'INVENTORY_CONNECTION_NOT_FOUND',
    }
  }

  const inventoryItems =
    await database
      .select({
        sku:
          inventorySourceItems.sku,
        stock:
          inventorySourceItems.stock,
      })
      .from(inventorySourceItems)
      .where(
        eq(
          inventorySourceItems.connectionId,
          input.connectionId,
        ),
      )

  const listings =
    await database
      .select({
        listingId:
          platformListings.id,

        offerId:
          platformListings
            .externalListingId,

        sku:
          products.sku,

        remoteStock:
          listingRemoteStates
            .stockAvailable,

        desiredStock:
          listingDesiredStates
            .desiredStock,

        stockLocked:
          listingDesiredStates
            .stockLocked,

        stockAutoPaused:
          listingDesiredStates
            .stockAutoPaused,
        autoStockSync: listingDesiredStates.autoStockSync,

        publicationStatus:
          listingRemoteStates
            .publicationStatus,

        desiredPublicationStatus:
          listingDesiredStates
            .desiredPublicationStatus,

        publicationIntentSource:
          listingDesiredStates.publicationIntentSource,

        publicationIntentId:
          listingDesiredStates.publicationIntentId,

        archivedAt:
          platformListings.archivedAt,

        verifiedMissingAt:
          platformListings.verifiedMissingAt,

        verifiedMissingReason:
          platformListings.verifiedMissingReason,
      })
      .from(platformListings)
      .innerJoin(
        products,
        eq(
          platformListings.productId,
          products.id,
        ),
      )
      .innerJoin(
        platforms,
        eq(
          platformListings.platformId,
          platforms.id,
        ),
      )
      .leftJoin(
        listingRemoteStates,
        eq(
          listingRemoteStates.listingId,
          platformListings.id,
        ),
      )
      .leftJoin(
        listingDesiredStates,
        eq(
          listingDesiredStates.listingId,
          platformListings.id,
        ),
      )
      .where(
        and(
          eq(
            platforms.code,
            'ALLEGRO',
          ),
          eq(
            platformListings.marketplace,
            'allegro-hu',
          ),
          eq(
            platformListings.accountId,
            input.accountId,
          ),
          isNull(
            platformListings.archivedAt,
          ),
        ),
      )

  const inventoryBySku =
    new Map(
      inventoryItems.map(
        (item) => [
          item.sku,
          item.stock,
        ],
      ),
    )

  const listingCountBySku =
    new Map<string, number>()

  for (const listing of listings) {
    listingCountBySku.set(
      listing.sku,
      (
        listingCountBySku.get(
          listing.sku,
        ) ?? 0
      ) + 1,
    )
  }

  const rows:
    AllegroInventorySyncRow[] =
    listings.map(
      (listing) => {
        const sourceStock =
          inventoryBySku.get(
            listing.sku,
          )

        const sourceMissing =
          sourceStock === undefined

        /*
         * Prioritás:
         *
         * 1. Manuális készletrögzítés.
         * 2. Központi készlet.
         * 3. Hiányzó SKU -> 0.
         */
        const targetStock =
          listing.stockLocked
            ? listing.desiredStock
            : sourceMissing
              ? 0
              : sourceStock

        return {
          sku:
            listing.sku,

          listingId:
            listing.listingId,

          offerId:
            listing.offerId,

          targetStock,

          remoteStock:
            listing.remoteStock,

          desiredStock:
            listing.desiredStock,

          stockLocked:
            listing.stockLocked ??
            false,

          stockAutoPaused:
            listing.stockAutoPaused ??
            false,
          autoStockSync: listing.autoStockSync ?? false,

          publicationStatus:
            listing.publicationStatus,

          desiredPublicationStatus:
            listing
              .desiredPublicationStatus ??
            'UNKNOWN',

          publicationIntentSource:
            listing.publicationIntentSource ?? null,

          publicationIntentId:
            listing.publicationIntentId ?? null,

          archivedAt:
            listing.archivedAt ?? null,

          verifiedMissingAt:
            listing.verifiedMissingAt ?? null,

          verifiedMissingReason:
            listing.verifiedMissingReason ?? null,

          duplicateOfferCount:
            listingCountBySku.get(
              listing.sku,
            ) ?? 1,

          sourceMissing,
        }
      },
    )

  return {
    ok: true as const,

    connection,

    summary: {
      inventorySkuCount:
        inventoryItems.length,

      allegroListingCount:
        listings.length,

      missingSourceCount:
        rows.filter(
          (row) =>
            row.sourceMissing,
        ).length,

      lockedCount:
        rows.filter(
          (row) =>
            row.stockLocked,
        ).length,

      duplicateSkuCount:
        [...listingCountBySku.values()]
          .filter(
            (count) =>
              count > 1,
          )
          .length,
    },

    rows,
  }
}
export async function applyAllegroDesiredStock(
  database: Database,
  rows: AllegroInventorySyncRow[],
) {
  let updated = 0
  let unchanged = 0
  let missingSource = 0
  let locked = 0
  let duplicateSkuSkipped = 0
  let remoteStockUnknown = 0
  let missingDesiredState = 0
  let automationDisabled = 0

  const results: Array<{
    sku: string
    listingId: string
    offerId: string | null
    previousDesiredStock: number | null
    newDesiredStock: number | null
    status: string
  }> = []

  for (const row of rows) {
    if (row.autoStockSync === false) {
      automationDisabled += 1
      results.push({ sku: row.sku, listingId: row.listingId, offerId: row.offerId,
        previousDesiredStock: row.desiredStock, newDesiredStock: row.desiredStock, status: 'AUTO_STOCK_SYNC_DISABLED' })
      continue
    }
    /*
     * 1. Manuálisan rögzített készlet.
     */
    if (row.stockLocked) {
      locked += 1

      results.push({
        sku: row.sku,
        listingId: row.listingId,
        offerId: row.offerId,
        previousDesiredStock:
          row.desiredStock,
        newDesiredStock:
          row.desiredStock,
        status: 'LOCKED',
      })

      continue
    }

    /*
     * 2. Duplikált Allegro SKU.
     */
    if (row.duplicateOfferCount > 1) {
      duplicateSkuSkipped += 1

      results.push({
        sku: row.sku,
        listingId: row.listingId,
        offerId: row.offerId,
        previousDesiredStock:
          row.desiredStock,
        newDesiredStock:
          row.targetStock,
        status:
          'DUPLICATE_SKU_SKIPPED',
      })

      continue
    }

    /*
     * 3. A SKU nincs a központi készletben.
     * Biztonságos célérték: 0.
     *
     * Ez szándékosan megelőzi a remoteStock
     * ellenőrzését, ugyanúgy, mint a régi
     * működő logikában.
     */
    if (row.sourceMissing) {
      missingSource += 1

      if (row.desiredStock === 0) {
        unchanged += 1

        results.push({
          sku: row.sku,
          listingId: row.listingId,
          offerId: row.offerId,
          previousDesiredStock:
            row.desiredStock,
          newDesiredStock: 0,
          status:
            'MISSING_SOURCE_ZERO_NO_CHANGE',
        })

        continue
      }

      const [updatedRow] =
        await database
          .update(
            listingDesiredStates,
          )
          .set({
            desiredStock: 0,
            updatedBy:
              'COMMERCE_HUB_INVENTORY',
            updatedAt: new Date(),
          })
          .where(
            eq(
              listingDesiredStates.listingId,
              row.listingId,
            ),
          )
          .returning({
            listingId:
              listingDesiredStates.listingId,
          })

      if (!updatedRow) {
        missingDesiredState += 1

        results.push({
          sku: row.sku,
          listingId: row.listingId,
          offerId: row.offerId,
          previousDesiredStock:
            row.desiredStock,
          newDesiredStock: 0,
          status:
            'MISSING_DESIRED_STATE',
        })

        continue
      }

      updated += 1

      results.push({
        sku: row.sku,
        listingId: row.listingId,
        offerId: row.offerId,
        previousDesiredStock:
          row.desiredStock,
        newDesiredStock: 0,
        status:
          'MISSING_SOURCE_ZERO_APPLIED',
      })

      continue
    }

    /*
     * 4. Ismeretlen Allegro remote készlet:
     * egyelőre nem automatizálunk.
     */
    if (row.remoteStock === null) {
      remoteStockUnknown += 1

      results.push({
        sku: row.sku,
        listingId: row.listingId,
        offerId: row.offerId,
        previousDesiredStock:
          row.desiredStock,
        newDesiredStock:
          row.targetStock,
        status:
          'REMOTE_STOCK_UNKNOWN',
      })

      continue
    }

    if (
      row.desiredStock ===
      row.targetStock
    ) {
      unchanged += 1

      results.push({
        sku: row.sku,
        listingId: row.listingId,
        offerId: row.offerId,
        previousDesiredStock:
          row.desiredStock,
        newDesiredStock:
          row.targetStock,
        status: 'NO_CHANGE',
      })

      continue
    }

    const [updatedRow] =
      await database
        .update(
          listingDesiredStates,
        )
        .set({
          desiredStock:
            row.targetStock,
          updatedBy:
            'COMMERCE_HUB_INVENTORY',
          updatedAt: new Date(),
        })
        .where(
          eq(
            listingDesiredStates.listingId,
            row.listingId,
          ),
        )
        .returning({
          listingId:
            listingDesiredStates.listingId,
        })

    if (!updatedRow) {
      missingDesiredState += 1

      results.push({
        sku: row.sku,
        listingId: row.listingId,
        offerId: row.offerId,
        previousDesiredStock:
          row.desiredStock,
        newDesiredStock:
          row.targetStock,
        status:
          'MISSING_DESIRED_STATE',
      })

      continue
    }

    updated += 1

    results.push({
      sku: row.sku,
      listingId: row.listingId,
      offerId: row.offerId,
      previousDesiredStock:
        row.desiredStock,
      newDesiredStock:
        row.targetStock,
      status: 'UPDATED',
    })
  }

  return {
    summary: {
      updated,
      unchanged,
      missingSource,
      locked,
      duplicateSkuSkipped,
      remoteStockUnknown,
      missingDesiredState,
      automationDisabled,
    },
    results,
  }
}
export type AllegroInventoryActionResult = {
  ok: boolean
  status: number
  details: {
    status?: string
    message?: string
    reason?: string
    retryAfterMs?: number
    commandId?: string
    /** Present on `/push-stock`: false means no remote PUT left the process. */
    mutationDispatched?: boolean
  } | null
}

export type StaleZeroStockRecoveryInput = {
  listingId: string
  offerId: string
  sku: string
  /** Fresh database read (see readZeroStockRecoverySnapshot). */
  snapshot: ZeroStockRecoverySnapshot
  scope: OwnershipScope
}

/**
 * Outcome of one stale zero-stock recovery attempt. The adapter never throws:
 * every failure is classified by whether an external mutation may have been
 * attempted (DISPATCH_UNKNOWN) or definitely was not (everything else).
 */
export type StaleZeroStockRecoveryOutcome =
  | { kind: 'NOT_RECOVERED' }
  | { kind: 'BUSY' }
  /** No Allegro call can have happened. `recoveredIntentId` is set when the local recovery committed (row is PENDING_AUTOMATIC). */
  | { kind: 'PRE_DISPATCH_FAILURE'; code: string; recoveredIntentId: string | null }
  | { kind: 'DISPATCHED'; result: PublicationResult; intentId: string }
  /** The END dispatch may have started but no result is known. */
  | { kind: 'DISPATCH_UNKNOWN'; code: string; intentId: string }

export type StaleZeroStockRecoveryDeps = {
  database: Database
  leases: PublicationLeaseStore
  scope: OwnershipScope
  /** The exact inventory connection of this run. */
  connectionId: string
  /** Import run of this run when known (inventory_import_runs.parent_run_id). */
  importRunId?: string | null
  /**
   * The run's id as supplied by the caller. Absent (undefined/null) for
   * scheduled/legacy callers: then `importRunId` is used as given. When
   * supplied it MUST resolve to an import run of this connection, otherwise
   * recovery does not run (fail closed).
   */
  runId?: string | null
  /** Lookup of the import run of `runId`; defaults to findInventoryImportRunIdForRun. */
  findImportRunId?: typeof findInventoryImportRunIdForRun
  /** Resolves the latest validated import of the frozen source snapshot. */
  resolveValidatedImport?: () => Promise<string>
  assertExecutionOwned: () => Promise<void>
  /** Cheap synchronous safety assertions that must hold before any local write. */
  preflight?: () => void | Promise<void>
  /** Runs the END publication operation under the already held lease. */
  execute: (target: PublicationTarget, lease: PublicationLease) => Promise<PublicationResult>
}

const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{2,63}$/

function errorCode(error: unknown, fallback: string) {
  const message = error instanceof Error ? error.message : ''
  return SAFE_ERROR_CODE.test(message) ? message : fallback
}

/** Lease problems the executor reports without having written ATTEMPTED (no command exists). */
function isPreDispatchLeaseSkip(result: PublicationResult) {
  return result.outcome === 'SKIPPED_SAFETY' && !result.commandId &&
    (result.reason === 'PUBLICATION_LEASE_INVALID' || result.reason === 'PUBLICATION_LEASE_LOST')
}

/** Whether an ATTEMPTED journal entry exists for this intent (a send may then have started). */
async function endAttemptedForIntent(database: Database, listingId: string, intentId: string) {
  const result = await database.execute(sql`
    select 1 from allegro_change_events e
    where e.listing_id = ${listingId}::uuid
      and e.event_type = 'PUBLICATION_OPERATION'
      and e.new_value = 'ATTEMPTED'
      and e.metadata_json::jsonb ->> 'intentId' = ${intentId}::text
    limit 1`)
  return result.rows.length > 0
}

/**
 * Stale zero-stock recovery orchestration: one publication lease is held
 * across the atomic recovery and the END dispatch (no gap in which another
 * writer could take over). Dependency-injected, so it needs no auth module.
 */
export async function runStaleZeroStockRecovery(
  deps: StaleZeroStockRecoveryDeps,
  input: StaleZeroStockRecoveryInput,
): Promise<StaleZeroStockRecoveryOutcome> {
  const state: { recovered: ZeroStockRecoveryResult | null } = { recovered: null }
  try {
    await deps.preflight?.()
    let importRunId = deps.importRunId ?? null
    if (!deps.resolveValidatedImport && deps.runId !== undefined && deps.runId !== null) {
      importRunId = await (deps.findImportRunId ?? findInventoryImportRunIdForRun)(deps.database, deps.connectionId, deps.runId)
        .catch(() => null)
      if (!importRunId) return { kind: 'PRE_DISPATCH_FAILURE', code: 'IMPORT_RUN_UNRESOLVED', recoveredIntentId: null }
    }
    await deps.assertExecutionOwned()
    const target: PublicationTarget = { accountId: deps.scope.accountId, listingId: input.listingId, offerId: input.offerId }
    const run = await withPublicationLease<StaleZeroStockRecoveryOutcome>(deps.leases, target, async (_assertOwned, lease) => {
      await deps.assertExecutionOwned()
      if (deps.resolveValidatedImport) {
        importRunId = await deps.resolveValidatedImport()
        if (!importRunId) {
          return {
            kind: 'PRE_DISPATCH_FAILURE',
            code: 'IMPORT_RUN_UNRESOLVED',
            recoveredIntentId: null,
          }
        }
        await deps.assertExecutionOwned()
        await _assertOwned()
      }
      const recovered = await recoverStaleAutoPauseForZeroStockBound(
        deps.database, input.listingId, input.snapshot, deps.scope, lease,
        { connectionId: deps.connectionId, sku: input.sku, importRunId })
      if (!recovered) return { kind: 'NOT_RECOVERED' }
      state.recovered = recovered
      await deps.assertExecutionOwned()
      const result = await deps.execute(target, lease)
      return { kind: 'DISPATCHED', result, intentId: recovered.newIntentId }
    })
    if (run === null) return { kind: 'BUSY' }
    if (run.kind === 'DISPATCHED' && isPreDispatchLeaseSkip(run.result)) {
      return { kind: 'PRE_DISPATCH_FAILURE', code: run.result.reason ?? 'PUBLICATION_LEASE_LOST', recoveredIntentId: run.intentId }
    }
    return run
  } catch (error) {
    const recovered = state.recovered
    if (!recovered) {
      return { kind: 'PRE_DISPATCH_FAILURE', code: errorCode(error, 'STALE_AUTO_PAUSE_RECOVERY_ERROR'), recoveredIntentId: null }
    }
    // Recovery committed. ATTEMPTED is journalled before any send, so its absence
    // proves no send happened; if that cannot be read, assume one may have.
    const attempted = await endAttemptedForIntent(deps.database, input.listingId, recovered.newIntentId).catch(() => true)
    return attempted
      ? { kind: 'DISPATCH_UNKNOWN', code: errorCode(error, 'STALE_AUTO_PAUSE_DISPATCH_ERROR'), intentId: recovered.newIntentId }
      : { kind: 'PRE_DISPATCH_FAILURE', code: errorCode(error, 'STALE_AUTO_PAUSE_RECOVERY_ERROR'), recoveredIntentId: recovered.newIntentId }
  }
}

/** Import run of an inventory run (inventory_import_runs.parent_run_id = data_connection_runs.id), if any. */
export async function findInventoryImportRunIdForRun(
  database: Database,
  connectionId: string,
  runId: string | null | undefined,
): Promise<string | null> {
  if (!runId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(runId)) return null
  const result = await database.execute(sql`
    select r.id::text as id from inventory_import_runs r
    where r.connection_id = ${connectionId}::uuid and r.parent_run_id = ${runId}::uuid
    order by r.started_at desc, r.created_at desc, r.id desc
    limit 1`)
  const id = (result.rows[0] as { id?: unknown } | undefined)?.id
  return typeof id === 'string' ? id : null
}

/** Fresh read of the exact state the recovery CAS pins (version = full desired-state row). */
export async function readZeroStockRecoverySnapshot(
  database: Database,
  listingId: string,
): Promise<ZeroStockRecoverySnapshot | null> {
  const result = await database.execute(sql`
    select to_jsonb(d)::text as version, d.desired_stock, d.desired_publication_status, d.stock_auto_paused,
      d.stock_locked, d.auto_stock_sync, d.publication_intent_source, d.publication_intent_id::text as publication_intent_id,
      pl.external_listing_id as offer_id, r.last_synced_at::text as last_synced_at,
      r.publication_status as remote_publication_status, r.stock_available as remote_stock_available
    from listing_desired_states d
    join platform_listings pl on pl.id = d.listing_id
    left join listing_remote_states r on r.listing_id = d.listing_id
    where d.listing_id = ${listingId}::uuid`)
  const row = result.rows[0] as Record<string, unknown> | undefined
  if (!row || typeof row.offer_id !== 'string' || typeof row.last_synced_at !== 'string'
    || typeof row.remote_publication_status !== 'string') return null
  return {
    desiredStock: Number(row.desired_stock ?? 0),
    desiredPublicationStatus: String(row.desired_publication_status),
    stockAutoPaused: row.stock_auto_paused === true,
    stockLocked: row.stock_locked === true,
    autoStockSync: row.auto_stock_sync === true,
    publicationIntentSource: typeof row.publication_intent_source === 'string' ? row.publication_intent_source : null,
    publicationIntentId: typeof row.publication_intent_id === 'string' ? row.publication_intent_id : null,
    version: String(row.version),
    offerId: row.offer_id,
    lastSyncedAt: row.last_synced_at,
    remotePublicationStatus: row.remote_publication_status,
    remoteStockAvailable: row.remote_stock_available === null || row.remote_stock_available === undefined
      ? null : Number(row.remote_stock_available),
  }
}

export type AllegroInventoryAdapter = {
  assertSourceSafe?: (listingId: string) => Promise<void>
  reconcileOwnership?: (listingId: string) => Promise<{ cleared: boolean }>
  /**
   * Optional. Recovers a stale zero-stock auto-pause (ACTIVE listing flagged
   * stock_auto_paused whose target stock is 0) and dispatches the END under
   * one publication lease. Absent: such rows keep the existing behavior.
   */
  recoverStaleZeroStock?: (input: StaleZeroStockRecoveryInput) => Promise<StaleZeroStockRecoveryOutcome>
  pushStock:
    (
      listingId: string,
    ) => Promise<AllegroInventoryActionResult>

  pushStatus:
    (
      listingId: string,
    ) => Promise<AllegroInventoryActionResult>

  refresh:
    (listingIds?: string[]) => Promise<{
      ok: boolean
      details: unknown
    }>
}

export type OpenPendingSyncEvent = {
  listingId: string
  action: string
  status: string
  publicationStatus: string | null
  targetStock: number | null
  remoteStock: number | null
  fromStock: number | null
  toStock: number | null
  occurredAt: string
}

export type ReconciliationRemoteState = {
  remoteStock: number | null
  publicationStatus: string | null
  targetStock: number | null
}

/*
 * A SYNC automation event is terminal unless Allegro is
 * still processing the accepted command.
 */
export function isTerminalInventorySyncStatus(
  status: string,
): boolean {
  return (
    status !== 'PENDING' &&
    status !== 'REACTIVATION_IN_PROGRESS'
  )
}

function isEndedPublicationStatus(
  status: string | null,
): boolean {
  return (
    status === 'ENDED' ||
    status === 'INACTIVE'
  )
}

function asFiniteNumber(
  value: number | null,
): number | null {
  return typeof value === 'number' &&
    Number.isFinite(value)
    ? value
    : null
}

/*
 * Pure reconciliation decision for one still-open PENDING
 * automation event.
 *
 * Compares the intended target captured at write time with
 * the current remote state read back through the existing
 * safe mechanism (listingRemoteStates, refreshed by the
 * adapter after every automation run). When the remote
 * state already satisfies the intent, returns a terminal
 * SUCCESS event insert — never a new Allegro write.
 *
 * Returns null while the remote state does not yet match
 * (genuinely still processing) or when there is no
 * reliable match evidence. FAILED is never fabricated
 * here: absence of a match is not failure evidence.
 */
export function reconcilePendingSyncEvent(
  event: OpenPendingSyncEvent,
  current: ReconciliationRemoteState,
  nowIso: string,
): {
  listingId: string
  eventType: 'SYNC'
  source: 'INVENTORY_AUTOMATION'
  oldValue: string
  newValue: 'SUCCESS'
  metadataJson: string
  occurredAt: Date
} | null {
  if (isTerminalInventorySyncStatus(event.status)) {
    return null
  }

  const confirm = (
    action: string,
    metadata: Record<string, unknown>,
  ) => ({
    listingId: event.listingId,
    eventType: 'SYNC' as const,
    source: 'INVENTORY_AUTOMATION' as const,
    oldValue: action,
    newValue: 'SUCCESS' as const,
    metadataJson: JSON.stringify({
      ...metadata,
      reconciled: true,
      supersedesOccurredAt: event.occurredAt,
    }),
    occurredAt: new Date(nowIso),
  })

  if (event.action === 'STOCK_UPDATE') {
    const target =
      asFiniteNumber(event.toStock) ??
      asFiniteNumber(event.targetStock)
    const remote = asFiniteNumber(
      current.remoteStock,
    )

    if (
      target === null ||
      remote === null ||
      remote !== target
    ) {
      return null
    }

    return confirm('STOCK_UPDATE', {
      publicationStatus:
        current.publicationStatus,
      targetStock: target,
      remoteStock: remote,
      fromStock:
        asFiniteNumber(event.fromStock) ??
        asFiniteNumber(event.remoteStock) ??
        remote,
      toStock: target,
      confirmedRemoteStock: remote,
    })
  }

  if (event.action === 'END') {
    if (
      !isEndedPublicationStatus(
        current.publicationStatus,
      )
    ) {
      return null
    }

    return confirm('END', {
      publicationStatus:
        current.publicationStatus,
      targetStock: asFiniteNumber(
        event.targetStock,
      ),
      remoteStock: asFiniteNumber(
        current.remoteStock,
      ),
      fromStock:
        asFiniteNumber(event.fromStock) ??
        asFiniteNumber(event.remoteStock),
      toStock:
        asFiniteNumber(event.toStock) ??
        asFiniteNumber(event.targetStock) ??
        0,
      confirmedPublicationStatus:
        current.publicationStatus,
    })
  }

  if (event.action === 'ACTIVATE') {
    if (
      current.publicationStatus !== 'ACTIVE'
    ) {
      return null
    }

    return confirm('ACTIVATE', {
      publicationStatus:
        current.publicationStatus,
      targetStock: asFiniteNumber(
        event.targetStock,
      ),
      remoteStock: asFiniteNumber(
        current.remoteStock,
      ),
      confirmedPublicationStatus:
        current.publicationStatus,
    })
  }

  if (
    event.action === 'NONE' &&
    event.status === 'REACTIVATION_IN_PROGRESS'
  ) {
    if (
      current.publicationStatus !== 'ACTIVE'
    ) {
      return null
    }

    return confirm('REACTIVATION_CONFIRMED', {
      publicationStatus:
        current.publicationStatus,
      confirmedPublicationStatus:
        current.publicationStatus,
    })
  }

  return null
}

/*
 * Closes stale PENDING automation events whose intent the
 * remote state already satisfies. Runs at the start of
 * every inventory sync using the already-resolved remote
 * states — no new Allegro reads, no Allegro writes, no
 * desired-state changes. Insert-only and idempotent: an
 * event is only reconciled while it is still the latest
 * SYNC event of its listing, so a repeated run finds the
 * terminal confirmation and does nothing.
 */
export async function reconcileOpenPendingSyncEvents(
  database: Database,
  rows: AllegroInventorySyncRow[],
): Promise<{ reconciled: number }> {
  const listingIds = [
    ...new Set(
      rows.map((row) => row.listingId),
    ),
  ]

  if (listingIds.length === 0) {
    return { reconciled: 0 }
  }

  const rowByListingId = new Map(
    rows.map((row) => [row.listingId, row]),
  )

  let storedEvents: Array<{
    listingId: string
    oldValue: string | null
    newValue: string | null
    metadataJson: string | null
    occurredAt: Date
  }>

  try {
    storedEvents = await database
      .select({
        listingId:
          allegroChangeEvents.listingId,
        oldValue:
          allegroChangeEvents.oldValue,
        newValue:
          allegroChangeEvents.newValue,
        metadataJson:
          allegroChangeEvents.metadataJson,
        occurredAt:
          allegroChangeEvents.occurredAt,
      })
      .from(allegroChangeEvents)
      .where(
        and(
          eq(
            allegroChangeEvents.eventType,
            'SYNC',
          ),
          inArray(
            allegroChangeEvents.listingId,
            listingIds,
          ),
        ),
      )
      .orderBy(
        desc(allegroChangeEvents.occurredAt),
      )
  } catch (error) {
    console.error(
      'Allegro pending reconciliation lookup failed:',
      error,
    )

    return { reconciled: 0 }
  }

  const seenListingIds = new Set<string>()
  const nowIso = new Date().toISOString()
  const confirmations: Array<{
    listingId: string
    eventType: 'SYNC'
    source: 'INVENTORY_AUTOMATION'
    oldValue: string
    newValue: 'SUCCESS'
    metadataJson: string
    occurredAt: Date
  }> = []

  for (const stored of storedEvents) {
    if (seenListingIds.has(stored.listingId)) {
      continue
    }

    seenListingIds.add(stored.listingId)

    const status = stored.newValue ?? ''

    if (isTerminalInventorySyncStatus(status)) {
      continue
    }

    const row = rowByListingId.get(
      stored.listingId,
    )

    if (!row) {
      continue
    }

    let metadata: {
      publicationStatus?: unknown
      targetStock?: unknown
      remoteStock?: unknown
      fromStock?: unknown
      toStock?: unknown
    } | null = null

    try {
      metadata = stored.metadataJson
        ? (JSON.parse(
            stored.metadataJson,
          ) as Record<string, unknown>)
        : null
    } catch {
      metadata = null
    }

    const numberOrNull = (
      value: unknown,
    ): number | null =>
      typeof value === 'number' &&
      Number.isFinite(value)
        ? value
        : null

    const textOrNull = (
      value: unknown,
    ): string | null =>
      typeof value === 'string'
        ? value
        : null

    const confirmed =
      reconcilePendingSyncEvent(
        {
          listingId: stored.listingId,
          action: stored.oldValue ?? '',
          status,
          publicationStatus: textOrNull(
            metadata?.publicationStatus,
          ),
          targetStock: numberOrNull(
            metadata?.targetStock,
          ),
          remoteStock: numberOrNull(
            metadata?.remoteStock,
          ),
          fromStock: numberOrNull(
            metadata?.fromStock,
          ),
          toStock: numberOrNull(
            metadata?.toStock,
          ),
          occurredAt:
            stored.occurredAt.toISOString(),
        },
        {
          remoteStock: row.remoteStock,
          publicationStatus:
            row.publicationStatus,
          targetStock: row.targetStock,
        },
        nowIso,
      )

    if (confirmed) {
      confirmations.push(confirmed)
    }
  }

  if (confirmations.length > 0) {
    try {
      await database
        .insert(allegroChangeEvents)
        .values(confirmations)
    } catch (error) {
      console.error(
        'Allegro pending reconciliation logging failed:',
        error,
      )

      return { reconciled: 0 }
    }
  }

  return { reconciled: confirmations.length }
}

export async function syncAllegroInventoryRows(
  database: Database,
  rows: AllegroInventorySyncRow[],
  adapter: AllegroInventoryAdapter,
  options?: {
    historyGroupId?: string
    batchIndex?: number
    /*
     * Present only for the sliced manual flow. When set, every
     * remote mutation must pass the budget gate first, each attempt
     * is paced, and a 429 stops the whole slice.
     */
    slice?: InventorySliceBudget
    sliceWait?: (ms: number) => Promise<void>
    now?: () => number
    /*
     * Lifecycle-excluded listing IDs (archived or confirmed-missing) that
     * were removed from the operational scope. Reported as terminal skips
     * so cursor advancement includes them. No mutations are performed.
     */
    lifecycleExcludedIds?: string[]
    remoteUnverified?: ReadonlyMap<string, string>
    /*
     * Account and environment of the connected session. Required to
     * confirm automatic auto-pause ownership from journal evidence; without
     * it ownership is never confirmed (fail closed).
     */
    publicationOwnership?: OwnershipScope
  },
) {
  const results:
    Array<Record<string, unknown>> = []

  const ownershipScope = options?.publicationOwnership ?? null

  const remoteUnverified = options?.remoteUnverified ?? null
  /* Reconciliation compares cached remote state: only verified rows may use it. */
  const reconcilableRows = remoteUnverified
    ? rows.filter(row => !remoteUnverified.has(row.listingId))
    : rows

  const slice = options?.slice ?? null
  const now = options?.now ?? Date.now
  const sliceWait =
    options?.sliceWait ??
    ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))

  /*
   * Reserve a mutation slot immediately before the write is
   * dispatched. Returns false when the slice must stop.
   *
   * Pacing happens here, before the attempt, which is equivalent to
   * waiting after the previous one but keeps the throttle in a
   * single place.
   */
  const reserveMutation = async () => {
    if (!slice) return true

    const gate = sliceMutationGate(slice, now())
    if (!gate.allowed) return false

    if (gate.waitMs > 0) await sliceWait(gate.waitMs)

    sliceReserveMutationAttempt(slice, now())

    return true
  }

  /*
   * Refund only on positive proof that nothing was dispatched.
   * A timeout or an unknown response keeps the slot consumed.
   */
  const settleMutation = (response: AllegroInventoryActionResult) => {
    if (!slice) return

    if (response.details?.mutationDispatched === false) {
      sliceRefundMutationAttempt(slice)
    }

    if (response.status === 429) {
      sliceNoteRateLimit(
        slice,
        typeof response.details?.retryAfterMs === 'number'
          ? response.details.retryAfterMs
          : STOCK_RATE_LIMIT_FALLBACK_MS,
        now(),
      )
    }
  }

  let attempted = 0
  let stockUpdated = 0
  let autoPaused = 0
  let reactivated = 0
  let unchanged = 0
  let skipped = 0
  let pending = 0
  let failed = 0

  const pendingListingIds =
    new Set<string>()

  const writtenListingIds =
    new Set<string>()

  /*
   * Close stale PENDING events whose intent the current
   * remote state already satisfies. Read-only compare
   * plus terminal event inserts — never resends writes.
   */
  console.info('Allegro inventory batch reconciliation starting', {
    batchIndex: options?.batchIndex,
    rowCount: rows.length,
  })

  const reconciliationStartedAt = Date.now()

  const reconciliation =
    await reconcileOpenPendingSyncEvents(
      database,
      reconcilableRows,
    )

  console.info('Allegro inventory batch reconciliation completed', {
    batchIndex: options?.batchIndex,
    rowCount: rows.length,
    reconciled: reconciliation.reconciled,
    durationMs: Date.now() - reconciliationStartedAt,
  })

  /*
   * Close stock commands whose intent the fresh observation already
   * satisfies. This is the STOCK_OPERATION twin of the SYNC
   * reconciliation above: same command id, terminal insert only.
   */
  const stockReconciliation = await reconcileUnresolvedStockCommands(
    database,
    reconcilableRows.map((row) => ({
      listingId: row.listingId,
      remoteStock: row.remoteStock,
      archivedAt: row.archivedAt,
      verifiedMissingAt: row.verifiedMissingAt,
      verifiedMissingReason: row.verifiedMissingReason,
    })),
  )

  console.info('Allegro stock command reconciliation completed', {
    batchIndex: options?.batchIndex,
    rowCount: rows.length,
    reconciled: stockReconciliation.reconciled,
    unresolved: stockReconciliation.unresolved,
    unverifiedRows: rows.length - reconcilableRows.length,
  })

  // Report lifecycle-excluded IDs as terminal skips (no mutations).
  const lifecycleExcludedIds = options?.lifecycleExcludedIds ?? []
  for (const excludedId of lifecycleExcludedIds) {
    skipped += 1
    results.push({
      sku: '',
      listingId: excludedId,
      action: 'SKIP',
      status: 'LIFECYCLE_EXCLUDED',
    })
  }

  rowLoop: for (const row of rows) {
    if (row.archivedAt) {
      skipped += 1
      results.push({ sku: row.sku, listingId: row.listingId, action: 'SKIP', status: 'ARCHIVED_SKIPPED' })
      continue
    }
    if (
      row.verifiedMissingAt !== null &&
      row.archivedAt === null
    ) {
      skipped += 1
      results.push({ sku: row.sku, listingId: row.listingId, action: 'SKIP', status: 'VERIFIED_MISSING_SKIPPED' })
      continue
    }
    if (row.autoStockSync === false) {
      skipped += 1
      results.push({ sku: row.sku, listingId: row.listingId, action: 'SKIP', status: 'AUTO_STOCK_SYNC_DISABLED' })
      continue
    }
    if (row.stockLocked) {
      skipped += 1

      results.push({
        sku: row.sku,
        listingId: row.listingId,
        action: 'SKIP',
        status: 'STOCK_LOCKED',
      })

      continue
    }

    if (row.duplicateOfferCount > 1) {
      skipped += 1

      results.push({
        sku: row.sku,
        listingId: row.listingId,
        action: 'SKIP',
        status: 'DUPLICATE_SKU',
      })

      continue
    }

    if (row.targetStock === null) {
      skipped += 1

      results.push({
        sku: row.sku,
        listingId: row.listingId,
        action: 'SKIP',
        status: 'TARGET_STOCK_UNKNOWN',
      })

      continue
    }

    /*
     * No new stock or publication mutation may be decided on a remote
     * state this request could not verify. The listing is reported, not
     * hidden as unchanged; an unresolved journal command stays in the
     * journal and is reconciled by a later, verified run.
     */
    const unverifiedReason = remoteUnverified?.get(row.listingId)

    /*
     * Zero target stock on an offer the cache still shows as selling would
     * normally END it. Without verified remote state nothing is sent, so
     * this is reported as a FAILED listing: the batch, the execution unit
     * and the run fail visibly. This improves visibility only; it does not
     * remove the overselling risk while the offer stays live.
     *
     * Only where a verified run would END: an explicit manual INACTIVE
     * intent is skipped there too, so it is not reported as a failure.
     */
    const ownership = classifyPublicationOwnership(row)
    // Manual and unresolved (legacy) INACTIVE decisions are never ended by
    // automation; a pending automatic END intent is not a manual decision.
    const manualInactiveIntent =
      ownership === 'MANUAL' || ownership === 'UNRESOLVED'

    if (
      unverifiedReason &&
      row.targetStock === 0 &&
      !manualInactiveIntent &&
      (row.publicationStatus === 'ACTIVE' || row.publicationStatus === 'ACTIVATING')
    ) {
      failed += 1

      results.push({
        sku: row.sku,
        listingId: row.listingId,
        offerId: row.offerId,
        action: 'END',
        status: 'FAILED',
        reason: 'REMOTE_UNVERIFIED_ZERO_STOCK',
        verificationReason: unverifiedReason,
        remoteStock: row.remoteStock,
        targetStock: row.targetStock,
        publicationStatus: row.publicationStatus,
        desiredPublicationStatus: row.desiredPublicationStatus,
        details: {
          message:
            `Nulla célkészlet, de az Allegro-állapot nem ellenőrizhető (${unverifiedReason}); ` +
            'az ajánlat nem lett leállítva, túleladás lehetséges (REMOTE_UNVERIFIED_ZERO_STOCK).',
        },
      })

      continue
    }

    if (unverifiedReason) {
      skipped += 1

      results.push({
        sku: row.sku,
        listingId: row.listingId,
        offerId: row.offerId,
        action: 'SKIP',
        status: 'REMOTE_UNVERIFIED',
        reason: unverifiedReason,
        remoteStock: row.remoteStock,
        targetStock: row.targetStock,
        publicationStatus: row.publicationStatus,
      })

      continue
    }

    const remoteEnded =
      row.publicationStatus === 'ENDED' ||
      row.publicationStatus === 'INACTIVE'

    const remoteActive =
      row.publicationStatus === 'ACTIVE' ||
      row.publicationStatus === 'ACTIVATING'

    /*
     * Pending automatic END intent: desired INACTIVE was recorded by
     * automation, but auto-pause ownership is not yet proven.
     *
     * - Verified ENDED/INACTIVE: let the publication operation read back the
     *   bound command (read-only verification, never a resend), then confirm
     *   ownership only from journal evidence of OUR END for THIS intent.
     *   An ENDED offer without that evidence is never claimed.
     * - Verified ACTIVE with a positive target: the END never took effect;
     *   revert the intent unless a publication command is still unresolved.
     * - Verified ACTIVE with zero target: continue to the END path below,
     *   which keeps the same intent id.
     */
    if (ownership === 'PENDING_AUTOMATIC') {
      if (remoteEnded) {
        if (!(await reserveMutation())) break rowLoop

        const readBack = await adapter.pushStatus(row.listingId)

        settleMutation(readBack)
        if (
          adapter.assertSourceSafe &&
          !readBack.ok &&
          readBack.status !== 202 &&
          typeof readBack.details?.reason === 'string' &&
          /^(INVENTORY_SOURCE_|INVENTORY_DISPATCH_)/.test(readBack.details.reason)
        ) {
          throw new Error(readBack.details.reason)
        }

        if (readBack.status === 429) break rowLoop

        const confirmed =
          ownershipScope && row.publicationIntentId
            ? await confirmAutomaticEndOwnership(database, row.listingId, row.publicationIntentId, ownershipScope)
            : false

        if (confirmed) {
          row.stockAutoPaused = true

          if (row.targetStock === 0) {
            autoPaused += 1
            results.push({
              sku: row.sku,
              listingId: row.listingId,
              action: 'END',
              status: 'SUCCESS',
              reason: 'AUTOMATIC_OWNERSHIP_CONFIRMED',
            })
            continue
          }
          // Positive target: continue with the regular reactivation below.
        } else if (readBack.status === 202) {
          pending += 1
          pendingListingIds.add(row.listingId)
          results.push({
            sku: row.sku,
            listingId: row.listingId,
            action: 'END',
            status: 'PENDING',
            details: readBack.details,
          })
          continue
        } else {
          skipped += 1
          results.push({
            sku: row.sku,
            listingId: row.listingId,
            action: 'SKIP',
            status: 'OWNERSHIP_UNRESOLVED',
            reason: 'NO_AUTOMATIC_END_EVIDENCE',
          })
          continue
        }
      } else if (remoteActive && row.targetStock !== null && row.targetStock > 0) {
        const reverted = row.publicationIntentId
          ? await revertAutomaticEndIntent(database, row.listingId, row.publicationIntentId)
          : false

        if (!reverted) {
          skipped += 1
          results.push({
            sku: row.sku,
            listingId: row.listingId,
            action: 'SKIP',
            status: 'PUBLICATION_COMMAND_UNRESOLVED',
          })
          continue
        }

        row.desiredPublicationStatus = 'ACTIVE'
        row.publicationIntentSource = 'AUTOMATIC'
        row.publicationIntentId = null
      }
    }

    /*
     * TARGET STOCK = 0
     *
     * Allegro quantity=0 nem használható,
     * ezért az ajánlatot END állapotba tesszük.
     */
    if (row.targetStock === 0) {
      // An explicit manual (or unresolved legacy) inactive intent must not
      // become automation-owned merely because its END has not yet appeared
      // in the observation. A pending automatic END continues below.
      if (!row.stockAutoPaused && row.desiredPublicationStatus === 'INACTIVE' && ownership !== 'PENDING_AUTOMATIC') {
        skipped += 1
        results.push({ sku: row.sku, listingId: row.listingId, action: 'SKIP', status: 'MANUAL_INACTIVE' })
        continue
      }
      if (
        row.stockAutoPaused &&
        remoteEnded
      ) {
        unchanged += 1

        results.push({
          sku: row.sku,
          listingId: row.listingId,
          action: 'NONE',
          status: 'ALREADY_AUTO_PAUSED',
        })

        continue
      }

      /*
       * Manuálisan vagy külsőleg leállított ajánlatot
       * nem veszünk át automatikusan.
       */
      if (
        !row.stockAutoPaused &&
        remoteEnded
      ) {
        /*
         * Explicit desired INACTIVE:
         * manuálisan leállított ajánlat.
         */
        if (
          row.desiredPublicationStatus ===
          'INACTIVE'
        ) {
          skipped += 1

          results.push({
            sku: row.sku,
            listingId: row.listingId,
            action: 'SKIP',
            status: 'MANUAL_INACTIVE',
          })

          continue
        }

        // Imported/externally ended is not proof of inventory ownership.
        skipped += 1
        results.push({ sku: row.sku, listingId: row.listingId, action: 'SKIP', status: 'OWNERSHIP_UNRESOLVED' })

        continue
      }

      if (!remoteActive) {
        skipped += 1

        results.push({
          sku: row.sku,
          listingId: row.listingId,
          action: 'SKIP',
          status:
            'UNSUPPORTED_PUBLICATION_STATE',
          publicationStatus:
            row.publicationStatus,
        })

        continue
      }

      /*
       * Stale zero-stock auto-pause: the flag is still set although the
       * target is 0 and the offer is still ACTIVE (beginAutomaticEndIntent
       * refuses it, so the row would otherwise be skipped forever while the
       * offer stays live). Only this exact CONFIRMED_AUTOMATIC state, a
       * session scope and an adapter that supports it take this path.
       */
      let staleEnd: { intentId: string; push: AllegroInventoryActionResult } | null = null

      if (
        adapter.recoverStaleZeroStock &&
        ownershipScope &&
        ownership === 'CONFIRMED_AUTOMATIC' &&
        row.stockAutoPaused &&
        row.desiredPublicationStatus === 'ACTIVE' &&
        row.publicationStatus === 'ACTIVE' &&
        row.publicationIntentSource === 'AUTOMATIC' &&
        row.publicationIntentId &&
        row.offerId
      ) {
        // One slot for the whole recovery + END; refunded only on proof that nothing was dispatched.
        if (!(await reserveMutation())) break rowLoop

        const refundUnused = () => settleMutation({ ok: false, status: 0, details: { mutationDispatched: false } })
        const skipStale = (status: string, reason: string, details?: Record<string, unknown>) => {
          refundUnused()
          skipped += 1
          results.push({
            sku: row.sku,
            listingId: row.listingId,
            offerId: row.offerId,
            action: 'SKIP',
            status,
            reason,
            ...(details ? { details } : {}),
          })
        }

        // Nothing before the adapter call can have mutated Allegro: a failure here is a plain skip.
        let snapshot: ZeroStockRecoverySnapshot | null
        try {
          snapshot = await readZeroStockRecoverySnapshot(database, row.listingId)
        } catch (error) {
          skipStale('STALE_AUTO_PAUSE_RECOVERY_FAILED', errorCode(error, 'STALE_AUTO_PAUSE_SNAPSHOT_READ_FAILED'), {
            recoveredIntentId: null,
            ownership: 'CONFIRMED_AUTOMATIC',
            mutationDispatched: false,
          })
          continue
        }

        let outcome: StaleZeroStockRecoveryOutcome
        try {
          outcome = snapshot && snapshot.offerId === row.offerId
            ? await adapter.recoverStaleZeroStock({
                listingId: row.listingId,
                offerId: row.offerId,
                sku: row.sku,
                snapshot,
                scope: ownershipScope,
              })
            : { kind: 'NOT_RECOVERED' }
        } catch (error) {
          // The adapter contract is "never throws"; if it does, an attempt may have happened.
          outcome = { kind: 'DISPATCH_UNKNOWN', code: errorCode(error, 'STALE_AUTO_PAUSE_ADAPTER_ERROR'), intentId: row.publicationIntentId }
          console.error('Allegro stale zero-stock recovery adapter failed', { listingId: row.listingId, code: (outcome as { code: string }).code })
        }

        if (outcome.kind === 'NOT_RECOVERED') {
          skipStale('STALE_AUTO_PAUSE_NOT_RECOVERABLE', 'RECOVERY_GUARDS_NOT_SATISFIED')
          continue
        }

        if (outcome.kind === 'BUSY') {
          skipStale('PUBLICATION_OPERATION_BUSY', 'PUBLICATION_OPERATION_BUSY')
          continue
        }

        if (outcome.kind === 'PRE_DISPATCH_FAILURE') {
          if (
            adapter.assertSourceSafe &&
            /^(INVENTORY_SOURCE_|INVENTORY_DISPATCH_)/.test(outcome.code)
          ) {
            settleMutation({
              ok: false,
              status: 0,
              details: { mutationDispatched: false },
            })
            throw new Error(outcome.code)
          }
          skipStale('STALE_AUTO_PAUSE_RECOVERY_FAILED', outcome.code, {
            recoveredIntentId: outcome.recoveredIntentId,
            // A committed recovery leaves a PENDING_AUTOMATIC END intent that the next run settles.
            ownership: outcome.recoveredIntentId ? 'PENDING_AUTOMATIC' : 'CONFIRMED_AUTOMATIC',
            mutationDispatched: false,
          })
          continue
        }

        // Recovery committed: the local row is now a pending AUTOMATIC END.
        row.stockAutoPaused = false
        row.desiredPublicationStatus = 'INACTIVE'
        row.publicationIntentSource = 'AUTOMATIC'

        if (outcome.kind === 'DISPATCH_UNKNOWN') {
          staleEnd = {
            intentId: outcome.intentId,
            push: {
              ok: false,
              status: 202,
              details: {
                status: 'pending',
                message: 'Stale auto-pause END result unknown; the stored command will be reconciled without resubmission',
                reason: outcome.code,
              },
            },
          }
        } else {
          const mapped = mapPublicationResultToPushStatus(outcome.result, {
            listingId: row.listingId,
            offerId: row.offerId,
            desiredPublication: 'INACTIVE',
          })
          staleEnd = {
            intentId: outcome.intentId,
            push: {
              ok: mapped.httpStatus >= 200 && mapped.httpStatus < 300,
              status: mapped.httpStatus,
              details: mapped.body,
            },
          }
        }
      }

      if (!staleEnd && !(await reserveMutation())) break rowLoop

      /*
       * Durable AUTOMATIC END intent before any command (CAS on the state
       * this decision was based on). A pending automatic END keeps its
       * intent id, so evidence of an earlier command stays bound to it.
       */
      if (!staleEnd) {
        try {
          await adapter.assertSourceSafe?.(row.listingId)
        } catch (error) {
          settleMutation({
            ok: false,
            status: 0,
            details: { mutationDispatched: false },
          })
          throw error
        }
      }

      const endIntentId = staleEnd
        ? staleEnd.intentId
        : await beginAutomaticEndIntent(database, row.listingId, {
            desiredPublicationStatus: row.desiredPublicationStatus,
            publicationIntentId: row.publicationIntentId ?? null,
          })

      if (!endIntentId) {
        skipped += 1
        results.push({
          sku: row.sku,
          listingId: row.listingId,
          action: 'SKIP',
          status: 'PUBLICATION_INTENT_CHANGED',
        })
        continue
      }

      row.desiredPublicationStatus = 'INACTIVE'
      row.publicationIntentSource = 'AUTOMATIC'
      row.publicationIntentId = endIntentId

      attempted += 1

      writtenListingIds.add(row.listingId)

      console.info('Allegro inventory row action starting', {
        batchIndex: options?.batchIndex,
        listingId: row.listingId,
        sku: row.sku,
        action: 'pushStatus',
      })
      const pushStatusStartedAt = Date.now()

      const push = staleEnd
        ? staleEnd.push
        : await adapter.pushStatus(
            row.listingId,
          )

      console.info('Allegro inventory row action completed', {
        batchIndex: options?.batchIndex,
        listingId: row.listingId,
        sku: row.sku,
        action: 'pushStatus',
        durationMs: Date.now() - pushStatusStartedAt,
      })

      settleMutation(push)
      if (
        adapter.assertSourceSafe &&
        !push.ok &&
        push.status !== 202 &&
        typeof push.details?.reason === 'string' &&
        /^(INVENTORY_SOURCE_|INVENTORY_DISPATCH_)/.test(push.details.reason)
      ) {
        throw new Error(push.details.reason)
      }

      /*
       * A 429 is a slice stop, not a listing failure: the attempt
       * consumed a write slot, the row stays unprocessed, and the
       * next slice retries it after the cooldown.
       */
      if (push.status === 429) {
        attempted -= 1
        writtenListingIds.delete(row.listingId)
        break rowLoop
      }

      if (push.status === 202) {
        /*
         * 202/PENDING is not proof that our END took effect: ownership stays
         * a pending AUTOMATIC intent (durable, never classified as manual)
         * and is confirmed later only from journal evidence for this intent.
         */
        pending += 1

        pendingListingIds.add(row.listingId)


        results.push({
          sku: row.sku,
          listingId: row.listingId,
          action: 'END',
          status: 'PENDING',
          details: push.details,
        })

        continue
      }

      if (
        !push.ok ||
        push.details?.status !== 'ok'
      ) {
        failed += 1

        results.push({
          sku: row.sku,
          listingId: row.listingId,
          offerId: row.offerId,
          action: 'END',
          status: 'FAILED',
          remoteStock: row.remoteStock,
          targetStock: row.targetStock,
          publicationStatus: row.publicationStatus,
          desiredPublicationStatus:
            'INACTIVE',
          httpStatus: push.status,
          details: push.details,
        })

        continue
      }

      /*
       * A success response alone (e.g. ALREADY_FIXED on an offer that was
       * already ended) does not prove that our command paused it. Ownership
       * is confirmed only from journal evidence of our END for this intent.
       */
      const confirmed = ownershipScope
        ? await confirmAutomaticEndOwnership(database, row.listingId, endIntentId, ownershipScope)
        : false

      if (!confirmed) {
        skipped += 1
        results.push({
          sku: row.sku,
          listingId: row.listingId,
          action: 'END',
          status: 'OWNERSHIP_UNRESOLVED',
          reason: 'NO_AUTOMATIC_END_EVIDENCE',
          details: push.details,
        })
        continue
      }

      row.stockAutoPaused = true
      autoPaused += 1

      results.push({
        sku: row.sku,
        listingId: row.listingId,
        action: 'END',
        status: 'SUCCESS',
      })

      continue
    }

    /*
     * TARGET STOCK > 0
     */

    if (
      !row.stockAutoPaused &&
      remoteEnded
    ) {
      /*
       * Explicit desired INACTIVE:
       * manuálisan leállított ajánlat.
       */
      if (
        row.desiredPublicationStatus ===
        'INACTIVE'
      ) {
        skipped += 1

        results.push({
          sku: row.sku,
          listingId: row.listingId,
          action: 'SKIP',
          status: 'MANUAL_INACTIVE',
        })

        continue
      }

      skipped += 1
      results.push({ sku: row.sku, listingId: row.listingId, action: 'SKIP', status: 'OWNERSHIP_UNRESOLVED' })
      continue
    }

    if (row.remoteStock === null) {
      skipped += 1

      results.push({
        sku: row.sku,
        listingId: row.listingId,
        action: 'SKIP',
        status: 'REMOTE_STOCK_UNKNOWN',
      })

      continue
    }

    let stockChanged = false

    if (!observedStockMatches(row.targetStock, row.remoteStock)) {
      if (!(await reserveMutation())) break rowLoop

      attempted += 1

      writtenListingIds.add(row.listingId)

      console.info('Allegro inventory row action starting', {
        batchIndex: options?.batchIndex,
        listingId: row.listingId,
        sku: row.sku,
        action: 'pushStock',
      })
      const pushStockStartedAt = Date.now()

      const push =
        await adapter.pushStock(
          row.listingId,
        )

      console.info('Allegro inventory row action completed', {
        batchIndex: options?.batchIndex,
        listingId: row.listingId,
        sku: row.sku,
        action: 'pushStock',
        durationMs: Date.now() - pushStockStartedAt,
      })

      settleMutation(push)
      if (
        adapter.assertSourceSafe &&
        !push.ok &&
        push.status !== 202 &&
        typeof push.details?.reason === 'string' &&
        /^(INVENTORY_SOURCE_|INVENTORY_DISPATCH_)/.test(push.details.reason)
      ) {
        throw new Error(push.details.reason)
      }

      if (push.status === 429) {
        attempted -= 1
        writtenListingIds.delete(row.listingId)
        break rowLoop
      }

      if (push.status === 202) {
        pending += 1

        pendingListingIds.add(row.listingId)


        results.push({
          sku: row.sku,
          listingId: row.listingId,
          action: 'STOCK_UPDATE',
          status: 'PENDING',
          fromStock:
            row.remoteStock,
          toStock:
            row.targetStock,
          details:
            push.details,
        })

        continue
      }

      if (
        !push.ok ||
        push.details?.status !== 'ok'
      ) {
        failed += 1

        results.push({
          sku: row.sku,
          listingId: row.listingId,
          offerId: row.offerId,
          action: 'STOCK_UPDATE',
          status: 'FAILED',
          fromStock:
            row.remoteStock,
          toStock:
            row.targetStock,
          remoteStock: row.remoteStock,
          targetStock: row.targetStock,
          publicationStatus: row.publicationStatus,
          desiredPublicationStatus:
            row.desiredPublicationStatus,
          httpStatus: push.status,
          details:
            push.details,
        })

        continue
      }

      stockChanged = true
      stockUpdated += 1
    }

    /*
     * Csak a Commerce Hub által korábban
     * automatikusan leállított ajánlatot
     * aktiváljuk újra.
     */
    /*
     * Az Allegro publikációs parancsa aszinkron lehet.
     * Ha egy korábbi ACTIVATE időközben már befejeződött,
     * csak a Commerce Hub belső auto-pause állapotát
     * kell lezárnunk. Új ACTIVATE parancsot nem küldünk.
     */
    if (
      row.stockAutoPaused &&
      row.publicationStatus === 'ACTIVE'
    ) {
      console.info('Allegro inventory row action starting', {
        batchIndex: options?.batchIndex,
        listingId: row.listingId,
        sku: row.sku,
        action: 'reconcileOwnership',
      })
      const reconcileOwnershipStartedAt = Date.now()

      const ownership = await adapter.reconcileOwnership?.(row.listingId)

      console.info('Allegro inventory row action completed', {
        batchIndex: options?.batchIndex,
        listingId: row.listingId,
        sku: row.sku,
        action: 'reconcileOwnership',
        durationMs: Date.now() - reconcileOwnershipStartedAt,
      })
      if (ownership?.cleared) reactivated += 1
      else skipped += 1

      results.push({
        sku: row.sku,
        listingId: row.listingId,

        action:
          stockChanged
            ? 'STOCK_UPDATE_AND_REACTIVATION_CONFIRMED'
            : 'REACTIVATION_CONFIRMED',

        status: ownership?.cleared ? 'SUCCESS' : 'OWNERSHIP_RECONCILIATION_REQUIRED',
        ...(stockChanged
          ? {
              fromStock: row.remoteStock,
              toStock: row.targetStock,
            }
          : {}),
      })

      continue
    }

    /*
     * Az Allegro még dolgozik a korábban elküldött
     * ACTIVATE parancson. Nem küldünk rá még egyet.
     */
    if (
      row.stockAutoPaused &&
      row.publicationStatus === 'ACTIVATING'
    ) {
      pending += 1

        pendingListingIds.add(row.listingId)


      results.push({
        sku: row.sku,
        listingId: row.listingId,
        action: 'NONE',
        status: 'REACTIVATION_IN_PROGRESS',
      })

      continue
    }

    if (row.stockAutoPaused) {
      if (!(await reserveMutation())) break rowLoop

      // Durable AUTOMATIC ACTIVATE intent (CAS); auto-pause stays until the
      // existing ownership reconciliation releases it.
      try {
        await adapter.assertSourceSafe?.(row.listingId)
      } catch (error) {
        settleMutation({
          ok: false,
          status: 0,
          details: { mutationDispatched: false },
        })
        throw error
      }

      const activateIntentId = await beginAutomaticActivateIntent(database, row.listingId, {
        desiredPublicationStatus: row.desiredPublicationStatus,
        publicationIntentId: row.publicationIntentId ?? null,
      })

      if (!activateIntentId) {
        skipped += 1
        results.push({
          sku: row.sku,
          listingId: row.listingId,
          action: 'SKIP',
          status: 'PUBLICATION_INTENT_CHANGED',
        })
        continue
      }

      row.desiredPublicationStatus = 'ACTIVE'
      row.publicationIntentSource = 'AUTOMATIC'
      row.publicationIntentId = activateIntentId

      attempted += 1

      writtenListingIds.add(row.listingId)

      console.info('Allegro inventory row action starting', {
        batchIndex: options?.batchIndex,
        listingId: row.listingId,
        sku: row.sku,
        action: 'pushStatus',
      })
      const pushStatusStartedAt = Date.now()

      const push =
        await adapter.pushStatus(
          row.listingId,
        )

      console.info('Allegro inventory row action completed', {
        batchIndex: options?.batchIndex,
        listingId: row.listingId,
        sku: row.sku,
        action: 'pushStatus',
        durationMs: Date.now() - pushStatusStartedAt,
      })

      settleMutation(push)
      if (
        adapter.assertSourceSafe &&
        !push.ok &&
        push.status !== 202 &&
        typeof push.details?.reason === 'string' &&
        /^(INVENTORY_SOURCE_|INVENTORY_DISPATCH_)/.test(push.details.reason)
      ) {
        throw new Error(push.details.reason)
      }

      if (push.status === 429) {
        attempted -= 1
        writtenListingIds.delete(row.listingId)
        break rowLoop
      }

      if (push.status === 202) {
        pending += 1

        pendingListingIds.add(row.listingId)


        results.push({
          sku: row.sku,
          listingId: row.listingId,
          action: 'ACTIVATE',
          status: 'PENDING',
          stockUpdated:
            stockChanged,
          details:
            push.details,
        })

        continue
      }

      if (
        !push.ok ||
        push.details?.status !== 'ok'
      ) {
        failed += 1

        results.push({
          sku: row.sku,
          listingId: row.listingId,
          offerId: row.offerId,
          action: 'ACTIVATE',
          status: 'FAILED',
          stockUpdated:
            stockChanged,
          remoteStock: row.remoteStock,
          targetStock: row.targetStock,
          publicationStatus: row.publicationStatus,
          desiredPublicationStatus:
            'ACTIVE',
          httpStatus: push.status,
          details:
            push.details,
        })

        continue
      }

      // Keep ownership until a fresh observation + terminal evidence proves
      // completion. The guarded reconciliation path clears only the flag.

      reactivated += 1

      results.push({
        sku: row.sku,
        listingId: row.listingId,

        action:
          stockChanged
            ? 'STOCK_UPDATE_AND_ACTIVATE'
            : 'ACTIVATE',

        status: 'SUCCESS',
        ...(stockChanged
          ? {
              fromStock: row.remoteStock,
              toStock: row.targetStock,
            }
          : {}),
      })

      continue
    }

    if (stockChanged) {
      results.push({
        sku: row.sku,
        listingId: row.listingId,
        action: 'STOCK_UPDATE',
        status: 'SUCCESS',
        fromStock:
          row.remoteStock,
        toStock:
          row.targetStock,
      })
    } else {
      unchanged += 1

      results.push({
        sku: row.sku,
        listingId: row.listingId,
        action: 'NONE',
        status: 'NO_CHANGE',
      })
    }
  }

  const rowByListingId = new Map(
    rows.map((row) => [row.listingId, row]),
  )
  /*
   * Do not pile identical still-open pending rows onto a
   * listing: when the latest stored event is already this
   * exact open pair, another row adds no information and
   * only extends the "Feldolgozás alatt" tail. Any
   * terminal or different event re-enables emission.
   * Lookup failure falls through to the legacy behavior
   * (insert) so the guard can never break a sync.
   */
  const openGuardCandidates = new Map<
    string,
    { action: string; status: string }
  >()

  for (const result of results) {
    const listingId =
      typeof result.listingId === 'string'
        ? result.listingId
        : null
    const action =
      typeof result.action === 'string'
        ? result.action
        : null
    const status =
      typeof result.status === 'string'
        ? result.status
        : null

    if (
      listingId &&
      action &&
      status &&
      OPEN_INVENTORY_SYNC_STATUSES.has(status) &&
      !openGuardCandidates.has(listingId)
    ) {
      openGuardCandidates.set(listingId, {
        action,
        status,
      })
    }
  }

  const suppressedHistoryKeys = new Set<string>()

  if (openGuardCandidates.size > 0) {
    try {
      const latestStoredEvents = await database
        .select({
          listingId:
            allegroChangeEvents.listingId,
          oldValue:
            allegroChangeEvents.oldValue,
          newValue:
            allegroChangeEvents.newValue,
        })
        .from(allegroChangeEvents)
        .where(
          and(
            eq(
              allegroChangeEvents.eventType,
              'SYNC',
            ),
            inArray(
              allegroChangeEvents.listingId,
              [...openGuardCandidates.keys()],
            ),
          ),
        )
        .orderBy(
          desc(allegroChangeEvents.occurredAt),
        )
      const latestByListingId = new Map<
        string,
        {
          oldValue: string | null
          newValue: string | null
        }
      >()

      for (const stored of latestStoredEvents) {
        if (
          !latestByListingId.has(stored.listingId)
        ) {
          latestByListingId.set(stored.listingId, {
            oldValue: stored.oldValue,
            newValue: stored.newValue,
          })
        }
      }

      for (const [
        listingId,
        candidate,
      ] of openGuardCandidates) {
        if (
          isDuplicateOpenPendingSyncEvent(
            latestByListingId.get(listingId) ??
              null,
            candidate.action,
            candidate.status,
          )
        ) {
          suppressedHistoryKeys.add(
            `${listingId}|${candidate.action}|${candidate.status}`,
          )
        }
      }
    } catch (error) {
      console.error(
        'Allegro pending history guard lookup failed:',
        error,
      )
    }
  }

  const syncOccurredAt = new Date()
  const syncEvents = results.flatMap((result) => {
    const listingId =
      typeof result.listingId === 'string'
        ? result.listingId
        : null
    const action =
      typeof result.action === 'string'
        ? result.action
        : 'UNKNOWN'
    const status =
      typeof result.status === 'string'
        ? result.status
        : 'UNKNOWN'

    if (
      listingId &&
      suppressedHistoryKeys.has(
        `${listingId}|${action}|${status}`,
      )
    ) {
      return []
    }
    const failedDiagnostic =
      extractFailedInventoryListingDiagnostic(
        result,
        {
          historyGroupId:
            options?.historyGroupId,
          batchIndex:
            options?.batchIndex,
        },
      )

    if (!listingId) return []

    const row = rowByListingId.get(listingId)

    return [
      {
        listingId,
        eventType: 'SYNC',
        source: 'INVENTORY_AUTOMATION',
        oldValue: action,
        newValue: status,
        metadataJson: JSON.stringify({
          historyGroupId:
            options?.historyGroupId ?? null,
          publicationStatus:
            row?.publicationStatus ?? null,
          targetStock: row?.targetStock ?? null,
          remoteStock: row?.remoteStock ?? null,
          fromStock:
            typeof result.fromStock === 'number'
              ? result.fromStock
              : null,
          toStock:
            typeof result.toStock === 'number'
              ? result.toStock
              : null,
          ...(failedDiagnostic ?? {}),
        }),
        occurredAt: syncOccurredAt,
      },
    ]
  })

  if (syncEvents.length > 0) {
    await database
      .insert(allegroChangeEvents)
      .values(syncEvents)
      .catch((error) => {
        console.error(
          'Allegro inventory history logging failed:',
          error,
        )
      })
  }

  let refreshStatus =
    'not-needed'

  let refreshDetails:
    unknown = null

  if (attempted > 0 && slice?.stopReason !== 'RATE_LIMIT') {
    const initialRefresh =
      await adapter.refresh(
        [...writtenListingIds],
      )

    refreshStatus =
      initialRefresh.ok
        ? 'success'
        : 'failed'

    refreshDetails =
      initialRefresh.details

    const delayedRefreshListingIds =
      new Set([
        ...pendingListingIds,
        ...writtenListingIds,
      ])

    /*
     * Sliced runs skip the blocking 4 s delayed refresh: the next
     * `/advance` refreshes this batch unconditionally before any
     * mutation decision, so waiting here would only burn budget.
     */
    if (
      slice === null &&
      initialRefresh.ok &&
      delayedRefreshListingIds.size > 0
    ) {
      await new Promise<void>(
        (resolve) => {
          setTimeout(resolve, 4000)
        },
      )

      const delayedRefresh =
        await adapter.refresh(
          [...delayedRefreshListingIds],
        )

      refreshStatus =
        delayedRefresh.ok
          ? 'success'
          : 'failed'

      refreshDetails = {
        initial:
          initialRefresh.details,
        delayedWriteRefresh: {
          listingCount:
            delayedRefreshListingIds.size,
          pendingListingCount:
            pendingListingIds.size,
          writtenListingCount:
            writtenListingIds.size,
          ok:
            delayedRefresh.ok,
          details:
            delayedRefresh.details,
        },
      }
    }
  }

  const summary = {
    attempted,
    stockUpdated,
    autoPaused,
    reactivated,
    unchanged,
    skipped,
    pending,
    failed,
  }

  return {
    summary: {
      selected:
        rows.length,

      ...summary,
    },

    refresh: {
      status:
        refreshStatus,

      details:
        refreshDetails,
    },

    results,

    /*
     * Present only for sliced runs. The driver persists this so the
     * next `/advance` resumes at exactly the right listing.
     */
    slice: slice
      ? (() => {
          const stopReason =
            slice.stopReason ??
            (pendingListingIds.size > 0 ? 'PENDING_RECONCILIATION' : null)

          return {
            mutationAttempts: slice.mutationAttempts,
            /*
             * A listing whose command is still unresolved is NOT done:
             * it stays in the batch's remaining set so the next slice
             * re-inspects the same command id instead of forgetting it.
             */
            stopReason,
            rateLimitedUntil: slice.rateLimitedUntil,
            /*
             * Allegro async tasks need time. Without this the pending-only
             * slice would report `nextAdvanceAt = now()` and the browser
             * loop would immediately re-read the same unresolved commands.
             */
            nextAdvanceAt:
              stopReason === 'PENDING_RECONCILIATION'
                ? now() + PENDING_RECONCILIATION_COOLDOWN_MS
                : sliceNextAdvanceAt(slice, now()),
            processedListingIds: results
              .map((result) => result.listingId)
              .filter(
                (listingId): listingId is string =>
                  typeof listingId === 'string' &&
                  !pendingListingIds.has(listingId),
              ),
            pendingListingIds: [...pendingListingIds],
            summary,
            refresh: {
              status: refreshStatus,
              details: refreshDetails,
            },
            results: compactBatchResults(results),
            ok: true,
            status: 200,
          } satisfies InventorySliceReport
        })()
      : null,
  }
}
