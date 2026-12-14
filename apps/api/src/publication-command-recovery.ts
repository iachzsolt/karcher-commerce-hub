/*
 * Stuck publication command recovery (E2.4 S1): PURE decision logic.
 *
 * A publication command (PUBLICATION_OPERATION journal, action END|ACTIVATE)
 * can stay ATTEMPTED/PENDING forever once Allegro no longer serves its task.
 * This module decides, from already-collected evidence, whether such a command
 * may be closed, and as what. The decision function (`decidePublicationRecovery`)
 * performs NO I/O (`now` is injected). The S2 section at the end adds the
 * guarded write, rollback and confirm orchestrator; all I/O there goes through
 * injected ports (database, task/offer fetchers, sleep, clock, lease store).
 * Nothing here is imported by any scheduler or route (S3 would add the route).
 *
 * Invariants encoded here:
 *  - A missing task alone never resolves a command.
 *  - Only a task that Allegro reports for exactly this command URL and this
 *    offer id may confirm SUCCESS/FAILED. Task state is never aged away.
 *  - REMOTE_STATE_ONLY resolution needs: age >= 72h, two 404 task lookups at
 *    least 30s apart, a fresh (<= 120s) complete offer read after both lookups
 *    whose status matches the command goal, an unchanged scope/version, a
 *    still-latest non-terminal command and a held lease.
 *  - REMOTE_STATE_ONLY evidence never confers ownership and never authorizes a
 *    publication. This module never confers ownership at all: for a confirmed
 *    task SUCCESS the EXISTING ownership predicates (intent binding, ATTEMPTED
 *    pairing, current intent, ...) alone decide ownership release.
 *  - There is no force/abandon mode.
 *
 * The time thresholds below are PROVISIONAL, deliberately conservative policy
 * choices of this project. They are not Allegro guarantees (Allegro documents
 * no task retention period that this code relies on).
 */
import { sql } from 'drizzle-orm'
import type { createDatabase } from '@karcher-commerce-hub/database'
import {
  PUBLICATION_LEASE_MS,
  PUBLICATION_TERMINAL_STATUSES,
  PUBLICATION_TERMINAL_STATUSES_SQL,
  resolvePublicationLease,
  withPublicationLease,
  type PublicationLease,
  type PublicationLeaseStore,
} from './allegro-publication-operation.js'

type Database = ReturnType<typeof createDatabase>

/** Below this age a command is simply too young to reason about without its task. */
export const RECOVERY_YOUNG_COMMAND_MS = 24 * 60 * 60 * 1000
/** Minimum age (from the earliest journal event) before absence of a task may be corroborated by the remote state. */
export const RECOVERY_MIN_COMMAND_AGE_MS = 72 * 60 * 60 * 1000
/** Minimum distance between the two TASK_NOT_FOUND observations. */
export const RECOVERY_MIN_LOOKUP_GAP_MS = 30_000
/** Maximum age of the offer observation at decision time. */
export const RECOVERY_OFFER_MAX_AGE_MS = 120_000
export const RECOVERY_TOOL_VERSION = 'E2.4-S1'

export type RecoveryAction = 'END' | 'ACTIVATE'
export const RECOVERY_ACTIONS: readonly RecoveryAction[] = ['END', 'ACTIVATE']

/** Journal states in which a command is closed (mirrors the executor / ownership SQL). */
export const RECOVERY_TERMINAL_JOURNAL_STATES: readonly string[] = PUBLICATION_TERMINAL_STATUSES
/** States this module may close. */
export const RECOVERY_NON_TERMINAL_JOURNAL_STATES: readonly string[] = ['ATTEMPTED', 'PENDING']
/** Task statuses meaning "Allegro is still working on it". Provisional: Allegro's full enum is not asserted. */
export const RECOVERY_NON_TERMINAL_TASK_STATUSES: readonly string[] = ['NEW', 'PENDING', 'PROCESSING', 'IN_PROGRESS', 'RUNNING', 'QUEUED']
/** Offer publication statuses this module understands (same set the store persists). */
export const RECOVERY_KNOWN_OFFER_STATUSES: readonly string[] = ['ACTIVE', 'ACTIVATING', 'INACTIVE', 'ENDED']

export type RecoveryVerdict =
  | 'TASK_CONFIRMED_SUCCESS'
  | 'TASK_CONFIRMED_FAILED'
  | 'STILL_PROCESSING'
  | 'RESOLVED_REMOTE_STATE_ONLY'
  | 'REMOTE_CONTRADICTS'
  | 'AMBIGUOUS'
  | 'UNRESOLVED'

export const RECOVERY_REASONS = [
  // verdict-carrying reasons
  'TASK_REPORTED_SUCCESS',
  'TASK_REPORTED_FAILED',
  'TASK_NON_TERMINAL',
  'TASK_ABSENT_REMOTE_MATCHES_GOAL',
  'TASK_ABSENT_REMOTE_OPPOSITE_TO_GOAL',
  // UNRESOLVED: the command cannot even be evaluated (scope / state guards)
  'UNSUPPORTED_ACTION',
  'ACCOUNT_MISMATCH',
  'LISTING_MISMATCH',
  'OFFER_MISMATCH',
  'COMMAND_MISMATCH',
  'INTENT_MISMATCH',
  'TASK_COMMAND_MISMATCH',
  'LISTING_ARCHIVED',
  'COMMAND_ALREADY_TERMINAL',
  'COMMAND_SUPERSEDED',
  'LATEST_EVENT_CHANGED',
  'DESIRED_VERSION_CHANGED',
  'LEASE_NOT_HELD',
  'LEASE_EXPIRED',
  'INVALID_EVIDENCE_TIME',
  // AMBIGUOUS: evidence is insufficient or untrustworthy
  'NO_TASK_EVIDENCE',
  'TASK_AUTH_401',
  'TASK_AUTH_403',
  'TASK_RATE_LIMITED',
  'TASK_UPSTREAM_ERROR',
  'TASK_HTTP_UNEXPECTED',
  'TASK_NETWORK_ERROR',
  'TASK_TIMEOUT',
  'MALFORMED_TASK_RESPONSE',
  'UNKNOWN_TASK_STATUS',
  'TASK_CONFLICTING',
  'TASK_OFFER_MISMATCH',
  'TASK_LIST_EMPTY',
  'COMMAND_TOO_YOUNG',
  'COMMAND_BELOW_RESOLUTION_AGE',
  'SINGLE_404_ONLY',
  'LOOKUPS_TOO_CLOSE',
  'NO_OFFER_OBSERVATION',
  'OFFER_READ_STALE',
  'OFFER_READ_BEFORE_TASK_LOOKUPS',
  'OFFER_AUTH_FAILED',
  'OFFER_NOT_FOUND',
  'OFFER_RATE_LIMITED',
  'OFFER_UPSTREAM_ERROR',
  'OFFER_HTTP_UNEXPECTED',
  'OFFER_NETWORK_ERROR',
  'OFFER_TIMEOUT',
  'OFFER_PARTIAL',
  'OFFER_ID_MISMATCH',
  'OFFER_STATUS_UNKNOWN',
  'OFFER_ACTIVATING',
] as const
export type RecoveryReason = typeof RECOVERY_REASONS[number]

/** What the command looked like in the journal at decision time (re-read inside the lease on confirm). */
export type RecoveryCommandFacts = {
  accountId: string
  listingId: string
  offerId: string
  commandId: string
  action: string
  /** The command's own intent (null for legacy / pre-journal commands). */
  intentId: string | null
  /** Earliest PUBLICATION_OPERATION event of the command (age is measured from here). */
  firstEventAt: Date
  /** Id of the latest PUBLICATION_OPERATION event of the offer. */
  latestEventId: string
  latestEventNewValue: string
  /** commandId of that latest event; must equal commandId (otherwise the command is superseded). */
  latestEventCommandId: string
  /** to_jsonb(listing_desired_states)::text at decision time. */
  desiredVersion: string
  listingArchived: boolean
}

/** What the operator reviewed in the dry-run; confirm must re-verify every field. */
export type RecoveryReviewed = {
  accountId: string
  listingId: string
  offerId: string
  commandId: string
  intentId: string | null
  expectedLatestEventId: string
  expectedDesiredVersion: string
}

export type ParsedTask = { offerId: string | null; status: string | null }
export type TaskObservation = {
  at: Date
  /** The command id of the URL that was queried. */
  commandId: string
  result:
    | { kind: 'HTTP'; httpStatus: number; /** 200 only: null/undefined = body could not be parsed */ tasks?: ParsedTask[] | null; /** Informational (429): the Retry-After header value, if any. */ retryAfter?: string | null }
    | { kind: 'TRANSPORT'; error: 'TIMEOUT' | 'NETWORK' }
}
export type OfferObservation = {
  at: Date
  httpStatus: number | null
  transportError?: 'TIMEOUT' | 'NETWORK'
  id: string | null
  status: string | null
  /** The read returned a complete offer document (not a partial/paged/truncated one). */
  complete: boolean
  /** Informational (429): the Retry-After header value, if any. */
  retryAfter?: string | null
}
export type RecoveryLease = 'NOT_REQUIRED' | { held: boolean; expiresAt: Date | null }

export type RecoveryInput = {
  now: Date
  facts: RecoveryCommandFacts
  reviewed: RecoveryReviewed
  /** Local account id of the authenticated Allegro session. */
  sessionAccountId: string
  taskObservations: readonly TaskObservation[]
  offer: OfferObservation | null
  lease: RecoveryLease
}

export type RecoveryEvidenceKind = 'ALLEGRO_TASK_SUCCESS' | 'ALLEGRO_TASK_FAILED' | 'REMOTE_STATE_ONLY'

export type RecoveryDecision = {
  verdict: RecoveryVerdict
  reason: RecoveryReason
  detail: string | null
  commandAgeMs: number | null
  /** Journal evidence kind a later writer may record; null unless the verdict closes the command. */
  evidenceKind: RecoveryEvidenceKind | null
  /** This module never confers ownership. For TASK_CONFIRMED_SUCCESS the existing ownership predicates decide. */
  /**
   * True only for a task-confirmed SUCCESS: such a row satisfies the SUCCESS + ALLEGRO_TASK_SUCCESS
   * predicates, so the EXISTING ownership predicates MAY later release ownership (intent binding,
   * ATTEMPTED pairing, fresh observation ... still apply). False for every other verdict.
   */
  mayEnableOwnershipPredicates: boolean
  /** This module never releases ownership or clears stock_auto_paused itself. Always false. */
  ownershipReleased: false
  /** A recovery decision never authorizes a publication command by itself. */
  authorizesPublication: false
  ownershipDecidedBy: 'EXISTING_PREDICATES' | 'NONE'
}

const goalMatches = (action: RecoveryAction, status: string) =>
  action === 'END' ? status === 'INACTIVE' || status === 'ENDED' : status === 'ACTIVE'

const oppositeOf = (action: RecoveryAction, status: string) =>
  action === 'END' ? status === 'ACTIVE' || status === 'ACTIVATING' : status === 'INACTIVE' || status === 'ENDED'

export function recoveryCommandAgeMs(facts: Pick<RecoveryCommandFacts, 'firstEventAt'>, now: Date): number {
  return now.getTime() - facts.firstEventAt.getTime()
}

/** Raw parse of a 200 task-list body. Anything that is not exactly the expected shape is malformed (null). */
export function parseTaskListBody(body: unknown): ParsedTask[] | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null
  const tasks = (body as { tasks?: unknown }).tasks
  if (!Array.isArray(tasks)) return null
  const parsed: ParsedTask[] = []
  for (const task of tasks) {
    if (typeof task !== 'object' || task === null || Array.isArray(task)) return null
    const offer = (task as { offer?: unknown }).offer
    const offerId = typeof offer === 'object' && offer !== null && typeof (offer as { id?: unknown }).id === 'string'
      ? (offer as { id: string }).id : null
    const status = typeof (task as { status?: unknown }).status === 'string' ? (task as { status: string }).status : null
    parsed.push({ offerId, status })
  }
  return parsed
}

function decision(verdict: RecoveryVerdict, reason: RecoveryReason, ageMs: number | null, detail: string | null = null,
  evidenceKind: RecoveryEvidenceKind | null = null): RecoveryDecision {
  return {
    verdict, reason, detail, commandAgeMs: ageMs, evidenceKind,
    mayEnableOwnershipPredicates: verdict === 'TASK_CONFIRMED_SUCCESS', ownershipReleased: false, authorizesPublication: false,
    ownershipDecidedBy: verdict === 'TASK_CONFIRMED_SUCCESS' ? 'EXISTING_PREDICATES' : 'NONE',
  }
}

/** Guards that must hold before any evidence is looked at. Returns a refusal or null. */
function guardRefusal(input: RecoveryInput, ageMs: number): { reason: RecoveryReason; detail?: string } | null {
  const { facts, reviewed, now } = input
  if (!RECOVERY_ACTIONS.includes(facts.action as RecoveryAction)) return { reason: 'UNSUPPORTED_ACTION', detail: facts.action }
  if (facts.accountId !== reviewed.accountId || facts.accountId !== input.sessionAccountId) return { reason: 'ACCOUNT_MISMATCH' }
  if (facts.listingId !== reviewed.listingId) return { reason: 'LISTING_MISMATCH' }
  if (facts.offerId !== reviewed.offerId) return { reason: 'OFFER_MISMATCH' }
  if (facts.commandId !== reviewed.commandId) return { reason: 'COMMAND_MISMATCH' }
  if (facts.intentId !== reviewed.intentId) return { reason: 'INTENT_MISMATCH' }
  if (facts.listingArchived) return { reason: 'LISTING_ARCHIVED' }
  if (RECOVERY_TERMINAL_JOURNAL_STATES.includes(facts.latestEventNewValue)) return { reason: 'COMMAND_ALREADY_TERMINAL', detail: facts.latestEventNewValue }
  if (!RECOVERY_NON_TERMINAL_JOURNAL_STATES.includes(facts.latestEventNewValue)) return { reason: 'COMMAND_ALREADY_TERMINAL', detail: `UNKNOWN_STATE:${facts.latestEventNewValue}` }
  if (facts.latestEventCommandId !== facts.commandId) return { reason: 'COMMAND_SUPERSEDED' }
  if (facts.latestEventId !== reviewed.expectedLatestEventId) return { reason: 'LATEST_EVENT_CHANGED' }
  if (facts.desiredVersion !== reviewed.expectedDesiredVersion) return { reason: 'DESIRED_VERSION_CHANGED' }
  if (input.lease !== 'NOT_REQUIRED') {
    if (!input.lease.held) return { reason: 'LEASE_NOT_HELD' }
    if (!input.lease.expiresAt || input.lease.expiresAt.getTime() <= now.getTime()) return { reason: 'LEASE_EXPIRED' }
  }
  const first = facts.firstEventAt.getTime()
  if (Number.isNaN(first) || ageMs < 0) return { reason: 'INVALID_EVIDENCE_TIME', detail: 'firstEventAt in the future' }
  for (const task of input.taskObservations) {
    if (task.commandId !== facts.commandId) return { reason: 'TASK_COMMAND_MISMATCH' }
    const t = task.at.getTime()
    if (Number.isNaN(t) || t > now.getTime() || t < first) return { reason: 'INVALID_EVIDENCE_TIME', detail: 'task observation outside [firstEventAt, now]' }
  }
  if (input.offer) {
    const t = input.offer.at.getTime()
    if (Number.isNaN(t) || t > now.getTime() || t < first) return { reason: 'INVALID_EVIDENCE_TIME', detail: 'offer observation outside [firstEventAt, now]' }
  }
  return null
}

/**
 * Pure verdict. Never throws for bad evidence: anything not positively proven
 * ends in UNRESOLVED/AMBIGUOUS with a precise reason.
 */
export function decidePublicationRecovery(input: RecoveryInput): RecoveryDecision {
  const { facts, now } = input
  const ageMs = recoveryCommandAgeMs(facts, now)
  const refusal = guardRefusal(input, ageMs)
  if (refusal) return decision('UNRESOLVED', refusal.reason, Number.isNaN(ageMs) ? null : ageMs, refusal.detail ?? null)
  const action = facts.action as RecoveryAction

  // ---- Task evidence that names exactly our offer on exactly our command URL.
  const ours: Array<{ status: string | null }> = []
  let foreign = 0
  let emptyLists = 0
  let malformed = 0
  const notFound: Date[] = []
  let httpError: RecoveryReason | null = null
  for (const obs of input.taskObservations) {
    if (obs.result.kind === 'TRANSPORT') {
      httpError ??= obs.result.error === 'TIMEOUT' ? 'TASK_TIMEOUT' : 'TASK_NETWORK_ERROR'
      continue
    }
    const { httpStatus, tasks } = obs.result
    if (httpStatus === 404) { notFound.push(obs.at); continue }
    if (httpStatus === 200) {
      if (!tasks) { malformed++; continue }
      if (tasks.some(task => task.offerId === null || task.status === null)) { malformed++; continue }
      if (tasks.length === 0) { emptyLists++; continue }
      const mine = tasks.filter(task => task.offerId === facts.offerId)
      if (mine.length === 0) { foreign++; continue }
      ours.push(...mine)
      continue
    }
    httpError ??= httpStatus === 401 ? 'TASK_AUTH_401' : httpStatus === 403 ? 'TASK_AUTH_403' : httpStatus === 429 ? 'TASK_RATE_LIMITED'
      : httpStatus >= 500 && httpStatus <= 599 ? 'TASK_UPSTREAM_ERROR' : 'TASK_HTTP_UNEXPECTED'
  }

  const success = ours.filter(task => task.status === 'SUCCESS').length
  const failed = ours.filter(task => task.status === 'FAIL' || task.status === 'FAILED').length
  if (success && failed) return decision('AMBIGUOUS', 'TASK_CONFLICTING', ageMs)
  if (success) return decision('TASK_CONFIRMED_SUCCESS', 'TASK_REPORTED_SUCCESS', ageMs, null, 'ALLEGRO_TASK_SUCCESS')
  if (failed) return decision('TASK_CONFIRMED_FAILED', 'TASK_REPORTED_FAILED', ageMs, null, 'ALLEGRO_TASK_FAILED')
  const others = ours.filter(task => task.status !== null)
  if (others.some(task => RECOVERY_NON_TERMINAL_TASK_STATUSES.includes(task.status as string))) {
    return decision('STILL_PROCESSING', 'TASK_NON_TERMINAL', ageMs)
  }
  if (others.length) return decision('AMBIGUOUS', 'UNKNOWN_TASK_STATUS', ageMs, others[0].status)

  // ---- No task proves anything. Absence may only be corroborated, never decide.
  if (ageMs < RECOVERY_YOUNG_COMMAND_MS) return decision('AMBIGUOUS', 'COMMAND_TOO_YOUNG', ageMs)
  if (ageMs < RECOVERY_MIN_COMMAND_AGE_MS) return decision('AMBIGUOUS', 'COMMAND_BELOW_RESOLUTION_AGE', ageMs)
  if (httpError) return decision('AMBIGUOUS', httpError, ageMs)
  if (malformed) return decision('AMBIGUOUS', 'MALFORMED_TASK_RESPONSE', ageMs)
  if (foreign) return decision('AMBIGUOUS', 'TASK_OFFER_MISMATCH', ageMs)
  // A 200 with an empty task list is NOT treated as absence: only an explicit 404 is.
  if (emptyLists) return decision('AMBIGUOUS', 'TASK_LIST_EMPTY', ageMs)
  if (notFound.length === 0) return decision('AMBIGUOUS', 'NO_TASK_EVIDENCE', ageMs)
  if (notFound.length === 1) return decision('AMBIGUOUS', 'SINGLE_404_ONLY', ageMs)
  const times = notFound.map(at => at.getTime())
  const firstLookup = Math.min(...times)
  const lastLookup = Math.max(...times)
  if (lastLookup - firstLookup < RECOVERY_MIN_LOOKUP_GAP_MS) return decision('AMBIGUOUS', 'LOOKUPS_TOO_CLOSE', ageMs)

  // ---- Fresh, complete, scoped offer read taken after both lookups.
  const offer = input.offer
  if (!offer) return decision('AMBIGUOUS', 'NO_OFFER_OBSERVATION', ageMs)
  if (offer.transportError) return decision('AMBIGUOUS', offer.transportError === 'TIMEOUT' ? 'OFFER_TIMEOUT' : 'OFFER_NETWORK_ERROR', ageMs)
  const http = offer.httpStatus
  if (http !== 200) {
    const reason: RecoveryReason = http === 401 || http === 403 ? 'OFFER_AUTH_FAILED' : http === 404 ? 'OFFER_NOT_FOUND' : http === 429 ? 'OFFER_RATE_LIMITED'
      : http !== null && http >= 500 && http <= 599 ? 'OFFER_UPSTREAM_ERROR' : 'OFFER_HTTP_UNEXPECTED'
    return decision('AMBIGUOUS', reason, ageMs, http === null ? null : String(http))
  }
  if (!offer.complete || offer.id === null || offer.status === null) return decision('AMBIGUOUS', 'OFFER_PARTIAL', ageMs)
  if (offer.id !== facts.offerId) return decision('AMBIGUOUS', 'OFFER_ID_MISMATCH', ageMs)
  if (now.getTime() - offer.at.getTime() > RECOVERY_OFFER_MAX_AGE_MS) return decision('AMBIGUOUS', 'OFFER_READ_STALE', ageMs)
  if (offer.at.getTime() < lastLookup) return decision('AMBIGUOUS', 'OFFER_READ_BEFORE_TASK_LOOKUPS', ageMs)
  if (!RECOVERY_KNOWN_OFFER_STATUSES.includes(offer.status)) return decision('AMBIGUOUS', 'OFFER_STATUS_UNKNOWN', ageMs, offer.status)
  if (offer.status === 'ACTIVATING') return decision('AMBIGUOUS', 'OFFER_ACTIVATING', ageMs)
  if (goalMatches(action, offer.status)) {
    return decision('RESOLVED_REMOTE_STATE_ONLY', 'TASK_ABSENT_REMOTE_MATCHES_GOAL', ageMs, offer.status, 'REMOTE_STATE_ONLY')
  }
  if (oppositeOf(action, offer.status)) return decision('REMOTE_CONTRADICTS', 'TASK_ABSENT_REMOTE_OPPOSITE_TO_GOAL', ageMs, offer.status)
  return decision('AMBIGUOUS', 'OFFER_STATUS_UNKNOWN', ageMs, offer.status)
}

/* ------------------------------------------------------------------ */
/* Journal representation PROPOSAL (not wired; see S1 report, part B)   */
/* ------------------------------------------------------------------ */

/** Proposed distinct terminal journal value for a remote-state-only closure (needs S2-approved consumer changes). */
export const RECOVERY_DISTINCT_TERMINAL_VALUE = 'RESOLVED_REMOTE_STATE_ONLY'
export const RECOVERY_JOURNAL_SOURCE = 'COMMERCE_HUB_PUBLICATION_RECOVERY'
export type RecoveryJournalRepresentation = 'DISTINCT_TERMINAL' | 'SUCCESS_WITH_REMOTE_STATE_ONLY'
export type RecoveryJournalProposal = {
  source: typeof RECOVERY_JOURNAL_SOURCE
  action: RecoveryAction
  newValue: string
  commandEvidence: RecoveryEvidenceKind
  reason: string
}

/** Maps a closing verdict to the journal row a later (S2) writer would insert; null for every non-closing verdict. */
export function proposeRecoveryJournalEntry(decided: RecoveryDecision, action: RecoveryAction,
  representation: RecoveryJournalRepresentation): RecoveryJournalProposal | null {
  const base = { source: RECOVERY_JOURNAL_SOURCE, action } as const
  if (decided.verdict === 'TASK_CONFIRMED_SUCCESS') return { ...base, newValue: 'SUCCESS', commandEvidence: 'ALLEGRO_TASK_SUCCESS', reason: 'COMMAND_RECOVERED' }
  if (decided.verdict === 'TASK_CONFIRMED_FAILED') return { ...base, newValue: 'FAILED', commandEvidence: 'ALLEGRO_TASK_FAILED', reason: 'ALLEGRO_TASK_FAILED' }
  if (decided.verdict === 'RESOLVED_REMOTE_STATE_ONLY') {
    return { ...base, newValue: representation === 'DISTINCT_TERMINAL' ? RECOVERY_DISTINCT_TERMINAL_VALUE : 'SUCCESS',
      commandEvidence: 'REMOTE_STATE_ONLY', reason: 'COMMAND_RECOVERED_REMOTE_STATE_ONLY' }
  }
  return null
}

/* ------------------------------------------------------------------ */
/* S2: scoped load, guarded write, rollback, confirm orchestrator       */
/* ------------------------------------------------------------------ */

type Row = Record<string, unknown>
const text = (value: unknown): string | null => typeof value === 'string' ? value : null

export type RecoveryScope = { accountId: string; environment: string }
export type RecoveryRequest = {
  listingId: string
  commandId: string
  /** Taken from the dry-run response; re-verified by the server, never trusted. */
  expectedLatestEventId: string
  expectedDesiredVersion: string
  /** MANDATORY: refuse when the fresh verdict differs from the one the operator reviewed (needs a new dry run). */
  expectedVerdict: RecoveryVerdict
}

/** Scoped, read-only load of one command's journal facts (null: not found in scope). */
export async function loadScopedRecoveryCommand(database: Database, scope: RecoveryScope,
  listingId: string, commandId: string): Promise<RecoveryCommandFacts | null> {
  const result = await database.execute(sql`
    select pl.external_listing_id as offer_id, pl.account_id::text as account_id, (pl.archived_at is not null) as archived,
      to_jsonb(d)::text as version,
      latest.id::text as latest_id, latest.new_value as latest_new_value, latest.m ->> 'commandId' as latest_command_id,
      fst.old_value as action, fst.m ->> 'intentId' as intent_id, fst.m ->> 'accountId' as command_account_id,
      (extract(epoch from fst.occurred_at) * 1000)::float8 as first_ms
    from platform_listings pl
    join platform_accounts pa on pa.id = pl.account_id
    join listing_desired_states d on d.listing_id = pl.id
    left join lateral (
      select e.id, e.new_value, e.metadata_json::jsonb as m from allegro_change_events e
      where e.listing_id = pl.id and e.event_type = 'PUBLICATION_OPERATION'
        and e.metadata_json::jsonb ->> 'offerId' = pl.external_listing_id
      order by e.occurred_at desc, e.id desc limit 1
    ) latest on true
    join lateral (
      select e.old_value, e.occurred_at, e.metadata_json::jsonb as m from allegro_change_events e
      where e.listing_id = pl.id and e.event_type = 'PUBLICATION_OPERATION'
        and e.metadata_json::jsonb ->> 'commandId' = ${commandId}
      order by e.occurred_at asc, e.id asc limit 1
    ) fst on true
    where pl.id = ${listingId}::uuid and pl.account_id = ${scope.accountId}::uuid
      and pl.marketplace = 'allegro-hu' and pa.environment = ${scope.environment}`)
  const row = result.rows[0] as Row | undefined
  if (!row) return null
  return {
    accountId: text(row.command_account_id) ?? String(row.account_id),
    listingId,
    offerId: String(row.offer_id),
    commandId,
    action: text(row.action) ?? '',
    intentId: text(row.intent_id),
    firstEventAt: new Date(Number(row.first_ms)),
    latestEventId: text(row.latest_id) ?? '',
    latestEventNewValue: text(row.latest_new_value) ?? 'NONE',
    latestEventCommandId: text(row.latest_command_id) ?? '',
    desiredVersion: String(row.version),
    listingArchived: row.archived === true,
  }
}

export type RecoveryEvidenceRecord = {
  taskLookups: Array<{ at: string; httpStatus: number | null; transportError?: string; tasks?: ParsedTask[] | null; retryAfter?: string }>
  offerRead: { at: string; httpStatus: number | null; status: string | null; id: string | null; complete: boolean; retryAfter?: string } | null
}

export function summarizeRecoveryEvidence(tasks: readonly TaskObservation[], offer: OfferObservation | null): RecoveryEvidenceRecord {
  return {
    taskLookups: tasks.map(task => task.result.kind === 'HTTP'
      ? { at: task.at.toISOString(), httpStatus: task.result.httpStatus, ...(task.result.httpStatus === 200 ? { tasks: task.result.tasks ?? null } : {}), ...(task.result.retryAfter ? { retryAfter: task.result.retryAfter } : {}) }
      : { at: task.at.toISOString(), httpStatus: null, transportError: task.result.error }),
    offerRead: offer ? { at: offer.at.toISOString(), httpStatus: offer.httpStatus, status: offer.status, id: offer.id, complete: offer.complete, ...(offer.retryAfter ? { retryAfter: offer.retryAfter } : {}) } : null,
  }
}

export type RecoveryApplyInput = {
  scope: RecoveryScope
  facts: RecoveryCommandFacts
  request: Pick<RecoveryRequest, 'expectedLatestEventId' | 'expectedDesiredVersion'>
  decision: RecoveryDecision
  evidence: RecoveryEvidenceRecord
  actor: string
  decidedAt: Date
}
export type RecoveryWriteResult = { applied: true; eventId: string; newValue: string } | { applied: false; reason: 'NOT_A_CLOSING_VERDICT' | 'CAS_REJECTED' }

function heldLease(lease: PublicationLease, facts: Pick<RecoveryCommandFacts, 'accountId' | 'listingId' | 'offerId'>) {
  const held = resolvePublicationLease(lease)
  if (!held || held.target.accountId !== facts.accountId || held.target.listingId !== facts.listingId || held.target.offerId !== facts.offerId) {
    throw new Error('PUBLICATION_LEASE_INVALID')
  }
  return held
}

type BatchResult = { rows: unknown[] }
/**
 * Runs the statements as ONE server-side transaction via drizzle's neon-http `batch`
 * (one HTTP request; @neondatabase/serverless sends them as a non-interactive transaction;
 * isolation is READ COMMITTED, set explicitly in createDatabase). Statement N+1 gets a FRESH
 * snapshot after statement N finished, locks taken by earlier statements stay held until
 * commit, and an error in any statement rolls the whole batch back. No network or sleep
 * may happen inside. Fails closed: a rejected batch throws and nothing is written.
 */
async function batchPublicationWrite(database: Database, statements: readonly [unknown, unknown]): Promise<[BatchResult, BatchResult]> {
  const results = await (database as unknown as { batch: (queries: unknown[]) => Promise<BatchResult[]> }).batch([...statements])
  if (!Array.isArray(results) || results.length !== 2) throw new Error('PUBLICATION_BATCH_RESULT_INVALID')
  return [results[0], results[1]]
}

/**
 * Statement 1 of every guarded write: lock the lease row (exact name + owner), THEN the
 * desired-state row (a lateral dependency forces that order, as in E2.2). No row is locked
 * unless the lease row exists for this owner. It decides nothing: statement 2 re-validates.
 */
function lockLeaseThenDesired(database: Database, held: { name: string; owner: string }, listingId: string) {
  return database.execute(sql`
    select l.locked_until, dd.listing_id::text as listing_id
    from (select sl.locked_until from scheduler_leases sl
          where sl.name = ${held.name} and sl.owner_id = ${held.owner}::uuid for update) l
    join lateral (select d.listing_id from listing_desired_states d
          where d.listing_id = ${listingId}::uuid and l.locked_until is not null for update of d) dd on true`)
}

/**
 * The guarded write: TWO statements in ONE transaction (database.batch, READ COMMITTED).
 *  Statement 1 (lockLeaseThenDesired): locks the lease row (exact name + owner), then the
 *   listing_desired_states row. All lock waits happen here (this also blocks
 *   savePublicationIntent and every inventory/stock desired-state UPDATE).
 *  Statement 2: a fresh snapshot taken AFTER those waits, so it re-validates everything on the
 *   current committed state: lease name/owner and `locked_until > clock_timestamp()` (evaluated
 *   after any wait), scope (account, environment, listing, offer mapping, not archived), the
 *   reviewed desired version, the reviewed latest journal event (still the latest, still
 *   ATTEMPTED/PENDING, same commandId/offer/account), then inserts. A lease that expired during a
 *   lock wait, a newer committed journal row (even from an unfenced writer), or a changed desired
 *   state each make statement 2 insert nothing (real-PG evidence: S3B cases 5a/6a).
 * Applied iff statement 2 inserted exactly one row. No network or sleep inside the batch.
 * Journal ordering note: "latest" is `order by occurred_at desc, id desc` (write time, not commit
 * order; ids are random UUIDs). Harmless: the locks and the fresh snapshot make the comparison
 * exact at the time of the insert.
 */
export async function applyPublicationRecovery(database: Database, lease: PublicationLease, input: RecoveryApplyInput): Promise<RecoveryWriteResult> {
  const { facts, scope, decision } = input
  const held = heldLease(lease, facts)
  const proposal = proposeRecoveryJournalEntry(decision, facts.action as RecoveryAction, 'DISTINCT_TERMINAL')
  if (!proposal) return { applied: false, reason: 'NOT_A_CLOSING_VERDICT' }
  const metadata = JSON.stringify({
    action: facts.action, status: proposal.newValue, commandId: facts.commandId, intentId: facts.intentId,
    offerId: facts.offerId, accountId: facts.accountId, reason: proposal.reason,
    commandEvidence: proposal.commandEvidence,
    ...(decision.verdict === 'TASK_CONFIRMED_SUCCESS' ? { taskResult: 'SUCCESS' } : decision.verdict === 'TASK_CONFIRMED_FAILED' ? { taskResult: 'FAILED' } : {}),
    recovery: {
      verdict: decision.verdict, reason: decision.reason, evidenceKind: decision.evidenceKind,
      taskEvidence: decision.evidenceKind, mayEnableOwnershipPredicates: decision.mayEnableOwnershipPredicates, ownershipReleased: false, authorizesPublication: false,
      previousLatestEventId: input.request.expectedLatestEventId, desiredVersion: input.request.expectedDesiredVersion,
      firstEventAt: facts.firstEventAt.toISOString(), commandAgeMs: decision.commandAgeMs,
      evidence: input.evidence, actor: input.actor, decidedAt: input.decidedAt.toISOString(), toolVersion: RECOVERY_TOOL_VERSION,
    },
  })
  // Two statements, ONE server-side transaction (READ COMMITTED, see batchPublicationWrite):
  // statement 1 takes the locks (waits happen here), statement 2 re-validates EVERYTHING on a
  // fresh snapshot taken after those waits and inserts. Applied iff statement 2 inserted a row.
  const [, written] = await batchPublicationWrite(database, [
    lockLeaseThenDesired(database, held, facts.listingId),
    database.execute(sql`
    with target as (
      select d.listing_id from listing_desired_states d
      join platform_listings pl on pl.id = d.listing_id
      join platform_accounts pa on pa.id = pl.account_id
      where d.listing_id = ${facts.listingId}::uuid
        and pl.account_id = ${facts.accountId}::uuid and pl.marketplace = 'allegro-hu' and pa.environment = ${scope.environment}
        and pl.archived_at is null and pl.external_listing_id = ${facts.offerId}
        and to_jsonb(d)::text = ${input.request.expectedDesiredVersion}
        and exists (select 1 from scheduler_leases sl where sl.name = ${held.name} and sl.owner_id = ${held.owner}::uuid
          and sl.locked_until > clock_timestamp())
        and exists (
          select 1 from allegro_change_events e
          where e.id = ${input.request.expectedLatestEventId}::uuid and e.listing_id = d.listing_id
            and e.event_type = 'PUBLICATION_OPERATION'
            and e.new_value in ('ATTEMPTED', 'PENDING')
            and e.metadata_json::jsonb ->> 'commandId' = ${facts.commandId}
            and e.metadata_json::jsonb ->> 'offerId' = ${facts.offerId}
            and coalesce(e.metadata_json::jsonb ->> 'accountId', ${facts.accountId}) = ${facts.accountId}
            and e.id = (select l.id from allegro_change_events l
              where l.listing_id = d.listing_id and l.event_type = 'PUBLICATION_OPERATION'
                and l.metadata_json::jsonb ->> 'offerId' = ${facts.offerId}
              order by l.occurred_at desc, l.id desc limit 1)
        )
    ),
    ins as (
      insert into allegro_change_events (listing_id, event_type, source, old_value, new_value, metadata_json, occurred_at)
      select listing_id, 'PUBLICATION_OPERATION', ${RECOVERY_JOURNAL_SOURCE}, ${facts.action}, ${proposal.newValue}, ${metadata}, clock_timestamp()
      from target returning id
    )
    select id::text as id from ins`),
  ])
  const result = written
  const row = result.rows[0] as Row | undefined
  return row ? { applied: true, eventId: String(row.id), newValue: proposal.newValue } : { applied: false, reason: 'CAS_REJECTED' }
}

export type RecoveryRevertInput = {
  scope: RecoveryScope
  listingId: string
  offerId: string
  /** The recovery row to compensate; must still be the latest PUBLICATION_OPERATION of the offer. */
  recoveryEventId: string
  expectedDesiredVersion: string
  actor: string
  decidedAt: Date
}
export type RecoveryRevertResult = { reverted: true; eventId: string } | { reverted: false; reason: 'CAS_REJECTED' }

/**
 * Compensating write (never a delete): a PENDING / RECOVERY_REVERTED row that makes the
 * command unresolved again. Same lease and lock discipline as applyPublicationRecovery.
 * Refuses unless the recovery row is still the latest PUBLICATION_OPERATION of the offer
 * (so no newer command, no conflicting terminal and no earlier revert can exist) and the
 * desired state/intent version equals both the caller's expected version and the version
 * stored in the recovery row.
 */
export async function revertPublicationRecovery(database: Database, lease: PublicationLease, input: RecoveryRevertInput): Promise<RecoveryRevertResult> {
  const held = resolvePublicationLease(lease)
  if (!held || held.target.listingId !== input.listingId || held.target.offerId !== input.offerId || held.target.accountId !== input.scope.accountId) {
    throw new Error('PUBLICATION_LEASE_INVALID')
  }
  const [, written] = await batchPublicationWrite(database, [
    lockLeaseThenDesired(database, held, input.listingId),
    database.execute(sql`
    with target as (
      select d.listing_id, r.old_value as action, r.metadata_json::jsonb as m from listing_desired_states d
      join platform_listings pl on pl.id = d.listing_id
      join platform_accounts pa on pa.id = pl.account_id
      join allegro_change_events r on r.id = ${input.recoveryEventId}::uuid and r.listing_id = d.listing_id
      where d.listing_id = ${input.listingId}::uuid
        and pl.account_id = ${input.scope.accountId}::uuid and pl.marketplace = 'allegro-hu' and pa.environment = ${input.scope.environment}
        and pl.archived_at is null and pl.external_listing_id = ${input.offerId}
        and to_jsonb(d)::text = ${input.expectedDesiredVersion}
        and r.event_type = 'PUBLICATION_OPERATION' and r.source = ${RECOVERY_JOURNAL_SOURCE}
        and r.new_value in (${sql.raw(PUBLICATION_TERMINAL_STATUSES_SQL)})
        and r.metadata_json::jsonb ->> 'offerId' = ${input.offerId}
        and r.metadata_json::jsonb #>> '{recovery,desiredVersion}' = ${input.expectedDesiredVersion}
        and exists (select 1 from scheduler_leases sl where sl.name = ${held.name} and sl.owner_id = ${held.owner}::uuid
          and sl.locked_until > clock_timestamp())
        and r.id = (select l.id from allegro_change_events l
          where l.listing_id = d.listing_id and l.event_type = 'PUBLICATION_OPERATION'
            and l.metadata_json::jsonb ->> 'offerId' = ${input.offerId}
          order by l.occurred_at desc, l.id desc limit 1)
    ),
    ins as (
      insert into allegro_change_events (listing_id, event_type, source, old_value, new_value, metadata_json, occurred_at)
      select listing_id, 'PUBLICATION_OPERATION', ${RECOVERY_JOURNAL_SOURCE}, action, 'PENDING',
        (jsonb_build_object('action', action, 'status', 'PENDING', 'commandId', m ->> 'commandId', 'intentId', m -> 'intentId',
          'offerId', m ->> 'offerId', 'accountId', m ->> 'accountId', 'reason', 'RECOVERY_REVERTED',
          'recovery', jsonb_build_object('revertsEventId', ${input.recoveryEventId}::text, 'desiredVersion', ${input.expectedDesiredVersion}::text,
            'actor', ${input.actor}::text, 'decidedAt', ${input.decidedAt.toISOString()}::text, 'toolVersion', ${RECOVERY_TOOL_VERSION}::text)))::text,
        clock_timestamp()
      from target returning id
    )
    select id::text as id from ins`),
  ])
  const result = written
  const row = result.rows[0] as Row | undefined
  return row ? { reverted: true, eventId: String(row.id) } : { reverted: false, reason: 'CAS_REJECTED' }
}

/* ---- confirm / dry-run orchestration (injected ports only) ---- */

export type RecoveryPorts = {
  database: Database
  leases: PublicationLeaseStore
  scope: RecoveryScope
  /** Local account id of the authenticated Allegro session. */
  sessionAccountId: string
  actor: string
  now: () => Date
  sleep: (ms: number) => Promise<void>
  /** READ-ONLY. GET /sale/offer-publication-commands/{commandId}/tasks. May throw (mapped to a transport error). */
  fetchTasks: (commandId: string) => Promise<TaskObservation['result']>
  /** READ-ONLY. GET /sale/product-offers/{offerId}. May throw. */
  fetchOffer: (offerId: string) => Promise<Omit<OfferObservation, 'at'>>
}

/** Longest single sleep between lease renewals while waiting between the two task lookups. */
export const RECOVERY_WAIT_SLICE_MS = 15_000

const transportKind = (error: unknown): 'TIMEOUT' | 'NETWORK' => {
  const name = error && typeof error === 'object' ? (error as { name?: unknown }).name : null
  return name === 'TimeoutError' || name === 'AbortError' ? 'TIMEOUT' : 'NETWORK'
}

async function lookupTask(ports: RecoveryPorts, commandId: string): Promise<TaskObservation> {
  const at = ports.now()
  try { return { at, commandId, result: await ports.fetchTasks(commandId) } }
  catch (error) { return { at, commandId, result: { kind: 'TRANSPORT', error: transportKind(error) } } }
}
async function readOffer(ports: RecoveryPorts, offerId: string): Promise<OfferObservation> {
  const at = ports.now()
  try { return { at, ...(await ports.fetchOffer(offerId)) } }
  catch (error) { return { at, httpStatus: null, transportError: transportKind(error), id: null, status: null, complete: false } }
}

async function collectEvidence(ports: RecoveryPorts, facts: RecoveryCommandFacts, assertOwned: () => Promise<void>) {
  const tasks: TaskObservation[] = []
  await assertOwned()
  tasks.push(await lookupTask(ports, facts.commandId))
  // A single decisive 200 needs no corroboration; only absence does.
  const terminal = tasks[0].result.kind === 'HTTP' && tasks[0].result.httpStatus === 200
  if (!terminal) {
    const started = ports.now().getTime()
    while (ports.now().getTime() - started < RECOVERY_MIN_LOOKUP_GAP_MS) {
      await assertOwned()
      await ports.sleep(Math.min(RECOVERY_WAIT_SLICE_MS, RECOVERY_MIN_LOOKUP_GAP_MS - (ports.now().getTime() - started)))
    }
    await assertOwned()
    tasks.push(await lookupTask(ports, facts.commandId))
  }
  await assertOwned()
  const offer = await readOffer(ports, facts.offerId)
  await assertOwned()
  return { tasks, offer }
}

const reviewedFrom = (facts: RecoveryCommandFacts, request: Omit<RecoveryRequest, 'expectedVerdict'>, sessionAccountId: string): RecoveryReviewed => ({
  accountId: sessionAccountId, listingId: request.listingId, offerId: facts.offerId, commandId: request.commandId, intentId: facts.intentId,
  expectedLatestEventId: request.expectedLatestEventId, expectedDesiredVersion: request.expectedDesiredVersion,
})

export type DryRunOutcome =
  | { kind: 'NOT_FOUND' }
  | { kind: 'DRY_RUN'; decision: RecoveryDecision; facts: RecoveryCommandFacts; evidence: RecoveryEvidenceRecord;
      /** What a confirm request must carry. Informational: confirm re-collects everything. */
      binding: Pick<RecoveryRequest, 'listingId' | 'commandId' | 'expectedLatestEventId' | 'expectedDesiredVersion'> & { expectedVerdict: RecoveryVerdict } }

/** Read-only: no lease, no local write, GET-only fetchers. Evidence is informational only. */
export async function dryRunPublicationRecovery(ports: RecoveryPorts, listingId: string, commandId: string): Promise<DryRunOutcome> {
  const facts = await loadScopedRecoveryCommand(ports.database, ports.scope, listingId, commandId)
  if (!facts) return { kind: 'NOT_FOUND' }
  const request = { listingId, commandId, expectedLatestEventId: facts.latestEventId, expectedDesiredVersion: facts.desiredVersion }
  const { tasks, offer } = await collectEvidence(ports, facts, async () => undefined)
  const decision = decidePublicationRecovery({ now: ports.now(), facts, reviewed: reviewedFrom(facts, request, ports.sessionAccountId),
    sessionAccountId: ports.sessionAccountId, taskObservations: tasks, offer, lease: 'NOT_REQUIRED' })
  return { kind: 'DRY_RUN', decision, facts, evidence: summarizeRecoveryEvidence(tasks, offer),
    binding: { listingId, commandId, expectedLatestEventId: facts.latestEventId, expectedDesiredVersion: facts.desiredVersion, expectedVerdict: decision.verdict } }
}

export const RECOVERY_VERDICTS: readonly RecoveryVerdict[] = ['TASK_CONFIRMED_SUCCESS', 'TASK_CONFIRMED_FAILED', 'STILL_PROCESSING', 'RESOLVED_REMOTE_STATE_ONLY', 'REMOTE_CONTRADICTS', 'AMBIGUOUS', 'UNRESOLVED']

export type ConfirmOutcome =
  | { kind: 'APPLIED'; eventId: string; newValue: string; decision: RecoveryDecision }
  | { kind: 'NOT_APPLIED'; decision: RecoveryDecision }
  | { kind: 'REFUSED'; reason: 'VALIDATION' | 'COMMAND_NOT_FOUND' | 'LEASE_BUSY' | 'LEASE_LOST' | 'VERDICT_CHANGED' | 'CAS_REJECTED' | 'MAPPING_OR_SCOPE_CHANGED';
      decision?: RecoveryDecision; /** The operator must run a new dry run before confirming again. */ requiresNewDryRun?: boolean }

/** Mapping/scope changed since the reviewed dry run: structured refusal, no write, no further call. */
function remapRefusal(decision: RecoveryDecision): ConfirmOutcome | null {
  return decision.verdict === 'UNRESOLVED' && ['ACCOUNT_MISMATCH', 'LISTING_MISMATCH', 'OFFER_MISMATCH'].includes(decision.reason)
    ? { kind: 'REFUSED', reason: 'MAPPING_OR_SCOPE_CHANGED', decision, requiresNewDryRun: true } : null
}

/**
 * Confirm: acquire the publication lease, re-load and compare with the reviewed versions,
 * collect evidence itself (two task lookups >= 30s apart + fresh offer read, renewing the
 * lease around every call and wait), decide with the pure function, then one guarded write.
 * No DB transaction is open during network calls or sleeps. Lease lost: no write.
 */
export async function confirmPublicationRecovery(ports: RecoveryPorts, request: RecoveryRequest): Promise<ConfirmOutcome> {
  // The reviewed binding is mandatory, including the verdict the operator saw in the dry run.
  const nonEmpty = (value: unknown) => typeof value === 'string' && value.length > 0
  if (!request || !nonEmpty(request.listingId) || !nonEmpty(request.commandId) || !nonEmpty(request.expectedLatestEventId)
    || !nonEmpty(request.expectedDesiredVersion) || !RECOVERY_VERDICTS.includes(request.expectedVerdict)) {
    return { kind: 'REFUSED', reason: 'VALIDATION' }
  }
  const preliminary = await loadScopedRecoveryCommand(ports.database, ports.scope, request.listingId, request.commandId)
  if (!preliminary) return { kind: 'REFUSED', reason: 'COMMAND_NOT_FOUND' }
  const target = { accountId: preliminary.accountId, listingId: request.listingId, offerId: preliminary.offerId }
  try {
    const run = await withPublicationLease<ConfirmOutcome>(ports.leases, target, async (assertOwned, lease) => {
      const facts = await loadScopedRecoveryCommand(ports.database, ports.scope, request.listingId, request.commandId)
      if (!facts) return { kind: 'REFUSED', reason: 'COMMAND_NOT_FOUND' }
      const reviewed = reviewedFrom(preliminary, request, ports.sessionAccountId)
      const heldNow = (): RecoveryLease => ({ held: true, expiresAt: new Date(ports.now().getTime() + PUBLICATION_LEASE_MS) })
      // Guards first: a changed scope/version/state never reaches the network.
      const early = decidePublicationRecovery({ now: ports.now(), facts, reviewed, sessionAccountId: ports.sessionAccountId,
        taskObservations: [], offer: null, lease: heldNow() })
      if (early.verdict === 'UNRESOLVED') return remapRefusal(early) ?? { kind: 'NOT_APPLIED', decision: early }
      const { tasks, offer } = await collectEvidence(ports, facts, assertOwned)
      const fresh = await loadScopedRecoveryCommand(ports.database, ports.scope, request.listingId, request.commandId)
      if (!fresh) return { kind: 'REFUSED', reason: 'COMMAND_NOT_FOUND' }
      await assertOwned()
      const decision = decidePublicationRecovery({ now: ports.now(), facts: fresh, reviewed, sessionAccountId: ports.sessionAccountId,
        taskObservations: tasks, offer, lease: heldNow() })
      const remapped = remapRefusal(decision)
      if (remapped) return remapped
      if (decision.verdict !== request.expectedVerdict) return { kind: 'REFUSED', reason: 'VERDICT_CHANGED', decision, requiresNewDryRun: true }
      if (!proposeRecoveryJournalEntry(decision, fresh.action as RecoveryAction, 'DISTINCT_TERMINAL')) return { kind: 'NOT_APPLIED', decision }
      const written = await applyPublicationRecovery(ports.database, lease, {
        scope: ports.scope, facts: fresh, request, decision, evidence: summarizeRecoveryEvidence(tasks, offer), actor: ports.actor, decidedAt: ports.now(),
      })
      return written.applied
        ? { kind: 'APPLIED', eventId: written.eventId, newValue: written.newValue, decision }
        : { kind: 'REFUSED', reason: 'CAS_REJECTED', decision }
    })
    return run ?? { kind: 'REFUSED', reason: 'LEASE_BUSY' }
  } catch (error) {
    if (error instanceof Error && error.message === 'PUBLICATION_LEASE_LOST') return { kind: 'REFUSED', reason: 'LEASE_LOST' }
    if (error instanceof Error && error.message === 'PUBLICATION_LEASE_INVALID') return { kind: 'REFUSED', reason: 'MAPPING_OR_SCOPE_CHANGED', requiresNewDryRun: true }
    throw error
  }
}

/** Rollback orchestration: lease first, then the guarded compensating write. */
export async function revertPublicationRecoveryLocked(ports: Pick<RecoveryPorts, 'database' | 'leases' | 'scope' | 'actor' | 'now'>,
  input: Pick<RecoveryRevertInput, 'listingId' | 'recoveryEventId' | 'expectedDesiredVersion'>): Promise<RecoveryRevertResult | { reverted: false; reason: 'LEASE_BUSY' | 'NOT_FOUND' }> {
  const info = await ports.database.execute(sql`
    select pl.external_listing_id as offer_id from platform_listings pl
    where pl.id = ${input.listingId}::uuid and pl.account_id = ${ports.scope.accountId}::uuid and pl.marketplace = 'allegro-hu'`)
  const offerId = text((info.rows[0] as Row | undefined)?.offer_id)
  if (!offerId) return { reverted: false, reason: 'NOT_FOUND' }
  const run = await withPublicationLease<RecoveryRevertResult>(ports.leases, { accountId: ports.scope.accountId, listingId: input.listingId, offerId },
    async (assertOwned, lease) => {
      await assertOwned()
      return revertPublicationRecovery(ports.database, lease, { ...input, scope: ports.scope, offerId, actor: ports.actor, decidedAt: ports.now() })
    })
  return run ?? { reverted: false, reason: 'LEASE_BUSY' }
}
