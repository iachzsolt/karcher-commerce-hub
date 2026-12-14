/*
 * Campaign membership reconciliation (E2.3): turn a stale, protecting
 * listing_campaigns row of an ENDED campaign into FINISHED/DECLINED, but only
 * on positive, complete, scoped Allegro badge evidence, atomically with an
 * audit event, and only when explicitly invoked (admin route).
 *
 * All I/O is injected. This module must never be imported by schedulers.
 * It writes ONLY listing_campaigns.campaign_status / finish_retry_after /
 * last_synced_at / updated_at and one allegro_change_events row; it never
 * touches prices, stock, desired state or publication.
 */
import { sql } from 'drizzle-orm'
import type { createDatabase } from '@karcher-commerce-hub/database'
import {
  CAMPAIGN_RECONCILE_GRACE_MS,
  IN_FLIGHT_APPLICATION_STATUSES,
  IN_FLIGHT_CAMPAIGN_STATUSES,
  campaignMembershipProtectsSql,
  classifyCampaignMembership,
  isReconciliationCandidate,
  type CampaignMembershipClass,
} from './campaign-protection.js'

type Database = ReturnType<typeof createDatabase>

export class ValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ValidationError'
  }
}

/* ------------------------------------------------------------------ */
/* Evidence collection                                                 */
/* ------------------------------------------------------------------ */

export const BADGE_STATUSES = ['IN_VERIFICATION', 'WAITING_FOR_PUBLICATION', 'ACTIVE', 'FINISHED', 'DECLINED'] as const
export type BadgeStatus = typeof BADGE_STATUSES[number]
const NON_TERMINAL_BADGE_STATUSES: readonly string[] = ['IN_VERIFICATION', 'WAITING_FOR_PUBLICATION', 'ACTIVE']

export type ValidBadge = { offerId: string; campaignId: string; status: BadgeStatus }

export type BadgePageRequest = { offerId: string; offset: number; limit: number }
export type BadgePageResponse = { httpStatus: number; bodyText: string }

export type BadgeEvidence =
  | { ok: true; complete: true; pages: number; badges: ValidBadge[]; httpStatuses: number[] }
  | { ok: false; reason: string; httpStatuses: number[]; pages: number }

export type BadgeEvidenceDeps = {
  fetchPage(args: BadgePageRequest): Promise<BadgePageResponse>
  pageLimit?: number
  maxPages?: number
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const nonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0

export async function collectOfferBadgeEvidence(offerId: string, deps: BadgeEvidenceDeps): Promise<BadgeEvidence> {
  const httpStatuses: number[] = []
  let pages = 0
  const fail = (reason: string): BadgeEvidence => ({ ok: false, reason, httpStatuses, pages })
  if (typeof offerId !== 'string' || !/^[0-9]+$/.test(offerId)) return fail('INVALID_OFFER_ID')
  const limit = deps.pageLimit ?? 1000
  const maxPages = deps.maxPages ?? 10
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000 || !Number.isInteger(maxPages) || maxPages < 1) return fail('INVALID_PAGING')

  const badges: ValidBadge[] = []
  const seen = new Map<string, string>()
  for (let page = 0; page < maxPages; page++) {
    let response: BadgePageResponse
    try {
      response = await deps.fetchPage({ offerId, offset: page * limit, limit })
    } catch {
      return fail('REMOTE_REQUEST_FAILED')
    }
    pages++
    httpStatuses.push(response.httpStatus)
    if (response.httpStatus !== 200) return fail(`REMOTE_HTTP_${response.httpStatus}`)
    let parsed: unknown
    try {
      parsed = JSON.parse(response.bodyText)
    } catch {
      return fail('REMOTE_MALFORMED')
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.badges)) return fail('REMOTE_INCOMPLETE')
    if (parsed.badges.length > limit) return fail('REMOTE_MALFORMED')
    for (const raw of parsed.badges) {
      if (!isRecord(raw) || !isRecord(raw.offer) || !isRecord(raw.campaign) || !isRecord(raw.process) ||
        !nonEmptyString(raw.offer.id) || !nonEmptyString(raw.campaign.id) || !nonEmptyString(raw.process.status)) {
        return fail('REMOTE_MALFORMED_BADGE')
      }
      if (raw.offer.id !== offerId) return fail('REMOTE_SCOPE_MISMATCH')
      if (!(BADGE_STATUSES as readonly string[]).includes(raw.process.status)) return fail('REMOTE_UNKNOWN_STATUS')
      const key = `${raw.offer.id}:${raw.campaign.id}`
      const previous = seen.get(key)
      if (previous !== undefined && previous !== raw.process.status) return fail('REMOTE_INCONSISTENT')
      seen.set(key, raw.process.status)
      badges.push({ offerId: raw.offer.id, campaignId: raw.campaign.id, status: raw.process.status as BadgeStatus })
    }
    // The schema has no total count: only a short page proves completeness.
    if (parsed.badges.length < limit) return { ok: true, complete: true, pages, badges, httpStatuses }
  }
  return fail('REMOTE_PAGINATION_INCOMPLETE')
}

/* ------------------------------------------------------------------ */
/* Decision (pure)                                                     */
/* ------------------------------------------------------------------ */

export type ReconciliationMembership = {
  campaignStatus: string | null
  applicationStatus: string | null
  externalApplicationId: string | null
  applicationError: string | null
  retryCount: number | null
  validTo: Date | string | null
  externalCampaignId: string
  finishError: string | null
}

export type ReconciliationAction = 'FINISH' | 'DECLINE' | 'KEEP' | 'UNVERIFIED' | 'NOT_CANDIDATE'

export type ReconciliationDecision = {
  action: ReconciliationAction
  reason: string
  evidenceKind?: 'BADGE_ABSENT_AFTER_END' | 'BADGE_TERMINAL'
  bb42History: boolean
  matchingStatuses: string[]
}

const BB42_PATTERN = /"code"\s*:\s*"BB42"/

/**
 * Badge ABSENCE is authoritative only for rows whose badge was demonstrably
 * live (ACTIVE) or whose finish was already attempted (FINISHING /
 * FINISH_FAILED). For pre-badge rows (AWAITING_BADGE, IN_VERIFICATION,
 * WAITING_FOR_PUBLICATION, PREPARED, ...) a missing badge may just be
 * Allegro's publication lag, so absence is never evidence for them; only a
 * terminal matching badge can close them. Whitelist: fail closed.
 */
export const ABSENCE_ELIGIBLE_CAMPAIGN_STATUSES = ['ACTIVE', 'FINISHING', 'FINISH_FAILED'] as const

export function decideCampaignReconciliation(
  membership: ReconciliationMembership,
  evidence: BadgeEvidence,
  now: Date,
): ReconciliationDecision {
  const bb42History = membership.finishError != null && BB42_PATTERN.test(membership.finishError)
  const base = { bb42History, matchingStatuses: [] as string[] }
  if (!isReconciliationCandidate(membership, now)) return { ...base, action: 'NOT_CANDIDATE', reason: 'NOT_A_RECONCILIATION_CANDIDATE' }
  if (!evidence.ok) return { ...base, action: 'UNVERIFIED', reason: evidence.reason }
  const matchingStatuses = evidence.badges.filter(b => b.campaignId === membership.externalCampaignId).map(b => b.status)
  if (matchingStatuses.length === 0) {
    if (!(ABSENCE_ELIGIBLE_CAMPAIGN_STATUSES as readonly string[]).includes(membership.campaignStatus ?? '')) {
      return { ...base, action: 'UNVERIFIED', reason: 'BADGE_ABSENCE_NOT_AUTHORITATIVE_FOR_STATUS' }
    }
    return { action: 'FINISH', reason: 'CAMPAIGN_BADGE_ABSENT_AFTER_END', evidenceKind: 'BADGE_ABSENT_AFTER_END', bb42History, matchingStatuses }
  }
  if (matchingStatuses.some(status => NON_TERMINAL_BADGE_STATUSES.includes(status))) {
    return { action: 'KEEP', reason: 'REMOTE_BADGE_NOT_TERMINAL', bb42History, matchingStatuses }
  }
  if (matchingStatuses.every(status => status === 'DECLINED')) {
    return { action: 'DECLINE', reason: 'REMOTE_BADGE_DECLINED', evidenceKind: 'BADGE_TERMINAL', bb42History, matchingStatuses }
  }
  return { action: 'FINISH', reason: 'REMOTE_BADGE_FINISHED', evidenceKind: 'BADGE_TERMINAL', bb42History, matchingStatuses }
}

/* ------------------------------------------------------------------ */
/* Atomic apply                                                        */
/* ------------------------------------------------------------------ */

export type ReconciliationEvidenceSummary = {
  evidenceKind: string
  bb42History: boolean
  matchingStatuses: string[]
  pages: number
  httpStatuses: number[]
  badgeCountForOffer: number
  validTo: string | null
  externalApplicationId: string | null
}

export type ApplyCampaignReconciliationInput = {
  membershipId: string
  /** `to_jsonb(lc)::text` read before the evidence was fetched. */
  expectedVersion: string
  decision: Pick<ReconciliationDecision, 'action'>
  evidenceSummary: ReconciliationEvidenceSummary
  actor: string
}

const GRACE_INTERVAL = sql.raw(`interval '${CAMPAIGN_RECONCILE_GRACE_MS / 1000} seconds'`)
const sqlList = (values: readonly string[]) => sql.raw(values.map(v => `'${v}'`).join(', '))

/**
 * ONE data-modifying statement: the row lock + version CAS + candidate
 * predicate, the status update and the audit insert succeed or fail together.
 */
export async function applyCampaignReconciliation(
  database: Database,
  input: ApplyCampaignReconciliationInput,
): Promise<{ applied: boolean; eventId: string | null }> {
  if (input.decision.action !== 'FINISH' && input.decision.action !== 'DECLINE') {
    throw new Error(`Cannot apply reconciliation action ${input.decision.action}`)
  }
  const newStatus = input.decision.action === 'FINISH' ? 'FINISHED' : 'DECLINED'
  const metadata = JSON.stringify({
    reason: 'CAMPAIGN_RECONCILED',
    membershipId: input.membershipId,
    ...input.evidenceSummary,
    actor: input.actor,
    decidedAt: new Date().toISOString(),
  })
  // Anything other than explicit terminal-badge evidence is treated as the
  // absence path and re-checked against the whitelist inside the statement.
  const absenceGuard = input.evidenceSummary.evidenceKind === 'BADGE_TERMINAL'
    ? sql``
    : sql`and coalesce(lc.campaign_status, '') in (${sqlList(ABSENCE_ELIGIBLE_CAMPAIGN_STATUSES)})`
  const result = await database.execute(sql`
    with target as (
      select lc.* from listing_campaigns lc
      where lc.id = ${input.membershipId}::uuid
        and to_jsonb(lc) = ${input.expectedVersion}::jsonb
        and ${sql.raw(campaignMembershipProtectsSql('lc'))}
        and lc.external_application_id is not null
        and coalesce(lc.campaign_status, '') not in (${sqlList(IN_FLIGHT_CAMPAIGN_STATUSES)})
        and coalesce(lc.application_status, '') not in (${sqlList(IN_FLIGHT_APPLICATION_STATUSES)})
        and lc.valid_to <= clock_timestamp() - ${GRACE_INTERVAL}
        ${absenceGuard}
      for update
    ),
    upd as (
      update listing_campaigns lc set
        campaign_status = ${newStatus}::text,
        finish_retry_after = null,
        last_synced_at = clock_timestamp(),
        updated_at = clock_timestamp()
      from target
      where lc.id = target.id
        and to_jsonb(lc) = ${input.expectedVersion}::jsonb
      returning lc.id, lc.listing_id, target.campaign_status as old_status,
        lc.campaign_status as new_status, lc.external_campaign_id
    ),
    ins as (
      insert into allegro_change_events
        (listing_id, event_type, source, old_value, new_value, external_campaign_id, metadata_json, occurred_at)
      select listing_id, 'CAMPAIGN', 'CAMPAIGN_RECONCILIATION', old_status, new_status,
        external_campaign_id, ${metadata}::text, clock_timestamp()
      from upd
      returning id
    )
    select (select id::text from upd) as membership_id, (select id::text from ins) as event_id
  `)
  const row = result.rows[0] as { membership_id: string | null; event_id: string | null } | undefined
  const applied = Boolean(row?.membership_id && row?.event_id)
  return { applied, eventId: applied ? row!.event_id : null }
}

/* ------------------------------------------------------------------ */
/* Orchestrator                                                        */
/* ------------------------------------------------------------------ */

export type ReconcileDeps = {
  database: Database
  fetchPage: BadgeEvidenceDeps['fetchPage']
  pageLimit?: number
  maxPages?: number
}

export type ReconcileOptions = {
  membershipIds: string[]
  confirm: boolean
  accountId: string
  environment: string
  actor: string
  now?: () => Date
}

export type ReconcileItemResult = {
  membershipId: string
  status: 'OK' | 'OUT_OF_SCOPE' | 'ERROR'
  listingId: string | null
  sku: string | null
  offerId: string | null
  externalCampaignId: string | null
  campaignStatus: string | null
  classification: CampaignMembershipClass | null
  candidate: boolean
  decision: ReconciliationAction | null
  reason: string | null
  evidenceKind: string | null
  bb42History: boolean
  matchingStatuses: string[]
  pages: number
  httpStatuses: number[]
  applied: boolean
  eventId: string | null
  error?: string
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type LoadedMembership = ReconciliationMembership & {
  id: string
  listingId: string
  sku: string
  offerId: string
  version: string
  validToIso: string | null
}

async function loadScopedMembership(
  database: Database,
  membershipId: string,
  accountId: string,
  environment: string,
): Promise<LoadedMembership | null> {
  const result = await database.execute(sql`
    select lc.id::text as id, lc.listing_id::text as listing_id, lc.external_campaign_id,
      lc.campaign_status, lc.application_status, lc.external_application_id, lc.application_error,
      lc.retry_count, lc.finish_error,
      to_char(lc.valid_to at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as valid_to,
      to_jsonb(lc)::text as version,
      pl.external_listing_id as offer_id, pr.sku as sku
    from listing_campaigns lc
    join platform_listings pl on pl.id = lc.listing_id
    join platform_accounts pa on pa.id = pl.account_id
    join platforms p on p.id = pl.platform_id
    join products pr on pr.id = pl.product_id
    where lc.id = ${membershipId}::uuid
      and pl.account_id = ${accountId}::uuid
      and pl.marketplace = 'allegro-hu'
      and p.code = 'ALLEGRO'
      and pa.active = true
      and pa.environment = ${environment}
      and pl.archived_at is null
  `)
  const row = result.rows[0] as Record<string, unknown> | undefined
  if (!row) return null
  const validTo = (row.valid_to as string | null) ?? null
  return {
    id: row.id as string,
    listingId: row.listing_id as string,
    sku: row.sku as string,
    offerId: row.offer_id as string,
    version: row.version as string,
    externalCampaignId: row.external_campaign_id as string,
    campaignStatus: (row.campaign_status as string | null) ?? null,
    applicationStatus: (row.application_status as string | null) ?? null,
    externalApplicationId: (row.external_application_id as string | null) ?? null,
    applicationError: (row.application_error as string | null) ?? null,
    retryCount: row.retry_count == null ? null : Number(row.retry_count),
    finishError: (row.finish_error as string | null) ?? null,
    validTo,
    validToIso: validTo,
  }
}

function emptyResult(membershipId: string, status: ReconcileItemResult['status']): ReconcileItemResult {
  return {
    membershipId, status, listingId: null, sku: null, offerId: null, externalCampaignId: null, campaignStatus: null,
    classification: null, candidate: false, decision: null, reason: null, evidenceKind: null, bb42History: false,
    matchingStatuses: [], pages: 0, httpStatuses: [], applied: false, eventId: null,
  }
}

export async function reconcileCampaignMemberships(
  deps: ReconcileDeps,
  options: ReconcileOptions,
): Promise<ReconcileItemResult[]> {
  const ids = options.membershipIds
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 10) throw new ValidationError('Provide 1-10 explicit membership IDs')
  if (ids.some(id => typeof id !== 'string' || !UUID_PATTERN.test(id))) throw new ValidationError('Membership IDs must be UUIDs')
  if (new Set(ids.map(id => id.toLowerCase())).size !== ids.length) throw new ValidationError('Membership IDs must be unique')
  if (typeof options.confirm !== 'boolean') throw new ValidationError('confirm must be boolean')
  if (typeof options.accountId !== 'string' || !UUID_PATTERN.test(options.accountId)) throw new Error('A connected account is required')
  if (!options.environment) throw new Error('An environment is required')

  const results: ReconcileItemResult[] = []
  for (const membershipId of ids) {
    try {
      const membership = await loadScopedMembership(deps.database, membershipId, options.accountId, options.environment)
      if (!membership) {
        results.push(emptyResult(membershipId, 'OUT_OF_SCOPE'))
        continue
      }
      const now = options.now?.() ?? new Date()
      // Version is read BEFORE the evidence so any change during the remote
      // calls makes the apply a no-op.
      const classification = classifyCampaignMembership(membership)
      const candidate = isReconciliationCandidate(membership, now)
      let evidence: BadgeEvidence = { ok: false, reason: 'NOT_FETCHED', httpStatuses: [], pages: 0 }
      if (candidate) {
        evidence = await collectOfferBadgeEvidence(membership.offerId, {
          fetchPage: deps.fetchPage, pageLimit: deps.pageLimit, maxPages: deps.maxPages,
        })
      }
      const decision = decideCampaignReconciliation(membership, evidence, now)
      const item: ReconcileItemResult = {
        ...emptyResult(membershipId, 'OK'),
        listingId: membership.listingId,
        sku: membership.sku,
        offerId: membership.offerId,
        externalCampaignId: membership.externalCampaignId,
        campaignStatus: membership.campaignStatus,
        classification,
        candidate,
        decision: decision.action,
        reason: decision.reason,
        evidenceKind: decision.evidenceKind ?? null,
        bb42History: decision.bb42History,
        matchingStatuses: decision.matchingStatuses,
        pages: evidence.pages,
        httpStatuses: evidence.httpStatuses,
      }
      if (options.confirm && evidence.ok && (decision.action === 'FINISH' || decision.action === 'DECLINE')) {
        const applied = await applyCampaignReconciliation(deps.database, {
          membershipId,
          expectedVersion: membership.version,
          decision,
          evidenceSummary: {
            evidenceKind: decision.evidenceKind!,
            bb42History: decision.bb42History,
            matchingStatuses: decision.matchingStatuses,
            pages: evidence.pages,
            httpStatuses: evidence.httpStatuses,
            badgeCountForOffer: evidence.badges.length,
            validTo: membership.validToIso,
            externalApplicationId: membership.externalApplicationId,
          },
          actor: options.actor,
        })
        item.applied = applied.applied
        item.eventId = applied.eventId
        if (!applied.applied) item.reason = 'STALE_OR_NO_LONGER_ELIGIBLE'
      }
      results.push(item)
    } catch (error) {
      results.push({ ...emptyResult(membershipId, 'ERROR'), error: error instanceof Error ? error.message : 'Reconciliation failed' })
    }
  }
  return results
}
