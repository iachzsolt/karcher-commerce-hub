/*
 * Campaign membership protection classifier: truth table, TS <-> SQL equivalence
 * (PGlite, all migrations) and the reconciliation-candidate helper.
 */
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase, seedListing } from './support/postgres.ts'
import {
  CAMPAIGN_RECONCILE_GRACE_MS,
  campaignMembershipProtectsSql,
  classifyCampaignMembership,
  isReconciliationCandidate,
  listingHasProtectingCampaignSql,
  type CampaignMembershipRow,
} from '../src/campaign-protection.ts'

type TestDb = Awaited<ReturnType<typeof createTestDatabase>>
let harness: TestDb

before(async () => { harness = await createTestDatabase() })
after(async () => { await harness.close() })

const EXPIRED = 'Automatic submission stopped because the campaign period expired: 2026-09-20T21:59:00.000Z'
const ALREADY = 'Submission period already expired: 2026-09-20T21:59:00.000Z'
const BB18 = '{"errors":[{"code":"BB18","message":"Invalid campaign","details":null,"path":"campaign.id","metadata":{}}]}'

function row(overrides: Partial<CampaignMembershipRow> = {}): CampaignMembershipRow {
  return { campaignStatus: null, applicationStatus: null, externalApplicationId: null, applicationError: null, retryCount: 0, ...overrides }
}

describe('classifyCampaignMembership truth table', () => {
  const cases: Array<[string, Partial<CampaignMembershipRow>, string]> = [
    ['FINISHED campaign', { campaignStatus: 'FINISHED', applicationStatus: 'PROCESSED', externalApplicationId: 'a' }, 'TERMINAL'],
    ['DECLINED campaign', { campaignStatus: 'DECLINED', applicationStatus: 'PROCESSED', externalApplicationId: 'a' }, 'TERMINAL'],
    ['DECLINED application, other status', { campaignStatus: 'ACTIVE', applicationStatus: 'DECLINED', externalApplicationId: 'a' }, 'TERMINAL'],
    ['DECLINED/DECLINED', { campaignStatus: 'DECLINED', applicationStatus: 'DECLINED' }, 'TERMINAL'],
    ['terminal wins over missing app id', { campaignStatus: 'FINISHED', applicationStatus: null }, 'TERMINAL'],
    ['all null', {}, 'PROTECTING'],
    ['null/null statuses, no app id, retry 0 -> protecting (campaign status required)', { campaignStatus: null, applicationStatus: null }, 'PROTECTING'],
    ['DRAFT / null', { campaignStatus: 'DRAFT' }, 'NOT_SUBMITTED'],
    ['DRAFT / empty app status', { campaignStatus: 'DRAFT', applicationStatus: '' }, 'NOT_SUBMITTED'],
    ['DRAFT / PREPARED', { campaignStatus: 'DRAFT', applicationStatus: 'PREPARED' }, 'NOT_SUBMITTED'],
    ['PREPARED / PREPARED', { campaignStatus: 'PREPARED', applicationStatus: 'PREPARED' }, 'NOT_SUBMITTED'],
    ['PREPARED / SCHEDULED retry 0', { campaignStatus: 'PREPARED', applicationStatus: 'SCHEDULED' }, 'NOT_SUBMITTED'],
    ['PREPARED / SCHEDULED retry 1', { campaignStatus: 'PREPARED', applicationStatus: 'SCHEDULED', retryCount: 1 }, 'PROTECTING'],
    ['PREPARED / null retry null', { campaignStatus: 'PREPARED', applicationStatus: null, retryCount: null }, 'NOT_SUBMITTED'],
    ['PREPARED / PREPARED with app id', { campaignStatus: 'PREPARED', applicationStatus: 'PREPARED', externalApplicationId: 'a' }, 'PROTECTING'],
    ['ACTIVE / SCHEDULED', { campaignStatus: 'ACTIVE', applicationStatus: 'SCHEDULED' }, 'PROTECTING'],
    ['SUBMITTING', { campaignStatus: 'PREPARED', applicationStatus: 'SUBMITTING' }, 'PROTECTING'],
    ['SUBMISSION_UNKNOWN', { campaignStatus: 'PREPARED', applicationStatus: 'SUBMISSION_UNKNOWN' }, 'PROTECTING'],
    ['REQUESTED without id', { campaignStatus: 'PREPARED', applicationStatus: 'REQUESTED' }, 'PROTECTING'],
    ['FAILED pre-dispatch (period expired) retry 0', { campaignStatus: 'PREPARED', applicationStatus: 'FAILED', applicationError: EXPIRED }, 'NOT_SUBMITTED'],
    ['FAILED pre-dispatch (already expired) retry 0', { campaignStatus: 'PREPARED', applicationStatus: 'FAILED', applicationError: ALREADY }, 'NOT_SUBMITTED'],
    ['FAILED pre-dispatch with any campaign status', { campaignStatus: 'ACTIVE', applicationStatus: 'FAILED', applicationError: EXPIRED }, 'NOT_SUBMITTED'],
    ['FAILED pre-dispatch retry 1', { campaignStatus: 'PREPARED', applicationStatus: 'FAILED', applicationError: EXPIRED, retryCount: 1 }, 'PROTECTING'],
    ['FAILED pre-dispatch with app id', { campaignStatus: 'PREPARED', applicationStatus: 'FAILED', applicationError: EXPIRED, externalApplicationId: 'a' }, 'PROTECTING'],
    ['FAILED BB18 JSON', { campaignStatus: 'PREPARED', applicationStatus: 'FAILED', applicationError: BB18 }, 'PROTECTING'],
    ['FAILED exception text', { campaignStatus: 'PREPARED', applicationStatus: 'FAILED', applicationError: 'fetch failed: ETIMEDOUT' }, 'PROTECTING'],
    ['FAILED stopped after N attempts', { campaignStatus: 'PREPARED', applicationStatus: 'FAILED', applicationError: 'Automatic submission stopped after 3 failed attempts' }, 'PROTECTING'],
    ['FAILED null error', { campaignStatus: 'PREPARED', applicationStatus: 'FAILED' }, 'PROTECTING'],
    ['pre-dispatch message but not FAILED', { campaignStatus: 'PREPARED', applicationStatus: 'SUBMISSION_UNKNOWN', applicationError: EXPIRED }, 'PROTECTING'],
    ['message not at start', { campaignStatus: 'PREPARED', applicationStatus: 'FAILED', applicationError: `x ${EXPIRED}` }, 'PROTECTING'],
    ['FINISH_FAILED stale (production shape)', { campaignStatus: 'FINISH_FAILED', applicationStatus: 'PROCESSED', externalApplicationId: 'a' }, 'PROTECTING'],
    ['FINISHING / PROCESSED', { campaignStatus: 'FINISHING', applicationStatus: 'PROCESSED', externalApplicationId: 'a' }, 'PROTECTING'],
    ['ACTIVE / PROCESSED', { campaignStatus: 'ACTIVE', applicationStatus: 'PROCESSED', externalApplicationId: 'a' }, 'PROTECTING'],
  ]
  for (const [name, overrides, expected] of cases) {
    it(name, () => assert.equal(classifyCampaignMembership(row(overrides)), expected))
  }
})

describe('SQL fragment', () => {
  it('rejects unsafe aliases and expressions', () => {
    assert.throws(() => campaignMembershipProtectsSql('lc; drop table x'))
    assert.throws(() => campaignMembershipProtectsSql('LC'))
    assert.throws(() => campaignMembershipProtectsSql('1lc'))
    assert.throws(() => listingHasProtectingCampaignSql('d.listing_id) or (1=1'))
    assert.throws(() => listingHasProtectingCampaignSql('d.listing_id', 'a b'))
    assert.doesNotThrow(() => listingHasProtectingCampaignSql('d.listing_id'))
  })

  it('TS and SQL classifiers agree for every generated row', async () => {
    const statuses = [null, 'DRAFT', 'PREPARED', 'ACTIVE', 'FINISHED', 'DECLINED', 'FINISH_FAILED', 'FINISHING', 'SUBMITTING']
    const applications = [null, '', 'PREPARED', 'SCHEDULED', 'SUBMITTING', 'SUBMISSION_UNKNOWN', 'REQUESTED', 'PROCESSED', 'DECLINED', 'FAILED']
    const ids = [null, 'app-1']
    const errors = [null, '', EXPIRED, ALREADY, BB18, 'fetch failed: ETIMEDOUT', 'Automatic submission stopped after 3 failed attempts']
    const retries = [0, 1]
    const rows: Array<CampaignMembershipRow & { key: string }> = []
    for (const campaignStatus of statuses) for (const applicationStatus of applications) for (const externalApplicationId of ids)
      for (const applicationError of errors) for (const retryCount of retries) {
        rows.push({ key: `c${rows.length}`, campaignStatus, applicationStatus, externalApplicationId, applicationError, retryCount })
      }
    assert.ok(rows.length >= 60)
    const seeded = await seedListing(harness.pg, {})
    await harness.pg.query(
      `insert into listing_campaigns (listing_id, external_campaign_id, campaign_status, application_status, external_application_id, application_error, retry_count)
       select $1::uuid, x.key, x."campaignStatus", x."applicationStatus", x."externalApplicationId", x."applicationError", x."retryCount"
       from jsonb_to_recordset($2::jsonb) as x(key text, "campaignStatus" text, "applicationStatus" text, "externalApplicationId" text, "applicationError" text, "retryCount" int)`,
      [seeded.listingId, JSON.stringify(rows)],
    )
    const { rows: out } = await harness.pg.query<{ external_campaign_id: string; protects: boolean | null }>(
      `select lc.external_campaign_id, ${campaignMembershipProtectsSql('lc')} as protects from listing_campaigns lc where lc.listing_id = $1`,
      [seeded.listingId],
    )
    assert.equal(out.length, rows.length)
    const byKey = new Map(rows.map(r => [r.key, r]))
    for (const o of out) {
      assert.ok(o.protects === true || o.protects === false, 'never NULL')
      assert.equal(o.protects, classifyCampaignMembership(byKey.get(o.external_campaign_id)!) === 'PROTECTING', o.external_campaign_id)
    }
  })

  it('NULL columns never yield NULL', async () => {
    const seeded = await seedListing(harness.pg, {})
    await harness.pg.query(`insert into listing_campaigns (listing_id, external_campaign_id) values ($1, 'nulls')`, [seeded.listingId])
    const { rows } = await harness.pg.query<{ protects: boolean | null }>(
      `select ${campaignMembershipProtectsSql('lc')} as protects from listing_campaigns lc where lc.listing_id = $1`, [seeded.listingId])
    assert.equal(rows[0].protects, true)
  })

  async function listingProtected(listingId: string) {
    const { rows } = await harness.pg.query<{ blocked: boolean }>(
      `select ${listingHasProtectingCampaignSql('pl.id')} as blocked from platform_listings pl where pl.id = $1`, [listingId])
    return rows[0].blocked
  }
  async function addCampaign(listingId: string, key: string, r: Partial<CampaignMembershipRow>) {
    await harness.pg.query(
      `insert into listing_campaigns (listing_id, external_campaign_id, campaign_status, application_status, external_application_id, application_error, retry_count)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [listingId, key, r.campaignStatus ?? null, r.applicationStatus ?? null, r.externalApplicationId ?? null, r.applicationError ?? null, r.retryCount ?? 0])
  }

  it('listing with one TERMINAL and one PROTECTING membership is protected', async () => {
    const seeded = await seedListing(harness.pg, {})
    await addCampaign(seeded.listingId, 't', { campaignStatus: 'FINISHED', applicationStatus: 'PROCESSED', externalApplicationId: 'a' })
    assert.equal(await listingProtected(seeded.listingId), false)
    await addCampaign(seeded.listingId, 'p', { campaignStatus: 'ACTIVE', applicationStatus: 'PROCESSED', externalApplicationId: 'b' })
    assert.equal(await listingProtected(seeded.listingId), true)
  })

  it('listing with only NOT_SUBMITTED / TERMINAL memberships is not protected; no memberships is not protected', async () => {
    const seeded = await seedListing(harness.pg, {})
    assert.equal(await listingProtected(seeded.listingId), false)
    await addCampaign(seeded.listingId, 'n1', { campaignStatus: 'DRAFT' })
    await addCampaign(seeded.listingId, 'n2', { campaignStatus: 'PREPARED', applicationStatus: 'FAILED', applicationError: EXPIRED })
    await addCampaign(seeded.listingId, 't1', { campaignStatus: 'DECLINED', applicationStatus: 'DECLINED' })
    assert.equal(await listingProtected(seeded.listingId), false)
    await addCampaign(seeded.listingId, 'amb', { campaignStatus: 'PREPARED', applicationStatus: 'SUBMISSION_UNKNOWN' })
    assert.equal(await listingProtected(seeded.listingId), true)
  })
})

describe('isReconciliationCandidate', () => {
  const now = new Date('2026-12-01T12:00:00.000Z')
  const base = { campaignStatus: 'FINISH_FAILED', applicationStatus: 'PROCESSED', externalApplicationId: 'app-1', applicationError: null, retryCount: 0 }
  const at = (offsetMs: number) => new Date(now.getTime() - offsetMs)

  it('exactly one hour after validTo is a candidate; 59 minutes is not', () => {
    assert.equal(CAMPAIGN_RECONCILE_GRACE_MS, 3_600_000)
    assert.equal(isReconciliationCandidate({ ...base, validTo: at(3_600_000) }, now), true)
    assert.equal(isReconciliationCandidate({ ...base, validTo: at(3_600_001) }, now), true)
    assert.equal(isReconciliationCandidate({ ...base, validTo: at(59 * 60_000) }, now), false)
    assert.equal(isReconciliationCandidate({ ...base, validTo: at(3_599_999) }, now), false)
    assert.equal(isReconciliationCandidate({ ...base, validTo: new Date(now.getTime() + 1000) }, now), false)
  })
  it('accepts ISO string validTo', () => {
    assert.equal(isReconciliationCandidate({ ...base, validTo: at(7_200_000).toISOString() }, now), true)
    assert.equal(isReconciliationCandidate({ ...base, validTo: 'not a date' }, now), false)
  })
  it('null/undefined validTo is not a candidate', () => {
    assert.equal(isReconciliationCandidate({ ...base, validTo: null }, now), false)
    assert.equal(isReconciliationCandidate({ ...base, validTo: undefined }, now), false)
  })
  it('in-flight statuses are not candidates', () => {
    assert.equal(isReconciliationCandidate({ ...base, campaignStatus: 'SUBMITTING', validTo: at(7_200_000) }, now), false)
    assert.equal(isReconciliationCandidate({ ...base, applicationStatus: 'SUBMITTING', validTo: at(7_200_000) }, now), false)
    assert.equal(isReconciliationCandidate({ ...base, applicationStatus: 'REQUESTED', validTo: at(7_200_000) }, now), false)
  })
  it('rows without an application id are not candidates', () => {
    assert.equal(isReconciliationCandidate({ ...base, externalApplicationId: null, validTo: at(7_200_000) }, now), false)
    assert.equal(isReconciliationCandidate({ ...base, externalApplicationId: null, applicationStatus: 'SUBMISSION_UNKNOWN', validTo: at(7_200_000) }, now), false)
    assert.equal(isReconciliationCandidate({ ...base, externalApplicationId: null, applicationStatus: 'FAILED', applicationError: 'timeout', validTo: at(7_200_000) }, now), false)
  })
  it('terminal and never-submitted rows are not candidates', () => {
    assert.equal(isReconciliationCandidate({ ...base, campaignStatus: 'FINISHED', validTo: at(7_200_000) }, now), false)
    assert.equal(isReconciliationCandidate({ ...base, applicationStatus: 'DECLINED', validTo: at(7_200_000) }, now), false)
    assert.equal(isReconciliationCandidate({ ...base, externalApplicationId: null, campaignStatus: 'DRAFT', applicationStatus: null, validTo: at(7_200_000) }, now), false)
  })
  it('ACTIVE and FINISHING expired memberships with an application id are candidates', () => {
    assert.equal(isReconciliationCandidate({ ...base, campaignStatus: 'ACTIVE', validTo: at(7_200_000) }, now), true)
    assert.equal(isReconciliationCandidate({ ...base, campaignStatus: 'FINISHING', validTo: at(7_200_000) }, now), true)
  })
})
