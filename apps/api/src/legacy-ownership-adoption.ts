/*
 * E2.5: legacy ownership adoption.
 *
 * A "legacy" row is stock_auto_paused=true with a NULL publication intent (paused by
 * pre-0029 automation, or by an intent-unaware writer). With stock target 0 and the
 * offer still ACTIVE no automation path can act on it (beginAutomaticEndIntent needs
 * stock_auto_paused=false; E2.2 needs an AUTOMATIC intent with ACTIVATE evidence).
 *
 * Adoption is one audited, explicit-target, admin-confirmed local write. It NEVER calls
 * Allegro with anything but GET, dispatches no command and fabricates no evidence:
 *   stock_auto_paused true -> false, NULL intent -> a new AUTOMATIC intent (desired stays ACTIVE),
 *   plus one LEGACY_OWNERSHIP_ADOPTED journal event that records the basis. The row then
 *   behaves like any ordinary ACTIVE listing: a LATER, separately approved inventory run may
 *   END it through the normal beginAutomaticEndIntent path and ownership is then confirmed
 *   only by genuine Allegro task evidence (confirmAutomaticEndOwnership). The adoption
 *   intent has no ACTIVATE/END evidence, so E2.2 recovery and the ownership-release
 *   evaluation (evaluateAutoPauseOwnership) never treat it as confirmed ownership.
 *
 * Writes are two statements in ONE READ COMMITTED transaction (the recovery-only database client):
 * statement 1 locks the lease row then the desired row (all waits happen there);
 * statement 2 re-evaluates EVERY predicate on a fresh snapshot taken after the waits.
 */
import { sql } from 'drizzle-orm'
import type { createDatabase } from '@karcher-commerce-hub/database'
import {
  PUBLICATION_TERMINAL_STATUSES_SQL, publicationLeaseName, resolvePublicationLease, withPublicationLease,
  type PublicationLease, type PublicationLeaseStore,
} from './allegro-publication-operation.js'
import { ZERO_STOCK_IMPORT_MAX_AGE_MS } from './allegro-publication-intent.js'
import { listingHasProtectingCampaignSql } from './campaign-protection.js'
import { unendedScheduleCountSql } from './legacy-adoption-protection.js'

type Database = ReturnType<typeof createDatabase>
type Row = Record<string, unknown>

export const LEGACY_ADOPTION_TOOL_VERSION = 'E2.5-S1'
export const LEGACY_ADOPTION_EVENT = 'LEGACY_OWNERSHIP_ADOPTED'
export const LEGACY_ADOPTION_REVERT_EVENT = 'LEGACY_OWNERSHIP_ADOPTION_REVERTED'
export const LEGACY_ADOPTION_SOURCE = 'COMMERCE_HUB_LEGACY_ADOPTION'
export const LEGACY_ADOPTION_REASON = 'LEGACY_PAUSE_UNOWNED_ACTIVE_ZERO_STOCK'
/** Same bound as the E2.4 offer read. */
export const LEGACY_ADOPTION_LIVE_MAX_AGE_MS = 120_000
/** Persisted remote observation window (same as E2.2). */
export const LEGACY_ADOPTION_REMOTE_MAX_AGE_MS = 15 * 60 * 1000

/** Journal sources known to be written by automation or by this tool family. Anything else is ambiguous. */
export const LEGACY_ADOPTION_KNOWN_JOURNAL_SOURCES: readonly string[] = [
  'COMMERCE_HUB_PUBLICATION', 'COMMERCE_HUB_PUBLICATION_RECOVERY', 'INVENTORY_AUTOMATION',
  'ALLEGRO_REMOTE_RECONCILIATION', 'ALLEGRO_PUBLICATION_OBSERVATION',
]
/** Sources of human (UI) decisions. */
const MANUAL_SOURCES: readonly string[] = ['COMMERCE_HUB_UI', 'COMMERCE_HUB_ACCEPT']
const PUBLICATION_EVENT_TYPES = ['OWNERSHIP', 'PUBLICATION_OPERATION', 'PUBLICATION_CHECK']
const quote = (values: readonly string[]) => values.map(value => `'${value}'`).join(', ')

export const LEGACY_ADOPTION_REASONS = [
  'SCOPE_MISMATCH', 'ARCHIVED', 'VERIFIED_MISSING', 'NOT_LEGACY_INTENT', 'NOT_AUTO_PAUSED', 'DESIRED_NOT_ACTIVE', 'DESIRED_STOCK_NOT_ZERO',
  'AUTO_SYNC_OFF', 'STOCK_LOCKED', 'LAST_WRITER_NOT_AUTOMATION', 'REMOTE_NOT_ACTIVE', 'REMOTE_OBSERVATION_STALE',
  'LIVE_OFFER_UNAVAILABLE', 'LIVE_OFFER_NOT_ACTIVE', 'LIVE_OFFER_MISMATCH', 'LIVE_OBSERVATION_STALE',
  'MANUAL_INTENT_EVIDENCE', 'JOURNAL_SOURCE_AMBIGUOUS', 'UNRESOLVED_PUBLICATION_COMMAND', 'UNRESOLVED_STOCK_COMMAND', 'UNRESOLVED_LEGACY_SYNC',
  'CAMPAIGN_PROTECTED', 'PRICE_SCHEDULE_PROTECTED', 'DUPLICATE_LISTING',
  'INVENTORY_CONNECTION_UNRESOLVED', 'MULTIPLE_INVENTORY_CONNECTIONS', 'IMPORT_NOT_COMPLETE', 'IMPORT_STALE', 'SOURCE_STOCK_POSITIVE',
  'LEASE_NOT_HELD',
] as const
export type LegacyAdoptionReason = typeof LEGACY_ADOPTION_REASONS[number]

export const LEGACY_ADOPTION_ATTESTATION_MAX_LENGTH = 500
/** What the operator attestation means (stored verbatim in the audit). It is not a force and proves nothing historical. */
export const LEGACY_ADOPTION_ATTESTATION_STATEMENT =
  'The administrator reviewed this listing and authorises its prospective return to automatic inventory management. This does not claim historical ownership and does not prove the absence of manual intervention.'
/** Disclosed by every dry run. */
export const LEGACY_ADOPTION_AUDIT_LIMITATION =
  'Historical audit limitation: the accept, discard and ownership-takeover writers set a MANUAL publication intent without a journal event, so the journal cannot prove that no manual decision ever existed for a legacy row.'
/** Trimmed, non-empty, bounded; null when invalid. */
export function normalizeAttestationReason(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= LEGACY_ADOPTION_ATTESTATION_MAX_LENGTH ? trimmed : null
}

export type LegacyAdoptionScope = { accountId: string; environment: string }

export type AdoptionFacts = {
  listingId: string; accountId: string; environment: string; marketplace: string; offerId: string; sku: string
  archived: boolean; verifiedMissing: boolean; siblingCount: number
  /** to_jsonb(d)::text of the desired row: the version a write is compare-and-set against. */
  version: string
  desiredStatus: string | null; desiredStock: number | null
  stockAutoPaused: boolean; stockLocked: boolean; priceLocked: boolean; autoStockSync: boolean
  intentSource: string | null; intentId: string | null; intentAtPresent: boolean
  updatedBy: string | null; updatedAt: string | null
  remoteStatus: string | null; remoteStock: number | null; remoteLastSyncedAt: string | null; remoteAgeMs: number | null
  manualEvidenceCount: number; unknownSourceCount: number
  latestPublicationEventId: string | null; latestStockEventId: string | null
  unresolvedPublicationCommand: boolean; unresolvedStockCommand: boolean; unresolvedLegacySync: boolean
  campaignProtected: boolean; unendedScheduleCount: number
  activeInventoryConnectionCount: number; connectionId: string | null
  importRunId: string | null; importStatus: string | null; importRowsImported: number | null; importAgeMs: number | null
  sourceItemCount: number; sourceMaxStock: number
}

export type LiveOfferObservation = { observedAt: Date; httpStatus: number | null; id: string | null; status: string | null; complete: boolean }

export type LegacyAdoptionDecision = { verdict: 'ADOPTABLE' | 'REFUSED'; reasons: LegacyAdoptionReason[] }

const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value))
const str = (value: unknown): string | null => (typeof value === 'string' ? value : value === null || value === undefined ? null : String(value))
const flag = (value: unknown) => value === true || value === 't' || value === 'true'

/* ---- predicates shared verbatim by the read (facts) and the guarded write ---- */

const manualEvidenceSql = (d: string) => `(
  select count(*)::int from allegro_change_events e where e.listing_id = ${d}.listing_id
    and (e.event_type = 'PUBLICATION_INTENT'
      or (e.source in (${quote(MANUAL_SOURCES)}) and e.event_type in (${quote(PUBLICATION_EVENT_TYPES)})))
)`
const unknownSourceSql = (d: string) => `(
  select count(*)::int from allegro_change_events e where e.listing_id = ${d}.listing_id
    and e.event_type in (${quote(PUBLICATION_EVENT_TYPES)}) and coalesce(e.source, '') not in (${quote(LEGACY_ADOPTION_KNOWN_JOURNAL_SOURCES)})
)`
const publicationUnresolvedSql = (d: string) => `coalesce((
  select coalesce(e.new_value, '') not in (${PUBLICATION_TERMINAL_STATUSES_SQL}) from allegro_change_events e
  where e.listing_id = ${d}.listing_id and e.event_type = 'PUBLICATION_OPERATION' order by e.occurred_at desc, e.id desc limit 1), false)`
const stockUnresolvedSql = (d: string) => `coalesce((
  select coalesce(e.new_value, '') not in ('SUCCESS', 'FAILED', 'CANCELLED_BEFORE_SEND') from allegro_change_events e
  where e.listing_id = ${d}.listing_id and e.event_type = 'STOCK_OPERATION' order by e.occurred_at desc, e.id desc limit 1), false)`
const legacySyncPendingSql = (d: string) => `coalesce((
  select ((e.old_value in ('END','ACTIVATE','STOCK_UPDATE_AND_ACTIVATE') and e.new_value = 'PENDING') or e.new_value = 'REACTIVATION_IN_PROGRESS')
  from allegro_change_events e where e.listing_id = ${d}.listing_id and e.event_type = 'SYNC' and e.source = 'INVENTORY_AUTOMATION'
  order by e.occurred_at desc, e.id desc limit 1), false)`
const unendedScheduleSql = unendedScheduleCountSql

/** Read the evidence of one listing. Pure read; the write re-checks everything itself. */
export async function loadAdoptionFacts(database: Database, scope: LegacyAdoptionScope, listingId: string): Promise<AdoptionFacts | null> {
  const first = await database.execute(sql`
    select
      d.listing_id::text as listing_id, pl.account_id::text as account_id, pa.environment as environment, pl.marketplace as marketplace,
      pl.external_listing_id as offer_id, pr.sku as sku,
      (pl.archived_at is not null) as archived, (pl.verified_missing_at is not null) as verified_missing,
      (select count(*)::int from platform_listings s where s.product_id = pl.product_id and s.account_id = pl.account_id and s.marketplace = pl.marketplace) as sibling_count,
      to_jsonb(d)::text as version,
      d.desired_publication_status::text as desired_status, d.desired_stock as desired_stock,
      d.stock_auto_paused as stock_auto_paused, d.stock_locked as stock_locked, d.price_locked as price_locked, d.auto_stock_sync as auto_stock_sync,
      d.publication_intent_source as intent_source, d.publication_intent_id::text as intent_id, (d.publication_intent_at is not null) as intent_at_present,
      d.updated_by as updated_by, d.updated_at::text as updated_at,
      r.publication_status::text as remote_status, r.stock_available as remote_stock, r.last_synced_at::text as remote_last_synced_at,
      (extract(epoch from (clock_timestamp() - r.last_synced_at)) * 1000)::float8 as remote_age_ms,
      ${sql.raw(manualEvidenceSql('d'))} as manual_evidence_count,
      ${sql.raw(unknownSourceSql('d'))} as unknown_source_count,
      (select e.id::text from allegro_change_events e where e.listing_id = d.listing_id and e.event_type = 'PUBLICATION_OPERATION' order by e.occurred_at desc, e.id desc limit 1) as latest_publication_event_id,
      (select e.id::text from allegro_change_events e where e.listing_id = d.listing_id and e.event_type = 'STOCK_OPERATION' order by e.occurred_at desc, e.id desc limit 1) as latest_stock_event_id,
      ${sql.raw(publicationUnresolvedSql('d'))} as unresolved_publication_command,
      ${sql.raw(stockUnresolvedSql('d'))} as unresolved_stock_command,
      ${sql.raw(legacySyncPendingSql('d'))} as unresolved_legacy_sync,
      ${sql.raw(listingHasProtectingCampaignSql('d.listing_id'))} as campaign_protected,
      ${sql.raw(unendedScheduleSql('d', 'clock_timestamp()'))} as unended_schedule_count,
      (select count(*)::int from data_connections dc where dc.purpose = 'INVENTORY' and dc.is_active = true) as inventory_connection_count,
      (select dc.id::text from data_connections dc where dc.purpose = 'INVENTORY' and dc.is_active = true order by dc.id limit 1) as connection_id
    from listing_desired_states d
    join platform_listings pl on pl.id = d.listing_id
    join platform_accounts pa on pa.id = pl.account_id
    join products pr on pr.id = pl.product_id
    left join listing_remote_states r on r.listing_id = d.listing_id
    where d.listing_id = ${listingId}::uuid and pl.account_id = ${scope.accountId}::uuid
      and pa.environment = ${scope.environment} and pl.marketplace = 'allegro-hu'`)
  const row = first.rows[0] as Row | undefined
  if (!row) return null

  const connectionCount = Number(row.inventory_connection_count)
  const connectionId = connectionCount === 1 ? str(row.connection_id) : null
  let importRow: Row | undefined
  let itemRow: Row | undefined
  if (connectionId) {
    const latest = await database.execute(sql`
      select r.id::text as id, r.status as status, r.rows_imported as rows_imported,
        case when r.finished_at is null then null else (extract(epoch from (clock_timestamp() - r.finished_at)) * 1000)::float8 end as age_ms
      from inventory_import_runs r where r.connection_id = ${connectionId}::uuid
      order by r.started_at desc, r.created_at desc, r.id desc limit 1`)
    importRow = latest.rows[0] as Row | undefined
    const items = await database.execute(sql`
      select count(*)::int as items, coalesce(max(isi.stock), 0)::float8 as max_stock
      from inventory_source_items isi where isi.connection_id = ${connectionId}::uuid and isi.sku = ${String(row.sku)}`)
    itemRow = items.rows[0] as Row | undefined
  }

  return {
    listingId: String(row.listing_id), accountId: String(row.account_id), environment: String(row.environment), marketplace: String(row.marketplace),
    offerId: String(row.offer_id), sku: String(row.sku),
    archived: flag(row.archived), verifiedMissing: flag(row.verified_missing), siblingCount: Number(row.sibling_count),
    version: String(row.version),
    desiredStatus: str(row.desired_status), desiredStock: num(row.desired_stock),
    stockAutoPaused: flag(row.stock_auto_paused), stockLocked: flag(row.stock_locked), priceLocked: flag(row.price_locked), autoStockSync: flag(row.auto_stock_sync),
    intentSource: str(row.intent_source), intentId: str(row.intent_id), intentAtPresent: flag(row.intent_at_present),
    updatedBy: str(row.updated_by), updatedAt: str(row.updated_at),
    remoteStatus: str(row.remote_status), remoteStock: num(row.remote_stock), remoteLastSyncedAt: str(row.remote_last_synced_at), remoteAgeMs: num(row.remote_age_ms),
    manualEvidenceCount: Number(row.manual_evidence_count), unknownSourceCount: Number(row.unknown_source_count),
    latestPublicationEventId: str(row.latest_publication_event_id), latestStockEventId: str(row.latest_stock_event_id),
    unresolvedPublicationCommand: flag(row.unresolved_publication_command), unresolvedStockCommand: flag(row.unresolved_stock_command),
    unresolvedLegacySync: flag(row.unresolved_legacy_sync),
    campaignProtected: flag(row.campaign_protected), unendedScheduleCount: Number(row.unended_schedule_count),
    activeInventoryConnectionCount: connectionCount, connectionId,
    importRunId: str(importRow?.id), importStatus: str(importRow?.status), importRowsImported: num(importRow?.rows_imported), importAgeMs: num(importRow?.age_ms),
    sourceItemCount: Number(itemRow?.items ?? 0), sourceMaxStock: Number(itemRow?.max_stock ?? 0),
  }
}

/**
 * Pure decision. Every failing predicate is reported (dry-run shows all of them); a single
 * reason refuses. price_locked is deliberately NOT a predicate: it guards price writes only
 * (E2.2 does not use it either); it is recorded in the audit for visibility.
 */
export function decideLegacyAdoption(input: {
  facts: AdoptionFacts; sessionAccountId: string; sessionEnvironment: string; live: LiveOfferObservation | null; now: Date
}): LegacyAdoptionDecision {
  const { facts: f, live, now } = input
  const reasons = new Set<LegacyAdoptionReason>()
  if (f.accountId !== input.sessionAccountId || f.environment !== input.sessionEnvironment || f.marketplace !== 'allegro-hu') reasons.add('SCOPE_MISMATCH')
  if (f.archived) reasons.add('ARCHIVED')
  if (f.verifiedMissing) reasons.add('VERIFIED_MISSING')
  if (f.intentSource !== null || f.intentId !== null || f.intentAtPresent) reasons.add('NOT_LEGACY_INTENT')
  if (!f.stockAutoPaused) reasons.add('NOT_AUTO_PAUSED')
  if (f.desiredStatus !== 'ACTIVE') reasons.add('DESIRED_NOT_ACTIVE')
  if (f.desiredStock !== 0) reasons.add('DESIRED_STOCK_NOT_ZERO')
  if (!f.autoStockSync) reasons.add('AUTO_SYNC_OFF')
  if (f.stockLocked) reasons.add('STOCK_LOCKED')
  if (f.updatedBy !== 'COMMERCE_HUB_INVENTORY') reasons.add('LAST_WRITER_NOT_AUTOMATION')
  if (f.remoteStatus !== 'ACTIVE') reasons.add('REMOTE_NOT_ACTIVE')
  else if (f.remoteAgeMs === null || f.remoteAgeMs < 0 || f.remoteAgeMs > LEGACY_ADOPTION_REMOTE_MAX_AGE_MS) reasons.add('REMOTE_OBSERVATION_STALE')
  if (!live || live.httpStatus !== 200 || !live.complete) reasons.add('LIVE_OFFER_UNAVAILABLE')
  else {
    if (live.id !== f.offerId) reasons.add('LIVE_OFFER_MISMATCH')
    if (live.status !== 'ACTIVE') reasons.add('LIVE_OFFER_NOT_ACTIVE')
    const age = now.getTime() - live.observedAt.getTime()
    if (age < 0 || age > LEGACY_ADOPTION_LIVE_MAX_AGE_MS) reasons.add('LIVE_OBSERVATION_STALE')
  }
  if (f.manualEvidenceCount > 0) reasons.add('MANUAL_INTENT_EVIDENCE')
  if (f.unknownSourceCount > 0) reasons.add('JOURNAL_SOURCE_AMBIGUOUS')
  if (f.unresolvedPublicationCommand) reasons.add('UNRESOLVED_PUBLICATION_COMMAND')
  if (f.unresolvedStockCommand) reasons.add('UNRESOLVED_STOCK_COMMAND')
  if (f.unresolvedLegacySync) reasons.add('UNRESOLVED_LEGACY_SYNC')
  if (f.campaignProtected) reasons.add('CAMPAIGN_PROTECTED')
  if (f.unendedScheduleCount > 0) reasons.add('PRICE_SCHEDULE_PROTECTED')
  if (f.siblingCount !== 1) reasons.add('DUPLICATE_LISTING')
  if (f.activeInventoryConnectionCount > 1) reasons.add('MULTIPLE_INVENTORY_CONNECTIONS')
  else if (!f.connectionId) reasons.add('INVENTORY_CONNECTION_UNRESOLVED')
  else {
    if (!f.importRunId || !['SUCCESS', 'NO_CHANGE'].includes(f.importStatus ?? '') || !((f.importRowsImported ?? 0) > 0) || f.importAgeMs === null) reasons.add('IMPORT_NOT_COMPLETE')
    else if (f.importAgeMs < 0 || f.importAgeMs > ZERO_STOCK_IMPORT_MAX_AGE_MS) reasons.add('IMPORT_STALE')
    if (f.sourceMaxStock > 0) reasons.add('SOURCE_STOCK_POSITIVE')
  }
  const list = LEGACY_ADOPTION_REASONS.filter(reason => reasons.has(reason))
  return { verdict: list.length === 0 ? 'ADOPTABLE' : 'REFUSED', reasons: list }
}

/* ------------------------------ guarded write ------------------------------ */

type BatchResult = { rows: unknown[] }
async function batchWrite(database: Database, statements: readonly [unknown, unknown]): Promise<[BatchResult, BatchResult]> {
  const results = await (database as unknown as { batch: (queries: unknown[]) => Promise<BatchResult[]> }).batch([...statements])
  if (!Array.isArray(results) || results.length !== 2) throw new Error('LEGACY_ADOPTION_BATCH_RESULT_INVALID')
  return [results[0], results[1]]
}

/** Statement 1: lease row FOR UPDATE, then (lateral dependency) the desired row FOR UPDATE. Decides nothing. */
function lockLeaseThenDesired(database: Database, held: { name: string; owner: string }, listingId: string) {
  return database.execute(sql`
    select l.locked_until, dd.listing_id::text as listing_id
    from (select sl.locked_until from scheduler_leases sl
          where sl.name = ${held.name} and sl.owner_id = ${held.owner}::uuid for update) l
    join lateral (select d.listing_id from listing_desired_states d
          where d.listing_id = ${listingId}::uuid and l.locked_until is not null for update of d) dd on true`)
}

function heldLease(lease: PublicationLease, target: { accountId: string; listingId: string; offerId: string }) {
  const held = resolvePublicationLease(lease)
  if (!held || held.target.accountId !== target.accountId || held.target.listingId !== target.listingId || held.target.offerId !== target.offerId
    || held.name !== publicationLeaseName(held.target)) throw new Error('PUBLICATION_LEASE_INVALID')
  return held
}

export type LegacyAdoptionApplyInput = {
  scope: LegacyAdoptionScope
  /** Facts read INSIDE the lease; the version, import run, connection and remote observation are bound into the write. */
  facts: AdoptionFacts
  live: LiveOfferObservation
  actor: string
  decidedAt: Date
  /** Required, already validated reason of the operator attestation (stored in the audit). */
  attestationReason: string
}
export type LegacyAdoptionApplyResult = { applied: true; eventId: string; intentId: string } | { applied: false; reason: 'CAS_REJECTED' }

export async function applyLegacyAdoption(database: Database, lease: PublicationLease, input: LegacyAdoptionApplyInput): Promise<LegacyAdoptionApplyResult> {
  const { facts: f, scope } = input
  const attestationReason = normalizeAttestationReason(input.attestationReason)
  if (!attestationReason) throw new Error('ATTESTATION_REQUIRED')
  const held = heldLease(lease, { accountId: f.accountId, listingId: f.listingId, offerId: f.offerId })
  if (f.accountId !== scope.accountId || !f.connectionId || !f.importRunId || !f.remoteLastSyncedAt) return { applied: false, reason: 'CAS_REJECTED' }
  const staticMetadata = JSON.stringify({
    reason: LEGACY_ADOPTION_REASON, toolVersion: LEGACY_ADOPTION_TOOL_VERSION, actor: input.actor, decidedAt: input.decidedAt.toISOString(),
    accountId: f.accountId, environment: scope.environment, marketplace: 'allegro-hu', listingId: f.listingId, offerId: f.offerId, sku: f.sku,
    inventoryConnectionId: f.connectionId, importRunId: f.importRunId, reviewedVersion: f.version,
    // Forward-looking adoption only. Nothing here asserts historical ownership or Allegro task confirmation.
    operatorAttestation: { attested: true, reason: attestationReason, operator: input.actor, attestedAt: input.decidedAt.toISOString(), statement: LEGACY_ADOPTION_ATTESTATION_STATEMENT },
    auditLimitation: LEGACY_ADOPTION_AUDIT_LIMITATION,
    claims: { historicalOwnership: false, taskConfirmed: false, activateEvidence: false, endEvidence: false, forwardLookingAdoptionOnly: true },
    sourceStockEvidence: { sku: f.sku, itemCount: f.sourceItemCount, maxStock: f.sourceMaxStock, importStatus: f.importStatus, rowsImported: f.importRowsImported, importAgeMs: f.importAgeMs },
    remoteObservation: {
      persisted: { status: f.remoteStatus, stockAvailable: f.remoteStock, lastSyncedAt: f.remoteLastSyncedAt, ageMs: f.remoteAgeMs },
      live: { observedAt: input.live.observedAt.toISOString(), httpStatus: input.live.httpStatus, status: input.live.status, offerId: input.live.id },
    },
    journalEvidence: {
      manualIntentEvents: 0, unknownSourceEvents: 0, latestPublicationEventId: f.latestPublicationEventId, latestStockEventId: f.latestStockEventId,
      unresolvedPublicationCommand: false, unresolvedStockCommand: false, unresolvedLegacySync: false,
    },
    protectionChecks: { campaignProtected: false, unendedPriceSchedules: 0, stockLocked: false, priceLocked: f.priceLocked, priceLockPreserved: true },
  })
  const [, written] = await batchWrite(database, [
    lockLeaseThenDesired(database, held, f.listingId),
    database.execute(sql`
    with ts as materialized (select clock_timestamp() as t),
    target as materialized (
      select d.listing_id, gen_random_uuid() as new_intent_id,
        jsonb_build_object('stockAutoPaused', d.stock_auto_paused, 'desiredPublicationStatus', d.desired_publication_status::text,
          'desiredStock', d.desired_stock, 'publicationIntentSource', d.publication_intent_source, 'publicationIntentId', d.publication_intent_id,
          'publicationIntentAt', d.publication_intent_at, 'updatedBy', d.updated_by, 'updatedAt', d.updated_at,
          'stockLocked', d.stock_locked, 'priceLocked', d.price_locked, 'autoStockSync', d.auto_stock_sync) as previous
      from listing_desired_states d
      join platform_listings pl on pl.id = d.listing_id
      join platform_accounts pa on pa.id = pl.account_id
      where d.listing_id = ${f.listingId}::uuid
        and pl.account_id = ${f.accountId}::uuid and pl.marketplace = 'allegro-hu' and pa.environment = ${scope.environment}
        and pl.archived_at is null and pl.verified_missing_at is null and pl.external_listing_id = ${f.offerId}
        and to_jsonb(d)::text = ${f.version}
        and d.stock_auto_paused = true
        and d.publication_intent_source is null and d.publication_intent_id is null and d.publication_intent_at is null
        and d.desired_publication_status = 'ACTIVE' and d.desired_stock = 0
        and d.auto_stock_sync = true and d.stock_locked = false
        and d.updated_by = 'COMMERCE_HUB_INVENTORY'
        and exists (
          select 1 from listing_remote_states r
          where r.listing_id = d.listing_id and r.publication_status = 'ACTIVE'
            and r.last_synced_at = ${f.remoteLastSyncedAt}::timestamptz
            and r.last_synced_at >= (select t from ts) - (${Math.floor(LEGACY_ADOPTION_REMOTE_MAX_AGE_MS / 1000)}::int * interval '1 second')
            and r.last_synced_at <= (select t from ts)
        )
        and ${sql.raw(manualEvidenceSql('d'))} = 0
        and ${sql.raw(unknownSourceSql('d'))} = 0
        and not ${sql.raw(publicationUnresolvedSql('d'))}
        and not ${sql.raw(stockUnresolvedSql('d'))}
        and not ${sql.raw(legacySyncPendingSql('d'))}
        and not ${sql.raw(listingHasProtectingCampaignSql('d.listing_id'))}
        and ${sql.raw(unendedScheduleSql('d', '(select t from ts)'))} = 0
        and (select count(*) from platform_listings siblings
             where siblings.product_id = pl.product_id and siblings.account_id = pl.account_id and siblings.marketplace = pl.marketplace) = 1
        -- Inventory-source binding: the exact, single active INVENTORY connection; its LATEST import is the reviewed
        -- run, complete and fresh (E2.2 rules); no source item of the SKU has stock above zero.
        and (select count(*) from data_connections dc where dc.purpose = 'INVENTORY' and dc.is_active = true) = 1
        and exists (select 1 from data_connections dc where dc.id = ${f.connectionId}::uuid and dc.purpose = 'INVENTORY' and dc.is_active = true)
        and exists (select 1 from products pr where pr.id = pl.product_id and pr.sku = ${f.sku})
        and exists (
          select 1 from (
            select r.id, r.status, r.rows_imported, r.finished_at from inventory_import_runs r
            where r.connection_id = ${f.connectionId}::uuid
            order by r.started_at desc, r.created_at desc, r.id desc limit 1
          ) latest_import
          where latest_import.id = ${f.importRunId}::uuid
            and latest_import.status in ('SUCCESS', 'NO_CHANGE') and latest_import.rows_imported > 0 and latest_import.finished_at is not null
            and latest_import.finished_at <= (select t from ts)
            and latest_import.finished_at >= (select t from ts) - (${Math.floor(ZERO_STOCK_IMPORT_MAX_AGE_MS / 1000)}::int * interval '1 second')
        )
        and not exists (select 1 from inventory_source_items isi where isi.connection_id = ${f.connectionId}::uuid and isi.sku = ${f.sku} and isi.stock > 0)
        -- Lease ownership, evaluated post-lock on a fresh snapshot.
        and exists (select 1 from scheduler_leases sl where sl.name = ${held.name} and sl.owner_id = ${held.owner}::uuid
          and sl.locked_until > clock_timestamp())
    ),
    upd as (
      update listing_desired_states d set
        stock_auto_paused = false,
        publication_intent_source = 'AUTOMATIC',
        publication_intent_id = target.new_intent_id,
        publication_intent_at = (select t from ts),
        updated_by = 'COMMERCE_HUB_INVENTORY',
        updated_at = (select t from ts)
      from target where d.listing_id = target.listing_id
      returning d.listing_id, d.publication_intent_id::text as intent_id, to_jsonb(d)::text as new_version
    ),
    ins as (
      insert into allegro_change_events (listing_id, event_type, source, old_value, new_value, metadata_json, occurred_at)
      select upd.listing_id, ${LEGACY_ADOPTION_EVENT}, ${LEGACY_ADOPTION_SOURCE}, 'LEGACY_AUTO_PAUSED', 'ADOPTED_AUTOMATIC_INTENT',
        (${staticMetadata}::jsonb || jsonb_build_object('newIntentId', upd.intent_id, 'newVersion', upd.new_version, 'previous', target.previous,
          'newState', jsonb_build_object('stockAutoPaused', false, 'publicationIntentSource', 'AUTOMATIC', 'publicationIntentId', upd.intent_id)))::text,
        (select t from ts)
      from upd join target on target.listing_id = upd.listing_id
      returning id
    )
    select (select id::text from ins) as event_id, upd.intent_id as intent_id from upd`),
  ])
  const row = written.rows[0] as Row | undefined
  return row && row.event_id && row.intent_id ? { applied: true, eventId: String(row.event_id), intentId: String(row.intent_id) } : { applied: false, reason: 'CAS_REJECTED' }
}

/* ------------------------------ rollback ------------------------------ */

export type LegacyAdoptionRevertInput = {
  scope: LegacyAdoptionScope
  listingId: string
  offerId: string
  adoptionEventId: string
  /** Must equal the row version produced by the adoption (stored in the adoption event) AND the current row version. */
  expectedDesiredVersion: string
  actor: string
  decidedAt: Date
}
export type LegacyAdoptionRevertResult = { reverted: true; eventId: string } | { reverted: false; reason: 'CAS_REJECTED' }

/**
 * Compensating write (never a delete). Restores exactly the values recorded in the adoption
 * event ('previous': stock_auto_paused=true, NULL intent triple, updated_by) and journals
 * LEGACY_OWNERSHIP_ADOPTION_REVERTED. Restoring a NULL intent is acceptable because it only
 * returns to the recorded pre-adoption state (LEGACY_AUTO_PAUSED: no ownership claim, no new
 * privilege) and asserts nothing new. Refuses unless: the adoption event is this listing's
 * and not yet reverted; the row version equals the one the adoption produced (so the intent,
 * pause flag, desired state and locks are unchanged); no PUBLICATION_OPERATION, STOCK_OPERATION,
 * OWNERSHIP or PUBLICATION_INTENT event exists after the adoption; mapping and scope are
 * unchanged; the lease is held (post-lock).
 */
export async function revertLegacyAdoption(database: Database, lease: PublicationLease, input: LegacyAdoptionRevertInput): Promise<LegacyAdoptionRevertResult> {
  const held = heldLease(lease, { accountId: input.scope.accountId, listingId: input.listingId, offerId: input.offerId })
  const staticMetadata = JSON.stringify({
    reason: 'LEGACY_ADOPTION_ROLLED_BACK', toolVersion: LEGACY_ADOPTION_TOOL_VERSION, actor: input.actor, decidedAt: input.decidedAt.toISOString(),
    accountId: input.scope.accountId, environment: input.scope.environment, listingId: input.listingId, offerId: input.offerId,
    adoptionEventId: input.adoptionEventId, reviewedVersion: input.expectedDesiredVersion,
  })
  const [, written] = await batchWrite(database, [
    lockLeaseThenDesired(database, held, input.listingId),
    database.execute(sql`
    with ts as materialized (select clock_timestamp() as t),
    adoption as materialized (
      select e.id, e.occurred_at, e.metadata_json::jsonb as m from allegro_change_events e
      where e.id = ${input.adoptionEventId}::uuid and e.listing_id = ${input.listingId}::uuid
        and e.event_type = ${LEGACY_ADOPTION_EVENT} and e.source = ${LEGACY_ADOPTION_SOURCE}
        and e.metadata_json::jsonb ->> 'accountId' = ${input.scope.accountId}
        and e.metadata_json::jsonb ->> 'offerId' = ${input.offerId}
        and e.metadata_json::jsonb ->> 'newVersion' = ${input.expectedDesiredVersion}
        and not exists (select 1 from allegro_change_events x where x.listing_id = e.listing_id and x.event_type = ${LEGACY_ADOPTION_REVERT_EVENT}
          and x.metadata_json::jsonb ->> 'adoptionEventId' = e.id::text)
        and not exists (select 1 from allegro_change_events x where x.listing_id = e.listing_id
          and x.event_type in ('PUBLICATION_OPERATION', 'STOCK_OPERATION', 'OWNERSHIP', 'PUBLICATION_INTENT')
          and (x.occurred_at > e.occurred_at or (x.occurred_at = e.occurred_at and x.id <> e.id)))
    ),
    target as materialized (
      select d.listing_id, adoption.m as m, adoption.id as adoption_id
      from listing_desired_states d
      join platform_listings pl on pl.id = d.listing_id
      join platform_accounts pa on pa.id = pl.account_id
      cross join adoption
      where d.listing_id = ${input.listingId}::uuid
        and pl.account_id = ${input.scope.accountId}::uuid and pl.marketplace = 'allegro-hu' and pa.environment = ${input.scope.environment}
        and pl.archived_at is null and pl.external_listing_id = ${input.offerId}
        and to_jsonb(d)::text = ${input.expectedDesiredVersion}
        and d.publication_intent_source = 'AUTOMATIC' and d.publication_intent_id::text = adoption.m ->> 'newIntentId'
        and d.stock_auto_paused = false
        and exists (select 1 from scheduler_leases sl where sl.name = ${held.name} and sl.owner_id = ${held.owner}::uuid
          and sl.locked_until > clock_timestamp())
    ),
    upd as (
      update listing_desired_states d set
        stock_auto_paused = true,
        publication_intent_source = null, publication_intent_id = null, publication_intent_at = null,
        updated_by = target.m -> 'previous' ->> 'updatedBy',
        updated_at = (select t from ts)
      from target where d.listing_id = target.listing_id
      returning d.listing_id, to_jsonb(d)::text as new_version
    ),
    ins as (
      insert into allegro_change_events (listing_id, event_type, source, old_value, new_value, metadata_json, occurred_at)
      select upd.listing_id, ${LEGACY_ADOPTION_REVERT_EVENT}, ${LEGACY_ADOPTION_SOURCE}, 'ADOPTED_AUTOMATIC_INTENT', 'LEGACY_AUTO_PAUSED',
        (${staticMetadata}::jsonb || jsonb_build_object('restored', target.m -> 'previous', 'versionAfterRevert', upd.new_version,
          'revertedIntentId', target.m ->> 'newIntentId'))::text, (select t from ts)
      from upd join target on target.listing_id = upd.listing_id
      returning id
    )
    select (select id::text from ins) as event_id from upd`),
  ])
  const row = written.rows[0] as Row | undefined
  return row && row.event_id ? { reverted: true, eventId: String(row.event_id) } : { reverted: false, reason: 'CAS_REJECTED' }
}

/* ------------------------- dry run / confirm orchestration ------------------------- */

export type LegacyAdoptionPorts = {
  database: Database
  leases: PublicationLeaseStore
  scope: LegacyAdoptionScope
  /** Local account id of the authenticated Allegro session. */
  sessionAccountId: string
  /** Operator identity from the server auth context; never client-supplied. */
  actor: string
  now: () => Date
  /** READ-ONLY. GET /sale/product-offers/{offerId}. May throw. */
  fetchOffer: (offerId: string) => Promise<{ httpStatus: number | null; id: string | null; status: string | null; complete: boolean }>
}

async function observeLive(ports: LegacyAdoptionPorts, offerId: string): Promise<LiveOfferObservation | null> {
  try {
    const observation = await ports.fetchOffer(offerId)
    return { observedAt: ports.now(), httpStatus: observation.httpStatus, id: observation.id, status: observation.status, complete: observation.complete }
  } catch {
    return null
  }
}

export type LegacyAdoptionDryRun =
  | { kind: 'NOT_FOUND' }
  | { kind: 'DRY_RUN'; decision: LegacyAdoptionDecision; facts: AdoptionFacts; live: LiveOfferObservation | null
      binding: { listingId: string; expectedDesiredVersion: string; expectedImportRunId: string | null } }

/** Read-only: GET only, no lease, no local write. */
export async function dryRunLegacyAdoption(ports: LegacyAdoptionPorts, listingId: string): Promise<LegacyAdoptionDryRun> {
  const facts = await loadAdoptionFacts(ports.database, ports.scope, listingId)
  if (!facts) return { kind: 'NOT_FOUND' }
  const live = await observeLive(ports, facts.offerId)
  const decision = decideLegacyAdoption({ facts, sessionAccountId: ports.sessionAccountId, sessionEnvironment: ports.scope.environment, live, now: ports.now() })
  return { kind: 'DRY_RUN', decision, facts, live,
    binding: { listingId, expectedDesiredVersion: facts.version, expectedImportRunId: facts.importRunId } }
}

export type LegacyAdoptionConfirm =
  | { kind: 'APPLIED'; eventId: string; intentId: string }
  | { kind: 'REFUSED'; reason: 'VALIDATION' | 'ATTESTATION_REQUIRED' | 'NOT_FOUND' | 'LEASE_BUSY' | 'LEASE_LOST' | 'VERSION_CHANGED' | 'IMPORT_RUN_CHANGED' | 'NOT_ADOPTABLE' | 'CAS_REJECTED' | 'MAPPING_OR_SCOPE_CHANGED'
      reasons?: LegacyAdoptionReason[]; requiresNewDryRun?: boolean }

export type LegacyAdoptionRequest = { listingId: string; expectedDesiredVersion: string; expectedImportRunId: string; attestationReason: string }

/**
 * Confirm: publication lease first; inside it re-load the evidence, compare with the reviewed
 * version and import run, take a fresh live GET, decide, then ONE guarded write. No transaction
 * is open during the network call. Lease lost: no write.
 */
export async function confirmLegacyAdoption(ports: LegacyAdoptionPorts, request: LegacyAdoptionRequest): Promise<LegacyAdoptionConfirm> {
  const nonEmpty = (value: unknown) => typeof value === 'string' && value.length > 0
  if (!request || !nonEmpty(request.listingId) || !nonEmpty(request.expectedDesiredVersion) || !nonEmpty(request.expectedImportRunId)) return { kind: 'REFUSED', reason: 'VALIDATION' }
  const attestationReason = normalizeAttestationReason(request.attestationReason)
  if (!attestationReason) return { kind: 'REFUSED', reason: 'ATTESTATION_REQUIRED' }
  const preliminary = await loadAdoptionFacts(ports.database, ports.scope, request.listingId)
  if (!preliminary) return { kind: 'REFUSED', reason: 'NOT_FOUND' }
  const target = { accountId: preliminary.accountId, listingId: request.listingId, offerId: preliminary.offerId }
  try {
    const run = await withPublicationLease<LegacyAdoptionConfirm>(ports.leases, target, async (assertOwned, lease) => {
      await assertOwned()
      const facts = await loadAdoptionFacts(ports.database, ports.scope, request.listingId)
      if (!facts || facts.offerId !== target.offerId || facts.accountId !== target.accountId) return { kind: 'REFUSED', reason: 'MAPPING_OR_SCOPE_CHANGED', requiresNewDryRun: true }
      if (facts.version !== request.expectedDesiredVersion) return { kind: 'REFUSED', reason: 'VERSION_CHANGED', requiresNewDryRun: true }
      if (facts.importRunId !== request.expectedImportRunId) return { kind: 'REFUSED', reason: 'IMPORT_RUN_CHANGED', requiresNewDryRun: true }
      const live = await observeLive(ports, facts.offerId)
      await assertOwned()
      // Re-read after the network call: the write binds THESE facts.
      const fresh = await loadAdoptionFacts(ports.database, ports.scope, request.listingId)
      if (!fresh || fresh.version !== facts.version || fresh.importRunId !== facts.importRunId) return { kind: 'REFUSED', reason: 'VERSION_CHANGED', requiresNewDryRun: true }
      const decision = decideLegacyAdoption({ facts: fresh, sessionAccountId: ports.sessionAccountId, sessionEnvironment: ports.scope.environment, live, now: ports.now() })
      if (decision.verdict !== 'ADOPTABLE' || !live) return { kind: 'REFUSED', reason: 'NOT_ADOPTABLE', reasons: decision.reasons, requiresNewDryRun: true }
      const written = await applyLegacyAdoption(ports.database, lease, { scope: ports.scope, facts: fresh, live, actor: ports.actor, decidedAt: ports.now(), attestationReason })
      if (written.applied) return { kind: 'APPLIED', eventId: written.eventId, intentId: written.intentId }
      // Explain the rejection with a fresh read (the write itself reports only "no row").
      const after = await loadAdoptionFacts(ports.database, ports.scope, request.listingId)
      const why = after ? decideLegacyAdoption({ facts: after, sessionAccountId: ports.sessionAccountId, sessionEnvironment: ports.scope.environment, live, now: ports.now() }) : null
      return { kind: 'REFUSED', reason: 'CAS_REJECTED', ...(why && why.reasons.length ? { reasons: why.reasons } : {}), requiresNewDryRun: true }
    })
    return run ?? { kind: 'REFUSED', reason: 'LEASE_BUSY' }
  } catch (error) {
    if (error instanceof Error && error.message === 'PUBLICATION_LEASE_LOST') return { kind: 'REFUSED', reason: 'LEASE_LOST' }
    if (error instanceof Error && error.message === 'PUBLICATION_LEASE_INVALID') return { kind: 'REFUSED', reason: 'MAPPING_OR_SCOPE_CHANGED', requiresNewDryRun: true }
    throw error
  }
}

/** Rollback orchestration (module function; deliberately no endpoint): lease first, then the guarded compensating write. */
export async function revertLegacyAdoptionLocked(ports: Pick<LegacyAdoptionPorts, 'database' | 'leases' | 'scope' | 'actor' | 'now'>,
  input: Pick<LegacyAdoptionRevertInput, 'listingId' | 'adoptionEventId' | 'expectedDesiredVersion'>): Promise<LegacyAdoptionRevertResult | { reverted: false; reason: 'LEASE_BUSY' | 'NOT_FOUND' }> {
  const info = await ports.database.execute(sql`
    select pl.external_listing_id as offer_id from platform_listings pl
    where pl.id = ${input.listingId}::uuid and pl.account_id = ${ports.scope.accountId}::uuid and pl.marketplace = 'allegro-hu'`)
  const offerId = str((info.rows[0] as Row | undefined)?.offer_id)
  if (!offerId) return { reverted: false, reason: 'NOT_FOUND' }
  const run = await withPublicationLease<LegacyAdoptionRevertResult>(ports.leases, { accountId: ports.scope.accountId, listingId: input.listingId, offerId },
    async (assertOwned, lease) => {
      await assertOwned()
      return revertLegacyAdoption(ports.database, lease, { ...input, scope: ports.scope, offerId, actor: ports.actor, decidedAt: ports.now() })
    })
  return run ?? { reverted: false, reason: 'LEASE_BUSY' }
}
