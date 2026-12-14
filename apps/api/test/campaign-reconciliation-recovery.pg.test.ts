/*
 * Campaign reconciliation (PGlite, all migrations): atomic apply, orchestrator,
 * dry-run purity, scoping and revalidation. Remote calls are injected fakes.
 * Concurrency is tested as sequential interleavings (PGlite is single-connection).
 */
import { randomUUID } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase, seedListing } from './support/postgres.ts'
import {
  applyCampaignReconciliation,
  reconcileCampaignMemberships,
  ValidationError,
  type ReconcileItemResult,
} from '../src/campaign-reconciliation-recovery.ts'
import { listingHasProtectingCampaignSql } from '../src/campaign-protection.ts'

type TestDb = Awaited<ReturnType<typeof createTestDatabase>>
let harness: TestDb
before(async () => { harness = await createTestDatabase() })
after(async () => { await harness.close() })

const BB42 = '{"errors":[{"code":"BB42","message":"A kampány lezárult, ezért módosításra már nincs lehetőség.","details":null,"path":"campaign.id","userMessage":"A kampány lezárult, ezért módosításra már nincs lehetőség.","metadata":{}}]}'
const ACTOR = 'admin@example.test'

type Seeded = Awaited<ReturnType<typeof seedListing>>

async function seedMembership(listingId: string, o: Record<string, unknown> = {}, campaignKey = `camp-${randomUUID().slice(0, 8)}`) {
  const v = {
    campaign_status: 'FINISH_FAILED', application_status: 'PROCESSED', external_application_id: 'app-1',
    application_error: null, finish_error: BB42, finish_retry_count: 5, finish_retry_after: null, retry_count: 0,
    dedicated_stock: 7, price_locked: true, desired_price_minor: 1299000, remote_price_minor: 1199000,
    valid_to: new Date(Date.now() - 3 * 3_600_000).toISOString(), ...o,
  }
  const { rows } = await harness.pg.query<{ id: string }>(
    `insert into listing_campaigns (listing_id, external_campaign_id, campaign_status, application_status, external_application_id,
       application_error, finish_error, finish_retry_count, finish_retry_after, retry_count, dedicated_stock, price_locked,
       desired_price_minor, remote_price_minor, valid_to, finish_operation_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'op-1') returning id::text as id`,
    [listingId, campaignKey, v.campaign_status, v.application_status, v.external_application_id, v.application_error, v.finish_error,
      v.finish_retry_count, v.finish_retry_after, v.retry_count, v.dedicated_stock, v.price_locked, v.desired_price_minor,
      v.remote_price_minor, v.valid_to])
  return { id: rows[0].id, campaignKey }
}

const badge = (offerId: string, campaignId: string, status: string) =>
  ({ offer: { id: offerId }, campaign: { id: campaignId, name: 'n' }, process: { status, rejectionReasons: [] } })

function fakeRemote(handler: (call: { offerId: string; offset: number; limit: number }, n: number) => Promise<{ httpStatus: number; bodyText: string }> | { httpStatus: number; bodyText: string }) {
  const calls: Array<{ offerId: string; offset: number; limit: number }> = []
  return {
    calls,
    fetchPage: async (args: { offerId: string; offset: number; limit: number }) => { calls.push(args); return handler(args, calls.length) },
  }
}
const emptyRemote = () => fakeRemote(() => ({ httpStatus: 200, bodyText: '{"badges":[]}' }))

function run(seeded: Seeded, ids: string[], confirm: boolean, remote: ReturnType<typeof fakeRemote>, extra: Partial<Parameters<typeof reconcileCampaignMemberships>[1]> = {}) {
  return reconcileCampaignMemberships({ database: harness.db, fetchPage: remote.fetchPage }, {
    membershipIds: ids, confirm, accountId: seeded.accountId, environment: seeded.environment, actor: ACTOR, ...extra,
  })
}

async function rowOf(id: string) {
  const { rows } = await harness.pg.query<Record<string, unknown>>(`select * from listing_campaigns where id = $1`, [id])
  return rows[0]
}
async function events(listingId: string) {
  const { rows } = await harness.pg.query<{ id: string; event_type: string; source: string; old_value: string | null; new_value: string | null; external_campaign_id: string | null; metadata: Record<string, unknown> }>(
    `select id::text as id, event_type, source, old_value, new_value, external_campaign_id, metadata_json::jsonb as metadata
     from allegro_change_events where listing_id = $1 and source = 'CAMPAIGN_RECONCILIATION' order by id`, [listingId])
  return rows
}
async function snapshot() {
  const out: Record<string, string> = {}
  for (const table of ['listing_campaigns', 'allegro_change_events', 'scheduler_leases', 'listing_desired_states', 'listing_remote_states']) {
    const { rows } = await harness.pg.query<{ s: string }>(`select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text), '[]'::jsonb)::text as s from ${table} t`)
    out[table] = rows[0].s
  }
  return out
}
async function isProtected(listingId: string) {
  const { rows } = await harness.pg.query<{ b: boolean }>(`select ${listingHasProtectingCampaignSql('pl.id')} as b from platform_listings pl where pl.id = $1`, [listingId])
  return rows[0].b
}
const only = (results: ReconcileItemResult[]) => { assert.equal(results.length, 1); return results[0] }

describe('reconcileCampaignMemberships: apply', () => {
  it('expired + BB42 + exhausted retries + complete empty evidence -> FINISHED with exactly one audit event in the same statement', async () => {
    const s = await seedListing(harness.pg, {})
    const m = await seedMembership(s.listingId)
    assert.equal(await isProtected(s.listingId), true)
    const before = await rowOf(m.id)
    const r = only(await run(s, [m.id], true, emptyRemote()))
    assert.equal(r.status, 'OK')
    assert.equal(r.decision, 'FINISH')
    assert.equal(r.evidenceKind, 'BADGE_ABSENT_AFTER_END')
    assert.equal(r.bb42History, true)
    assert.equal(r.applied, true)
    assert.equal(r.classification, 'PROTECTING')
    assert.equal(r.candidate, true)
    assert.equal(r.sku?.startsWith('SKU-'), true)
    const after = await rowOf(m.id)
    assert.equal(after.campaign_status, 'FINISHED')
    assert.equal(after.finish_retry_after, null)
    for (const key of Object.keys(before)) {
      if (['campaign_status', 'finish_retry_after', 'last_synced_at', 'updated_at'].includes(key)) continue
      assert.deepEqual(after[key], before[key], `preserved ${key}`)
    }
    assert.equal(after.finish_error, BB42)
    assert.equal(after.finish_retry_count, 5)
    const ev = await events(s.listingId)
    assert.equal(ev.length, 1)
    assert.equal(ev[0].id, r.eventId)
    assert.equal(ev[0].event_type, 'CAMPAIGN')
    assert.equal(ev[0].old_value, 'FINISH_FAILED')
    assert.equal(ev[0].new_value, 'FINISHED')
    assert.equal(ev[0].external_campaign_id, m.campaignKey)
    assert.equal(ev[0].metadata.reason, 'CAMPAIGN_RECONCILED')
    assert.equal(ev[0].metadata.membershipId, m.id)
    assert.equal(ev[0].metadata.evidenceKind, 'BADGE_ABSENT_AFTER_END')
    assert.equal(ev[0].metadata.bb42History, true)
    assert.equal(ev[0].metadata.actor, ACTOR)
    assert.equal(ev[0].metadata.externalApplicationId, 'app-1')
    assert.equal(ev[0].metadata.badgeCountForOffer, 0)
    assert.deepEqual(ev[0].metadata.httpStatuses, [200])
    assert.equal(ev[0].metadata.pages, 1)
    assert.ok(ev[0].metadata.validTo && ev[0].metadata.decidedAt)
    assert.equal(await isProtected(s.listingId), false)
  })

  it('FINISHED badge -> FINISHED; DECLINED badge -> DECLINED', async () => {
    const s = await seedListing(harness.pg, {})
    const fin = await seedMembership(s.listingId)
    const dec = await seedMembership(s.listingId)
    const remote = fakeRemote(() => ({ httpStatus: 200, bodyText: JSON.stringify({ badges: [badge(s.offerId, fin.campaignKey, 'FINISHED'), badge(s.offerId, dec.campaignKey, 'DECLINED')] }) }))
    const results = await run(s, [fin.id, dec.id], true, remote)
    assert.deepEqual(results.map(r => [r.decision, r.evidenceKind, r.applied]), [['FINISH', 'BADGE_TERMINAL', true], ['DECLINE', 'BADGE_TERMINAL', true]])
    assert.equal((await rowOf(fin.id)).campaign_status, 'FINISHED')
    assert.equal((await rowOf(dec.id)).campaign_status, 'DECLINED')
    assert.equal((await events(s.listingId)).length, 2)
  })

  it('ACTIVE / IN_VERIFICATION / WAITING_FOR_PUBLICATION badge after end -> KEEP, nothing written', async () => {
    for (const status of ['ACTIVE', 'IN_VERIFICATION', 'WAITING_FOR_PUBLICATION']) {
      const s = await seedListing(harness.pg, {})
      const m = await seedMembership(s.listingId)
      const before = await snapshot()
      const remote = fakeRemote(() => ({ httpStatus: 200, bodyText: JSON.stringify({ badges: [badge(s.offerId, m.campaignKey, status)] }) }))
      const r = only(await run(s, [m.id], true, remote))
      assert.equal(r.decision, 'KEEP')
      assert.equal(r.applied, false)
      assert.deepEqual(await snapshot(), before)
    }
  })

  it('remote failures leave everything unchanged (throw, 401, 403, 429, 500, timeout, malformed shapes)', async () => {
    type Reply = { httpStatus: number; bodyText: string }
    const cases: Array<[string, (offerId: string) => Reply]> = [
      ['REMOTE_REQUEST_FAILED', () => { throw new Error('network down') }],
      ['REMOTE_REQUEST_FAILED', () => { throw new DOMException('timed out', 'TimeoutError') }],
      ['REMOTE_HTTP_401', () => ({ httpStatus: 401, bodyText: '{}' })],
      ['REMOTE_HTTP_403', () => ({ httpStatus: 403, bodyText: '{}' })],
      ['REMOTE_HTTP_429', () => ({ httpStatus: 429, bodyText: '{}' })],
      ['REMOTE_HTTP_500', () => ({ httpStatus: 500, bodyText: '{}' })],
      ['REMOTE_MALFORMED', () => ({ httpStatus: 200, bodyText: 'oops' })],
      ['REMOTE_INCOMPLETE', () => ({ httpStatus: 200, bodyText: '{}' })],
      ['REMOTE_INCOMPLETE', () => ({ httpStatus: 200, bodyText: '{"badges":"x"}' })],
      ['REMOTE_MALFORMED_BADGE', offerId => ({ httpStatus: 200, bodyText: JSON.stringify({ badges: [{ offer: { id: offerId } }] }) })],
      ['REMOTE_UNKNOWN_STATUS', offerId => ({ httpStatus: 200, bodyText: JSON.stringify({ badges: [{ offer: { id: offerId }, campaign: { id: 'c' }, process: { status: 'WEIRD' } }] }) })],
    ]
    for (const [reason, handler] of cases) {
      const s = await seedListing(harness.pg, {})
      const m = await seedMembership(s.listingId)
      const before = await snapshot()
      const r = only(await run(s, [m.id], true, fakeRemote(call => handler(call.offerId))))
      assert.equal(r.decision, 'UNVERIFIED')
      assert.equal(r.reason, reason)
      assert.equal(r.applied, false)
      assert.deepEqual(await snapshot(), before)
    }
  })

  it('badge for a different offer id is rejected as scope mismatch', async () => {
    const s = await seedListing(harness.pg, {})
    const m = await seedMembership(s.listingId)
    const before = await snapshot()
    const remote = fakeRemote(() => ({ httpStatus: 200, bodyText: JSON.stringify({ badges: [badge('999', m.campaignKey, 'FINISHED')] }) }))
    const r = only(await run(s, [m.id], true, remote))
    assert.equal(r.decision, 'UNVERIFIED')
    assert.equal(r.reason, 'REMOTE_SCOPE_MISMATCH')
    assert.deepEqual(await snapshot(), before)
  })

  it('pagination: short second page complete; cap reached while full is incomplete', async () => {
    const s = await seedListing(harness.pg, {})
    const m = await seedMembership(s.listingId)
    const others = (n: number, from = 0) => Array.from({ length: n }, (_, i) => badge(s.offerId, `other-${from + i}`, 'ACTIVE'))
    const complete = fakeRemote((_c, n) => ({ httpStatus: 200, bodyText: JSON.stringify({ badges: n === 1 ? others(2) : others(1, 2) }) }))
    const ok = reconcileCampaignMemberships({ database: harness.db, fetchPage: complete.fetchPage, pageLimit: 2 }, {
      membershipIds: [m.id], confirm: false, accountId: s.accountId, environment: s.environment, actor: ACTOR })
    const r = only(await ok)
    assert.equal(r.decision, 'FINISH')
    assert.equal(r.pages, 2)
    const capped = fakeRemote(() => ({ httpStatus: 200, bodyText: JSON.stringify({ badges: others(2) }) }))
    const before = await snapshot()
    const bad = only(await reconcileCampaignMemberships({ database: harness.db, fetchPage: capped.fetchPage, pageLimit: 2, maxPages: 3 }, {
      membershipIds: [m.id], confirm: true, accountId: s.accountId, environment: s.environment, actor: ACTOR }))
    assert.equal(bad.decision, 'UNVERIFIED')
    assert.equal(bad.reason, 'REMOTE_PAGINATION_INCOMPLETE')
    assert.deepEqual(await snapshot(), before)
  })

  it('grace and valid_to: under 1h and null are NOT_CANDIDATE and untouched, no remote call', async () => {
    const s = await seedListing(harness.pg, {})
    const recent = await seedMembership(s.listingId, { valid_to: new Date(Date.now() - 59 * 60_000).toISOString() })
    const nullEnd = await seedMembership(s.listingId, { valid_to: null })
    const before = await snapshot()
    const remote = emptyRemote()
    const results = await run(s, [recent.id, nullEnd.id], true, remote)
    assert.deepEqual(results.map(r => r.decision), ['NOT_CANDIDATE', 'NOT_CANDIDATE'])
    assert.equal(remote.calls.length, 0)
    assert.deepEqual(await snapshot(), before)
  })

  it('overlapping: expired FINISH_FAILED + live ACTIVE (other campaign) -> only the expired one is finished; listing stays protected', async () => {
    const s = await seedListing(harness.pg, {})
    const expired = await seedMembership(s.listingId)
    const live = await seedMembership(s.listingId, { campaign_status: 'ACTIVE', finish_error: null, finish_retry_count: 0, valid_to: new Date(Date.now() + 86_400_000).toISOString() })
    const remote = fakeRemote(() => ({ httpStatus: 200, bodyText: JSON.stringify({ badges: [badge(s.offerId, live.campaignKey, 'ACTIVE')] }) }))
    const r = only(await run(s, [expired.id], true, remote))
    assert.equal(r.decision, 'FINISH')
    assert.equal(r.applied, true)
    assert.equal((await rowOf(expired.id)).campaign_status, 'FINISHED')
    assert.equal((await rowOf(live.id)).campaign_status, 'ACTIVE')
    assert.equal(await isProtected(s.listingId), true)
    // The live membership is not a candidate (not ended).
    assert.equal(only(await run(s, [live.id], true, remote)).decision, 'NOT_CANDIDATE')
  })

  it('processed but badge never observed (AWAITING_BADGE / IN_VERIFICATION / WAITING_FOR_PUBLICATION) + empty badges -> UNVERIFIED, nothing written', async () => {
    for (const campaign_status of ['AWAITING_BADGE', 'IN_VERIFICATION', 'WAITING_FOR_PUBLICATION']) {
      const s = await seedListing(harness.pg, {})
      const m = await seedMembership(s.listingId, { campaign_status, finish_error: null, finish_retry_count: 0 })
      const before = await snapshot()
      const remote = emptyRemote()
      const r = only(await run(s, [m.id], true, remote))
      assert.equal(r.candidate, true)
      assert.equal(remote.calls.length, 1)
      assert.equal(r.decision, 'UNVERIFIED')
      assert.equal(r.reason, 'BADGE_ABSENCE_NOT_AUTHORITATIVE_FOR_STATUS')
      assert.equal(r.applied, false)
      assert.deepEqual(await snapshot(), before)
      assert.equal(await isProtected(s.listingId), true)
    }
  })

  it('never-submitted rows are not candidates and stay untouched', async () => {
    const s = await seedListing(harness.pg, {})
    const draft = await seedMembership(s.listingId, { campaign_status: 'DRAFT', application_status: null, external_application_id: null, finish_error: null, finish_retry_count: 0 })
    const expiredFailed = await seedMembership(s.listingId, { campaign_status: 'PREPARED', application_status: 'FAILED', external_application_id: null, application_error: 'Submission period already expired: 2026-09-20T21:59:00.000Z', finish_error: null })
    const before = await snapshot()
    const remote = emptyRemote()
    const results = await run(s, [draft.id, expiredFailed.id], true, remote)
    assert.deepEqual(results.map(r => [r.classification, r.decision]), [['NOT_SUBMITTED', 'NOT_CANDIDATE'], ['NOT_SUBMITTED', 'NOT_CANDIDATE']])
    assert.equal(remote.calls.length, 0)
    assert.deepEqual(await snapshot(), before)
  })

  it('ambiguous no-app-id rows stay PROTECTING and are not candidates', async () => {
    const s = await seedListing(harness.pg, {})
    const rows = [
      await seedMembership(s.listingId, { campaign_status: 'PREPARED', application_status: 'SUBMISSION_UNKNOWN', external_application_id: null, finish_error: null }),
      await seedMembership(s.listingId, { campaign_status: 'PREPARED', application_status: 'FAILED', external_application_id: null, application_error: 'fetch failed: ETIMEDOUT', finish_error: null }),
      await seedMembership(s.listingId, { campaign_status: 'PREPARED', application_status: 'SCHEDULED', external_application_id: null, retry_count: 1, finish_error: null }),
    ]
    const before = await snapshot()
    const remote = emptyRemote()
    const results = await run(s, rows.map(r => r.id), true, remote)
    assert.deepEqual(results.map(r => [r.classification, r.candidate, r.decision]), rows.map(() => ['PROTECTING', false, 'NOT_CANDIDATE']))
    assert.equal(remote.calls.length, 0)
    assert.deepEqual(await snapshot(), before)
    assert.equal(await isProtected(s.listingId), true)
  })

  it('in-flight SUBMITTING / REQUESTED rows are not candidates', async () => {
    const s = await seedListing(harness.pg, {})
    const a = await seedMembership(s.listingId, { campaign_status: 'SUBMITTING' })
    const b = await seedMembership(s.listingId, { application_status: 'REQUESTED' })
    const before = await snapshot()
    const results = await run(s, [a.id, b.id], true, emptyRemote())
    assert.deepEqual(results.map(r => r.decision), ['NOT_CANDIDATE', 'NOT_CANDIDATE'])
    assert.deepEqual(await snapshot(), before)
  })

  it('manual locks and desired state are untouched', async () => {
    const s = await seedListing(harness.pg, { stockLocked: true, desiredStock: 3, desiredPublicationStatus: 'INACTIVE' })
    const m = await seedMembership(s.listingId, { dedicated_stock: 9, price_locked: true })
    const desired = async () => (await harness.pg.query<{ s: string }>(`select to_jsonb(d)::text as s from listing_desired_states d where listing_id = $1`, [s.listingId])).rows[0].s
    const remoteState = async () => (await harness.pg.query<{ s: string }>(`select to_jsonb(r)::text as s from listing_remote_states r where listing_id = $1`, [s.listingId])).rows[0].s
    const beforeDesired = await desired()
    const beforeRemote = await remoteState()
    const before = await rowOf(m.id)
    assert.equal(only(await run(s, [m.id], true, emptyRemote())).applied, true)
    assert.equal(await desired(), beforeDesired)
    assert.equal(await remoteState(), beforeRemote)
    const after = await rowOf(m.id)
    assert.equal(after.dedicated_stock, before.dedicated_stock)
    assert.equal(after.price_locked, true)
    assert.equal(after.desired_price_minor, before.desired_price_minor)
    assert.equal(after.remote_price_minor, before.remote_price_minor)
  })

  it('repeated confirm is a no-op with no extra audit event', async () => {
    const s = await seedListing(harness.pg, {})
    const m = await seedMembership(s.listingId)
    assert.equal(only(await run(s, [m.id], true, emptyRemote())).applied, true)
    const afterFirst = await snapshot()
    const second = only(await run(s, [m.id], true, emptyRemote()))
    assert.equal(second.applied, false)
    assert.equal(second.decision, 'NOT_CANDIDATE')
    assert.deepEqual(await snapshot(), afterFirst)
    assert.equal((await events(s.listingId)).length, 1)
  })
})

describe('applyCampaignReconciliation: CAS', () => {
  const summary = (s: Seeded) => ({
    evidenceKind: 'BADGE_ABSENT_AFTER_END', bb42History: true, matchingStatuses: [] as string[], pages: 1, httpStatuses: [200],
    badgeCountForOffer: 0, validTo: null, externalApplicationId: s.offerId,
  })
  async function version(id: string) {
    return (await harness.pg.query<{ v: string }>(`select to_jsonb(lc)::text as v from listing_campaigns lc where id = $1`, [id])).rows[0].v
  }

  it('stale version (row changed after the read) -> applied false; row keeps the newer state', async () => {
    const s = await seedListing(harness.pg, {})
    const m = await seedMembership(s.listingId)
    const stale = await version(m.id)
    await harness.pg.query(`update listing_campaigns set campaign_status = 'ACTIVE', updated_at = clock_timestamp() where id = $1`, [m.id])
    const r = await applyCampaignReconciliation(harness.db, { membershipId: m.id, expectedVersion: stale, decision: { action: 'FINISH' }, evidenceSummary: summary(s), actor: ACTOR })
    assert.deepEqual(r, { applied: false, eventId: null })
    assert.equal((await rowOf(m.id)).campaign_status, 'ACTIVE')
    assert.equal((await events(s.listingId)).length, 0)
  })

  it('updated_at bump alone invalidates the version', async () => {
    const s = await seedListing(harness.pg, {})
    const m = await seedMembership(s.listingId)
    const stale = await version(m.id)
    await harness.pg.query(`update listing_campaigns set updated_at = clock_timestamp() where id = $1`, [m.id])
    assert.equal((await applyCampaignReconciliation(harness.db, { membershipId: m.id, expectedVersion: stale, decision: { action: 'FINISH' }, evidenceSummary: summary(s), actor: ACTOR })).applied, false)
  })

  it('change between version read and apply inside the orchestrator (fetch mutates row) -> not applied', async () => {
    const s = await seedListing(harness.pg, {})
    const m = await seedMembership(s.listingId)
    const remote = fakeRemote(async () => {
      await harness.pg.query(`update listing_campaigns set campaign_status = 'FINISHING', updated_at = clock_timestamp() where id = $1`, [m.id])
      return { httpStatus: 200, bodyText: '{"badges":[]}' }
    })
    const r = only(await run(s, [m.id], true, remote))
    assert.equal(r.decision, 'FINISH')
    assert.equal(r.applied, false)
    assert.equal(r.reason, 'STALE_OR_NO_LONGER_ELIGIBLE')
    assert.equal((await rowOf(m.id)).campaign_status, 'FINISHING')
    assert.equal((await events(s.listingId)).length, 0)
  })

  it('two applies with the same version (sequential interleaving): exactly one applied, one event', async () => {
    const s = await seedListing(harness.pg, {})
    const m = await seedMembership(s.listingId)
    const v = await version(m.id)
    const input = { membershipId: m.id, expectedVersion: v, decision: { action: 'FINISH' as const }, evidenceSummary: summary(s), actor: ACTOR }
    const [a, b] = await Promise.all([applyCampaignReconciliation(harness.db, input), applyCampaignReconciliation(harness.db, input)])
    assert.equal([a, b].filter(x => x.applied).length, 1)
    assert.equal((await events(s.listingId)).length, 1)
  })

  it('refuses a membership that stopped being a candidate (valid_to moved to the future / grace)', async () => {
    const s = await seedListing(harness.pg, {})
    const m = await seedMembership(s.listingId, { valid_to: new Date(Date.now() - 30 * 60_000).toISOString() })
    const r = await applyCampaignReconciliation(harness.db, { membershipId: m.id, expectedVersion: await version(m.id), decision: { action: 'FINISH' }, evidenceSummary: summary(s), actor: ACTOR })
    assert.equal(r.applied, false)
    assert.equal((await rowOf(m.id)).campaign_status, 'FINISH_FAILED')
  })

  it('refuses non-protecting (already terminal / never submitted) and in-flight rows at SQL level', async () => {
    const s = await seedListing(harness.pg, {})
    for (const o of [{ campaign_status: 'FINISHED' }, { campaign_status: 'DRAFT', application_status: null, external_application_id: null }, { campaign_status: 'SUBMITTING' }, { application_status: 'REQUESTED' }, { external_application_id: null, application_status: 'SUBMISSION_UNKNOWN' }]) {
      const m = await seedMembership(s.listingId, o)
      const r = await applyCampaignReconciliation(harness.db, { membershipId: m.id, expectedVersion: await version(m.id), decision: { action: 'FINISH' }, evidenceSummary: summary(s), actor: ACTOR })
      assert.equal(r.applied, false, JSON.stringify(o))
    }
    assert.equal((await events(s.listingId)).length, 0)
  })

  it('absence evidence is refused at SQL level for pre-badge rows; terminal-badge evidence is accepted', async () => {
    const s = await seedListing(harness.pg, {})
    for (const campaign_status of ['AWAITING_BADGE', 'IN_VERIFICATION', 'WAITING_FOR_PUBLICATION']) {
      const m = await seedMembership(s.listingId, { campaign_status })
      const absent = await applyCampaignReconciliation(harness.db, { membershipId: m.id, expectedVersion: await version(m.id), decision: { action: 'FINISH' }, evidenceSummary: summary(s), actor: ACTOR })
      assert.equal(absent.applied, false, campaign_status)
      // Missing/unknown evidenceKind is treated as absence (fail closed).
      const unknownKind = await applyCampaignReconciliation(harness.db, { membershipId: m.id, expectedVersion: await version(m.id), decision: { action: 'FINISH' }, evidenceSummary: { ...summary(s), evidenceKind: 'SOMETHING' }, actor: ACTOR })
      assert.equal(unknownKind.applied, false, campaign_status)
      assert.equal((await rowOf(m.id)).campaign_status, campaign_status)
    }
    assert.equal((await events(s.listingId)).length, 0)
    const terminal = await seedMembership(s.listingId, { campaign_status: 'AWAITING_BADGE' })
    const r = await applyCampaignReconciliation(harness.db, { membershipId: terminal.id, expectedVersion: await version(terminal.id), decision: { action: 'FINISH' }, evidenceSummary: { ...summary(s), evidenceKind: 'BADGE_TERMINAL', matchingStatuses: ['FINISHED'] }, actor: ACTOR })
    assert.equal(r.applied, true)
    assert.equal((await rowOf(terminal.id)).campaign_status, 'FINISHED')
    assert.equal((await events(s.listingId)).length, 1)
  })

  it('only FINISH/DECLINE decisions can be applied', async () => {
    const s = await seedListing(harness.pg, {})
    const m = await seedMembership(s.listingId)
    for (const action of ['KEEP', 'UNVERIFIED', 'NOT_CANDIDATE'] as const) {
      await assert.rejects(applyCampaignReconciliation(harness.db, { membershipId: m.id, expectedVersion: await version(m.id), decision: { action }, evidenceSummary: summary(s), actor: ACTOR }))
    }
  })
})

describe('reconcileCampaignMemberships: dry-run, revalidation, scope, validation', () => {
  it('dry-run writes nothing anywhere (campaigns, events, scheduler leases, desired/remote state)', async () => {
    const s = await seedListing(harness.pg, {})
    const a = await seedMembership(s.listingId)
    const b = await seedMembership(s.listingId, { campaign_status: 'DRAFT', application_status: null, external_application_id: null })
    const before = await snapshot()
    const results = await run(s, [a.id, b.id], false, emptyRemote())
    assert.deepEqual(results.map(r => [r.decision, r.applied, r.eventId]), [['FINISH', false, null], ['NOT_CANDIDATE', false, null]])
    assert.deepEqual(await snapshot(), before)
  })

  it('confirm re-fetches and revalidates: dry-run saw no badge, confirm sees ACTIVE -> KEEP, nothing written', async () => {
    const s = await seedListing(harness.pg, {})
    const m = await seedMembership(s.listingId)
    const dry = only(await run(s, [m.id], false, emptyRemote()))
    assert.equal(dry.decision, 'FINISH')
    const before = await snapshot()
    const live = fakeRemote(() => ({ httpStatus: 200, bodyText: JSON.stringify({ badges: [badge(s.offerId, m.campaignKey, 'ACTIVE')] }) }))
    const confirmed = only(await run(s, [m.id], true, live))
    assert.equal(live.calls.length, 1)
    assert.equal(confirmed.decision, 'KEEP')
    assert.equal(confirmed.applied, false)
    assert.deepEqual(await snapshot(), before)
  })

  it('out-of-scope account / environment / archived / inactive account / unknown id -> OUT_OF_SCOPE, no remote call', async () => {
    const s = await seedListing(harness.pg, {})
    const m = await seedMembership(s.listingId)
    const archived = await seedListing(harness.pg, {})
    const am = await seedMembership(archived.listingId)
    await harness.pg.query(`update platform_listings set archived_at = now() where id = $1`, [archived.listingId])
    const inactive = await seedListing(harness.pg, {})
    const im = await seedMembership(inactive.listingId)
    await harness.pg.query(`update platform_accounts set active = false where id = $1`, [inactive.accountId])
    const before = await snapshot()
    const remote = emptyRemote()
    const wrongAccount = only(await reconcileCampaignMemberships({ database: harness.db, fetchPage: remote.fetchPage }, { membershipIds: [m.id], confirm: true, accountId: randomUUID(), environment: s.environment, actor: ACTOR }))
    const wrongEnv = only(await reconcileCampaignMemberships({ database: harness.db, fetchPage: remote.fetchPage }, { membershipIds: [m.id], confirm: true, accountId: s.accountId, environment: 'SANDBOX', actor: ACTOR }))
    const arch = only(await run(archived, [am.id], true, remote))
    const inact = only(await run(inactive, [im.id], true, remote))
    const unknown = only(await run(s, [randomUUID()], true, remote))
    for (const r of [wrongAccount, wrongEnv, arch, inact, unknown]) {
      assert.equal(r.status, 'OUT_OF_SCOPE')
      assert.equal(r.applied, false)
    }
    assert.equal(remote.calls.length, 0)
    assert.deepEqual(await snapshot(), before)
  })

  it('one failing item does not abort the others and writes nothing for itself', async () => {
    const s = await seedListing(harness.pg, {})
    const bad = await seedMembership(s.listingId)
    const good = await seedMembership(s.listingId)
    const failing = { ...bad }
    const remote = fakeRemote((_c, n) => {
      if (n === 1) throw new Error('boom')
      return { httpStatus: 200, bodyText: '{"badges":[]}' }
    })
    const results = await run(s, [failing.id, good.id], true, remote)
    assert.equal(results[0].decision, 'UNVERIFIED')
    assert.equal(results[0].applied, false)
    assert.equal(results[1].applied, true)
    assert.equal((await rowOf(failing.id)).campaign_status, 'FINISH_FAILED')
    assert.equal((await rowOf(good.id)).campaign_status, 'FINISHED')
  })

  it('validates ids: 0, 11, duplicate, non-uuid, non-boolean confirm', async () => {
    const s = await seedListing(harness.pg, {})
    const remote = emptyRemote()
    const id = randomUUID()
    await assert.rejects(run(s, [], false, remote), ValidationError)
    await assert.rejects(run(s, Array.from({ length: 11 }, () => randomUUID()), false, remote), ValidationError)
    await assert.rejects(run(s, [id, id], false, remote), ValidationError)
    await assert.rejects(run(s, ['not-a-uuid'], false, remote), ValidationError)
    await assert.rejects(run(s, [id], 'yes' as unknown as boolean, remote), ValidationError)
    assert.equal(remote.calls.length, 0)
    assert.equal((await run(s, Array.from({ length: 10 }, () => randomUUID()), false, remote)).length, 10)
  })
})
