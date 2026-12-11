import { eq, sql } from 'drizzle-orm'
import { createDatabase, listingDesiredStates, platformAccounts, platformListings } from '@karcher-commerce-hub/database'
import { evaluateAutoPauseOwnership, type PublicationJournalEntry, type StockJournalEntry } from './allegro-stock-policy.js'
import { PRESERVE_INTENT_AT, type OwnershipScope } from './allegro-publication-intent.js'
import { createPublicationLeaseStore } from './allegro-publication-store.js'
import { withPublicationLease } from './allegro-publication-operation.js'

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
    publicationIntentId: listingDesiredStates.publicationIntentId,
    publicationIntentSource: listingDesiredStates.publicationIntentSource,
    publicationIntentAt: listingDesiredStates.publicationIntentAt,
    offerId: platformListings.externalListingId,
    accountId: platformListings.accountId,
    marketplace: platformListings.marketplace,
    environment: platformAccounts.environment,
    // Preserve exact timestamp precision and all desired fields for the CAS.
    version: sql<string>`to_jsonb(${listingDesiredStates})::text`,
    duplicateOfferCount: sql<number>`(select count(*)::int from platform_listings siblings
      where siblings.product_id=${platformListings.productId}
      and siblings.account_id=${platformListings.accountId}
      and siblings.marketplace=${platformListings.marketplace})`,
  }).from(listingDesiredStates)
    .innerJoin(platformListings, eq(platformListings.id, listingDesiredStates.listingId))
    .innerJoin(platformAccounts, eq(platformAccounts.id, platformListings.accountId))
    .where(eq(listingDesiredStates.listingId, listingId)).limit(1)
  return row ?? null
}

function journalText(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function journalDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null
  const date = value instanceof Date ? value : new Date(String(value))
  return Number.isNaN(date.getTime()) ? null : date
}

/**
 * Latest PUBLICATION_OPERATION row (bounded: one row) with the ATTEMPTED
 * row of that same command attached (lateral, at most one). Anchored on
 * the latest row so an older SUCCESS can never be re-picked over a newer
 * unresolved or superseding command.
 */
async function readLatestPublication(database: Database, listingId: string): Promise<PublicationJournalEntry | null> {
  const result = await database.execute(sql`
    select latest.id::text as id, latest.old_value as action, latest.new_value as status,
      latest.occurred_at as occurred_at,
      latest.metadata_json::jsonb ->> 'commandId' as command_id,
      latest.metadata_json::jsonb ->> 'intentId' as intent_id,
      latest.metadata_json::jsonb ->> 'commandEvidence' as command_evidence,
      latest.metadata_json::jsonb ->> 'offerId' as offer_id,
      latest.metadata_json::jsonb ->> 'accountId' as account_id,
      att.id::text as attempted_id, att.occurred_at as attempted_at,
      att.metadata_json::jsonb ->> 'commandId' as attempted_command_id,
      att.metadata_json::jsonb ->> 'intentId' as attempted_intent_id,
      att.metadata_json::jsonb ->> 'offerId' as attempted_offer_id,
      att.metadata_json::jsonb ->> 'accountId' as attempted_account_id
    from allegro_change_events latest
    left join lateral (
      select a.id, a.occurred_at, a.metadata_json
      from allegro_change_events a
      where a.listing_id = latest.listing_id
        and a.event_type = 'PUBLICATION_OPERATION'
        and a.new_value = 'ATTEMPTED'
        and latest.metadata_json::jsonb ->> 'commandId' is not null
        and a.metadata_json::jsonb ->> 'commandId' = latest.metadata_json::jsonb ->> 'commandId'
      order by a.occurred_at asc, a.id asc
      limit 1
    ) att on true
    where latest.listing_id = ${listingId}::uuid
      and latest.event_type = 'PUBLICATION_OPERATION'
    order by latest.occurred_at desc, latest.id desc
    limit 1`)
  const row = result.rows[0] as Record<string, unknown> | undefined
  if (!row) return null
  return {
    id: String(row.id),
    action: journalText(row.action),
    status: journalText(row.status),
    occurredAt: journalDate(row.occurred_at) ?? new Date(0),
    commandId: journalText(row.command_id),
    intentId: journalText(row.intent_id),
    commandEvidence: journalText(row.command_evidence),
    offerId: journalText(row.offer_id),
    accountId: journalText(row.account_id),
    attemptedId: journalText(row.attempted_id),
    attemptedAt: journalDate(row.attempted_at),
    attemptedCommandId: journalText(row.attempted_command_id),
    attemptedIntentId: journalText(row.attempted_intent_id),
    attemptedOfferId: journalText(row.attempted_offer_id),
    attemptedAccountId: journalText(row.attempted_account_id),
  }
}

/** Latest STOCK_OPERATION row (bounded: one row). Terminality is judged by the evaluator/atomic SQL. */
async function readLatestStock(database: Database, listingId: string): Promise<StockJournalEntry | null> {
  const result = await database.execute(sql`
    select e.id::text as id, e.new_value as status, e.occurred_at as occurred_at
    from allegro_change_events e
    where e.listing_id = ${listingId}::uuid
      and e.event_type = 'STOCK_OPERATION'
      and e.source = 'INVENTORY_AUTOMATION'
    order by e.occurred_at desc, e.id desc
    limit 1`)
  const row = result.rows[0] as Record<string, unknown> | undefined
  if (!row) return null
  return {
    id: String(row.id),
    status: journalText(row.status),
    occurredAt: journalDate(row.occurred_at) ?? new Date(0),
  }
}

/**
 * Release automatic auto-pause ownership after a proven ACTIVATE: the
 * ACTIVATE twin of confirmAutomaticEndOwnership.
 *
 * Evidence is the PUBLICATION_OPERATION journal (never SYNC): the latest
 * publication command must be an ACTIVATE created for the current
 * AUTOMATIC intent, journaled ATTEMPTED with that intentId and reported
 * SUCCESS by Allegro's task report (commandEvidence=ALLEGRO_TASK_SUCCESS)
 * for the same commandId, offer and account, at/after publication_intent_at
 * (never updated_at). The atomic statement re-verifies exactly the
 * evidence row the JS evaluator selected (pinned by id; no re-pick), the
 * listing/offer/account/environment/marketplace scope, a fresh persisted
 * ACTIVE observation with positive desired=remote stock, terminal latest
 * publication/stock commands, duplicates and running inventory jobs,
 * under the full-row CAS. Audit attribution names that same evidence.
 * Legacy NULL intents never clear here.
 *
 * The publication lease (same name as a dispatching publication
 * operation) is held across the journal read and the atomic update, so a
 * same-intent ACTIVATE dispatch cannot race the release: contended lease
 * returns PUBLICATION_BUSY without touching desired state.
 *
 * Only called after a fresh targeted GET and successful observation persistence.
 */
export async function confirmAutomaticActivateOwnership(
  database: Database,
  snapshot: Awaited<ReturnType<typeof readStockOwnershipSnapshot>>,
  observation: { publicationStatus: string; stockAvailable: number | null; lastSyncedAt: Date },
  scope?: OwnershipScope,
) {
  if (!snapshot?.stockAutoPaused) return { cleared: false, reason: 'NOT_AUTOMATION_OWNED' }

  const expected: OwnershipScope | null = scope ??
    (snapshot.accountId && snapshot.environment
      ? { accountId: snapshot.accountId, environment: snapshot.environment }
      : null)
  if (!expected || !snapshot.offerId) return { cleared: false, reason: 'OWNERSHIP_SCOPE_MISMATCH' }

  const target = { listingId: snapshot.listingId, offerId: snapshot.offerId, accountId: expected.accountId }
  let leased: { cleared: boolean; reason: string } | null
  try {
    leased = await withPublicationLease(createPublicationLeaseStore(database), target, async assertOwned => {
      await assertOwned()

      const [latestPublication, latestStock] = await Promise.all([
        readLatestPublication(database, snapshot.listingId),
        readLatestStock(database, snapshot.listingId),
      ])

      const decision = evaluateAutoPauseOwnership({
        input: {
          observedStock: observation.stockAvailable,
          desiredStock: snapshot.desiredStock,
          publicationStatus: observation.publicationStatus,
          desiredPublicationStatus: snapshot.desiredPublicationStatus,
          stockAutoPaused: snapshot.stockAutoPaused,
          stockLocked: snapshot.stockLocked,
          autoStockSync: snapshot.autoStockSync,
          duplicateOfferCount: snapshot.duplicateOfferCount,
        },
        authoritative: true,
        currentIntentId: snapshot.publicationIntentId ?? null,
        currentIntentSource: snapshot.publicationIntentSource ?? null,
        publicationIntentAt: snapshot.publicationIntentAt ?? null,
        expectedAccountId: expected.accountId,
        expectedOfferId: snapshot.offerId!,
        expectedEnvironment: expected.environment,
        actualAccountId: snapshot.accountId ?? null,
        actualOfferId: snapshot.offerId ?? null,
        actualEnvironment: snapshot.environment ?? null,
        actualMarketplace: snapshot.marketplace ?? null,
        latestPublication,
        latestStock,
      })
      if (!decision.clear || !decision.evidenceEventId || !decision.attemptedEventId || !decision.commandId) {
        return { cleared: false, reason: decision.reason }
      }

      const intentId = snapshot.publicationIntentId!
      const result = await database.execute(sql`
        with cleared as (
          update listing_desired_states d set stock_auto_paused=false,
            -- Intent-preserving automatic release (0029 guard).
            publication_intent_at=${PRESERVE_INTENT_AT}
          from platform_listings pl
          join platform_accounts pa on pa.id = pl.account_id
          where d.listing_id=${snapshot.listingId}::uuid
            and pl.id = d.listing_id
            and pl.account_id=${expected.accountId}::uuid
            and pl.marketplace='allegro-hu'
            and pa.environment=${expected.environment}
            and to_jsonb(d)=${snapshot.version}::jsonb
            and d.stock_auto_paused=true and d.stock_locked=false and d.auto_stock_sync=true
            and d.desired_publication_status='ACTIVE' and d.desired_stock>0
            and d.publication_intent_source='AUTOMATIC'
            and d.publication_intent_id=${intentId}::uuid
            and exists (
              select 1
              from allegro_change_events ok
              join allegro_change_events att
                on att.id=${decision.attemptedEventId}::uuid
                and att.listing_id = ok.listing_id
                and att.event_type = 'PUBLICATION_OPERATION'
                and att.old_value = 'ACTIVATE'
                and att.new_value = 'ATTEMPTED'
                and att.metadata_json::jsonb ->> 'commandId' = ok.metadata_json::jsonb ->> 'commandId'
                and att.metadata_json::jsonb ->> 'intentId' = ${intentId}
                and att.metadata_json::jsonb ->> 'offerId' = pl.external_listing_id
                and att.metadata_json::jsonb ->> 'accountId' = ${expected.accountId}
                and att.occurred_at >= d.publication_intent_at
              where ok.id = ${decision.evidenceEventId}::uuid
                and ok.listing_id = d.listing_id
                and ok.event_type = 'PUBLICATION_OPERATION'
                and ok.old_value = 'ACTIVATE'
                and ok.new_value = 'SUCCESS'
                and ok.metadata_json::jsonb ->> 'commandId' is not null
                and ok.metadata_json::jsonb ->> 'commandEvidence' = 'ALLEGRO_TASK_SUCCESS'
                and ok.metadata_json::jsonb ->> 'intentId' = ${intentId}
                and ok.metadata_json::jsonb ->> 'offerId' = pl.external_listing_id
                and ok.metadata_json::jsonb ->> 'accountId' = ${expected.accountId}
                and ok.occurred_at >= att.occurred_at
                and ok.occurred_at >= d.publication_intent_at
            )
            and exists (select 1 from listing_remote_states r where r.listing_id=d.listing_id
              and r.publication_status='ACTIVE' and r.stock_available=d.desired_stock
              and r.last_synced_at=${observation.lastSyncedAt})
            and (select count(*) from platform_listings siblings join platform_listings target
              on siblings.product_id=target.product_id and siblings.account_id=target.account_id
              and siblings.marketplace=target.marketplace where target.id=d.listing_id)=1
            and (select e.id from allegro_change_events e where e.listing_id=d.listing_id
              and e.event_type='PUBLICATION_OPERATION'
              order by e.occurred_at desc,e.id desc limit 1)=${decision.evidenceEventId}::uuid
            and coalesce((select e.new_value from allegro_change_events e where e.listing_id=d.listing_id
              and e.event_type='STOCK_OPERATION' and e.source='INVENTORY_AUTOMATION'
              order by e.occurred_at desc,e.id desc limit 1), 'SUCCESS')
              in ('SUCCESS', 'FAILED', 'CANCELLED_BEFORE_SEND')
            and not exists (select 1 from data_connection_runs run join data_connections c on c.id=run.connection_id
              where c.purpose='INVENTORY' and c.is_active=true and run.status='RUNNING')
          returning d.listing_id
        )
        insert into allegro_change_events (listing_id,event_type,source,old_value,new_value,metadata_json)
          select listing_id,'OWNERSHIP','ALLEGRO_REMOTE_RECONCILIATION','true','false',
            ${JSON.stringify({
              reason: decision.reason,
              evidenceEventId: decision.evidenceEventId,
              attemptedEventId: decision.attemptedEventId,
              commandId: decision.commandId,
              intentId,
              accountId: expected.accountId,
              offerId: snapshot.offerId,
              observedAt: observation.lastSyncedAt.toISOString(),
            })}
          from cleared returning listing_id`)
      return { cleared: result.rows.length === 1, reason: result.rows.length ? decision.reason : 'CONCURRENT_OR_RUNNING_TRANSITION' }
    })
  } catch (error) {
    if (error instanceof Error && error.message === 'PUBLICATION_LEASE_LOST') {
      return { cleared: false, reason: 'PUBLICATION_BUSY' }
    }
    throw error
  }
  if (leased === null) return { cleared: false, reason: 'PUBLICATION_BUSY' }
  return leased
}

/** Backwards-compatible name for the ACTIVATE ownership release. */
export const reconcileStockOwnership = confirmAutomaticActivateOwnership
