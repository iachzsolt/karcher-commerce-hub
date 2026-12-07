import {
  and,
  desc,
  eq,
  inArray,
  isNull,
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
import { reconcileStaleAutoPauseForZeroStock } from './allegro-stock-ownership.js'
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
  revertAutomaticEndIntent,
  type OwnershipScope,
} from './allegro-publication-intent.js'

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
    retryAfterMs?: number
    commandId?: string
    /** Present on `/push-stock`: false means no remote PUT left the process. */
    mutationDispatched?: boolean
  } | null
}

export type AllegroInventoryAdapter = {
  reconcileOwnership?: (listingId: string) => Promise<{ cleared: boolean }>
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

      if (!(await reserveMutation())) break rowLoop

      // Stale auto-pause recovery: listing is auto-paused but remotely ACTIVE
      // with zero target stock. Atomically clears the stale flag AND creates the
      // automatic END intent in one SQL. Preserves manual intent, stock lock,
      // disabled automation, duplicate SKU, lifecycle and unresolved-command guards.
      let recoveryIntentId: string | null = null
      if (
        row.stockAutoPaused &&
        remoteActive &&
        row.targetStock === 0 &&
        ownershipScope
      ) {
        recoveryIntentId = await reconcileStaleAutoPauseForZeroStock(database, row.listingId, {
          desiredPublicationStatus: row.desiredPublicationStatus,
          publicationIntentId: row.publicationIntentId ?? null,
        }, ownershipScope)
        if (recoveryIntentId) {
          row.stockAutoPaused = false
          row.desiredPublicationStatus = 'INACTIVE'
          row.publicationIntentSource = 'AUTOMATIC'
          row.publicationIntentId = recoveryIntentId
        } else {
          skipped += 1
          results.push({
            sku: row.sku,
            listingId: row.listingId,
            action: 'SKIP',
            status: 'PUBLICATION_INTENT_CHANGED',
          })
          continue
        }
      }

      /*
       * Durable AUTOMATIC END intent before any command (CAS on the state
       * this decision was based on). A pending automatic END keeps its
       * intent id, so evidence of an earlier command stays bound to it.
       */
      const endIntentId = recoveryIntentId ?? await beginAutomaticEndIntent(database, row.listingId, {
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
