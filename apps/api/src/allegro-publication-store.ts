import { and, desc, eq, gt, isNull, lte, sql } from 'drizzle-orm'
import { allegroChangeEvents, createDatabase, listingDesiredStates, listingRemoteStates, platformAccounts, platformListings, platforms, products, schedulerLeases } from '@karcher-commerce-hub/database'
import { PUBLICATION_LEASE_MS, resolvePublicationLease, type PublicationAudit, type PublicationLease, type PublicationCommand, type PublicationLeaseStore, type PublicationObservation, type PublicationSnapshot, type PublicationTarget } from './allegro-publication-operation.js'

import { listingHasProtectingCampaignSql } from './campaign-protection.js'
import { adoptionProtectedSql } from './legacy-adoption-protection.js'

type Database = ReturnType<typeof createDatabase>
export function createPublicationLeaseStore(database: Database): PublicationLeaseStore {
  const expiry = sql<Date>`now() + (${PUBLICATION_LEASE_MS} * interval '1 millisecond')`
  return {
    acquire: async (name, ownerId) => {
      const rows = await database.insert(schedulerLeases).values({ name, ownerId, lockedUntil: expiry, updatedAt: sql`now()` })
        .onConflictDoUpdate({ target: schedulerLeases.name,
          set: { ownerId, lockedUntil: expiry, updatedAt: sql`now()` },
          setWhere: lte(schedulerLeases.lockedUntil, sql`now()`),
        }).returning({ ownerId: schedulerLeases.ownerId })
      return rows[0]?.ownerId === ownerId
    },
    renew: async (name, ownerId) => {
      const rows = await database.update(schedulerLeases).set({ lockedUntil: expiry, updatedAt: sql`now()` })
        .where(and(eq(schedulerLeases.name, name), eq(schedulerLeases.ownerId, ownerId), gt(schedulerLeases.lockedUntil, sql`now()`)))
        .returning({ ownerId: schedulerLeases.ownerId })
      return rows[0]?.ownerId === ownerId
    },
    release: async (name, ownerId) => {
      await database.delete(schedulerLeases).where(and(eq(schedulerLeases.name, name), eq(schedulerLeases.ownerId, ownerId)))
    },
  }
}

export async function readPublicationSnapshot(database: Database, listingId: string, accountId: string, environment: string): Promise<PublicationSnapshot | null> {
  const [row] = await database.select({
    listingId: platformListings.id, offerId: platformListings.externalListingId, accountId: platformListings.accountId,
    desiredPublication: listingDesiredStates.desiredPublicationStatus,
    publicationIntentId: listingDesiredStates.publicationIntentId,
    intentVersion: sql<string>`to_jsonb(${listingDesiredStates})::text`,
    cachedPublication: listingRemoteStates.publicationStatus, observedAt: listingRemoteStates.updatedAt,
    productActive: products.active,
    freshManualIntent: sql<boolean>`${listingDesiredStates.updatedBy} = 'COMMERCE_HUB_UI' and ${listingDesiredStates.updatedAt} > now() - interval '15 minutes'`,
    legacyPublicationPending: sql<boolean>`coalesce((select
      ((e.old_value in ('END','ACTIVATE','STOCK_UPDATE_AND_ACTIVATE') and e.new_value='PENDING') or e.new_value='REACTIVATION_IN_PROGRESS')
      from allegro_change_events e where e.listing_id=${platformListings.id} and e.event_type='SYNC' and e.source='INVENTORY_AUTOMATION'
      order by e.occurred_at desc,e.id desc limit 1),false)`,
    duplicateCount: sql<number>`(select count(*)::int from platform_listings x where x.product_id=${platformListings.productId}
      and x.account_id=${platformListings.accountId} and x.marketplace=${platformListings.marketplace} and x.archived_at is null)`,
    campaignBlocked: sql<boolean>`${sql.raw(listingHasProtectingCampaignSql('platform_listings.id'))}`,
    adoptionProtected: sql<boolean>`${sql.raw(adoptionProtectedSql('listing_desired_states', 'platform_listings.id', 'clock_timestamp()'))}`,
  }).from(platformListings)
    .innerJoin(listingDesiredStates, eq(listingDesiredStates.listingId, platformListings.id))
    .leftJoin(listingRemoteStates, eq(listingRemoteStates.listingId, platformListings.id))
    .innerJoin(products, eq(products.id, platformListings.productId))
    .innerJoin(platforms, eq(platforms.id, platformListings.platformId))
    .innerJoin(platformAccounts, eq(platformAccounts.id, platformListings.accountId))
    .where(and(eq(platformListings.id, listingId), eq(platformListings.accountId, accountId), eq(platformListings.marketplace, 'allegro-hu'),
      eq(platforms.code, 'ALLEGRO'), eq(platformAccounts.active, true), eq(platformAccounts.environment, environment),
      isNull(platformListings.archivedAt))).limit(1)
  return row ?? null
}

/**
 * Unfenced journal write for events WITHOUT a command (PUBLICATION_CHECK rows).
 * A command-carrying event (PUBLICATION_OPERATION) must be written by
 * recordPublicationCommandAuditFenced so a holder that lost its lease cannot append rows.
 */
export async function recordPublicationAudit(database: Database, target: PublicationTarget, event: PublicationAudit) {
  if (event.commandId) throw new Error('PUBLICATION_COMMAND_AUDIT_MUST_BE_FENCED')
  await database.insert(allegroChangeEvents).values({
    listingId: target.listingId, eventType: event.commandId ? 'PUBLICATION_OPERATION' : 'PUBLICATION_CHECK',
    source: 'COMMERCE_HUB_PUBLICATION', oldValue: event.action, newValue: event.status,
    metadataJson: JSON.stringify({ ...event, offerId: target.offerId, accountId: target.accountId }), occurredAt: sql`now()`,
  })
}

/**
 * Fenced PUBLICATION_OPERATION write: ONE statement that inserts only while the caller still
 * owns the publication lease. The lease row is locked FOR UPDATE and `locked_until >
 * clock_timestamp()` is evaluated after that lock, so no successor can acquire, renew or
 * release the lease between the check and the insert (they block on the row lock until this
 * statement commits). The listing must still map to this offer/account and be unarchived.
 * Returns false (nothing written) when any of that no longer holds: the caller must treat it
 * as PUBLICATION_LEASE_LOST. occurred_at is clock_timestamp(), i.e. the write time after any
 * lock wait, never the (earlier) statement/transaction start.
 * Real-PG evidence (S3B f1/f2): a lock wait on the lease row ends with the clock test evaluated
 * AFTER the wait (an expired, un-extended lease is rejected; an extended one is accepted).
 * `fenced: true` in the metadata lets an operator detect command rows written by unfenced
 * (pre-S2b) code: see docs/ALLEGRO_PUBLICATION_OPERATIONS.md.
 */
export async function recordPublicationCommandAuditFenced(database: Database, target: PublicationTarget,
  lease: PublicationLease, event: PublicationAudit): Promise<boolean> {
  if (!event.commandId || !event.action) throw new Error('PUBLICATION_COMMAND_AUDIT_REQUIRES_COMMAND')
  const held = resolvePublicationLease(lease)
  if (!held || held.target.listingId !== target.listingId || held.target.offerId !== target.offerId || held.target.accountId !== target.accountId) return false
  const metadata = JSON.stringify({ ...event, offerId: target.offerId, accountId: target.accountId, fenced: true })
  const result = await database.execute(sql`
    insert into allegro_change_events(listing_id,event_type,source,old_value,new_value,metadata_json,occurred_at)
    select pl.id,'PUBLICATION_OPERATION','COMMERCE_HUB_PUBLICATION',${event.action},${event.status},${metadata},clock_timestamp()
    from (select sl.locked_until from scheduler_leases sl
          where sl.name=${held.name} and sl.owner_id=${held.owner}::uuid for update) l
    join platform_listings pl on pl.id=${target.listingId}::uuid and pl.external_listing_id=${target.offerId}
      and pl.account_id=${target.accountId}::uuid and pl.archived_at is null
    where l.locked_until > clock_timestamp()
    returning id`)
  return result.rows.length === 1
}

export async function latestPublicationCommand(database: Database, target: PublicationTarget): Promise<PublicationCommand | null> {
  const [row] = await database.select({ action: allegroChangeEvents.oldValue, status: allegroChangeEvents.newValue, metadata: allegroChangeEvents.metadataJson })
    .from(allegroChangeEvents).where(and(eq(allegroChangeEvents.listingId, target.listingId), eq(allegroChangeEvents.eventType, 'PUBLICATION_OPERATION'),
      sql`${allegroChangeEvents.metadataJson}::jsonb->>'offerId' = ${target.offerId}`))
    .orderBy(desc(allegroChangeEvents.occurredAt), desc(allegroChangeEvents.id)).limit(1)
  if (!row) return null
  const metadata = JSON.parse(row.metadata ?? '{}') as { commandId?: string; intentId?: unknown; accountId?: unknown }
  if (!metadata.commandId || !['END', 'ACTIVATE'].includes(row.action ?? '')) throw new Error('PUBLICATION_JOURNAL_INVALID')
  // A command journaled for another account never belongs to this target.
  if (typeof metadata.accountId === 'string' && metadata.accountId !== target.accountId) throw new Error('PUBLICATION_JOURNAL_INVALID')
  return {
    commandId: metadata.commandId,
    action: row.action as 'END' | 'ACTIVATE',
    status: row.status ?? 'PENDING',
    // Bound at ATTEMPTED; legacy commands carry none and never prove ownership.
    intentId: typeof metadata.intentId === 'string' ? metadata.intentId : null,
  }
}

/** When the command's durable intent (ATTEMPTED) was journaled; diagnostic only. */
export async function publicationCommandAttemptedAt(database: Database, target: PublicationTarget, commandId: string): Promise<Date | null> {
  const [row] = await database.select({ occurredAt: allegroChangeEvents.occurredAt })
    .from(allegroChangeEvents).where(and(eq(allegroChangeEvents.listingId, target.listingId), eq(allegroChangeEvents.eventType, 'PUBLICATION_OPERATION'),
      eq(allegroChangeEvents.newValue, 'ATTEMPTED'), sql`${allegroChangeEvents.metadataJson}::jsonb->>'commandId' = ${commandId}`))
    .orderBy(allegroChangeEvents.occurredAt).limit(1)
  return row?.occurredAt ?? null
}

/** Partial observation: deliberately does not advance full stock/price lastSyncedAt. */
export async function persistPublicationObservation(database: Database, target: PublicationTarget, observation: PublicationObservation) {
  if (!['ACTIVE', 'ACTIVATING', 'INACTIVE', 'ENDED'].includes(observation.status)) throw new Error('UNEXPECTED_PUBLICATION_STATE')
  const result = await database.execute(sql`
    with previous as (
      select r.listing_id, r.publication_status, d.desired_publication_status
      from listing_remote_states r join platform_listings p on p.id=r.listing_id
      join listing_desired_states d on d.listing_id=p.id
      where p.id=${target.listingId}::uuid and p.external_listing_id=${target.offerId} and p.account_id=${target.accountId}::uuid
      for update of r
    ), changed as (
      update listing_remote_states r set publication_status=${observation.status}, updated_at=${observation.observedAt}
      from previous where r.listing_id=previous.listing_id returning r.listing_id
    ), audit as (
      insert into allegro_change_events(listing_id,event_type,source,old_value,new_value,metadata_json,occurred_at)
      select changed.listing_id,'PUBLICATION_CHECK','ALLEGRO_PUBLICATION_OBSERVATION','END','EXTERNAL_REACTIVATION',
        ${JSON.stringify({ offerId: target.offerId, publicationStatus: observation.status, observedAt: observation.observedAt.toISOString() })},now()
      from changed join previous on previous.listing_id=changed.listing_id
      where previous.desired_publication_status='INACTIVE' and previous.publication_status in ('ENDED','INACTIVE') and ${observation.status}='ACTIVE'
      returning id
    ) select listing_id from changed`)
  if (result.rows.length !== 1) throw new Error('MAPPING_OR_SCOPE_CHANGED')
}

/** Existing intent-save semantics plus an atomic audit event; no lock or quantity writes. */
export async function savePublicationIntent(database: Database, listingId: string, desiredStatus: 'ACTIVE' | 'INACTIVE') {
  const result = await database.execute(sql`
    with previous as (select listing_id,desired_publication_status from listing_desired_states
      where listing_id=${listingId}::uuid for update),
    changed as (update listing_desired_states d
      set desired_publication_status=${desiredStatus},stock_auto_paused=false,updated_by='COMMERCE_HUB_UI',updated_at=now(),
        -- Always a new MANUAL intent, even when the status does not change:
        -- it supersedes every older automatic intent and its commands.
        publication_intent_source='MANUAL',publication_intent_id=gen_random_uuid(),publication_intent_at=now()
      from previous where d.listing_id=previous.listing_id
      returning d.listing_id,d.desired_publication_status,d.updated_by,d.updated_at,previous.desired_publication_status as old_status),
    audit as (insert into allegro_change_events(listing_id,event_type,source,old_value,new_value,metadata_json,occurred_at)
      select listing_id,'PUBLICATION_INTENT','COMMERCE_HUB_UI',old_status::text,desired_publication_status::text,
        '{"action":"PUBLICATION_INTENT_SAVED"}',updated_at from changed returning id)
    select listing_id as "listingId",desired_publication_status as "desiredPublicationStatus",updated_by as "updatedBy",updated_at as "updatedAt" from changed`)
  return result.rows[0] ?? null
}
