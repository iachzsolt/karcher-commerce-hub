import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  collectOfferBadgeEvidence,
  decideCampaignReconciliation,
  type BadgeEvidence,
  type ReconciliationMembership,
} from '../src/campaign-reconciliation-recovery.ts'

const OFFER = '12345678901'
const badge = (campaignId: string, status = 'FINISHED', offerId = OFFER) => ({
  offer: { id: offerId }, campaign: { id: campaignId, name: 'x' }, process: { status, rejectionReasons: [] },
})
const ok = (badges: unknown[]) => ({ httpStatus: 200, bodyText: JSON.stringify({ badges }) })

function scripted(...responses: Array<{ httpStatus: number; bodyText: string } | Error>) {
  const calls: Array<{ offerId: string; offset: number; limit: number }> = []
  return {
    calls,
    fetchPage: async (args: { offerId: string; offset: number; limit: number }) => {
      calls.push(args)
      const next = responses[calls.length - 1]
      if (!next) throw new Error('unexpected extra fetch')
      if (next instanceof Error) throw next
      return next
    },
  }
}

const failed = (evidence: BadgeEvidence) => { assert.equal(evidence.ok, false); return (evidence as { reason: string }).reason }

test('empty complete page is complete evidence with no badges', async () => {
  const s = scripted(ok([]))
  const evidence = await collectOfferBadgeEvidence(OFFER, { fetchPage: s.fetchPage })
  assert.deepEqual(evidence, { ok: true, complete: true, pages: 1, badges: [], httpStatuses: [200] })
  assert.deepEqual(s.calls, [{ offerId: OFFER, offset: 0, limit: 1000 }])
})

test('full page followed by a short page pages with offset = limit', async () => {
  const full = Array.from({ length: 3 }, (_, i) => badge(`c${i}`))
  const s = scripted(ok(full), ok([badge('c3')]))
  const evidence = await collectOfferBadgeEvidence(OFFER, { fetchPage: s.fetchPage, pageLimit: 3 })
  assert.equal(evidence.ok, true)
  assert.equal(evidence.ok && evidence.badges.length, 4)
  assert.deepEqual(s.calls.map(c => c.offset), [0, 3])
})

test('exact multiple of the limit requires fetching the following empty page', async () => {
  const s = scripted(ok([badge('a'), badge('b')]), ok([]))
  const evidence = await collectOfferBadgeEvidence(OFFER, { fetchPage: s.fetchPage, pageLimit: 2 })
  assert.equal(evidence.ok, true)
  assert.equal(s.calls.length, 2)
})

test('page cap reached while the last page is full is incomplete', async () => {
  const s = scripted(ok([badge('a'), badge('b')]), ok([badge('c'), badge('d')]))
  assert.equal(failed(await collectOfferBadgeEvidence(OFFER, { fetchPage: s.fetchPage, pageLimit: 2, maxPages: 2 })), 'REMOTE_PAGINATION_INCOMPLETE')
})

test('1000-item page then short page is complete with default limit', async () => {
  const full = Array.from({ length: 1000 }, (_, i) => badge(`c${i}`))
  const s = scripted(ok(full), ok([badge('last')]))
  const evidence = await collectOfferBadgeEvidence(OFFER, { fetchPage: s.fetchPage })
  assert.equal(evidence.ok && evidence.badges.length, 1001)
})

test('fail closed on transport and HTTP errors', async () => {
  assert.equal(failed(await collectOfferBadgeEvidence(OFFER, { fetchPage: scripted(new Error('timeout')).fetchPage })), 'REMOTE_REQUEST_FAILED')
  for (const status of [401, 403, 429, 500, 202, 204]) {
    const evidence = await collectOfferBadgeEvidence(OFFER, { fetchPage: scripted({ httpStatus: status, bodyText: '{"badges":[]}' }).fetchPage })
    assert.equal(failed(evidence), `REMOTE_HTTP_${status}`)
    assert.deepEqual((evidence as { httpStatuses: number[] }).httpStatuses, [status])
  }
})

test('fail closed on malformed bodies', async () => {
  const run = (bodyText: string) => collectOfferBadgeEvidence(OFFER, { fetchPage: scripted({ httpStatus: 200, bodyText }).fetchPage })
  assert.equal(failed(await run('not json')), 'REMOTE_MALFORMED')
  assert.equal(failed(await run('{}')), 'REMOTE_INCOMPLETE')
  assert.equal(failed(await run('[]')), 'REMOTE_INCOMPLETE')
  assert.equal(failed(await run('null')), 'REMOTE_INCOMPLETE')
  assert.equal(failed(await run('{"badges":{}}')), 'REMOTE_INCOMPLETE')
  assert.equal(failed(await run('{"badges":null}')), 'REMOTE_INCOMPLETE')
  assert.equal(failed(await run(JSON.stringify({ badges: [{ offer: { id: OFFER }, campaign: { id: 'c' } }] }))), 'REMOTE_MALFORMED_BADGE')
  assert.equal(failed(await run(JSON.stringify({ badges: [{ offer: {}, campaign: { id: 'c' }, process: { status: 'ACTIVE' } }] }))), 'REMOTE_MALFORMED_BADGE')
  assert.equal(failed(await run(JSON.stringify({ badges: [null] }))), 'REMOTE_MALFORMED_BADGE')
  assert.equal(failed(await run(JSON.stringify({ badges: [badge('c', 'ACTIVE', '999')] }))), 'REMOTE_SCOPE_MISMATCH')
  assert.equal(failed(await run(JSON.stringify({ badges: [badge('c', 'EXPIRED')] }))), 'REMOTE_UNKNOWN_STATUS')
})

test('same offer/campaign with different statuses is inconsistent; identical duplicates are tolerated', async () => {
  assert.equal(failed(await collectOfferBadgeEvidence(OFFER, { fetchPage: scripted(ok([badge('c', 'ACTIVE'), badge('c', 'FINISHED')])).fetchPage })), 'REMOTE_INCONSISTENT')
  const evidence = await collectOfferBadgeEvidence(OFFER, { fetchPage: scripted(ok([badge('c', 'FINISHED'), badge('c', 'FINISHED')])).fetchPage })
  assert.equal(evidence.ok, true)
})

test('invalid offer id fails before fetching', async () => {
  for (const id of ['', 'abc', '12 3', '123abc', '../1']) {
    const s = scripted()
    assert.equal(failed(await collectOfferBadgeEvidence(id, { fetchPage: s.fetchPage })), 'INVALID_OFFER_ID')
    assert.equal(s.calls.length, 0)
  }
})

/* decision */
const now = new Date('2026-12-01T12:00:00.000Z')
const membership = (overrides: Partial<ReconciliationMembership> = {}): ReconciliationMembership => ({
  campaignStatus: 'FINISH_FAILED', applicationStatus: 'PROCESSED', externalApplicationId: 'app-1', applicationError: null, retryCount: 0,
  validTo: new Date(now.getTime() - 2 * 3_600_000), externalCampaignId: 'camp-1',
  finishError: '{"errors":[{"code":"BB42","message":"A kampány lezárult"}]}', ...overrides,
})
const evidenceOf = (...badges: Array<[string, string]>): BadgeEvidence => ({
  ok: true, complete: true, pages: 1, httpStatuses: [200],
  badges: badges.map(([campaignId, status]) => ({ offerId: OFFER, campaignId, status: status as never })),
})

test('decision: absent badge after end -> FINISH; BB42 history is informational only', () => {
  const d = decideCampaignReconciliation(membership(), evidenceOf(['other', 'ACTIVE']), now)
  assert.equal(d.action, 'FINISH')
  assert.equal(d.evidenceKind, 'BADGE_ABSENT_AFTER_END')
  assert.equal(d.bb42History, true)
  const noBb42 = decideCampaignReconciliation(membership({ finishError: 'boom' }), evidenceOf(), now)
  assert.equal(noBb42.action, 'FINISH')
  assert.equal(noBb42.bb42History, false)
})

test('decision: badge absence is authoritative only for ACTIVE / FINISHING / FINISH_FAILED rows', () => {
  for (const campaignStatus of ['ACTIVE', 'FINISHING', 'FINISH_FAILED']) {
    const d = decideCampaignReconciliation(membership({ campaignStatus }), evidenceOf(), now)
    assert.equal(d.action, 'FINISH', campaignStatus)
    assert.equal(d.evidenceKind, 'BADGE_ABSENT_AFTER_END')
  }
  for (const campaignStatus of ['AWAITING_BADGE', 'IN_VERIFICATION', 'WAITING_FOR_PUBLICATION', 'PREPARED', 'DRAFT', 'SOMETHING_NEW', null]) {
    const absent = decideCampaignReconciliation(membership({ campaignStatus }), evidenceOf(['other', 'ACTIVE']), now)
    assert.equal(absent.action, 'UNVERIFIED', String(campaignStatus))
    assert.equal(absent.reason, 'BADGE_ABSENCE_NOT_AUTHORITATIVE_FOR_STATUS')
    assert.equal(absent.evidenceKind, undefined)
    // A terminal matching badge is still positive evidence for pre-badge rows.
    assert.equal(decideCampaignReconciliation(membership({ campaignStatus }), evidenceOf(['camp-1', 'FINISHED']), now).action, 'FINISH')
    assert.equal(decideCampaignReconciliation(membership({ campaignStatus }), evidenceOf(['camp-1', 'DECLINED']), now).action, 'DECLINE')
    assert.equal(decideCampaignReconciliation(membership({ campaignStatus }), evidenceOf(['camp-1', 'ACTIVE']), now).action, 'KEEP')
  }
})

test('decision: BB42 history alone is never sufficient', () => {
  const d = decideCampaignReconciliation(membership(), { ok: false, reason: 'REMOTE_HTTP_500', httpStatuses: [500], pages: 1 }, now)
  assert.equal(d.action, 'UNVERIFIED')
  assert.equal(d.reason, 'REMOTE_HTTP_500')
})

test('decision: non-terminal matching badge keeps', () => {
  for (const status of ['IN_VERIFICATION', 'WAITING_FOR_PUBLICATION', 'ACTIVE']) {
    const d = decideCampaignReconciliation(membership(), evidenceOf(['camp-1', status]), now)
    assert.equal(d.action, 'KEEP')
    assert.equal(d.reason, 'REMOTE_BADGE_NOT_TERMINAL')
  }
})

test('decision: terminal badges', () => {
  assert.equal(decideCampaignReconciliation(membership(), evidenceOf(['camp-1', 'FINISHED']), now).action, 'FINISH')
  const declined = decideCampaignReconciliation(membership(), evidenceOf(['camp-1', 'DECLINED']), now)
  assert.equal(declined.action, 'DECLINE')
  assert.equal(declined.evidenceKind, 'BADGE_TERMINAL')
  assert.equal(decideCampaignReconciliation(membership(), evidenceOf(['camp-1', 'FINISHED'], ['camp-1', 'DECLINED']), now).action, 'FINISH')
  assert.equal(decideCampaignReconciliation(membership(), evidenceOf(['camp-1', 'FINISHED'], ['camp-1', 'ACTIVE']), now).action, 'KEEP')
})

test('decision: non-candidates are never decided', () => {
  const e = evidenceOf()
  assert.equal(decideCampaignReconciliation(membership({ validTo: null }), e, now).action, 'NOT_CANDIDATE')
  assert.equal(decideCampaignReconciliation(membership({ validTo: new Date(now.getTime() - 59 * 60_000) }), e, now).action, 'NOT_CANDIDATE')
  assert.equal(decideCampaignReconciliation(membership({ externalApplicationId: null, applicationStatus: 'SUBMISSION_UNKNOWN' }), e, now).action, 'NOT_CANDIDATE')
  assert.equal(decideCampaignReconciliation(membership({ campaignStatus: 'FINISHED' }), e, now).action, 'NOT_CANDIDATE')
})
