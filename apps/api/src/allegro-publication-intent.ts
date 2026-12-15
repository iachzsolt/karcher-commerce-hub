/**
 * Durable publication intent and evidence-based auto-pause ownership.
 *
 * Every state change is one atomic SQL statement (compare-and-set). The
 * database (migration 0029) enforces valid intent values and clears the
 * intent when an unaware writer changes the publication status or the
 * auto-pause flag, so unknown writers fail closed.
 *
 * Ownership classes:
 * - CONFIRMED_AUTOMATIC: stock_auto_paused, AUTOMATIC intent.
 * - LEGACY_AUTO_PAUSED: stock_auto_paused without intent (pre-0029 rows);
 *   keeps existing behavior, gains no new privileges.
 * - PENDING_AUTOMATIC: desired INACTIVE by an AUTOMATIC intent, not yet
 *   confirmed by command evidence.
 * - MANUAL: desired INACTIVE by a MANUAL intent.
 * - UNRESOLVED: desired INACTIVE without intent (legacy or cleared by an
 *   unaware writer); treated like manual, never claimed automatically.
 * - NONE: no inactive publication decision to own.
 */
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { createDatabase } from '@karcher-commerce-hub/database'
import { PUBLICATION_TERMINAL_STATUSES_SQL, publicationLeaseName, resolvePublicationLease, type PublicationLease } from './allegro-publication-operation.js'
import { listingHasProtectingCampaignSql } from './campaign-protection.js'
import { adoptionProtectedSql } from './legacy-adoption-protection.js'

type Database = ReturnType<typeof createDatabase>

export type PublicationIntentSource = 'AUTOMATIC' | 'MANUAL'

export type PublicationOwnership =
  | 'CONFIRMED_AUTOMATIC'
  | 'LEGACY_AUTO_PAUSED'
  | 'PENDING_AUTOMATIC'
  | 'MANUAL'
  | 'UNRESOLVED'
  | 'NONE'

export type PublicationOwnershipInput = {
  stockAutoPaused: boolean
  desiredPublicationStatus: string | null
  publicationIntentSource?: string | null
  publicationIntentId?: string | null
}

export function classifyPublicationOwnership(row: PublicationOwnershipInput): PublicationOwnership {
  const source = row.publicationIntentId ? row.publicationIntentSource ?? null : null

  if (row.stockAutoPaused) {
    if (source === 'AUTOMATIC') return 'CONFIRMED_AUTOMATIC'
    if (source === null) return 'LEGACY_AUTO_PAUSED'
    // A manual intent always clears the flag; anything else is inconsistent.
    return 'UNRESOLVED'
  }

  if (row.desiredPublicationStatus !== 'INACTIVE') return 'NONE'
  if (source === 'AUTOMATIC') return 'PENDING_AUTOMATIC'
  if (source === 'MANUAL') return 'MANUAL'
  return 'UNRESOLVED'
}

/**
 * Column values for a manual publication decision. Every manual writer
 * spreads these into its update, so a new MANUAL intent is recorded even
 * when the desired publication status does not change.
 */
export function manualPublicationIntent(now = new Date()) {
  return {
    publicationIntentSource: 'MANUAL' as const,
    publicationIntentId: randomUUID(),
    publicationIntentAt: now,
  }
}

/**
 * Intent-preserving transitions advance publication_intent_at strictly, so
 * the 0029 guard trigger recognizes them as intent-aware even when two
 * statements share a transaction timestamp.
 */
export const PRESERVE_INTENT_AT = sql.raw(
  `greatest(clock_timestamp(), d.publication_intent_at + interval '1 microsecond')`,
)

type Expected = {
  desiredPublicationStatus: string | null
  publicationIntentId: string | null
}

const firstValue = (result: { rows: unknown[] }) => {
  const row = result.rows[0] as Record<string, unknown> | undefined
  const value = row ? Object.values(row)[0] : undefined
  return typeof value === 'string' ? value : null
}

/**
 * Record an AUTOMATIC END intent (desired INACTIVE) before any END command.
 *
 * CAS on the observed desired status and intent id. A still-pending
 * automatic END keeps its intent id (and intent time) so command evidence
 * stays bound to it; that case is a read, not a write, because any write of
 * desired_publication_status without a new intent is cleared by the 0029
 * guard. Refused for stock locks, disabled automation, an existing
 * auto-pause and any INACTIVE decision that is not a pending automatic one
 * (manual, unresolved or legacy). Returns the intent id or null.
 */
export async function beginAutomaticEndIntent(
  database: Database,
  listingId: string,
  expected: Expected,
): Promise<string | null> {
  const result = await database.execute(sql`
    with created as (
      update listing_desired_states d set
        desired_publication_status = 'INACTIVE',
        publication_intent_source = 'AUTOMATIC',
        publication_intent_id = gen_random_uuid(),
        publication_intent_at = clock_timestamp(),
        updated_by = 'COMMERCE_HUB_INVENTORY',
        updated_at = now()
      where d.listing_id = ${listingId}::uuid
        and d.stock_auto_paused = false
        and d.stock_locked = false
        and d.auto_stock_sync = true
        and d.desired_publication_status::text is not distinct from ${expected.desiredPublicationStatus}
        and d.publication_intent_id is not distinct from ${expected.publicationIntentId}::uuid
        and d.desired_publication_status <> 'INACTIVE'
        -- E2.5: a listing in the legacy-adoption phase is not ENDed while a protecting campaign or an unended price
        -- schedule exists (no other listing is affected; see legacy-adoption-protection.ts).
        and not ${sql.raw(adoptionProtectedSql('d', 'd.listing_id', 'clock_timestamp()'))}
      returning d.publication_intent_id::text as intent_id
    ),
    kept as (
      select d.publication_intent_id::text as intent_id
      from listing_desired_states d
      where d.listing_id = ${listingId}::uuid
        and d.stock_auto_paused = false
        and d.stock_locked = false
        and d.auto_stock_sync = true
        and d.desired_publication_status::text is not distinct from ${expected.desiredPublicationStatus}
        and d.publication_intent_id is not distinct from ${expected.publicationIntentId}::uuid
        and d.desired_publication_status = 'INACTIVE'
        and d.publication_intent_source = 'AUTOMATIC'
        and d.publication_intent_id is not null
    )
    select intent_id from created
    union all
    select intent_id from kept`)
  return firstValue(result)
}

/**
 * Record an AUTOMATIC ACTIVATE intent for an auto-paused listing (legacy
 * auto-pause included, as before). Keeps stock_auto_paused until the
 * existing ownership reconciliation releases it. A pending automatic
 * activation keeps its intent (read, not write). Returns the intent id.
 */
export async function beginAutomaticActivateIntent(
  database: Database,
  listingId: string,
  expected: Expected,
): Promise<string | null> {
  const result = await database.execute(sql`
    with created as (
      update listing_desired_states d set
        desired_publication_status = 'ACTIVE',
        publication_intent_source = 'AUTOMATIC',
        publication_intent_id = gen_random_uuid(),
        publication_intent_at = clock_timestamp(),
        updated_by = 'COMMERCE_HUB_INVENTORY',
        updated_at = now()
      where d.listing_id = ${listingId}::uuid
        and d.stock_auto_paused = true
        and d.stock_locked = false
        and d.auto_stock_sync = true
        and d.desired_publication_status::text is not distinct from ${expected.desiredPublicationStatus}
        and d.publication_intent_id is not distinct from ${expected.publicationIntentId}::uuid
        and d.publication_intent_source is distinct from 'MANUAL'
        and not (d.publication_intent_source is not distinct from 'AUTOMATIC' and d.desired_publication_status is not distinct from 'ACTIVE')
      returning d.publication_intent_id::text as intent_id
    ),
    kept as (
      select d.publication_intent_id::text as intent_id
      from listing_desired_states d
      where d.listing_id = ${listingId}::uuid
        and d.stock_auto_paused = true
        and d.stock_locked = false
        and d.auto_stock_sync = true
        and d.desired_publication_status::text is not distinct from ${expected.desiredPublicationStatus}
        and d.publication_intent_id is not distinct from ${expected.publicationIntentId}::uuid
        and d.publication_intent_source = 'AUTOMATIC'
        and d.desired_publication_status = 'ACTIVE'
        and d.publication_intent_id is not null
    )
    select intent_id from created
    union all
    select intent_id from kept`)
  return firstValue(result)
}

export type OwnershipScope = {
  accountId: string
  environment: string
}

/**
 * Confirm automatic ownership of a pending END intent.
 *
 * Requires, in one statement: the same AUTOMATIC intent still current;
 * the listing in the given account, environment and marketplace; a FRESH
 * persisted remote observation of ENDED/INACTIVE (same window as the
 * publication operation's cached match); and journal evidence that an END
 * command created for exactly this intent (ATTEMPTED with this intentId)
 * was reported SUCCESS by Allegro's own task report for this offer
 * (commandEvidence = ALLEGRO_TASK_SUCCESS), for this listing, offer and
 * account, after the intent was recorded. An ENDED observation alone - even
 * one journaled as SUCCESS of our command (REMOTE_STATE_ONLY) - a stale
 * observation, or a command of another intent never confirms ownership.
 */
export async function confirmAutomaticEndOwnership(
  database: Database,
  listingId: string,
  intentId: string,
  scope: OwnershipScope,
): Promise<boolean> {
  const result = await database.execute(sql`
    with confirmed as (
      update listing_desired_states d set
        stock_auto_paused = true,
        publication_intent_at = ${PRESERVE_INTENT_AT},
        updated_by = 'COMMERCE_HUB_INVENTORY',
        updated_at = now()
      from platform_listings pl
      join platform_accounts pa on pa.id = pl.account_id
      where d.listing_id = ${listingId}::uuid
        and pl.id = d.listing_id
        and pl.account_id = ${scope.accountId}::uuid
        and pl.marketplace = 'allegro-hu'
        and pa.environment = ${scope.environment}
        and d.publication_intent_source = 'AUTOMATIC'
        and d.publication_intent_id = ${intentId}::uuid
        and d.desired_publication_status = 'INACTIVE'
        and d.stock_auto_paused = false
        and exists (
          select 1 from listing_remote_states r
          where r.listing_id = d.listing_id and r.publication_status in ('ENDED', 'INACTIVE')
            and r.updated_at > now() - interval '15 minutes'
        )
        and exists (
          select 1
          from allegro_change_events ok
          join allegro_change_events att
            on att.listing_id = ok.listing_id
            and att.event_type = 'PUBLICATION_OPERATION'
            and att.old_value = 'END'
            and att.new_value = 'ATTEMPTED'
            and att.metadata_json::jsonb ->> 'commandId' = ok.metadata_json::jsonb ->> 'commandId'
            and att.metadata_json::jsonb ->> 'intentId' = ${intentId}
            and att.occurred_at >= d.publication_intent_at
          where ok.listing_id = d.listing_id
            and ok.event_type = 'PUBLICATION_OPERATION'
            and ok.old_value = 'END'
            and ok.new_value = 'SUCCESS'
            and ok.metadata_json::jsonb ->> 'commandId' is not null
            and ok.metadata_json::jsonb ->> 'commandEvidence' = 'ALLEGRO_TASK_SUCCESS'
            and ok.metadata_json::jsonb ->> 'intentId' = ${intentId}
            and ok.metadata_json::jsonb ->> 'offerId' = pl.external_listing_id
            and ok.metadata_json::jsonb ->> 'accountId' = ${scope.accountId}
            and ok.occurred_at >= att.occurred_at
        )
      returning d.listing_id
    ),
    audit as (
      insert into allegro_change_events (listing_id, event_type, source, old_value, new_value, metadata_json, occurred_at)
      select listing_id, 'OWNERSHIP', 'INVENTORY_AUTOMATION', 'false', 'true',
        json_build_object('reason', 'AUTOMATIC_END_CONFIRMED', 'intentId', ${intentId}::text)::text, now()
      from confirmed
      returning id
    )
    select listing_id::text as listing_id from confirmed`)
  return result.rows.length === 1
}

/**
 * Abandon a pending automatic END intent whose END never took effect
 * (remote still ACTIVE, positive target): desired goes back to ACTIVE under
 * a new AUTOMATIC intent. Refused while the listing's latest publication
 * command is unresolved, and for any intent other than the given one.
 */
export async function revertAutomaticEndIntent(
  database: Database,
  listingId: string,
  intentId: string,
): Promise<boolean> {
  const result = await database.execute(sql`
    update listing_desired_states d set
      desired_publication_status = 'ACTIVE',
      publication_intent_source = 'AUTOMATIC',
      publication_intent_id = gen_random_uuid(),
      publication_intent_at = now(),
      updated_by = 'COMMERCE_HUB_INVENTORY',
      updated_at = now()
    where d.listing_id = ${listingId}::uuid
      and d.publication_intent_source = 'AUTOMATIC'
      and d.publication_intent_id = ${intentId}::uuid
      and d.desired_publication_status = 'INACTIVE'
      and d.stock_auto_paused = false
      and coalesce((
        select e.new_value from allegro_change_events e
        where e.listing_id = d.listing_id and e.event_type = 'PUBLICATION_OPERATION'
        order by e.occurred_at desc, e.id desc
        limit 1
      ), 'SUCCESS') in (${sql.raw(PUBLICATION_TERMINAL_STATUSES_SQL)})
    returning d.listing_id::text as listing_id`)
  return result.rows.length === 1
}

/**
 * Snapshot of desired and remote state for zero-stock recovery CAS.
 * Provided by the caller (inventory sync) to ensure the CAS fails if
 * state has changed since the caller's read.
 */
export type ZeroStockRecoverySnapshot = {
  desiredStock: number
  desiredPublicationStatus: string
  stockAutoPaused: boolean
  stockLocked: boolean
  autoStockSync: boolean
  publicationIntentSource: string | null
  publicationIntentId: string | null
  version: string
  offerId: string
  /** Exact `last_synced_at::text` as read from the database (keeps microseconds). */
  lastSyncedAt: string
  remotePublicationStatus: string
  remoteStockAvailable: number | null
}

/**
 * Authoritative inventory-source binding for zero-stock recovery.
 *
 * Contract relied on (apps/api/src/data-connections.ts, migration 0027):
 * apply_inventory_snapshot replaces inventory_source_items and marks the
 * import run SUCCESS in ONE transaction and deletes SKUs absent from the
 * snapshot; an unchanged source is finalized as NO_CHANGE. So the LATEST
 * inventory_import_runs row of a connection (by started_at, created_at, id)
 * being SUCCESS/NO_CHANGE proves the stored source items are a complete,
 * committed snapshot, and a SKU without an item is absent from that snapshot
 * (the intentional missing-SKU-means-zero contract). A newer RUNNING or
 * FAILED import makes the binding fail closed.
 */
export type ZeroStockInventoryBinding = {
  /** The exact INVENTORY data connection of this inventory run. */
  connectionId: string
  /** The listing's product SKU, matched exactly like resolveAllegroInventoryRows. */
  sku: string
  /** When known: the import run of this run; it must then also be the latest one. */
  importRunId?: string | null
}

/** Maximum age of the completed import that may authorize a zero-stock recovery. */
export const ZERO_STOCK_IMPORT_MAX_AGE_MS = 60 * 60 * 1000

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Result of a successful zero-stock recovery including pinned evidence IDs.
 */
export type ZeroStockRecoveryResult = {
  newIntentId: string
  evidenceEventId: string
  attemptedEventId: string
  commandId: string
}

/**
 * Recover a stale zero-stock auto-pause by transitioning to a new END intent.
 *
 * This handles the case where target stock reached 0 but the listing remained
 * ACTIVE with stock_auto_paused=true because beginAutomaticEndIntent requires
 * stock_auto_paused=false. The recovery clears the stale flag and creates a
 * fresh AUTOMATIC END intent in one atomic operation, but ONLY when:
 * - Current ownership is CONFIRMED_AUTOMATIC (AUTOMATIC intent, non-null)
 * - Authoritative ACTIVATE evidence exists (matching ATTEMPTED+SUCCESS with
 *   ALLEGRO_TASK_SUCCESS for the CURRENT intent, offer, account, after the
 *   row's own publication_intent_at)
 * - Fresh remote observation shows ACTIVE with exact last_synced_at match
 *   AND last_synced_at is within the last 15 minutes (not stale, not future)
 * - Latest publication AND stock operations are terminal AND pinned to the
 *   evidence IDs (no unresolved conflicting commands)
 * - No campaign conflicts using the production campaignBlocked predicate
 * - No enabled price schedules covering now
 * - Not archived, not verified missing, no duplicates, correct account/env
 * - The caller's publication lease is still held and unexpired (see below)
 *
 * The atomic CAS pins the full desired-state version, remote observation
 * identity (exact last_synced_at with freshness), and journal evidence IDs.
 * Returns the new END intent ID and pinned evidence IDs, or null.
 *
 * Lease contract: this function is the atomic primitive only and does NOT
 * acquire the lease. The caller MUST hold it via withPublicationLease and pass
 * the opaque PublicationLease handle (the callback's second argument). The
 * handle is resolved against a module-private registry, never trusted by its
 * visible fields: an unregistered, released or mismatched handle (different
 * account, listing or offer than the arguments) throws PUBLICATION_LEASE_INVALID
 * before any SQL runs. Ownership itself is enforced INSIDE the single atomic
 * statement: it locks the scheduler_leases row (owner-qualified, FOR UPDATE)
 * and requires an unexpired lease at write time. A lease that was released,
 * expired or taken over since acquisition yields null and writes nothing; the
 * row lock also blocks a competing acquire/renew/release until commit.
 * This allows the inventory integration (E2.2.A.2) to hold the same lease
 * across fresh observation, atomic recovery, and END dispatch without gaps.
 */
async function recoverStaleAutoPauseCore(
  database: Database,
  listingId: string,
  snapshot: ZeroStockRecoverySnapshot,
  scope: OwnershipScope,
  lease: PublicationLease,
  binding: ZeroStockInventoryBinding,
): Promise<ZeroStockRecoveryResult | null> {
  const snap = snapshot

  // 0. Resolve the opaque handle (no SQL yet). Authoritative data only.
  const held = resolvePublicationLease(lease)
  if (!held
    || held.target.accountId !== scope.accountId
    || held.target.listingId !== listingId
    || held.target.offerId !== snap.offerId
    || held.name !== publicationLeaseName(held.target)) {
    throw new Error('PUBLICATION_LEASE_INVALID')
  }

  // 1. Pre-flight guards (fast fail, no SQL)
  if (snap.desiredStock !== 0) return null
  if (snap.desiredPublicationStatus !== 'ACTIVE') return null
  if (!snap.stockAutoPaused) return null
  if (snap.stockLocked) return null
  if (!snap.autoStockSync) return null
  if (snap.publicationIntentSource !== 'AUTOMATIC') return null
  if (!snap.publicationIntentId) return null
  if (!snap.offerId) return null
  if (!snap.lastSyncedAt) return null
  if (snap.remotePublicationStatus !== 'ACTIVE') return null
  if (snap.remoteStockAvailable === null || snap.remoteStockAvailable <= 0) return null

  // Inventory-source binding (see recoverStaleAutoPauseForZeroStockBound).
  // Evaluated inside the same statement as the write, against the same snapshot.
  const bindingPredicate = sql`
        and exists (
          select 1 from data_connections dc
          where dc.id = ${binding.connectionId}::uuid
            and dc.purpose = 'INVENTORY'
            and dc.is_active = true
        )
        and exists (
          select 1 from products pr
          where pr.id = pl.product_id and pr.sku = ${binding.sku}
        )
        and exists (
          select 1 from (
            select r.id, r.status, r.rows_imported, r.finished_at
            from inventory_import_runs r
            where r.connection_id = ${binding.connectionId}::uuid
            order by r.started_at desc, r.created_at desc, r.id desc
            limit 1
          ) latest_import
          where latest_import.status in ('SUCCESS', 'NO_CHANGE')
            and latest_import.rows_imported > 0
            and latest_import.finished_at is not null
            and latest_import.finished_at <= (select t from ts)
            and latest_import.finished_at >= (select t from ts) - (${Math.floor(ZERO_STOCK_IMPORT_MAX_AGE_MS / 1000)}::int * interval '1 second')
            and (${binding.importRunId ?? null}::uuid is null or latest_import.id = ${binding.importRunId ?? null}::uuid)
        )
        and not exists (
          select 1 from inventory_source_items isi
          where isi.connection_id = ${binding.connectionId}::uuid
            and isi.sku = ${binding.sku}
            and isi.stock > 0
        )`

  // 2. Atomic recovery with full CAS and in-statement lease ownership.
  const result = await database.execute(sql`
    with lease as (
      -- Owner-qualified row lock. The row is emitted only after the lock is
      -- acquired, so the clock_timestamp() check in the UPDATE's WHERE is
      -- evaluated post-lock: a lease that expired while waiting for the lock
      -- cannot authorize the write. Expiry is deliberately NOT checked here
      -- or against a pre-lock timestamp.
      select sl.locked_until from scheduler_leases sl
      where sl.name = ${held.name} and sl.owner_id = ${held.owner}::uuid
      for update
    ),
    ts as materialized (select clock_timestamp() as t),
    evidence as (
      -- Single authoritative evidence selection: latest SUCCESS with ALLEGRO_TASK_SUCCESS
      -- for ACTIVATE for the current intent, pinned by event IDs, after the row's own
      -- publication_intent_at. ATTEMPTED is the latest ATTEMPTED for the same command
      -- before that SUCCESS, and also after publication_intent_at (same lifecycle).
      select
        ok.id as success_event_id,
        ok.metadata_json::jsonb ->> 'commandId' as command_id,
        ok.metadata_json::jsonb ->> 'offerId' as offer_id,
        ok.metadata_json::jsonb ->> 'accountId' as account_id,
        ok.metadata_json::jsonb ->> 'intentId' as evidence_intent_id,
        att.id as attempted_event_id,
        att.intent_id as attempted_intent_id
      from allegro_change_events ok
      join listing_desired_states d on d.listing_id = ok.listing_id
      join lateral (
        select att.id, att.metadata_json::jsonb ->> 'intentId' as intent_id
        from allegro_change_events att
        where att.listing_id = ok.listing_id
          and att.event_type = 'PUBLICATION_OPERATION'
          and att.old_value = 'ACTIVATE'
          and att.new_value = 'ATTEMPTED'
          and att.metadata_json::jsonb ->> 'commandId' = ok.metadata_json::jsonb ->> 'commandId'
          and att.metadata_json::jsonb ->> 'intentId' = ok.metadata_json::jsonb ->> 'intentId'
          and att.metadata_json::jsonb ->> 'offerId' = ok.metadata_json::jsonb ->> 'offerId'
          and att.metadata_json::jsonb ->> 'accountId' = ok.metadata_json::jsonb ->> 'accountId'
          and att.occurred_at <= ok.occurred_at
          and att.occurred_at >= d.publication_intent_at
        order by att.occurred_at desc, att.id desc
        limit 1
      ) att on true
      where ok.listing_id = ${listingId}::uuid
        and ok.event_type = 'PUBLICATION_OPERATION'
        and ok.old_value = 'ACTIVATE'
        and ok.new_value = 'SUCCESS'
        and ok.metadata_json::jsonb ->> 'commandId' is not null
        and ok.metadata_json::jsonb ->> 'commandEvidence' = 'ALLEGRO_TASK_SUCCESS'
        and ok.metadata_json::jsonb ->> 'intentId' = ${snap.publicationIntentId}::text
        and ok.metadata_json::jsonb ->> 'offerId' = ${snap.offerId}
        and ok.metadata_json::jsonb ->> 'accountId' = ${scope.accountId}
        and ok.occurred_at >= d.publication_intent_at
      order by ok.occurred_at desc, ok.id desc
      limit 1
    ),
    latest_pub as (
      -- Latest publication operation event (pinned to evidence SUCCESS)
      select e.id
      from allegro_change_events e
      where e.listing_id = ${listingId}::uuid
        and e.event_type = 'PUBLICATION_OPERATION'
      order by e.occurred_at desc, e.id desc
      limit 1
    ),
    latest_stock as (
      -- Latest stock operation event
      select e.new_value
      from allegro_change_events e
      where e.listing_id = ${listingId}::uuid
        and e.event_type = 'STOCK_OPERATION'
        and e.source = 'INVENTORY_AUTOMATION'
      order by e.occurred_at desc, e.id desc
      limit 1
    ),
    recovered as (
      update listing_desired_states d set
        stock_auto_paused = false,
        desired_publication_status = 'INACTIVE',
        publication_intent_source = 'AUTOMATIC',
        publication_intent_id = gen_random_uuid(),
        publication_intent_at = (select t from ts),
        updated_by = 'COMMERCE_HUB_INVENTORY',
        updated_at = (select t from ts)
      from platform_listings pl
      join platform_accounts pa on pa.id = pl.account_id
      where d.listing_id = ${listingId}::uuid
        and pl.id = d.listing_id
        and pl.account_id = ${scope.accountId}::uuid
        and pl.marketplace = 'allegro-hu'
        and pa.environment = ${scope.environment}
        and pl.archived_at is null
        and pl.verified_missing_at is null
        and pl.external_listing_id = ${snap.offerId}
        and to_jsonb(d) = ${snap.version}::jsonb
        and d.stock_auto_paused = true
        and d.stock_locked = false
        and d.auto_stock_sync = true
        and d.desired_stock = 0
        and d.desired_publication_status = 'ACTIVE'
        and d.publication_intent_source = 'AUTOMATIC'
        and d.publication_intent_id = ${snap.publicationIntentId}::uuid
        and exists (
          select 1 from listing_remote_states r
          where r.listing_id = d.listing_id
            and r.publication_status = 'ACTIVE'
            and r.stock_available > 0
            and r.last_synced_at = ${snap.lastSyncedAt}::timestamptz
            and r.last_synced_at >= (select t from ts) - interval '15 minutes'
            and r.last_synced_at <= (select t from ts)
        )
        and exists (select 1 from evidence)
        and (select id from latest_pub) = (select success_event_id from evidence)
        and coalesce((select new_value from latest_stock), 'SUCCESS') in ('SUCCESS', 'FAILED', 'CANCELLED_BEFORE_SEND')
        and not ${sql.raw(listingHasProtectingCampaignSql('d.listing_id'))}
        and not exists (
          select 1 from listing_price_schedules lps
          where lps.listing_id = d.listing_id
            and lps.enabled = true
            and lps.valid_from <= (select t from ts)
            and (lps.valid_to is null or lps.valid_to >= (select t from ts))
        )
        and (select count(*) from platform_listings siblings
             where siblings.product_id = pl.product_id
               and siblings.account_id = pl.account_id
               and siblings.marketplace = pl.marketplace) = 1
        ${bindingPredicate}
        -- Lease ownership, evaluated post-lock (see the lease CTE).
        and exists (select 1 from lease where lease.locked_until > clock_timestamp())
      returning d.listing_id, d.publication_intent_id::text as intent_id
    ),
    audit as (
      insert into allegro_change_events (listing_id, event_type, source, old_value, new_value, metadata_json, occurred_at)
      select listing_id, 'OWNERSHIP', 'INVENTORY_AUTOMATION', 'true', 'false',
        json_build_object(
          'reason', 'STALE_AUTO_PAUSE_RECOVERED_FOR_ZERO_STOCK',
          'intentId', intent_id,
          'evidenceIntentId', ${snap.publicationIntentId}::text,
          'evidenceEventId', (select success_event_id from evidence),
          'attemptedEventId', (select attempted_event_id from evidence),
          'attemptedIntentId', (select attempted_intent_id from evidence),
          'commandId', (select command_id from evidence),
          'offerId', (select offer_id from evidence),
          'accountId', (select account_id from evidence),
          'inventoryConnectionId', ${binding.connectionId}::text,
          'inventoryImportRunId', ${binding?.importRunId ?? null}::text
        )::text, (select t from ts)
      from recovered
      returning id
    )
    select listing_id, intent_id, (select success_event_id from evidence) as evidence_event_id,
           (select attempted_event_id from evidence) as attempted_event_id,
           (select command_id from evidence) as command_id
    from recovered`)

  const row = result.rows[0] as
    | { listing_id: string; intent_id: string; evidence_event_id: string; attempted_event_id: string; command_id: string }
    | undefined

  if (!row) return null

  return {
    newIntentId: row.intent_id,
    evidenceEventId: row.evidence_event_id,
    attemptedEventId: row.attempted_event_id,
    commandId: row.command_id,
  }
}

/**
 * Inventory-integration entry point and the ONLY exported recovery API: the
 * authoritative inventory-source binding is mandatory (fail closed). Recovery is authorized only if, in the
 * same atomic statement, the connection is the exact active INVENTORY
 * connection, the listing's product SKU equals the bound SKU, the connection's
 * latest import is complete (SUCCESS/NO_CHANGE, non-empty, not older than
 * ZERO_STOCK_IMPORT_MAX_AGE_MS, and the bound run when one is given) and no
 * source item for (connection, SKU) has stock above zero.
 */
export async function recoverStaleAutoPauseForZeroStockBound(
  database: Database,
  listingId: string,
  snapshot: ZeroStockRecoverySnapshot,
  scope: OwnershipScope,
  lease: PublicationLease,
  binding: ZeroStockInventoryBinding | null | undefined,
): Promise<ZeroStockRecoveryResult | null> {
  if (!binding
    || typeof binding.connectionId !== 'string' || !UUID_PATTERN.test(binding.connectionId)
    || typeof binding.sku !== 'string' || binding.sku.trim() === ''
    || (binding.importRunId != null && (typeof binding.importRunId !== 'string' || !UUID_PATTERN.test(binding.importRunId)))) {
    return null
  }
  return recoverStaleAutoPauseCore(database, listingId, snapshot, scope, lease, binding)
}
