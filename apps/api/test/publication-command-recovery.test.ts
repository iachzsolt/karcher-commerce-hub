import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  RECOVERY_MIN_COMMAND_AGE_MS, RECOVERY_MIN_LOOKUP_GAP_MS, RECOVERY_OFFER_MAX_AGE_MS, RECOVERY_YOUNG_COMMAND_MS,
  RECOVERY_DISTINCT_TERMINAL_VALUE, decidePublicationRecovery, parseTaskListBody, proposeRecoveryJournalEntry,
  type OfferObservation, type RecoveryInput, type TaskObservation,
} from '../src/publication-command-recovery.js'
import { executePublicationOperation, type PublicationAdapter, type PublicationAudit, type PublicationCommand, type PublicationLeaseStore, type PublicationSnapshot } from '../src/allegro-publication-operation.js'

const H = 3_600_000
const ACCOUNT = '22222222-2222-4222-8222-222222222222'
const LISTING = '11111111-1111-4111-8111-111111111111'
const OFFER = '18704200046'
const COMMAND = '5794ea32-a9ce-47e9-86be-8d4a0860f15c'
const NOW = new Date('2026-12-14T18:30:00.000Z')
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs)

type Over = {
  action?: string; ageMs?: number; tasks?: TaskObservation[]; offer?: OfferObservation | null
  facts?: Partial<RecoveryInput['facts']>; reviewed?: Partial<RecoveryInput['reviewed']>; lease?: RecoveryInput['lease']; session?: string
}
function input(over: Over = {}): RecoveryInput {
  const base = { accountId: ACCOUNT, listingId: LISTING, offerId: OFFER, commandId: COMMAND, intentId: null as string | null }
  return {
    now: NOW,
    facts: { ...base, action: over.action ?? 'END', firstEventAt: at(-(over.ageMs ?? 100 * H)), latestEventId: '900', latestEventNewValue: 'PENDING',
      latestEventCommandId: COMMAND, desiredVersion: 'v1', listingArchived: false, ...over.facts },
    reviewed: { ...base, expectedLatestEventId: '900', expectedDesiredVersion: 'v1', ...over.reviewed },
    sessionAccountId: over.session ?? ACCOUNT,
    taskObservations: over.tasks ?? [notFound(-120_000), notFound(-60_000)],
    offer: over.offer === undefined ? offer('ENDED', -10_000) : over.offer,
    lease: over.lease ?? { held: true, expiresAt: at(100_000) },
  }
}
function notFound(offset: number): TaskObservation { return { at: at(offset), commandId: COMMAND, result: { kind: 'HTTP', httpStatus: 404 } } }
function http(status: number, offset = -60_000): TaskObservation { return { at: at(offset), commandId: COMMAND, result: { kind: 'HTTP', httpStatus: status } } }
function transport(error: 'TIMEOUT' | 'NETWORK'): TaskObservation { return { at: at(-60_000), commandId: COMMAND, result: { kind: 'TRANSPORT', error } } }
function tasks(list: Array<{ offerId: string | null; status: string | null }> | null, offset = -60_000): TaskObservation {
  return { at: at(offset), commandId: COMMAND, result: { kind: 'HTTP', httpStatus: 200, tasks: list } }
}
function offer(status: string | null, offset: number, over: Partial<OfferObservation> = {}): OfferObservation {
  return { at: at(offset), httpStatus: 200, id: OFFER, status, complete: true, ...over }
}
const decide = (over: Over = {}) => decidePublicationRecovery(input(over))
function expectDecision(d: ReturnType<typeof decide>, verdict: string, reason: string) {
  assert.equal(d.verdict, verdict)
  assert.equal(d.reason, reason)
  assert.equal(d.ownershipReleased, false)
  assert.equal(d.mayEnableOwnershipPredicates, verdict === 'TASK_CONFIRMED_SUCCESS')
  assert.equal(d.authorizesPublication, false)
}

test('provisional policy constants', () => {
  assert.equal(RECOVERY_YOUNG_COMMAND_MS, 24 * H)
  assert.equal(RECOVERY_MIN_COMMAND_AGE_MS, 72 * H)
  assert.equal(RECOVERY_MIN_LOOKUP_GAP_MS, 30_000)
  assert.equal(RECOVERY_OFFER_MAX_AGE_MS, 120_000)
})

test('task SUCCESS for exactly our offer confirms regardless of age; ownership stays with existing predicates', () => {
  for (const ageMs of [300_000, 30 * H, 200 * H]) {
    const d = decide({ ageMs, tasks: [tasks([{ offerId: OFFER, status: 'SUCCESS' }])], offer: null })
    expectDecision(d, 'TASK_CONFIRMED_SUCCESS', 'TASK_REPORTED_SUCCESS')
    assert.equal(d.evidenceKind, 'ALLEGRO_TASK_SUCCESS')
    assert.equal(d.ownershipDecidedBy, 'EXISTING_PREDICATES')
  }
})

test('task SUCCESS in a later observation wins over an earlier 404; FAIL and FAILED aliases are confirmed failures', () => {
  expectDecision(decide({ tasks: [notFound(-120_000), tasks([{ offerId: OFFER, status: 'SUCCESS' }])] }), 'TASK_CONFIRMED_SUCCESS', 'TASK_REPORTED_SUCCESS')
  for (const status of ['FAIL', 'FAILED']) {
    const d = decide({ tasks: [tasks([{ offerId: OFFER, status }])] })
    expectDecision(d, 'TASK_CONFIRMED_FAILED', 'TASK_REPORTED_FAILED')
    assert.equal(d.evidenceKind, 'ALLEGRO_TASK_FAILED')
  }
})

test('only the task of our own offer counts: a SUCCESS for another offer never confirms', () => {
  expectDecision(decide({ tasks: [notFound(-120_000), tasks([{ offerId: '999', status: 'SUCCESS' }])] }), 'AMBIGUOUS', 'TASK_OFFER_MISMATCH')
  const mixed = decide({ tasks: [tasks([{ offerId: '999', status: 'SUCCESS' }, { offerId: OFFER, status: 'FAIL' }])] })
  expectDecision(mixed, 'TASK_CONFIRMED_FAILED', 'TASK_REPORTED_FAILED')
})

test('conflicting task reports are ambiguous', () => {
  expectDecision(decide({ tasks: [tasks([{ offerId: OFFER, status: 'SUCCESS' }, { offerId: OFFER, status: 'FAILED' }])] }), 'AMBIGUOUS', 'TASK_CONFLICTING')
})

test('non-terminal task is STILL_PROCESSING and age never converts it', () => {
  for (const ageMs of [300_000, 24 * H, 72 * H, 400 * H]) {
    for (const status of ['NEW', 'PENDING', 'PROCESSING', 'IN_PROGRESS']) {
      const d = decide({ ageMs, tasks: [notFound(-120_000), tasks([{ offerId: OFFER, status }])] })
      expectDecision(d, 'STILL_PROCESSING', 'TASK_NON_TERMINAL')
      assert.equal(d.evidenceKind, null)
    }
  }
})

test('unknown task status fails closed', () => {
  expectDecision(decide({ tasks: [tasks([{ offerId: OFFER, status: 'WEIRD' }])] }), 'AMBIGUOUS', 'UNKNOWN_TASK_STATUS')
})

test('two 404s >= 30s apart, age >= 72h, fresh matching offer: RESOLVED_REMOTE_STATE_ONLY (END -> ENDED and INACTIVE)', () => {
  for (const status of ['ENDED', 'INACTIVE']) {
    const d = decide({ offer: offer(status, -10_000) })
    expectDecision(d, 'RESOLVED_REMOTE_STATE_ONLY', 'TASK_ABSENT_REMOTE_MATCHES_GOAL')
    assert.equal(d.evidenceKind, 'REMOTE_STATE_ONLY')
    assert.notEqual(d.evidenceKind, 'ALLEGRO_TASK_SUCCESS')
    assert.equal(d.ownershipDecidedBy, 'NONE')
  }
  expectDecision(decide({ action: 'ACTIVATE', offer: offer('ACTIVE', -10_000) }), 'RESOLVED_REMOTE_STATE_ONLY', 'TASK_ABSENT_REMOTE_MATCHES_GOAL')
})

test('remote opposite to the goal is only reported (REMOTE_CONTRADICTS)', () => {
  expectDecision(decide({ offer: offer('ACTIVE', -10_000) }), 'REMOTE_CONTRADICTS', 'TASK_ABSENT_REMOTE_OPPOSITE_TO_GOAL')
  expectDecision(decide({ action: 'ACTIVATE', offer: offer('ENDED', -10_000) }), 'REMOTE_CONTRADICTS', 'TASK_ABSENT_REMOTE_OPPOSITE_TO_GOAL')
  expectDecision(decide({ action: 'ACTIVATE', offer: offer('INACTIVE', -10_000) }), 'REMOTE_CONTRADICTS', 'TASK_ABSENT_REMOTE_OPPOSITE_TO_GOAL')
})

test('ACTIVATING never resolves, for either action', () => {
  expectDecision(decide({ action: 'ACTIVATE', offer: offer('ACTIVATING', -10_000) }), 'AMBIGUOUS', 'OFFER_ACTIVATING')
  expectDecision(decide({ action: 'END', offer: offer('ACTIVATING', -10_000) }), 'AMBIGUOUS', 'OFFER_ACTIVATING')
})

test('age boundaries: 24h and 72h are exact, one millisecond less is not enough', () => {
  expectDecision(decide({ ageMs: 24 * H - 1 }), 'AMBIGUOUS', 'COMMAND_TOO_YOUNG')
  expectDecision(decide({ ageMs: 23 * H + 59 * 60_000 + 59_999 }), 'AMBIGUOUS', 'COMMAND_TOO_YOUNG')
  expectDecision(decide({ ageMs: 24 * H }), 'AMBIGUOUS', 'COMMAND_BELOW_RESOLUTION_AGE')
  expectDecision(decide({ ageMs: 72 * H - 1 }), 'AMBIGUOUS', 'COMMAND_BELOW_RESOLUTION_AGE')
  expectDecision(decide({ ageMs: 71 * H + 59 * 60_000 + 59_999 }), 'AMBIGUOUS', 'COMMAND_BELOW_RESOLUTION_AGE')
  expectDecision(decide({ ageMs: 72 * H }), 'RESOLVED_REMOTE_STATE_ONLY', 'TASK_ABSENT_REMOTE_MATCHES_GOAL')
})

test('lookup gap boundary: 29.999s too close, 30s accepted; order of observations is irrelevant', () => {
  expectDecision(decide({ tasks: [notFound(-60_000), notFound(-60_000 + 29_999)] }), 'AMBIGUOUS', 'LOOKUPS_TOO_CLOSE')
  expectDecision(decide({ tasks: [notFound(-60_000), notFound(-60_000 + 30_000)] }), 'RESOLVED_REMOTE_STATE_ONLY', 'TASK_ABSENT_REMOTE_MATCHES_GOAL')
  expectDecision(decide({ tasks: [notFound(-30_000), notFound(-60_000)] }), 'RESOLVED_REMOTE_STATE_ONLY', 'TASK_ABSENT_REMOTE_MATCHES_GOAL')
})

test('offer freshness boundary: 120s accepted, 120.001s stale', () => {
  const old = [notFound(-300_000), notFound(-250_000)]
  expectDecision(decide({ tasks: old, offer: offer('ENDED', -RECOVERY_OFFER_MAX_AGE_MS) }), 'RESOLVED_REMOTE_STATE_ONLY', 'TASK_ABSENT_REMOTE_MATCHES_GOAL')
  expectDecision(decide({ tasks: old, offer: offer('ENDED', -RECOVERY_OFFER_MAX_AGE_MS - 1) }), 'AMBIGUOUS', 'OFFER_READ_STALE')
})

test('timing order: offer read before the last task lookup is refused; evidence from the future or before the command is invalid', () => {
  expectDecision(decide({ tasks: [notFound(-100_000), notFound(-50_000)], offer: offer('ENDED', -50_001) }), 'AMBIGUOUS', 'OFFER_READ_BEFORE_TASK_LOOKUPS')
  expectDecision(decide({ tasks: [notFound(-100_000), notFound(-50_000)], offer: offer('ENDED', -50_000) }), 'RESOLVED_REMOTE_STATE_ONLY', 'TASK_ABSENT_REMOTE_MATCHES_GOAL')
  expectDecision(decide({ offer: offer('ENDED', 1) }), 'UNRESOLVED', 'INVALID_EVIDENCE_TIME')
  expectDecision(decide({ tasks: [notFound(-120_000), notFound(5)] }), 'UNRESOLVED', 'INVALID_EVIDENCE_TIME')
  expectDecision(decide({ ageMs: 100 * H, tasks: [notFound(-101 * H), notFound(-60_000)] }), 'UNRESOLVED', 'INVALID_EVIDENCE_TIME')
  expectDecision(decide({ ageMs: -1000 }), 'UNRESOLVED', 'INVALID_EVIDENCE_TIME')
})

test('a missing task alone never resolves', () => {
  expectDecision(decide({ tasks: [] }), 'AMBIGUOUS', 'NO_TASK_EVIDENCE')
  expectDecision(decide({ tasks: [notFound(-60_000)] }), 'AMBIGUOUS', 'SINGLE_404_ONLY')
  expectDecision(decide({ offer: null }), 'AMBIGUOUS', 'NO_OFFER_OBSERVATION')
  expectDecision(decide({ tasks: [tasks([])] }), 'AMBIGUOUS', 'TASK_LIST_EMPTY')
  expectDecision(decide({ tasks: [notFound(-120_000), tasks([])] }), 'AMBIGUOUS', 'TASK_LIST_EMPTY')
})

test('HTTP and transport failures of the task lookup stay ambiguous with a precise reason', () => {
  const cases: Array<[TaskObservation, string]> = [
    [http(401), 'TASK_AUTH_401'], [http(403), 'TASK_AUTH_403'], [http(429), 'TASK_RATE_LIMITED'],
    [http(500), 'TASK_UPSTREAM_ERROR'], [http(503), 'TASK_UPSTREAM_ERROR'], [http(599), 'TASK_UPSTREAM_ERROR'],
    [http(400), 'TASK_HTTP_UNEXPECTED'], [http(302), 'TASK_HTTP_UNEXPECTED'],
    [transport('NETWORK'), 'TASK_NETWORK_ERROR'], [transport('TIMEOUT'), 'TASK_TIMEOUT'],
  ]
  for (const [observation, reason] of cases) {
    // one 404 plus one failing lookup must not resolve even though the remote state matches
    expectDecision(decide({ tasks: [notFound(-120_000), observation] }), 'AMBIGUOUS', reason)
  }
})

test('malformed task responses fail closed', () => {
  expectDecision(decide({ tasks: [notFound(-120_000), tasks(null)] }), 'AMBIGUOUS', 'MALFORMED_TASK_RESPONSE')
  expectDecision(decide({ tasks: [notFound(-120_000), tasks([{ offerId: null, status: 'SUCCESS' }])] }), 'AMBIGUOUS', 'MALFORMED_TASK_RESPONSE')
  expectDecision(decide({ tasks: [notFound(-120_000), tasks([{ offerId: OFFER, status: null }])] }), 'AMBIGUOUS', 'MALFORMED_TASK_RESPONSE')
  assert.equal(parseTaskListBody(null), null)
  assert.equal(parseTaskListBody([]), null)
  assert.equal(parseTaskListBody({}), null)
  assert.equal(parseTaskListBody({ tasks: 'x' }), null)
  assert.equal(parseTaskListBody({ tasks: [null] }), null)
  assert.deepEqual(parseTaskListBody({ tasks: [{ offer: { id: OFFER }, status: 'SUCCESS' }, { status: 5 }] }),
    [{ offerId: OFFER, status: 'SUCCESS' }, { offerId: null, status: null }])
  assert.deepEqual(parseTaskListBody({ tasks: [] }), [])
})

test('offer observation problems keep the command unresolved', () => {
  const cases: Array<[OfferObservation, string]> = [
    [offer('ENDED', -10_000, { httpStatus: 401 }), 'OFFER_AUTH_FAILED'],
    [offer('ENDED', -10_000, { httpStatus: 403 }), 'OFFER_AUTH_FAILED'],
    [offer('ENDED', -10_000, { httpStatus: 404 }), 'OFFER_NOT_FOUND'],
    [offer('ENDED', -10_000, { httpStatus: 429 }), 'OFFER_RATE_LIMITED'],
    [offer('ENDED', -10_000, { httpStatus: 502 }), 'OFFER_UPSTREAM_ERROR'],
    [offer('ENDED', -10_000, { httpStatus: 400 }), 'OFFER_HTTP_UNEXPECTED'],
    [offer('ENDED', -10_000, { httpStatus: null, transportError: 'TIMEOUT' }), 'OFFER_TIMEOUT'],
    [offer('ENDED', -10_000, { httpStatus: null, transportError: 'NETWORK' }), 'OFFER_NETWORK_ERROR'],
    [offer('ENDED', -10_000, { complete: false }), 'OFFER_PARTIAL'],
    [offer(null, -10_000), 'OFFER_PARTIAL'],
    [offer('ENDED', -10_000, { id: null }), 'OFFER_PARTIAL'],
    [offer('ENDED', -10_000, { id: '123' }), 'OFFER_ID_MISMATCH'],
    [offer('DRAFT', -10_000), 'OFFER_STATUS_UNKNOWN'],
  ]
  for (const [observation, reason] of cases) expectDecision(decide({ offer: observation }), 'AMBIGUOUS', reason)
})

test('scope, state and version mismatches are UNRESOLVED before any evidence is used', () => {
  const success = [tasks([{ offerId: OFFER, status: 'SUCCESS' }])]
  const other = '33333333-3333-4333-8333-333333333333'
  const cases: Array<[Over, string]> = [
    [{ action: 'PAUSE', tasks: success }, 'UNSUPPORTED_ACTION'],
    [{ session: other, tasks: success }, 'ACCOUNT_MISMATCH'],
    [{ reviewed: { accountId: other }, tasks: success }, 'ACCOUNT_MISMATCH'],
    [{ reviewed: { listingId: 'other' }, tasks: success }, 'LISTING_MISMATCH'],
    [{ reviewed: { offerId: 'other' }, tasks: success }, 'OFFER_MISMATCH'],
    [{ reviewed: { commandId: 'other' }, tasks: success }, 'COMMAND_MISMATCH'],
    [{ reviewed: { intentId: 'intent-x' }, tasks: success }, 'INTENT_MISMATCH'],
    [{ facts: { intentId: 'intent-x' }, tasks: success }, 'INTENT_MISMATCH'],
    [{ facts: { listingArchived: true }, tasks: success }, 'LISTING_ARCHIVED'],
    [{ facts: { latestEventNewValue: 'SUCCESS' }, tasks: success }, 'COMMAND_ALREADY_TERMINAL'],
    [{ facts: { latestEventNewValue: 'FAILED' }, tasks: success }, 'COMMAND_ALREADY_TERMINAL'],
    [{ facts: { latestEventNewValue: 'CANCELLED_BEFORE_SEND' }, tasks: success }, 'COMMAND_ALREADY_TERMINAL'],
    [{ facts: { latestEventNewValue: 'RESOLVED_REMOTE_STATE_ONLY' }, tasks: success }, 'COMMAND_ALREADY_TERMINAL'],
    [{ facts: { latestEventCommandId: 'newer-command' }, tasks: success }, 'COMMAND_SUPERSEDED'],
    [{ facts: { latestEventId: '901' }, tasks: success }, 'LATEST_EVENT_CHANGED'],
    [{ facts: { desiredVersion: 'v2' }, tasks: success }, 'DESIRED_VERSION_CHANGED'],
    [{ lease: { held: false, expiresAt: null }, tasks: success }, 'LEASE_NOT_HELD'],
    [{ lease: { held: true, expiresAt: at(0) }, tasks: success }, 'LEASE_EXPIRED'],
    [{ lease: { held: true, expiresAt: null }, tasks: success }, 'LEASE_EXPIRED'],
  ]
  for (const [over, reason] of cases) expectDecision(decide(over), 'UNRESOLVED', reason)
  // task identity: a lookup that was not for this command's URL is refused
  const foreignUrl: TaskObservation = { at: at(-60_000), commandId: 'other-command', result: { kind: 'HTTP', httpStatus: 200, tasks: [{ offerId: OFFER, status: 'SUCCESS' }] } }
  expectDecision(decide({ tasks: [foreignUrl] }), 'UNRESOLVED', 'TASK_COMMAND_MISMATCH')
  // dry-run needs no lease
  assert.equal(decide({ lease: 'NOT_REQUIRED', tasks: success }).verdict, 'TASK_CONFIRMED_SUCCESS')
})

test('ownership isolation: remote-state-only output never carries task-success evidence, ownership or publication authority', () => {
  const resolved = decide()
  assert.equal(resolved.verdict, 'RESOLVED_REMOTE_STATE_ONLY')
  assert.equal(resolved.evidenceKind, 'REMOTE_STATE_ONLY')
  assert.equal(resolved.ownershipReleased, false)
  assert.equal(resolved.mayEnableOwnershipPredicates, false)
  assert.equal(resolved.authorizesPublication, false)
  for (const representation of ['DISTINCT_TERMINAL', 'SUCCESS_WITH_REMOTE_STATE_ONLY'] as const) {
    const proposal = proposeRecoveryJournalEntry(resolved, 'END', representation)!
    assert.equal(proposal.commandEvidence, 'REMOTE_STATE_ONLY')
    assert.notEqual(proposal.commandEvidence as string, 'ALLEGRO_TASK_SUCCESS')
    assert.equal(proposal.source, 'COMMERCE_HUB_PUBLICATION_RECOVERY')
    assert.equal(proposal.newValue, representation === 'DISTINCT_TERMINAL' ? RECOVERY_DISTINCT_TERMINAL_VALUE : 'SUCCESS')
  }
  // task-confirmed rows map to the existing states; every non-closing verdict maps to nothing
  assert.equal(proposeRecoveryJournalEntry(decide({ tasks: [tasks([{ offerId: OFFER, status: 'SUCCESS' }])] }), 'END', 'DISTINCT_TERMINAL')!.commandEvidence, 'ALLEGRO_TASK_SUCCESS')
  assert.equal(proposeRecoveryJournalEntry(decide({ tasks: [tasks([{ offerId: OFFER, status: 'FAIL' }])] }), 'END', 'DISTINCT_TERMINAL')!.newValue, 'FAILED')
  for (const d of [decide({ offer: offer('ACTIVE', -10_000) }), decide({ tasks: [] }), decide({ facts: { latestEventNewValue: 'SUCCESS' } }),
    decide({ tasks: [tasks([{ offerId: OFFER, status: 'NEW' }])] })]) {
    assert.equal(proposeRecoveryJournalEntry(d, 'END', 'DISTINCT_TERMINAL'), null)
  }
})

test('the decision is a pure function: same input, same output, input untouched', () => {
  const i = input()
  const snapshot = JSON.stringify(i)
  assert.deepEqual(decidePublicationRecovery(i), decidePublicationRecovery(i))
  assert.equal(JSON.stringify(i), snapshot)
})

/* ---- the four real production commands (facts from the S0 census, 2026-12-14) ---- */
type Real = { commandId: string; listingId: string; offerId: string; intentId?: string | null }
function realInput(real: Real, over: Over): RecoveryInput {
  const i = input(over)
  const intentId = real.intentId ?? null
  return {
    ...i,
    facts: { ...i.facts, commandId: real.commandId, listingId: real.listingId, offerId: real.offerId, intentId, latestEventCommandId: real.commandId },
    reviewed: { ...i.reviewed, commandId: real.commandId, listingId: real.listingId, offerId: real.offerId, intentId },
    taskObservations: i.taskObservations.map(task => ({ ...task, commandId: real.commandId })),
    offer: i.offer ? { ...i.offer, id: real.offerId } : null,
  }
}
const ageSince = (iso: string) => NOW.getTime() - new Date(iso).getTime()

test('fixture 1.673-600.0 END 5794ea32 (pre-journal, 404 since 12-03, remote ENDED): resolvable only as remote-state-only', () => {
  const d = decidePublicationRecovery(realInput({ commandId: COMMAND, listingId: LISTING, offerId: OFFER }, { ageMs: ageSince('2026-11-15T13:02:00Z') }))
  expectDecision(d, 'RESOLVED_REMOTE_STATE_ONLY', 'TASK_ABSENT_REMOTE_MATCHES_GOAL')
  assert.equal(d.evidenceKind, 'REMOTE_STATE_ONLY')
  assert.ok(d.commandAgeMs! > 28 * 24 * H)
})

test('fixture 1.445-110.0 END c4441a3d (remote ENDED, NULL intent, 25 days old)', () => {
  const real = { commandId: 'c4441a3d-0000-4000-8000-000000000001', listingId: 'af0956ec-56eb-40ad-a73e-4f9d388f258b', offerId: '18849162717' }
  expectDecision(decidePublicationRecovery(realInput(real, { ageMs: ageSince('2026-11-19T05:31:00Z') })), 'RESOLVED_REMOTE_STATE_ONLY', 'TASK_ABSENT_REMOTE_MATCHES_GOAL')
})

test('fixture 1.100-143.0 ACTIVATE 01ca53bd (remote ACTIVE, NULL intent, auto-paused): closes remote-state-only, ownership untouched', () => {
  const real = { commandId: '01ca53bd-0000-4000-8000-000000000002', listingId: '58338201-5d22-402e-8177-a8dd502b8426', offerId: '18777451227' }
  const d = decidePublicationRecovery(realInput(real, { action: 'ACTIVATE', ageMs: ageSince('2026-11-19T15:16:00Z'), offer: offer('ACTIVE', -10_000) }))
  expectDecision(d, 'RESOLVED_REMOTE_STATE_ONLY', 'TASK_ABSENT_REMOTE_MATCHES_GOAL')
  assert.equal(d.ownershipDecidedBy, 'NONE')
})

test('fixture 1.269-210.0 ACTIVATE 8982ded9 (AUTOMATIC intent edcf7aa8): task SUCCESS confirms; expired task is remote-state-only; live task is left alone', () => {
  const real = { commandId: '8982ded9-0000-4000-8000-000000000003', listingId: '4a9e40d7-c7ce-4506-834a-51c8da9fce31', offerId: '18928716261',
    intentId: 'edcf7aa8-0000-4000-8000-000000000004' }
  const ageMs = ageSince('2026-12-04T03:45:00Z')
  const body = (status: string): TaskObservation[] => [{ at: at(-60_000), commandId: real.commandId, result: { kind: 'HTTP', httpStatus: 200, tasks: [{ offerId: real.offerId, status }] } }]
  const success = decidePublicationRecovery(realInput(real, { action: 'ACTIVATE', ageMs, tasks: body('SUCCESS'), offer: null }))
  expectDecision(success, 'TASK_CONFIRMED_SUCCESS', 'TASK_REPORTED_SUCCESS')
  assert.equal(success.ownershipDecidedBy, 'EXISTING_PREDICATES')
  expectDecision(decidePublicationRecovery(realInput(real, { action: 'ACTIVATE', ageMs, tasks: body('NEW'), offer: null })), 'STILL_PROCESSING', 'TASK_NON_TERMINAL')
  const gone = decidePublicationRecovery(realInput(real, { action: 'ACTIVATE', ageMs, offer: offer('ACTIVE', -5_000) }))
  expectDecision(gone, 'RESOLVED_REMOTE_STATE_ONLY', 'TASK_ABSENT_REMOTE_MATCHES_GOAL')
  assert.equal(gone.evidenceKind, 'REMOTE_STATE_ONLY')
})

/* ---- latch scenario for 1.673-600.0 against the UNMODIFIED executor ---- */
function executorFixture(over: { legacy: boolean; latest: PublicationCommand | null }) {
  const target = { listingId: LISTING, offerId: OFFER, accountId: ACCOUNT }
  const entries = new Map<string, string>()
  const leases: PublicationLeaseStore = {
    acquire: async (name, owner) => { if (entries.has(name)) return false; entries.set(name, owner); return true },
    renew: async (name, owner) => entries.get(name) === owner,
    release: async (name, owner) => { if (entries.get(name) === owner) entries.delete(name) },
  }
  const snapshot: PublicationSnapshot = { ...target, desiredPublication: 'ACTIVE', intentVersion: 'v1', cachedPublication: 'ENDED',
    observedAt: new Date('2026-12-11T09:00:00Z'), duplicateCount: 1, productActive: true, campaignBlocked: false, legacyPublicationPending: over.legacy }
  const audits: PublicationAudit[] = []
  const sent: string[] = []
  let latest = over.latest
  const adapter: PublicationAdapter = {
    leases, readLocal: async () => snapshot, readRemote: async () => ({ status: 'ENDED', observedAt: NOW }),
    persistObservation: async () => undefined, latestCommand: async () => latest,
    audit: async event => { audits.push(event); if (event.commandId) latest = { commandId: event.commandId, action: event.action, status: event.status } },
    campaignSafe: async () => true,
    send: async (action, commandId) => { sent.push(`${action}:${commandId}`); return { accepted: true } },
    task: async () => 'PENDING', wait: async () => undefined,
  }
  return { target, adapter, audits, sent }
}
const activate = (f: ReturnType<typeof executorFixture>) => executePublicationOperation(f.target, f.adapter, { action: 'ACTIVATE', intentVersion: 'v1', now: NOW, attempts: 1 })
const closedEnd = (status: string): PublicationCommand => ({ commandId: COMMAND, action: 'END', status })

test('latch 1.673-600.0: closed END + legacyPublicationPending=true -> ACTIVATE is skipped, nothing is sent', async () => {
  const f = executorFixture({ legacy: true, latest: closedEnd('SUCCESS') })
  const result = await activate(f)
  assert.equal(result.outcome, 'SKIPPED_SAFETY')
  assert.equal(result.reason, 'LEGACY_PUBLICATION_PENDING')
  assert.deepEqual(f.sent, [])
  // the skip is a command-less audit (PUBLICATION_CHECK in the DB): the executor itself writes no SYNC row
  assert.deepEqual(f.audits.map(a => [a.status, a.reason, a.commandId]), [['SKIPPED_SAFETY', 'LEGACY_PUBLICATION_PENDING', undefined]])
})

test('latch 1.673-600.0: closed END + latch cleared -> exactly one ACTIVATE command is dispatched (journal-first)', async () => {
  const f = executorFixture({ legacy: false, latest: closedEnd('SUCCESS') })
  const result = await activate(f)
  assert.equal(result.outcome, 'PENDING_TIMEOUT')
  assert.equal(f.sent.length, 1)
  assert.match(f.sent[0], /^ACTIVATE:/)
  assert.deepEqual(f.audits.slice(0, 2).map(a => a.status), ['ATTEMPTED', 'PENDING'])
})

test('latch 1.673-600.0: while the END command is still unresolved nothing new is ever sent', async () => {
  const f = executorFixture({ legacy: true, latest: closedEnd('PENDING') })
  const result = await activate(f)
  assert.equal(result.outcome, 'PENDING_TIMEOUT')
  assert.deepEqual(f.sent, [])
})

test('journal option A (shipped in S2): the distinct terminal value IS terminal for the executor: closed, never re-verified, new command only when the latch is clear', async () => {
  const f = executorFixture({ legacy: false, latest: closedEnd(RECOVERY_DISTINCT_TERMINAL_VALUE) })
  const result = await activate(f)
  assert.equal(f.audits[0]?.status, 'ATTEMPTED', 'a NEW command is created, the closed one is not re-verified')
  assert.equal(f.sent.length, 1)
  assert.notEqual(f.audits[0]?.commandId, COMMAND)
  assert.equal(result.outcome, 'PENDING_TIMEOUT')
  const latched = executorFixture({ legacy: true, latest: closedEnd(RECOVERY_DISTINCT_TERMINAL_VALUE) })
  assert.equal((await activate(latched)).reason, 'LEGACY_PUBLICATION_PENDING')
  assert.deepEqual(latched.sent, [])
})
