import { and, desc, eq, isNull, notInArray, or, sql } from 'drizzle-orm'
import { allegroChangeEvents, createDatabase, listingDesiredStates, platformListings } from '@karcher-commerce-hub/database'
import { evaluateAutoPauseOwnership } from './allegro-stock-policy.js'

type Database = ReturnType<typeof createDatabase>
export async function readStockOwnershipSnapshot(database: Database, listingId: string) {
  const [row] = await database.select({
    listingId: listingDesiredStates.listingId,
    desiredStock: listingDesiredStates.desiredStock,
    desiredPublicationStatus: listingDesiredStates.desiredPublicationStatus,
    stockAutoPaused: listingDesiredStates.stockAutoPaused,
    stockLocked: listingDesiredStates.stockLocked,
    autoStockSync: listingDesiredStates.autoStockSync,
    desiredUpdatedAt: listingDesiredStates.updatedAt,
    // Preserve exact timestamp precision and all desired fields for the CAS.
    version: sql<string>`to_jsonb(${listingDesiredStates})::text`,
    duplicateOfferCount: sql<number>`(select count(*)::int from platform_listings siblings
      join platform_listings target on siblings.product_id=target.product_id
      and siblings.account_id=target.account_id and siblings.marketplace=target.marketplace
      where target.id=${platformListings.id} and siblings.archived_at is null)`,
  }).from(listingDesiredStates).innerJoin(platformListings, eq(platformListings.id, listingDesiredStates.listingId))
    .where(eq(listingDesiredStates.listingId, listingId)).limit(1)
  return row ?? null
}

/** Only called after a fresh targeted GET and successful observation persistence. */
export async function reconcileStockOwnership(
  database: Database,
  snapshot: Awaited<ReturnType<typeof readStockOwnershipSnapshot>>,
  observation: { publicationStatus: string; stockAvailable: number | null; lastSyncedAt: Date },
) {
  if (!snapshot?.stockAutoPaused) return { cleared: false, reason: 'NOT_AUTOMATION_OWNED' }
  const [event] = await database.select({ id: allegroChangeEvents.id, action: allegroChangeEvents.oldValue,
    status: allegroChangeEvents.newValue, occurredAt: allegroChangeEvents.occurredAt })
    .from(allegroChangeEvents).where(and(
      eq(allegroChangeEvents.listingId, snapshot.listingId), eq(allegroChangeEvents.eventType, 'SYNC'),
      eq(allegroChangeEvents.source, 'INVENTORY_AUTOMATION'),
      // Informational ownership checks must not supersede actual transitions.
      or(isNull(allegroChangeEvents.newValue), notInArray(allegroChangeEvents.newValue, ['OWNERSHIP_RECONCILIATION_REQUIRED', 'OWNERSHIP_UNRESOLVED'])),
    )).orderBy(desc(allegroChangeEvents.occurredAt), desc(allegroChangeEvents.id)).limit(1)
  const decision = evaluateAutoPauseOwnership({ ...snapshot, publicationStatus: observation.publicationStatus,
    observedStock: observation.stockAvailable }, event ?? null, true, snapshot.desiredUpdatedAt)
  if (!decision.clear || !event) return { cleared: false, reason: decision.reason }

  // One atomic statement: recheck complete desired snapshot, latest transition,
  // fresh observation, duplicates and running scheduled inventory jobs. Audit
  // insertion and the flag-only update commit or roll back together.
  const result = await database.execute(sql`
    with cleared as (
      update listing_desired_states d set stock_auto_paused=false,
        -- Automatic release keeps an existing intent (0029 guard); legacy rows stay NULL.
        publication_intent_at=case when d.publication_intent_id is null then null
          else greatest(clock_timestamp(), d.publication_intent_at + interval '1 microsecond') end
      where d.listing_id=${snapshot.listingId}::uuid
        and to_jsonb(d)=${snapshot.version}::jsonb
        and d.stock_auto_paused=true and d.stock_locked=false and d.auto_stock_sync=true
        and d.desired_publication_status='ACTIVE' and d.desired_stock>0
        and exists (select 1 from allegro_change_events proof where proof.id=${event.id}::uuid
          and proof.listing_id=d.listing_id and proof.occurred_at>=d.updated_at)
        and exists (select 1 from listing_remote_states r where r.listing_id=d.listing_id
          and r.publication_status='ACTIVE' and r.stock_available=d.desired_stock
          and r.last_synced_at=${observation.lastSyncedAt})
        and (select count(*) from platform_listings siblings join platform_listings target
          on siblings.product_id=target.product_id and siblings.account_id=target.account_id
          and siblings.marketplace=target.marketplace where target.id=d.listing_id and siblings.archived_at is null)=1
        and (select e.id from allegro_change_events e where e.listing_id=d.listing_id
          and e.event_type='SYNC' and e.source='INVENTORY_AUTOMATION'
          and (e.new_value is null or e.new_value not in ('OWNERSHIP_RECONCILIATION_REQUIRED','OWNERSHIP_UNRESOLVED'))
          order by e.occurred_at desc,e.id desc limit 1)=${event.id}::uuid
        and not exists (select 1 from data_connection_runs run join data_connections c on c.id=run.connection_id
          where c.purpose='INVENTORY' and c.is_active=true and run.status='RUNNING')
      returning d.listing_id
    )
    insert into allegro_change_events (listing_id,event_type,source,old_value,new_value,metadata_json)
      select listing_id,'OWNERSHIP','ALLEGRO_REMOTE_RECONCILIATION','true','false',
        ${JSON.stringify({ reason: decision.reason, evidenceEventId: event.id, observedAt: observation.lastSyncedAt.toISOString() })}
      from cleared returning listing_id`)
  return { cleared: result.rows.length === 1, reason: result.rows.length ? decision.reason : 'CONCURRENT_OR_RUNNING_TRANSITION' }
}

/**
 * Atomic recovery for stale auto-pause ownership when the verified remote offer
 * is ACTIVE and the current inventory target is zero.
 *
 * A listing that was auto-paused (stock_auto_paused = true) but later reactivated
 * remotely (publication_status = ACTIVE) without clearing the flag is "stale".
 * When source stock subsequently drops to zero, beginAutomaticEndIntent (which
 * requires stock_auto_paused = false) fails with PUBLICATION_INTENT_CHANGED.
 *
 * This function clears the stale flag atomically so the END path can proceed.
 * Guards preserved:
 *   - stock_auto_paused = true, desired = ACTIVE, desired_stock = 0 (or NULL)
 *   - stock_locked = false, auto_stock_sync = true
 *   - publication_intent_source ≠ MANUAL (manual decisions never overwritten)
 *   - no unresolved publication command (latest PUBLICATION_OPERATION is
 *     SUCCESS, FAILED or CANCELLED_BEFORE_SEND)
 *   - no duplicate SKU among non-archived siblings
 *   - CAS on the full desired-state row (snapshot version)
 *
 * Intentionally does NOT check for running inventory jobs: the current refresh
 * must not block its own recovery.
 *
 * Does NOT modify revertAutomaticEndIntent semantics.
 */
/**
 * Atomic recovery for stale auto-pause ownership when the verified remote offer
 * is ACTIVE and the current inventory target is zero.
 *
 * Combines clearing the stale stock_auto_paused flag AND creating the automatic
 * END intent in a single SQL statement, so there is no window where the flag
 * is cleared but the END intent is not recorded.
 *
 * Guards:
 *   - stock_auto_paused = true, desired = ACTIVE, desired_stock = 0 (NULL alone
 *     does NOT authorize recovery)
 *   - stock_locked = false, auto_stock_sync = true
 *   - publication_intent_source ≠ MANUAL (manual decisions never overwritten)
 *   - CAS on publication_intent_id and desired_publication_status (expected values)
 *   - Fresh remote observation: listing_remote_states shows ACTIVE
 *   - Lifecycle: archived_at IS NULL, verified_missing_at IS NULL
 *   - Account/marketplace scope via platform_listings + platform_accounts
 *   - No unresolved publication command (latest PUBLICATION_OPERATION is
 *     SUCCESS, FAILED or CANCELLED_BEFORE_SEND)
 *   - No duplicate SKU among non-archived siblings
 *   - Inserts an OWNERSHIP audit event atomically
 *
 * Does NOT check for running inventory jobs: the current refresh must not
 * block its own recovery.
 *
 * Does NOT modify revertAutomaticEndIntent or beginAutomaticEndIntent semantics.
 */
export async function reconcileStaleAutoPauseForZeroStock(
  database: Database,
  listingId: string,
  expected: { desiredPublicationStatus: string | null; publicationIntentId: string | null },
  scope: { accountId: string; environment: string },
): Promise<string | null> {
  const result = await database.execute(sql`
    with recovered as (
      update listing_desired_states d set
        stock_auto_paused = false,
        desired_publication_status = 'INACTIVE',
        publication_intent_source = 'AUTOMATIC',
        publication_intent_id = gen_random_uuid(),
        publication_intent_at = now(),
        updated_by = 'COMMERCE_HUB_INVENTORY',
        updated_at = now()
      from platform_listings pl
      join platform_accounts pa on pa.id = pl.account_id
      where d.listing_id = ${listingId}::uuid
        and pl.id = d.listing_id
        and pl.account_id = ${scope.accountId}::uuid
        and pl.marketplace = 'allegro-hu'
        and pa.environment = ${scope.environment}
        and pl.archived_at is null
        and pl.verified_missing_at is null
        and d.stock_auto_paused = true
        and d.stock_locked = false
        and d.auto_stock_sync = true
        and d.desired_publication_status = 'ACTIVE'
        and d.desired_stock = 0
        and d.publication_intent_source is distinct from 'MANUAL'
        and d.desired_publication_status::text is not distinct from ${expected.desiredPublicationStatus}
        and d.publication_intent_id is not distinct from ${expected.publicationIntentId}::uuid
        and exists (
          select 1 from listing_remote_states r
          where r.listing_id = d.listing_id
            and r.publication_status = 'ACTIVE'
            and r.updated_at > now() - interval '15 minutes'
        )
        and coalesce((
          select e.new_value from allegro_change_events e
          where e.listing_id = d.listing_id and e.event_type = 'PUBLICATION_OPERATION'
          order by e.occurred_at desc, e.id desc
          limit 1
        ), 'SUCCESS') in ('SUCCESS', 'FAILED', 'CANCELLED_BEFORE_SEND')
        and (select count(*) from platform_listings siblings
          join platform_listings target on siblings.product_id = target.product_id
          and siblings.account_id = target.account_id
          and siblings.marketplace = target.marketplace
          where target.id = d.listing_id and siblings.archived_at is null) = 1
      returning d.publication_intent_id::text as intent_id, d.listing_id
    ),
    audit as (
      insert into allegro_change_events (listing_id, event_type, source, old_value, new_value, metadata_json)
      select listing_id, 'OWNERSHIP', 'ALLEGRO_REMOTE_RECONCILIATION', 'true', 'false',
        ${JSON.stringify({ reason: 'STALE_AUTO_PAUSE_RECOVERY_ZERO_STOCK', recoveredAt: new Date().toISOString() })}
      from recovered
      returning id
    )
    select intent_id from recovered`)
  const row = result.rows[0] as { intent_id?: string } | undefined
  return row?.intent_id ?? null
}
