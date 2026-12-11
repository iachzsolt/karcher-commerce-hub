import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { PgDialect } from 'drizzle-orm/pg-core'
import { resolveAllegroStockPolicy, evaluateAutoPauseOwnership, type StockPolicyInput, type AutoPauseOwnershipEvaluation, type PublicationJournalEntry } from '../src/allegro-stock-policy.js'
import { reconcileStockOwnership } from '../src/allegro-stock-ownership.js'
import { syncAllegroInventoryRows, applyAllegroDesiredStock } from '../src/allegro-inventory-sync.js'
import { evaluateAllegroMismatch, effectiveAllegroStock } from '../../web/src/utils/allegroMismatch.js'
import { reconcileAllegroObservation } from '../src/allegro-remote-observation.js'

const input = (): StockPolicyInput => ({ observedStock: 50, desiredStock: 50, publicationStatus: 'ACTIVE', desiredPublicationStatus: 'ACTIVE', stockAutoPaused: false, stockLocked: false, autoStockSync: true, duplicateOfferCount: 1 })
const view = (state: StockPolicyInput) => evaluateAllegroMismatch({ stockAvailable: state.observedStock,
  desiredStock: state.desiredStock, stockAutoPaused: state.stockAutoPaused, publicationStatus: state.publicationStatus,
  desiredPublicationStatus: state.desiredPublicationStatus, priceMinor: 10000,
  stockPolicy: resolveAllegroStockPolicy(state),
}, 10000)

for (const stockLocked of [true, false]) {
  for (const observedStock of [50, 20]) {
    test(`raw quantity comparison: locked=${stockLocked}, observed=${observedStock}`, () => {
      const state = { ...input(), stockLocked, observedStock }
      const before = { ...state }
      assert.equal(view(state).reasons.some(r => r.type === 'STOCK'), observedStock !== 50)
      assert.deepEqual(state, before)
    })
  }
}
test('ENDED matching quantity creates publication mismatch only', () => {
  const result = view({ ...input(), publicationStatus: 'ENDED' })
  assert.deepEqual(result.reasons.map(r => r.type), ['PUBLICATION'])
})
test('ENDED different quantity creates two genuine mismatches', () => {
  assert.deepEqual(view({ ...input(), publicationStatus: 'ENDED', observedStock: 20 }).reasons.map(r => r.type), ['STOCK', 'PUBLICATION'])
})
test('manual inactive listing suppresses quantity action while retaining raw observation', () => {
  const state = { ...input(), desiredPublicationStatus: 'INACTIVE', publicationStatus: 'ENDED', observedStock: 20 }
  assert.equal(resolveAllegroStockPolicy(state).observedStock, 20)
  assert.equal(resolveAllegroStockPolicy(state).comparison, 'SUPPRESSED')
  assert.deepEqual(view(state).reasons, [])
})
test('auto-pause on ACTIVE is an ownership warning, not synthetic stock zero', () => {
  const policy = resolveAllegroStockPolicy({ ...input(), stockAutoPaused: true })
  assert.equal(policy.comparison, 'MATCH')
  assert.equal(policy.sellableStock, 50)
  assert.equal(policy.ownership, 'UNRESOLVED')
})
test('sellable quantity is separate from Allegro observed quantity', () => {
  const policy = resolveAllegroStockPolicy({ ...input(), publicationStatus: 'ENDED' })
  assert.equal(policy.observedStock, 50)
  assert.equal(policy.sellableStock, 0)
  assert.equal(effectiveAllegroStock({ stockAvailable: 50, desiredStock: 50, publicationStatus: 'ACTIVE', desiredPublicationStatus: 'ACTIVE', priceMinor: 10000, stockAutoPaused: true }), 50)
})
test('locked override ignores a zero source in comparison', () => {
  const state = { ...input(), stockLocked: true, sourceStock: 0 }
  assert.equal(view(state).hasDifference, false)
  assert.equal(state.desiredStock, 50)
})
test('unlocked desired zero and observed positive is a real difference', () => {
  assert.equal(view({ ...input(), desiredStock: 0 }).reasons[0].type, 'STOCK')
})
test('structured stock reason includes ownership and guard metadata and raw quantity', () => {
  const reason = view({ ...input(), observedStock: 20, stockLocked: true, autoStockSync: false, duplicateOfferCount: 2, stockAutoPaused: true }).reasons[0]
  assert.equal(reason.remote, 20)
  assert.deepEqual(reason.stock, { locked: true, autoSync: false, duplicateGuard: true, autoPaused: true })
})
test('unknown observation is not converted to zero', () => {
  assert.equal(view({ ...input(), observedStock: null }).reasons[0].type, 'REMOTE_DATA_UNAVAILABLE')
})

/* ------------------------------------------------------------------ *
 * ACTIVATE ownership evidence: the PUBLICATION_OPERATION twin of the
 * END evidence. Journal fixtures mirror recordPublicationAudit rows:
 * ATTEMPTED before dispatch, SUCCESS with commandEvidence after
 * Allegro's task report; offer/account are stamped on every row.
 * ------------------------------------------------------------------ */

const INTENT = '11111111-1111-4111-8111-111111111111'
const OTHER_INTENT = '99999999-9999-4999-8999-999999999999'
const COMMAND = '22222222-2222-4222-8222-222222222222'
const OTHER_COMMAND = '33333333-3333-4333-8333-333333333333'
const ACCOUNT = '44444444-4444-4444-8444-444444444444'
const OTHER_ACCOUNT = '55555555-5555-4555-8555-555555555555'
const OFFER = '12345678901'
const OTHER_OFFER = '10987654321'
const SUCCESS_ID = '66666666-6666-4666-8666-666666666666'
const ATTEMPTED_ID = '77777777-7777-4777-8777-777777777777'
const T = {
  intentAt: new Date('2026-12-10T08:00:00Z'),
  attemptedAt: new Date('2026-12-10T08:01:00Z'),
  successAt: new Date('2026-12-10T08:02:00Z'),
  stockAt: new Date('2026-12-10T08:03:00Z'),
}

const evidencePublication = (overrides: Partial<PublicationJournalEntry> = {}): PublicationJournalEntry => ({
  id: SUCCESS_ID,
  action: 'ACTIVATE',
  status: 'SUCCESS',
  occurredAt: T.successAt,
  commandId: COMMAND,
  intentId: INTENT,
  commandEvidence: 'ALLEGRO_TASK_SUCCESS',
  offerId: OFFER,
  accountId: ACCOUNT,
  attemptedId: ATTEMPTED_ID,
  attemptedAt: T.attemptedAt,
  attemptedCommandId: COMMAND,
  attemptedIntentId: INTENT,
  attemptedOfferId: OFFER,
  attemptedAccountId: ACCOUNT,
  ...overrides,
})

const evaluation = (overrides: Partial<AutoPauseOwnershipEvaluation> = {}): AutoPauseOwnershipEvaluation => ({
  input: { ...input(), stockAutoPaused: true },
  authoritative: true,
  currentIntentId: INTENT,
  currentIntentSource: 'AUTOMATIC',
  publicationIntentAt: T.intentAt,
  expectedAccountId: ACCOUNT,
  expectedOfferId: OFFER,
  expectedEnvironment: 'PRODUCTION',
  actualAccountId: ACCOUNT,
  actualOfferId: OFFER,
  actualEnvironment: 'PRODUCTION',
  actualMarketplace: 'allegro-hu',
  latestPublication: evidencePublication(),
  latestStock: { id: '88888888-8888-4888-8888-888888888888', status: 'SUCCESS', occurredAt: T.stockAt },
  ...overrides,
})

test('fresh ACTIVE equality plus ATTEMPTED+SUCCESS ALLEGRO_TASK_SUCCESS for the current intent clears ownership', () => {
  const decision = evaluateAutoPauseOwnership(evaluation())
  assert.equal(decision.clear, true)
  assert.equal(decision.reason, 'CONFIRMED_REACTIVATION_OBSERVED')
  assert.equal(decision.evidenceEventId, SUCCESS_ID)
  assert.equal(decision.attemptedEventId, ATTEMPTED_ID)
  assert.equal(decision.commandId, COMMAND)
  assert.equal(decision.intentId, INTENT)
})

test('a terminal STOCK_UPDATE after the ACTIVATE evidence does not invalidate it', () => {
  const decision = evaluateAutoPauseOwnership(evaluation({
    latestStock: { id: 'stock-1', status: 'SUCCESS', occurredAt: new Date('2026-12-11T09:00:00Z') },
  }))
  assert.equal(decision.clear, true)
})

test('a terminal FAILED stock command does not pend publication ownership', () => {
  const decision = evaluateAutoPauseOwnership(evaluation({
    latestStock: { id: 'stock-1', status: 'FAILED', occurredAt: T.stockAt },
  }))
  assert.equal(decision.clear, true)
})

test('cached (non-authoritative) ACTIVE is insufficient for ownership cleanup', () => {
  assert.equal(evaluateAutoPauseOwnership(evaluation({ authoritative: false })).clear, false)
})

test('unresolved publication command (ATTEMPTED/PENDING, incl. TASK_NOT_FOUND/timeout diagnostics) is pending, never terminal failure', () => {
  for (const status of ['ATTEMPTED', 'PENDING']) {
    const decision = evaluateAutoPauseOwnership(evaluation({
      latestPublication: evidencePublication({ status, commandEvidence: null }),
    }))
    assert.equal(decision.clear, false, status)
    assert.equal(decision.reason, 'TRANSITION_PENDING', status)
  }
})

test('unresolved stock command is pending even with valid publication evidence', () => {
  for (const status of ['ATTEMPTED', 'PENDING', 'DISPATCH_RESULT_UNKNOWN']) {
    const decision = evaluateAutoPauseOwnership(evaluation({
      latestStock: { id: 'stock-1', status, occurredAt: T.stockAt },
    }))
    assert.equal(decision.clear, false, status)
    assert.equal(decision.reason, 'TRANSITION_PENDING', status)
  }
})

test('missing, REMOTE_STATE_ONLY, failed, END and command-less publication rows are not evidence', () => {
  const cases: Array<PublicationJournalEntry | null> = [
    null,
    evidencePublication({ commandEvidence: 'REMOTE_STATE_ONLY' }),
    evidencePublication({ commandEvidence: null }),
    evidencePublication({ status: 'FAILED' }),
    evidencePublication({ action: 'END' }),
    evidencePublication({ commandId: null, attemptedCommandId: COMMAND }),
  ]
  for (const latestPublication of cases) {
    const decision = evaluateAutoPauseOwnership(evaluation({ latestPublication }))
    assert.equal(decision.clear, false)
    assert.equal(decision.reason, 'NO_COMPLETED_REACTIVATION_EVIDENCE')
  }
})

test('evidence bound to another intent, command, offer or account never confirms the current intent', () => {
  for (const changed of [
    { intentId: OTHER_INTENT },
    { attemptedIntentId: OTHER_INTENT },
    { attemptedCommandId: OTHER_COMMAND },
    { offerId: OTHER_OFFER },
    { attemptedOfferId: OTHER_OFFER },
    { accountId: OTHER_ACCOUNT },
    { attemptedAccountId: OTHER_ACCOUNT },
  ] as const) {
    const decision = evaluateAutoPauseOwnership(evaluation({ latestPublication: evidencePublication(changed) }))
    assert.equal(decision.clear, false, JSON.stringify(changed))
    assert.equal(decision.reason, 'NO_COMPLETED_REACTIVATION_EVIDENCE')
  }
})

test('evidence without its ATTEMPTED row never confirms', () => {
  for (const changed of [
    { attemptedId: null },
    { attemptedAt: null },
    { attemptedCommandId: null },
    { attemptedIntentId: null },
  ] as const) {
    const decision = evaluateAutoPauseOwnership(evaluation({ latestPublication: evidencePublication(changed) }))
    assert.equal(decision.clear, false, JSON.stringify(changed))
  }
})

test('evidence from a previous lifecycle (before publication_intent_at) never confirms', () => {
  const beforeIntent = new Date('2026-12-10T07:59:59Z')
  for (const changed of [
    { attemptedAt: beforeIntent },
    { occurredAt: beforeIntent },
  ] as const) {
    const decision = evaluateAutoPauseOwnership(evaluation({ latestPublication: evidencePublication(changed) }))
    assert.equal(decision.clear, false, JSON.stringify(changed))
    assert.equal(decision.reason, 'NO_COMPLETED_REACTIVATION_EVIDENCE')
  }
  // SUCCESS before its own ATTEMPTED is corrupt journal, never evidence.
  const corrupt = evaluateAutoPauseOwnership(evaluation({
    latestPublication: evidencePublication({ occurredAt: T.attemptedAt, attemptedAt: T.successAt }),
  }))
  assert.equal(corrupt.clear, false)
})

test('scope mismatch (account/offer/environment/marketplace) never clears', () => {
  for (const overrides of [
    { actualAccountId: OTHER_ACCOUNT },
    { actualOfferId: OTHER_OFFER },
    { actualEnvironment: 'SANDBOX' },
    { actualMarketplace: 'allegro-pl' },
    { actualMarketplace: null },
  ] as const) {
    const decision = evaluateAutoPauseOwnership(evaluation(overrides))
    assert.equal(decision.clear, false, JSON.stringify(overrides))
    assert.equal(decision.reason, 'OWNERSHIP_SCOPE_MISMATCH')
  }
})

test('legacy NULL intent never auto-clears, even with otherwise perfect evidence', () => {
  for (const overrides of [
    { currentIntentSource: null, currentIntentId: null, publicationIntentAt: null },
    { currentIntentSource: null },
    { currentIntentId: null },
    { publicationIntentAt: null },
  ] as const) {
    const decision = evaluateAutoPauseOwnership(evaluation(overrides))
    assert.equal(decision.clear, false, JSON.stringify(overrides))
    assert.equal(decision.reason, 'LEGACY_INTENT_AMBIGUOUS')
  }
})

test('a manual current intent supersedes automatic evidence', () => {
  const decision = evaluateAutoPauseOwnership(evaluation({
    currentIntentSource: 'MANUAL',
    currentIntentId: OTHER_INTENT,
  }))
  assert.equal(decision.clear, false)
  assert.equal(decision.reason, 'SUPERSEDED_BY_MANUAL_INTENT')
})

test('inactive desired intent, wrong quantity, ACTIVATING and zero desired stock are not clearable', () => {
  for (const changed of [
    { desiredPublicationStatus: 'INACTIVE' },
    { observedStock: 20 },
    { publicationStatus: 'ACTIVATING' },
    { publicationStatus: 'ENDED' },
    { desiredStock: 0, observedStock: 0 },
    { desiredStock: null },
  ]) {
    const decision = evaluateAutoPauseOwnership(evaluation({
      input: { ...input(), stockAutoPaused: true, ...changed },
    }))
    assert.equal(decision.clear, false, JSON.stringify(changed))
    assert.equal(decision.reason, 'OWNERSHIP_UNRESOLVED')
  }
})

test('manual inactive is never adopted by ownership reconciliation', () => {
  const decision = evaluateAutoPauseOwnership(evaluation({
    input: { ...input(), stockAutoPaused: false, desiredPublicationStatus: 'INACTIVE', publicationStatus: 'ENDED' },
  }))
  assert.equal(decision.reason, 'NOT_AUTOMATION_OWNED')
})

test('locks, duplicate SKU and disabled automation preserve ambiguous ownership', () => {
  for (const changed of [{ stockLocked: true }, { autoStockSync: false }, { duplicateOfferCount: 2 }]) {
    const decision = evaluateAutoPauseOwnership(evaluation({
      input: { ...input(), stockAutoPaused: true, ...changed },
    }))
    assert.equal(decision.reason, 'AUTOMATION_GUARD')
  }
})

test('idempotent repeat evaluation returns the same decision and evidence identity', () => {
  assert.deepEqual(evaluateAutoPauseOwnership(evaluation()), evaluateAutoPauseOwnership(evaluation()))
})

/* ------------------------------------------------------------------ *
 * reconcileStockOwnership against a recording fake database: the
 * atomic statement must pin the exact evidence row the evaluator
 * selected, bound journal reads are limit-1, and blocked decisions
 * never reach the UPDATE. Real-journal behavioral coverage lives in
 * allegro-stock-ownership.pg.test.ts.
 * ------------------------------------------------------------------ */

type RecordedQuery = { sql: string; params: unknown[] }

function fakeDatabase(publicationRows: Array<Record<string, unknown>>, stockRows: Array<Record<string, unknown>>, changed = true, leaseOwned = true) {
  const queries: RecordedQuery[] = []
  const dialect = new PgDialect()
  let leaseOwner = ''
  const leaseInsert: Record<string, unknown> = {
    values: (value: { ownerId: string }) => { leaseOwner = value.ownerId; return leaseInsert },
    onConflictDoUpdate: () => leaseInsert,
    returning: async () => [{ ownerId: leaseOwned ? leaseOwner : 'other-owner' }],
  }
  const leaseUpdate: Record<string, unknown> = {
    set: () => leaseUpdate,
    where: () => leaseUpdate,
    returning: async () => [{ ownerId: leaseOwner }],
  }
  const database = {
    select: () => { throw new Error('reconcile must not select via builder') },
    insert: () => leaseInsert,
    update: () => leaseUpdate,
    delete: () => ({ where: async () => [] }),
    execute: async (query: Parameters<PgDialect['sqlToQuery']>[0]) => {
      const converted = dialect.sqlToQuery(query)
      queries.push({ sql: converted.sql, params: converted.params })
      if (converted.sql.includes('with cleared as')) return { rows: changed ? [{ listing_id: 'listing' }] : [] }
      if (converted.sql.includes('attempted_id')) return { rows: publicationRows }
      if (converted.sql.includes('STOCK_OPERATION')) return { rows: stockRows }
      throw new Error(`unexpected query: ${converted.sql}`)
    },
  }
  return { queries, database }
}

const publicationRow = (overrides: Record<string, unknown> = {}) => ({
  id: SUCCESS_ID, action: 'ACTIVATE', status: 'SUCCESS', occurred_at: T.successAt,
  command_id: COMMAND, intent_id: INTENT, command_evidence: 'ALLEGRO_TASK_SUCCESS',
  offer_id: OFFER, account_id: ACCOUNT,
  attempted_id: ATTEMPTED_ID, attempted_at: T.attemptedAt,
  attempted_command_id: COMMAND, attempted_intent_id: INTENT,
  attempted_offer_id: OFFER, attempted_account_id: ACCOUNT,
  ...overrides,
})
const stockRow = (status: string | null = 'SUCCESS') => ({ id: '88888888-8888-4888-8888-888888888888', status, occurred_at: T.stockAt })
const snapshot = () => ({
  ...input(), listingId: INTENT, stockAutoPaused: true, version: '{}',
  desiredUpdatedAt: new Date(0),
  publicationIntentId: INTENT, publicationIntentSource: 'AUTOMATIC', publicationIntentAt: T.intentAt,
  offerId: OFFER, accountId: ACCOUNT, marketplace: 'allegro-hu', environment: 'PRODUCTION',
})
const observation = () => ({ publicationStatus: 'ACTIVE', stockAvailable: 50, lastSyncedAt: new Date('2026-12-10T08:05:00Z') })
const scope = { accountId: ACCOUNT, environment: 'PRODUCTION' }
const atomicSql = (queries: RecordedQuery[]) => queries.find(q => q.sql.includes('with cleared as'))?.sql ?? ''

test('guarded cleanup pins the evaluator-selected evidence and emits one atomic evidence audit', async () => {
  const { database, queries } = fakeDatabase([publicationRow()], [stockRow()])
  const result = await reconcileStockOwnership(database as never, snapshot(), observation(), scope)
  assert.equal(result.cleared, true)
  assert.equal(result.reason, 'CONFIRMED_REACTIVATION_OBSERVED')

  const publicationFetch = queries.find(q => q.sql.includes('attempted_id'))
  assert.ok(publicationFetch)
  assert.match(publicationFetch.sql, /event_type = 'PUBLICATION_OPERATION'/)
  assert.match(publicationFetch.sql, /limit 1/)
  assert.doesNotMatch(publicationFetch.sql, /'SYNC'/)

  const stockFetch = queries.find(q => q.sql.includes('STOCK_OPERATION') && !q.sql.includes('with cleared as'))
  assert.ok(stockFetch)
  assert.match(stockFetch.sql, /limit 1/)

  const sql = atomicSql(queries)
  assert.match(sql, /set stock_auto_paused=false/)
  assert.match(sql, /publication_intent_at=/, 'intent_at boundary is re-advanced, never updated_at-only')
  assert.match(sql, /to_jsonb\(d\)=/)
  assert.match(sql, /publication_intent_source='AUTOMATIC'/)
  assert.match(sql, /publication_intent_id=/)
  assert.match(sql, /ok\.event_type = 'PUBLICATION_OPERATION'/)
  assert.match(sql, /ok\.old_value = 'ACTIVATE'/)
  assert.match(sql, /ok\.new_value = 'SUCCESS'/)
  assert.match(sql, /'ALLEGRO_TASK_SUCCESS'/)
  assert.match(sql, /att\.metadata_json::jsonb ->> 'commandId' = ok\.metadata_json::jsonb ->> 'commandId'/)
  assert.match(sql, /att\.occurred_at >= d\.publication_intent_at/)
  assert.match(sql, /ok\.occurred_at >= d\.publication_intent_at/)
  assert.match(sql, /pl\.marketplace='allegro-hu'/)
  assert.match(sql, /pa\.environment=/)
  assert.match(sql, /run\.status='RUNNING'/)
  assert.match(sql, /insert into allegro_change_events/)
  assert.doesNotMatch(sql, /set (desired_stock|stock_locked|desired_publication_status|price|regular_price|updated_at)=/)
  assert.doesNotMatch(sql, /event_type='SYNC'/, 'SYNC rows are not publication evidence')

  const update = queries.find(q => q.sql.includes('with cleared as'))!
  assert.ok(update.params.includes(SUCCESS_ID), 'atomic SQL pins the exact SUCCESS row, no re-pick')
  assert.ok(update.params.includes(ATTEMPTED_ID), 'atomic SQL pins the exact ATTEMPTED row')
  assert.ok(update.params.some(p => typeof p === 'string' && p.includes('"evidenceEventId"')), 'audit attribution names the pinned evidence')

  const fetchRows = queries.filter(q => q.sql.includes('attempted_id') || q.sql.includes('STOCK_OPERATION'))
  assert.ok(fetchRows.every(q => /limit 1/.test(q.sql)), 'journal reads are bounded to one row each')
})

test('concurrent state or running transition makes cleanup a no-op in the atomic statement', async () => {
  const { database } = fakeDatabase([publicationRow()], [stockRow()], false)
  const result = await reconcileStockOwnership(database as never, snapshot(), observation(), scope)
  assert.equal(result.cleared, false)
  assert.equal(result.reason, 'CONCURRENT_OR_RUNNING_TRANSITION')
})

test('pending publication or stock command prevents even attempting the ownership UPDATE', async () => {
  for (const [pub, stock] of [
    [publicationRow({ status: 'PENDING', command_evidence: null }), stockRow()],
    [publicationRow(), stockRow('PENDING')],
    [publicationRow(), stockRow('DISPATCH_RESULT_UNKNOWN')],
  ] as const) {
    const { database, queries } = fakeDatabase([pub], [stock])
    const result = await reconcileStockOwnership(database as never, snapshot(), observation(), scope)
    assert.equal(result.cleared, false)
    assert.equal(result.reason, 'TRANSITION_PENDING')
    assert.equal(atomicSql(queries), '')
  }
})

test('REMOTE_STATE_ONLY evidence never reaches the ownership UPDATE', async () => {
  const { database, queries } = fakeDatabase([publicationRow({ command_evidence: 'REMOTE_STATE_ONLY' })], [stockRow()])
  const result = await reconcileStockOwnership(database as never, snapshot(), observation(), scope)
  assert.equal(result.cleared, false)
  assert.equal(result.reason, 'NO_COMPLETED_REACTIVATION_EVIDENCE')
  assert.equal(atomicSql(queries), '')
})

test('an earlier lifecycle activation cannot prove completion of a newer intent', async () => {
  const { database, queries } = fakeDatabase(
    [publicationRow({ attempted_at: new Date('2026-12-10T07:00:00Z'), occurred_at: new Date('2026-12-10T07:30:00Z') })],
    [stockRow()],
  )
  const result = await reconcileStockOwnership(database as never, snapshot(), observation(), scope)
  assert.equal(result.cleared, false)
  assert.equal(result.reason, 'NO_COMPLETED_REACTIVATION_EVIDENCE')
  assert.equal(atomicSql(queries), '')
})

test('legacy NULL intent never reaches the ownership UPDATE', async () => {
  const { database, queries } = fakeDatabase([publicationRow()], [stockRow()])
  const result = await reconcileStockOwnership(database as never, {
    ...snapshot(), publicationIntentId: null, publicationIntentSource: null, publicationIntentAt: null,
  }, observation(), scope)
  assert.equal(result.cleared, false)
  assert.equal(result.reason, 'LEGACY_INTENT_AMBIGUOUS')
  assert.equal(atomicSql(queries), '')
})

test('a held publication lease (same-intent dispatch in flight) prevents clearance without any journal UPDATE', async () => {
  const { database, queries } = fakeDatabase([publicationRow()], [stockRow()], true, false)
  const result = await reconcileStockOwnership(database as never, snapshot(), observation(), scope)
  assert.equal(result.cleared, false)
  assert.equal(result.reason, 'PUBLICATION_BUSY')
  assert.equal(atomicSql(queries), '')
})

for (const actual of [50, 20]) {
  test(`targeted observation preserves intent and leaves only real differences: remote=${actual}`, async () => {
    const state = { ...input(), observedStock: 10, stockLocked: true }
    await reconcileAllegroObservation('offer', async () => ({ id: 'offer', publication: { status: 'ACTIVE', marketplaces: { base: { id: 'allegro-hu' } } }, stock: { available: actual }, sellingMode: { price: { amount: '100', currency: 'HUF' } } }), async observed => { state.observedStock = observed.stockAvailable! })
    assert.equal(state.stockLocked, true)
    assert.equal(state.desiredStock, 50)
    assert.equal(view(state).hasDifference, actual !== 50)
  })
}
test('inventory guards prevent any quantity/publication command or desired overwrite', async () => {
  const rows = [
    { stockLocked: true }, { duplicateOfferCount: 2 }, { autoStockSync: false },
    { publicationStatus: 'ENDED', stockAutoPaused: false, desiredPublicationStatus: 'INACTIVE' },
    { publicationStatus: 'ENDED', stockAutoPaused: false, desiredPublicationStatus: 'ENDED' },
  ].map((override, i) => ({ sku: `test-${i}`, listingId: `listing-${i}`, offerId: `offer-${i}`, targetStock: 50,
    remoteStock: 20, desiredStock: 50, stockLocked: false, stockAutoPaused: false, autoStockSync: true,
    publicationStatus: 'ACTIVE', desiredPublicationStatus: 'ACTIVE', duplicateOfferCount: 1, sourceMissing: false, ...override }))
  const database = { select: () => ({ from: () => ({ where: () => ({ orderBy: async () => [] }) }) }),
    insert: () => ({ values: async () => {} }), update: () => assert.fail('Desired-state mutation') }
  const result = await syncAllegroInventoryRows(database as never, rows, {
    pushStock: async () => assert.fail('Stock command'), pushStatus: async () => assert.fail('Publication command'),
    refresh: async () => assert.fail('Unexpected refresh'),
  })
  assert.equal(result.summary.skipped, 5)
  assert.equal(result.summary.attempted, 0)
  const disabled = await applyAllegroDesiredStock(database as never, [rows[2]])
  assert.equal(disabled.summary.automationDisabled, 1)
})
test('zero-source externally ended listing is not adopted either', async () => {
  const database = { select: () => ({ from: () => ({ where: () => ({ orderBy: async () => [] }) }) }), insert: () => ({ values: async () => {} }), update: () => assert.fail('Adoption') }
  const result = await syncAllegroInventoryRows(database as never, [{ sku: 'legacy', listingId: 'id', offerId: 'offer', targetStock: 0,
    remoteStock: 50, desiredStock: 0, stockLocked: false, stockAutoPaused: false, autoStockSync: true,
    publicationStatus: 'ENDED', desiredPublicationStatus: 'ENDED', duplicateOfferCount: 1, sourceMissing: false }], {
    pushStock: async () => assert.fail('stock'), pushStatus: async () => assert.fail('publication'), refresh: async () => assert.fail('refresh'),
  })
  assert.equal(result.results[0].status, 'OWNERSHIP_UNRESOLVED')
})
test('manual inactive intent is protected even before its remote END is observed', async () => {
  const database = { select: () => ({ from: () => ({ where: () => ({ orderBy: async () => [] }) }) }), insert: () => ({ values: async () => {} }), update: () => assert.fail('Manual intent overwritten') }
  const result = await syncAllegroInventoryRows(database as never, [{ sku: 'manual', listingId: 'id', offerId: 'offer', targetStock: 0,
    remoteStock: 50, desiredStock: 0, stockLocked: false, stockAutoPaused: false, autoStockSync: true,
    publicationStatus: 'ACTIVE', desiredPublicationStatus: 'INACTIVE', duplicateOfferCount: 1, sourceMissing: false }], {
    pushStock: async () => assert.fail('stock'), pushStatus: async () => assert.fail('publication'), refresh: async () => assert.fail('refresh'),
  })
  assert.equal(result.results[0].status, 'MANUAL_INACTIVE')
})
test('ACTIVE inventory pass delegates ownership checks rather than clearing from cached state', async () => {
  const database = { select: () => ({ from: () => ({ where: () => ({ orderBy: async () => [] }) }) }), insert: () => ({ values: async () => {} }), update: () => assert.fail('Unproven cleanup') }
  let checks = 0
  const result = await syncAllegroInventoryRows(database as never, [{ sku: 'owned', listingId: 'id', offerId: 'offer', targetStock: 50,
    remoteStock: 50, desiredStock: 50, stockLocked: false, stockAutoPaused: true, autoStockSync: true,
    publicationStatus: 'ACTIVE', desiredPublicationStatus: 'ACTIVE', duplicateOfferCount: 1, sourceMissing: false }], {
    reconcileOwnership: async () => { checks++; return { cleared: false } },
    pushStock: async () => assert.fail('stock'), pushStatus: async () => assert.fail('publication'), refresh: async () => assert.fail('refresh'),
  })
  assert.equal(checks, 1)
  assert.equal(result.results[0].status, 'OWNERSHIP_RECONCILIATION_REQUIRED')
})
test('comparison and ownership modules contain no remote, campaign, or price mutations', () => {
  for (const file of ['allegro-stock-policy.ts', 'allegro-stock-ownership.ts']) {
    const text = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(text, /fetch\(|allegroAuth|pushStock|pushStatus|listingCampaigns|listingPrice|sale\/badges/)
  }
  const text = readFileSync(new URL('../src/allegro-inventory-sync.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(text, /stockAutoPaused:\s*false|action: 'ADOPT_AUTO_PAUSE'/)
})
