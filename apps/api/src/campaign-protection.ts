/*
 * Single source of truth: does a listing_campaigns membership still protect its
 * listing (block automatic recovery / remediation END)?
 *
 * Classes, evaluated in this order:
 *   TERMINAL       - the campaign or the application is finished/declined.
 *   NOT_SUBMITTED  - definitively never sent to Allegro (no application id,
 *                    no dispatch retry, and a known pre-dispatch state).
 *   PROTECTING     - everything else (fail closed, including ambiguous rows).
 *
 * The TypeScript classifier and the SQL fragment are generated from the same
 * constants below and are proven equivalent by test/campaign-protection.pg.test.ts.
 * Time-independent: no now() anywhere in the classification.
 *
 * Known limitation (E2.3): ambiguous never-confirmed rows (SUBMITTING,
 * SUBMISSION_UNKNOWN, FAILED with any other error, retry_count > 0) keep
 * protecting and are NOT reconciliation candidates.
 */

export type CampaignMembershipClass = 'TERMINAL' | 'NOT_SUBMITTED' | 'PROTECTING'

export type CampaignMembershipRow = {
  campaignStatus: string | null | undefined
  applicationStatus: string | null | undefined
  externalApplicationId: string | null | undefined
  applicationError: string | null | undefined
  retryCount: number | null | undefined
}

export const TERMINAL_CAMPAIGN_STATUSES = ['FINISHED', 'DECLINED'] as const
export const TERMINAL_APPLICATION_STATUS = 'DECLINED'

/** Pre-dispatch application statuses ('' means NULL) with a pre-dispatch campaign status. */
export const NOT_SUBMITTED_APPLICATION_STATUSES = ['', 'PREPARED', 'SCHEDULED'] as const
export const NOT_SUBMITTED_CAMPAIGN_STATUSES = ['DRAFT', 'PREPARED'] as const

/** FAILED rows whose error proves the submission was never dispatched. */
export const PRE_DISPATCH_FAILURE_APPLICATION_STATUS = 'FAILED'
export const PRE_DISPATCH_FAILURE_ERROR_PREFIXES = [
  'Automatic submission stopped because the campaign period expired:',
  'Submission period already expired:',
] as const

/** A reconciliation candidate must have ended at least this long ago. */
export const CAMPAIGN_RECONCILE_GRACE_MS = 3_600_000
/** Application statuses that mean a dispatch is in flight (never reconcile those). */
export const IN_FLIGHT_APPLICATION_STATUSES = ['SUBMITTING', 'REQUESTED'] as const
export const IN_FLIGHT_CAMPAIGN_STATUSES = ['SUBMITTING'] as const

const has = (values: readonly string[], value: string) => values.includes(value)

export function classifyCampaignMembership(row: CampaignMembershipRow): CampaignMembershipClass {
  const campaignStatus = row.campaignStatus ?? ''
  const applicationStatus = row.applicationStatus ?? ''
  if (has(TERMINAL_CAMPAIGN_STATUSES, campaignStatus) || applicationStatus === TERMINAL_APPLICATION_STATUS) return 'TERMINAL'
  const neverSubmitted = row.externalApplicationId == null && (row.retryCount ?? 0) === 0 && (
    (has(NOT_SUBMITTED_APPLICATION_STATUSES, applicationStatus) && has(NOT_SUBMITTED_CAMPAIGN_STATUSES, campaignStatus)) ||
    (applicationStatus === PRE_DISPATCH_FAILURE_APPLICATION_STATUS &&
      PRE_DISPATCH_FAILURE_ERROR_PREFIXES.some(prefix => (row.applicationError ?? '').startsWith(prefix)))
  )
  return neverSubmitted ? 'NOT_SUBMITTED' : 'PROTECTING'
}

export const campaignMembershipProtects = (row: CampaignMembershipRow) => classifyCampaignMembership(row) === 'PROTECTING'

export type ReconciliationCandidateRow = CampaignMembershipRow & {
  validTo: Date | string | null | undefined
}

export function isReconciliationCandidate(row: ReconciliationCandidateRow, now: Date): boolean {
  if (classifyCampaignMembership(row) !== 'PROTECTING') return false
  if (row.externalApplicationId == null) return false
  if (has(IN_FLIGHT_CAMPAIGN_STATUSES, row.campaignStatus ?? '')) return false
  if (has(IN_FLIGHT_APPLICATION_STATUSES, row.applicationStatus ?? '')) return false
  if (row.validTo == null) return false
  const validTo = row.validTo instanceof Date ? row.validTo.getTime() : Date.parse(row.validTo)
  if (!Number.isFinite(validTo)) return false
  return validTo <= now.getTime() - CAMPAIGN_RECONCILE_GRACE_MS
}

const ALIAS_PATTERN = /^[a-z_][a-z0-9_]*$/
const EXPRESSION_PATTERN = /^[a-z_][a-z0-9_.]*$/

const literal = (value: string) => `'${value.replace(/'/g, "''")}'`
const literalList = (values: readonly string[]) => values.map(literal).join(', ')

/**
 * Raw SQL boolean over `<alias>.` listing_campaigns columns; true when the row
 * is PROTECTING. NULL-safe: never evaluates to NULL.
 */
export function campaignMembershipProtectsSql(alias: string): string {
  if (!ALIAS_PATTERN.test(alias)) throw new Error(`Invalid SQL alias: ${alias}`)
  const status = `coalesce(${alias}.campaign_status, '')`
  const application = `coalesce(${alias}.application_status, '')`
  const prefixes = PRE_DISPATCH_FAILURE_ERROR_PREFIXES
    .map(prefix => `coalesce(${alias}.application_error, '') like ${literal(`${prefix}%`)}`).join(' or ')
  const terminal = `(${status} in (${literalList(TERMINAL_CAMPAIGN_STATUSES)}) or ${application} = ${literal(TERMINAL_APPLICATION_STATUS)})`
  const neverSubmitted = `(${alias}.external_application_id is null and coalesce(${alias}.retry_count, 0) = 0 and (` +
    `(${application} in (${literalList(NOT_SUBMITTED_APPLICATION_STATUSES)}) and ${status} in (${literalList(NOT_SUBMITTED_CAMPAIGN_STATUSES)})) or ` +
    `(${application} = ${literal(PRE_DISPATCH_FAILURE_APPLICATION_STATUS)} and (${prefixes}))))`
  return `(not ${terminal} and not ${neverSubmitted})`
}

/** `exists (...)` over listing_campaigns for a trusted listing-id SQL expression. */
export function listingHasProtectingCampaignSql(listingIdExpr: string, alias = 'lc'): string {
  if (!EXPRESSION_PATTERN.test(listingIdExpr)) throw new Error(`Invalid SQL expression: ${listingIdExpr}`)
  if (!ALIAS_PATTERN.test(alias)) throw new Error(`Invalid SQL alias: ${alias}`)
  return `exists (select 1 from listing_campaigns ${alias} where ${alias}.listing_id = ${listingIdExpr} and ${campaignMembershipProtectsSql(alias)})`
}
