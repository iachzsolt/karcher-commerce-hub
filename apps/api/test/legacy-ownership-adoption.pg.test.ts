/*
 * E2.5: legacy ownership adoption on PGlite (every migration applied, real SQL).
 * Allegro is fake and GET-only: the fake throws on any non-GET method.
 * PGlite is single-connection: interleavings are SIMULATED by mutating state between the
 * evidence read and the guarded write (the stale reviewed version/import run is then passed
 * to the write). True parallel sessions are exercised on real PostgreSQL (e25 pg-evidence).
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import { createTestDatabase, journal, readDesired, seedListing, type SeededListing, type TestDatabase } from './support/postgres.ts'
import { createPublicationLeaseStore, savePublicationIntent } from '../src/allegro-publication-store.ts'
import { withPublicationLease } from '../src/allegro-publication-operation.ts'
import { classifyPublicationOwnership, beginAutomaticEndIntent, beginAutomaticActivateIntent, recoverStaleAutoPauseForZeroStockBound, confirmAutomaticEndOwnership } from '../src/allegro-publication-intent.ts'
import { evaluateAutoPauseOwnership } from '../src/allegro-stock-policy.ts'
import {
  applyLegacyAdoption, confirmLegacyAdoption, decideLegacyAdoption, dryRunLegacyAdoption, loadAdoptionFacts, revertLegacyAdoptionLocked,
  LEGACY_ADOPTION_EVENT, LEGACY_ADOPTION_REVERT_EVENT, type AdoptionFacts, type LegacyAdoptionPorts, type LiveOfferObservation,
} from '../src/legacy-ownership-adoption.ts'
import { isLegacyAdoptionConfirmEnabled, parseLegacyAdoptionBody, runLegacyAdoptionRoute } from '../src/legacy-ownership-adoption-route.ts'

let t: TestDatabase
before(async () => { t = await createTestDatabase() })
after(async () => { await t.close() })

class FakeAllegro {
  log: string[] = []
  status = 'ACTIVE'
  http = 200
  onOffer?: () => Promise<void>
  constructor(private readonly offerId: string) {}
  fetchOffer = async (offerId: string) => {
    this.log.push(`GET ${offerId}`)
    await this.onOffer?.()
    if (this.http !== 200) return { httpStatus: this.http, id: null, status: null, complete: false }
    return { httpStatus: 200, id: this.offerId, status: this.status, complete: true }
  }
}

type Seed = { s: SeededListing; sku: string; connectionId: string; importRunId: string }
async function seedLegacy(options: { stock?: number; updatedBy?: string; paused?: boolean; remote?: 'ACTIVE' | 'ENDED' } = {}): Promise<Seed> {
  const s = await seedListing(t.pg, {
    desiredPublicationStatus: 'ACTIVE', desiredStock: options.stock ?? 0, stockAutoPaused: options.paused ?? true, remoteStock: 7,
    remotePublicationStatus: options.remote ?? 'ACTIVE',
  })
  await t.pg.query(`update listing_desired_states set updated_by = $2, price_locked = true, list_price_minor = 1299000, regular_price_minor = 1299000 where listing_id = $1`,
    [s.listingId, options.updatedBy ?? 'COMMERCE_HUB_INVENTORY'])
  const sku = (await t.pg.query<{ sku: string }>(`select sku from products where id = $1`, [s.productId])).rows[0].sku
  // exactly one active INVENTORY connection at a time
  await t.pg.query(`update data_connections set is_active = false where purpose = 'INVENTORY'`)
  const connectionId = randomUUID()
  await t.pg.query(`insert into data_connections (id, name, source_type, purpose, is_active) values ($1, 'src', 'GOOGLE_SHEETS', 'INVENTORY', true)`, [connectionId])
  const importRunId = randomUUID()
  await t.pg.query(`insert into inventory_import_runs (id, connection_id, status, rows_read, rows_imported, started_at, finished_at)
    values ($1, $2, 'SUCCESS', 2, 2, now() - interval '3 minutes', now() - interval '2 minutes')`, [importRunId, connectionId])
  return { s, sku, connectionId, importRunId }
}

const leasesFor = () => createPublicationLeaseStore(t.db)
function portsFor(seed: Seed, allegro: FakeAllegro, overrides: Partial<LegacyAdoptionPorts> = {}): LegacyAdoptionPorts {
  return {
    database: t.db, leases: leasesFor(), scope: { accountId: seed.s.accountId, environment: seed.s.environment }, sessionAccountId: seed.s.accountId,
    actor: 'admin@example.test', now: () => new Date(), fetchOffer: allegro.fetchOffer, ...overrides,
  }
}
const target = (seed: Seed) => ({ accountId: seed.s.accountId, listingId: seed.s.listingId, offerId: seed.s.offerId })

async function dry(seed: Seed, allegro = new FakeAllegro(seed.s.offerId)) {
  const outcome = await dryRunLegacyAdoption(portsFor(seed, allegro), seed.s.listingId)
  assert.equal(outcome.kind, 'DRY_RUN')
  return outcome.kind === 'DRY_RUN' ? outcome : (undefined as never)
}
async function confirm(seed: Seed, allegro = new FakeAllegro(seed.s.offerId), reviewed?: { version: string; importRunId: string }) {
  const d = reviewed ? null : await dry(seed, allegro)
  return confirmLegacyAdoption(portsFor(seed, allegro), {
    listingId: seed.s.listingId,
    expectedDesiredVersion: reviewed?.version ?? d!.facts.version,
    expectedImportRunId: reviewed?.importRunId ?? d!.facts.importRunId!,
    attestationReason: 'reviewed the listing',
  })
}
const events = async (seed: Seed, type: string) => (await journal(t.pg, seed.s.listingId)).filter(e => e.event_type === type)
const priceSnapshot = async (seed: Seed) => JSON.stringify((await t.pg.query(
  `select list_price_minor, regular_price_minor, price_locked, desired_stock, stock_locked, auto_stock_sync from listing_desired_states where listing_id = $1`, [seed.s.listingId])).rows[0])

describe('dry run', () => {
  it('is ADOPTABLE for a clean legacy row and writes nothing', async () => {
    const seed = await seedLegacy()
    const before = { desired: await readDesired(t.pg, seed.s.listingId), j: await journal(t.pg, seed.s.listingId) }
    const allegro = new FakeAllegro(seed.s.offerId)
    const out = await dry(seed, allegro)
    assert.equal(out.decision.verdict, 'ADOPTABLE')
    assert.deepEqual(out.decision.reasons, [])
    assert.equal(out.binding.expectedImportRunId, seed.importRunId)
    assert.deepEqual(await readDesired(t.pg, seed.s.listingId), before.desired)
    assert.deepEqual(await journal(t.pg, seed.s.listingId), before.j)
    assert.deepEqual(allegro.log, [`GET ${seed.s.offerId}`])
  })
  it('price_locked is not a predicate', async () => {
    const seed = await seedLegacy()
    assert.equal((await dry(seed)).facts.priceLocked, true)
    assert.equal((await dry(seed)).decision.verdict, 'ADOPTABLE')
  })
})

describe('refusals: every predicate (dry run reports it, confirm refuses and writes nothing)', () => {
  const cases: Array<[string, string, (seed: Seed) => Promise<void>, ((a: FakeAllegro) => void)?]> = [
    ['NOT_LEGACY_INTENT', 'AUTOMATIC intent present', async s => { await t.pg.query(`update listing_desired_states set publication_intent_source='AUTOMATIC', publication_intent_id=gen_random_uuid(), publication_intent_at=now() where listing_id=$1`, [s.s.listingId]) }],
    ['NOT_AUTO_PAUSED', 'flag already false', async s => { await t.pg.query(`update listing_desired_states set stock_auto_paused=false where listing_id=$1`, [s.s.listingId]) }],
    ['DESIRED_NOT_ACTIVE', 'desired INACTIVE', async s => { await t.pg.query(`update listing_desired_states set desired_publication_status='INACTIVE' where listing_id=$1`, [s.s.listingId]) }],
    ['DESIRED_STOCK_NOT_ZERO', 'desired stock 5', async s => { await t.pg.query(`update listing_desired_states set desired_stock=5 where listing_id=$1`, [s.s.listingId]) }],
    ['AUTO_SYNC_OFF', 'auto sync off', async s => { await t.pg.query(`update listing_desired_states set auto_stock_sync=false where listing_id=$1`, [s.s.listingId]) }],
    ['STOCK_LOCKED', 'stock lock', async s => { await t.pg.query(`update listing_desired_states set stock_locked=true where listing_id=$1`, [s.s.listingId]) }],
    ['LAST_WRITER_NOT_AUTOMATION', 'updated_by UI', async s => { await t.pg.query(`update listing_desired_states set updated_by='COMMERCE_HUB_UI' where listing_id=$1`, [s.s.listingId]) }],
    ['REMOTE_NOT_ACTIVE', 'persisted remote ENDED', async s => { await t.pg.query(`update listing_remote_states set publication_status='ENDED' where listing_id=$1`, [s.s.listingId]) }],
    ['REMOTE_OBSERVATION_STALE', 'persisted remote 1h old', async s => { await t.pg.query(`update listing_remote_states set last_synced_at=now()-interval '1 hour' where listing_id=$1`, [s.s.listingId]) }],
    ['LIVE_OFFER_NOT_ACTIVE', 'live ENDED', async () => undefined, a => { a.status = 'ENDED' }],
    ['LIVE_OFFER_UNAVAILABLE', 'live 429', async () => undefined, a => { a.http = 429 }],
    ['MANUAL_INTENT_EVIDENCE', 'PUBLICATION_INTENT event', async s => { await t.pg.query(`insert into allegro_change_events (listing_id,event_type,source,old_value,new_value,metadata_json,occurred_at) values ($1,'PUBLICATION_INTENT','COMMERCE_HUB_UI','ACTIVE','ACTIVE','{}', now()-interval '400 days')`, [s.s.listingId]) }],
    ['MANUAL_INTENT_EVIDENCE', 'UI-sourced publication event', async s => { await t.pg.query(`insert into allegro_change_events (listing_id,event_type,source,old_value,new_value,metadata_json,occurred_at) values ($1,'OWNERSHIP','COMMERCE_HUB_UI','true','false','{}', now()-interval '400 days')`, [s.s.listingId]) }],
    ['JOURNAL_SOURCE_AMBIGUOUS', 'unknown source', async s => { await t.pg.query(`insert into allegro_change_events (listing_id,event_type,source,old_value,new_value,metadata_json,occurred_at) values ($1,'PUBLICATION_OPERATION','SOME_OLD_TOOL','ACTIVATE','SUCCESS','{}', now()-interval '400 days')`, [s.s.listingId]) }],
    ['UNRESOLVED_PUBLICATION_COMMAND', 'latest publication op ATTEMPTED', async s => { await t.pg.query(`insert into allegro_change_events (listing_id,event_type,source,old_value,new_value,metadata_json,occurred_at) values ($1,'PUBLICATION_OPERATION','COMMERCE_HUB_PUBLICATION','END','ATTEMPTED','{}', now())`, [s.s.listingId]) }],
    ['UNRESOLVED_STOCK_COMMAND', 'latest stock op PENDING', async s => { await t.pg.query(`insert into allegro_change_events (listing_id,event_type,source,old_value,new_value,metadata_json,occurred_at) values ($1,'STOCK_OPERATION','INVENTORY_AUTOMATION','1','PENDING','{}', now())`, [s.s.listingId]) }],
    ['UNRESOLVED_LEGACY_SYNC', 'legacy SYNC PENDING', async s => { await t.pg.query(`insert into allegro_change_events (listing_id,event_type,source,old_value,new_value,metadata_json,occurred_at) values ($1,'SYNC','INVENTORY_AUTOMATION','END','PENDING','{}', now())`, [s.s.listingId]) }],
    ['CAMPAIGN_PROTECTED', 'campaign membership', async s => { await t.pg.query(`insert into listing_campaigns (listing_id, external_campaign_id) values ($1, 'camp-1')`, [s.s.listingId]) }],
    ['PRICE_SCHEDULE_PROTECTED', 'schedule covering now', async s => { await t.pg.query(`insert into listing_price_schedules (id, listing_id, promotional_price_minor, valid_from, valid_to, enabled) values (gen_random_uuid(), $1, 99900, now()-interval '1 hour', now()+interval '10 days', true)`, [s.s.listingId]) }],
    ['PRICE_SCHEDULE_PROTECTED', 'future schedule', async s => { await t.pg.query(`insert into listing_price_schedules (id, listing_id, promotional_price_minor, valid_from, valid_to, enabled) values (gen_random_uuid(), $1, 99900, now()+interval '1 day', now()+interval '10 days', true)`, [s.s.listingId]) }],
    ['DUPLICATE_LISTING', 'sibling listing of same product', async s => { await seedListing(t.pg, { accountId: s.s.accountId, productId: s.s.productId, platformId: s.s.platformId }) }],
    ['IMPORT_NOT_COMPLETE', 'newer import FAILED', async s => { await t.pg.query(`insert into inventory_import_runs (id, connection_id, status, rows_read, rows_imported, started_at, finished_at) values (gen_random_uuid(), $1, 'FAILED', 0, 0, now()-interval '1 minute', now())`, [s.connectionId]) }],
    ['IMPORT_STALE', 'import 2h old', async s => { await t.pg.query(`update inventory_import_runs set finished_at = now() - interval '2 hours', started_at = now() - interval '2 hours 1 minute' where id=$1`, [s.importRunId]) }],
    ['SOURCE_STOCK_POSITIVE', 'positive source stock', async s => { await t.pg.query(`insert into inventory_source_items (connection_id, sku, stock) values ($1, $2, 3)`, [s.connectionId, s.sku]) }],
    ['MULTIPLE_INVENTORY_CONNECTIONS', 'two active INVENTORY connections', async () => { await t.pg.query(`insert into data_connections (id, name, source_type, purpose, is_active) values (gen_random_uuid(), 'src2', 'GOOGLE_SHEETS', 'INVENTORY', true)`) }],
    ['ARCHIVED', 'archived', async s => { await t.pg.query(`update platform_listings set archived_at = now() where id=$1`, [s.s.listingId]) }],
  ]
  for (const [reason, label, mutate, tweak] of cases) {
    it(`${reason}: ${label}`, async () => {
      const seed = await seedLegacy()
      await mutate(seed)
      const allegro = new FakeAllegro(seed.s.offerId)
      tweak?.(allegro)
      const out = await dryRunLegacyAdoption(portsFor(seed, allegro), seed.s.listingId)
      if (reason === 'ARCHIVED') { assert.equal(out.kind, 'DRY_RUN') }
      assert.equal(out.kind, 'DRY_RUN')
      if (out.kind !== 'DRY_RUN') return
      assert.equal(out.decision.verdict, 'REFUSED')
      assert.ok(out.decision.reasons.includes(reason as never), `${reason} in ${out.decision.reasons.join(',')}`)
      // Confirm is also refused, no write (decision from a fresh read inside the lease).
      const before = await readDesired(t.pg, seed.s.listingId)
      const res = await confirmLegacyAdoption(portsFor(seed, allegro), {
        listingId: seed.s.listingId, expectedDesiredVersion: out.facts.version, expectedImportRunId: out.facts.importRunId ?? seed.importRunId, attestationReason: 'r' })
      assert.equal(res.kind, 'REFUSED')
      assert.deepEqual(await readDesired(t.pg, seed.s.listingId), before)
      assert.equal((await events(seed, LEGACY_ADOPTION_EVENT)).length, 0)
    })
  }
  it('another publication lease holder: LEASE_BUSY, no write', async () => {
    const seed = await seedLegacy()
    const held = await withPublicationLease(leasesFor(), target(seed), async () => {
      const allegro = new FakeAllegro(seed.s.offerId)
      const d = await dry(seed, allegro)
      return confirmLegacyAdoption(portsFor(seed, allegro), { listingId: seed.s.listingId, expectedDesiredVersion: d.facts.version, expectedImportRunId: d.facts.importRunId!, attestationReason: 'r' })
    })
    assert.deepEqual(held, { kind: 'REFUSED', reason: 'LEASE_BUSY' })
    assert.equal((await readDesired(t.pg, seed.s.listingId)).stock_auto_paused, true)
  })
})

describe('confirm: guarded write and audit', () => {
  it('adopts once: forward-looking AUTOMATIC intent, flag released, audit complete, prices untouched, GET only', async () => {
    const seed = await seedLegacy()
    const prices = await priceSnapshot(seed)
    const allegro = new FakeAllegro(seed.s.offerId)
    const before = await readDesired(t.pg, seed.s.listingId)
    const res = await confirm(seed, allegro)
    assert.equal(res.kind, 'APPLIED')
    const after = await readDesired(t.pg, seed.s.listingId)
    assert.equal(after.stock_auto_paused, false)
    assert.equal(after.publication_intent_source, 'AUTOMATIC')
    assert.ok(after.publication_intent_id && after.publication_intent_at)
    assert.equal(after.desired_publication_status, 'ACTIVE')
    assert.equal(after.desired_stock, 0)
    assert.equal(after.updated_by, 'COMMERCE_HUB_INVENTORY')
    assert.equal(await priceSnapshot(seed), prices)
    assert.ok(allegro.log.every(line => line.startsWith('GET')))
    const [ev, ...rest] = await events(seed, LEGACY_ADOPTION_EVENT)
    assert.equal(rest.length, 0)
    assert.equal(ev.new_value, 'ADOPTED_AUTOMATIC_INTENT')
    const m = ev.metadata as Record<string, any>
    assert.equal(m.actor, 'admin@example.test')
    assert.equal(m.newIntentId, after.publication_intent_id)
    assert.equal(m.accountId, seed.s.accountId); assert.equal(m.environment, seed.s.environment)
    assert.equal(m.listingId, seed.s.listingId); assert.equal(m.offerId, seed.s.offerId)
    assert.equal(m.inventoryConnectionId, seed.connectionId); assert.equal(m.importRunId, seed.importRunId)
    assert.equal(m.previous.stockAutoPaused, true); assert.equal(m.previous.publicationIntentId, null)
    assert.equal(m.previous.updatedBy, before.updated_by)
    assert.equal(m.newState.stockAutoPaused, false)
    assert.equal(m.claims.historicalOwnership, false); assert.equal(m.claims.taskConfirmed, false)
    assert.equal(m.remoteObservation.live.status, 'ACTIVE'); assert.equal(m.remoteObservation.persisted.status, 'ACTIVE')
    assert.equal(m.sourceStockEvidence.maxStock, 0)
    assert.equal(m.journalEvidence.manualIntentEvents, 0)
    assert.equal(m.protectionChecks.campaignProtected, false)
    assert.equal(m.operatorAttestation.attested, true); assert.equal(m.operatorAttestation.reason, 'reviewed the listing'); assert.equal(m.operatorAttestation.operator, 'admin@example.test'); assert.ok(m.operatorAttestation.attestedAt && m.operatorAttestation.statement); assert.match(m.auditLimitation, /MANUAL publication intent/)
    assert.ok(m.reviewedVersion && m.newVersion && m.decidedAt && m.toolVersion && m.reason)
  })
  it('stale reviewed version or stale import run is refused before any write', async () => {
    const seed = await seedLegacy()
    const d = await dry(seed)
    await t.pg.query(`update listing_desired_states set updated_at = now() where listing_id=$1`, [seed.s.listingId])
    assert.deepEqual((await confirm(seed, undefined, { version: d.facts.version, importRunId: seed.importRunId })), { kind: 'REFUSED', reason: 'VERSION_CHANGED', requiresNewDryRun: true })
    const d2 = await dry(seed)
    const newer = randomUUID()
    await t.pg.query(`insert into inventory_import_runs (id, connection_id, status, rows_read, rows_imported, started_at, finished_at) values ($1,$2,'SUCCESS',2,2, now()-interval '1 minute', now()-interval '30 seconds')`, [newer, seed.connectionId])
    assert.deepEqual(await confirm(seed, undefined, { version: d2.facts.version, importRunId: seed.importRunId }), { kind: 'REFUSED', reason: 'IMPORT_RUN_CHANGED', requiresNewDryRun: true })
    assert.equal((await readDesired(t.pg, seed.s.listingId)).stock_auto_paused, true)
  })
  it('write bound to the newest import: a newer import (even clean) between read and write refuses; positive stock too', async () => {
    const seed = await seedLegacy()
    const facts = (await dry(seed)).facts
    await t.pg.query(`insert into inventory_import_runs (id, connection_id, status, rows_read, rows_imported, started_at, finished_at) values (gen_random_uuid(),$1,'SUCCESS',2,2, now()-interval '1 minute', now()-interval '30 seconds')`, [seed.connectionId])
    const live: LiveOfferObservation = { observedAt: new Date(), httpStatus: 200, id: seed.s.offerId, status: 'ACTIVE', complete: true }
    const run = (f: AdoptionFacts) => withPublicationLease(leasesFor(), target(seed), (_a, lease) => applyLegacyAdoption(t.db, lease, { scope: { accountId: seed.s.accountId, environment: seed.s.environment }, facts: f, live, actor: 'a', decidedAt: new Date(), attestationReason: 'reviewed' }))
    assert.deepEqual(await run(facts), { applied: false, reason: 'CAS_REJECTED' })
    // fresh facts bind to the newer run; then a positive source item (newer import with stock>0) refuses
    const facts2 = (await loadAdoptionFacts(t.db, { accountId: seed.s.accountId, environment: seed.s.environment }, seed.s.listingId))!
    await t.pg.query(`insert into inventory_source_items (connection_id, sku, stock) values ($1,$2,4)`, [seed.connectionId, seed.sku])
    assert.deepEqual(await run(facts2), { applied: false, reason: 'CAS_REJECTED' })
    assert.equal((await readDesired(t.pg, seed.s.listingId)).stock_auto_paused, true)
  })
  for (const [name, mutate] of [
    ['manual intent (savePublicationIntent) after the read', (s: Seed) => savePublicationIntent(t.db, s.s.listingId, 'ACTIVE')],
    ['stock lock set after the read', (s: Seed) => t.pg.query(`update listing_desired_states set stock_locked=true where listing_id=$1`, [s.s.listingId])],
    ['campaign added after the read', (s: Seed) => t.pg.query(`insert into listing_campaigns (listing_id, external_campaign_id) values ($1,'c')`, [s.s.listingId])],
    ['price schedule added after the read', (s: Seed) => t.pg.query(`insert into listing_price_schedules (id, listing_id, promotional_price_minor, valid_from, valid_to, enabled) values (gen_random_uuid(),$1,1,now(),now()+interval '1 day',true)`, [s.s.listingId])],
    ['unresolved publication command after the read', (s: Seed) => t.pg.query(`insert into allegro_change_events (listing_id,event_type,source,old_value,new_value,metadata_json,occurred_at) values ($1,'PUBLICATION_OPERATION','COMMERCE_HUB_PUBLICATION','END','PENDING','{}',now())`, [s.s.listingId])],
    ['mapping changed (offer id) after the read', (s: Seed) => t.pg.query(`update platform_listings set external_listing_id = '999' where id=$1`, [s.s.listingId])],
  ] as const) {
    it(`write re-checks on a fresh snapshot: ${name}`, async () => {
      const seed = await seedLegacy()
      const facts = (await dry(seed)).facts
      await mutate(seed)
      const live: LiveOfferObservation = { observedAt: new Date(), httpStatus: 200, id: seed.s.offerId, status: 'ACTIVE', complete: true }
      const res = await withPublicationLease(leasesFor(), target(seed), (_a, lease) => applyLegacyAdoption(t.db, lease, { scope: { accountId: seed.s.accountId, environment: seed.s.environment }, facts, live, actor: 'a', decidedAt: new Date(), attestationReason: 'reviewed' }))
      assert.deepEqual(res, { applied: false, reason: 'CAS_REJECTED' })
      assert.equal((await events(seed, LEGACY_ADOPTION_EVENT)).length, 0)
    })
  }
  it('an expired lease never authorizes the write', async () => {
    const seed = await seedLegacy()
    const facts = (await dry(seed)).facts
    const live: LiveOfferObservation = { observedAt: new Date(), httpStatus: 200, id: seed.s.offerId, status: 'ACTIVE', complete: true }
    const res = await withPublicationLease(leasesFor(), target(seed), async (_a, lease) => {
      await t.pg.query(`update scheduler_leases set locked_until = now() - interval '1 second' where name like 'allegro-publication:%' and name like $1`, [`%${seed.s.listingId}%`])
      return applyLegacyAdoption(t.db, lease, { scope: { accountId: seed.s.accountId, environment: seed.s.environment }, facts, live, actor: 'a', decidedAt: new Date(), attestationReason: 'reviewed' })
    })
    assert.deepEqual(res, { applied: false, reason: 'CAS_REJECTED' })
  })
  it('a lease for another listing/offer is rejected before any SQL', async () => {
    const seed = await seedLegacy(); const other = await seedLegacy()
    const facts = (await dry(seed)).facts
    const live: LiveOfferObservation = { observedAt: new Date(), httpStatus: 200, id: seed.s.offerId, status: 'ACTIVE', complete: true }
    await assert.rejects(withPublicationLease(leasesFor(), target(other), (_a, lease) => applyLegacyAdoption(t.db, lease, { scope: { accountId: seed.s.accountId, environment: seed.s.environment }, facts, live, actor: 'a', decidedAt: new Date(), attestationReason: 'reviewed' })), /PUBLICATION_LEASE_INVALID/)
  })
  it('duplicate confirm: the second is refused (row is no longer legacy)', async () => {
    const seed = await seedLegacy()
    const d = await dry(seed)
    const first = await confirm(seed, undefined, { version: d.facts.version, importRunId: seed.importRunId })
    assert.equal(first.kind, 'APPLIED')
    const second = await confirm(seed, undefined, { version: d.facts.version, importRunId: seed.importRunId })
    assert.equal(second.kind, 'REFUSED')
    assert.equal((await events(seed, LEGACY_ADOPTION_EVENT)).length, 1)
  })
  it('mixed environment: session scope mismatch finds nothing', async () => {
    const seed = await seedLegacy()
    const out = await dryRunLegacyAdoption(portsFor(seed, new FakeAllegro(seed.s.offerId), { scope: { accountId: seed.s.accountId, environment: 'SANDBOX' } }), seed.s.listingId)
    assert.equal(out.kind, 'NOT_FOUND')
  })
})

describe('operator attestation at confirm', () => {
  it('blank or missing reason is refused by confirm and by the write; nothing is written', async () => {
    const seed = await seedLegacy()
    const d = await dry(seed)
    for (const bad of ['', '   ', undefined as unknown as string, 'x'.repeat(501)]) {
      const res = await confirmLegacyAdoption(portsFor(seed, new FakeAllegro(seed.s.offerId)), { listingId: seed.s.listingId, expectedDesiredVersion: d.facts.version, expectedImportRunId: d.facts.importRunId!, attestationReason: bad })
      assert.deepEqual(res, { kind: 'REFUSED', reason: 'ATTESTATION_REQUIRED' })
    }
    const live: LiveOfferObservation = { observedAt: new Date(), httpStatus: 200, id: seed.s.offerId, status: 'ACTIVE', complete: true }
    await assert.rejects(withPublicationLease(leasesFor(), target(seed), (_a, lease) => applyLegacyAdoption(t.db, lease, { scope: { accountId: seed.s.accountId, environment: seed.s.environment }, facts: d.facts, live, actor: 'a', decidedAt: new Date(), attestationReason: ' ' })), /ATTESTATION_REQUIRED/)
    assert.equal((await readDesired(t.pg, seed.s.listingId)).stock_auto_paused, true)
    assert.equal((await events(seed, LEGACY_ADOPTION_EVENT)).length, 0)
  })
})

describe('ownership semantics after adoption', () => {
  it('adopted intent is not confirmed ownership, E2.2 is not authorised, no reactivation privilege, END only through the normal gate', async () => {
    const seed = await seedLegacy()
    assert.equal(classifyPublicationOwnership({ stockAutoPaused: true, desiredPublicationStatus: 'ACTIVE', publicationIntentSource: null, publicationIntentId: null }), 'LEGACY_AUTO_PAUSED')
    assert.equal((await confirm(seed)).kind, 'APPLIED')
    const row = await readDesired(t.pg, seed.s.listingId)
    // not paused, so not CONFIRMED_AUTOMATIC / LEGACY_AUTO_PAUSED; desired ACTIVE, so not PENDING_AUTOMATIC
    assert.equal(classifyPublicationOwnership({ stockAutoPaused: row.stock_auto_paused, desiredPublicationStatus: row.desired_publication_status, publicationIntentSource: row.publication_intent_source, publicationIntentId: row.publication_intent_id }), 'NONE')
    // the ownership-release evaluation never clears: not auto-paused, and even when forced to paused there is no ACTIVATE evidence
    const base = { input: { observedStock: 0, desiredStock: 0, publicationStatus: 'ACTIVE', desiredPublicationStatus: 'ACTIVE', stockAutoPaused: true, stockLocked: false, autoStockSync: true, duplicateOfferCount: 1 },
      authoritative: true, currentIntentId: row.publication_intent_id, currentIntentSource: 'AUTOMATIC', publicationIntentAt: row.publication_intent_at,
      expectedAccountId: seed.s.accountId, expectedOfferId: seed.s.offerId, expectedEnvironment: seed.s.environment,
      actualAccountId: seed.s.accountId, actualOfferId: seed.s.offerId, actualEnvironment: seed.s.environment, actualMarketplace: 'allegro-hu', latestPublication: null, latestStock: null }
    assert.equal(evaluateAutoPauseOwnership({ ...base, input: { ...base.input, stockAutoPaused: false } } as never).clear, false)
    assert.equal(evaluateAutoPauseOwnership({ ...base, input: { ...base.input, desiredStock: 3, observedStock: 3 } } as never).clear, false)
    // E2.2 recovery is not authorised (needs paused=true; and even if it were, no ACTIVATE evidence exists)
    const snap = { listingId: seed.s.listingId, offerId: seed.s.offerId, desiredStock: 0, desiredPublicationStatus: 'ACTIVE', stockAutoPaused: false, stockLocked: false, autoStockSync: true,
      publicationIntentSource: 'AUTOMATIC', publicationIntentId: row.publication_intent_id, publicationIntentAt: row.publication_intent_at, version: '{}', lastSyncedAt: new Date().toISOString(), remotePublicationStatus: 'ACTIVE', remoteStockAvailable: 7 }
    const e22 = await withPublicationLease(leasesFor(), target(seed), (_a, lease) => recoverStaleAutoPauseForZeroStockBound(t.db, seed.s.listingId, snap as never, { accountId: seed.s.accountId, environment: seed.s.environment }, lease, { connectionId: seed.connectionId, sku: seed.sku, importRunId: seed.importRunId }))
    assert.equal(e22, null)
    await t.pg.query(`update listing_desired_states set stock_auto_paused = true where listing_id=$1`, [seed.s.listingId]) // simulate a later set flag (intent cleared by the 0029 trigger)
    // no automatic ACTIVATE evidence: ownership cannot be confirmed without END task evidence
    const intent = (await readDesired(t.pg, seed.s.listingId)).publication_intent_id
    assert.equal(intent, null) // trigger cleared it: adoption never survives an unaware writer
  })
  it('normal END gate works after adoption; ownership only confirmed with genuine task evidence', async () => {
    const seed = await seedLegacy()
    const before = await readDesired(t.pg, seed.s.listingId)
    assert.equal(await beginAutomaticEndIntent(t.db, seed.s.listingId, { desiredPublicationStatus: 'ACTIVE', publicationIntentId: before.publication_intent_id }), null) // legacy: refused (root cause)
    assert.equal((await confirm(seed)).kind, 'APPLIED')
    const adopted = await readDesired(t.pg, seed.s.listingId)
    const endIntent = await beginAutomaticEndIntent(t.db, seed.s.listingId, { desiredPublicationStatus: 'ACTIVE', publicationIntentId: adopted.publication_intent_id })
    assert.ok(endIntent && endIntent !== adopted.publication_intent_id)
    // remote observed ENDED, but no END ATTEMPTED/SUCCESS task evidence for the END intent => no ownership
    await t.pg.query(`update listing_remote_states set publication_status='ENDED', updated_at=now() where listing_id=$1`, [seed.s.listingId])
    assert.equal(await confirmAutomaticEndOwnership(t.db, seed.s.listingId, endIntent, { accountId: seed.s.accountId, environment: seed.s.environment }), false)
    assert.equal((await readDesired(t.pg, seed.s.listingId)).stock_auto_paused, false)
    // and no activation privilege: beginAutomaticActivateIntent needs paused=true
    assert.equal(await beginAutomaticActivateIntent(t.db, seed.s.listingId, { desiredPublicationStatus: 'INACTIVE', publicationIntentId: endIntent }), null)
  })
  it('manual intent after adoption supersedes it (new MANUAL intent id)', async () => {
    const seed = await seedLegacy()
    assert.equal((await confirm(seed)).kind, 'APPLIED')
    const adopted = await readDesired(t.pg, seed.s.listingId)
    await savePublicationIntent(t.db, seed.s.listingId, 'ACTIVE')
    const after = await readDesired(t.pg, seed.s.listingId)
    assert.equal(after.publication_intent_source, 'MANUAL'); assert.notEqual(after.publication_intent_id, adopted.publication_intent_id)
    assert.equal(await beginAutomaticEndIntent(t.db, seed.s.listingId, { desiredPublicationStatus: 'ACTIVE', publicationIntentId: adopted.publication_intent_id }), null)
  })
})

describe('rollback (module function, no endpoint)', () => {
  const rb = (seed: Seed, eventId: string, version: string, ports?: Partial<LegacyAdoptionPorts>) =>
    revertLegacyAdoptionLocked(portsFor(seed, new FakeAllegro(seed.s.offerId), ports), { listingId: seed.s.listingId, adoptionEventId: eventId, expectedDesiredVersion: version })
  const adopt = async () => {
    const seed = await seedLegacy()
    const original = await readDesired(t.pg, seed.s.listingId)
    assert.equal((await confirm(seed)).kind, 'APPLIED')
    const [ev] = await events(seed, LEGACY_ADOPTION_EVENT)
    const id = (await t.pg.query<{ id: string }>(`select id::text as id from allegro_change_events where listing_id=$1 and event_type=$2`, [seed.s.listingId, LEGACY_ADOPTION_EVENT])).rows[0].id
    return { seed, original, id, version: (ev.metadata as { newVersion: string }).newVersion }
  }
  it('restores the exact recorded pre-adoption values and journals the compensation', async () => {
    const { seed, original, id, version } = await adopt()
    const res = await rb(seed, id, version)
    assert.equal(res.reverted, true)
    const now = await readDesired(t.pg, seed.s.listingId)
    assert.equal(now.stock_auto_paused, true)
    assert.equal(now.publication_intent_source, null); assert.equal(now.publication_intent_id, null); assert.equal(now.publication_intent_at, null)
    assert.equal(now.updated_by, original.updated_by); assert.equal(now.desired_publication_status, original.desired_publication_status); assert.equal(now.desired_stock, original.desired_stock)
    const [rev] = await events(seed, LEGACY_ADOPTION_REVERT_EVENT)
    assert.equal((rev.metadata as { adoptionEventId: string }).adoptionEventId, id)
    assert.equal((await events(seed, LEGACY_ADOPTION_EVENT)).length, 1) // nothing deleted
    assert.deepEqual(await rb(seed, id, version), { reverted: false, reason: 'CAS_REJECTED' }) // not twice
  })
  const refusals: Array<[string, (s: Seed) => Promise<unknown>]> = [
    ['intent changed (manual)', s => savePublicationIntent(t.db, s.s.listingId, 'ACTIVE')],
    ['later publication operation', s => t.pg.query(`insert into allegro_change_events (listing_id,event_type,source,old_value,new_value,metadata_json,occurred_at) values ($1,'PUBLICATION_OPERATION','COMMERCE_HUB_PUBLICATION','END','ATTEMPTED','{}', clock_timestamp())`, [s.s.listingId])],
    ['later stock operation', s => t.pg.query(`insert into allegro_change_events (listing_id,event_type,source,old_value,new_value,metadata_json,occurred_at) values ($1,'STOCK_OPERATION','INVENTORY_AUTOMATION','1','SUCCESS','{}', clock_timestamp())`, [s.s.listingId])],
    ['desired row changed (version)', s => t.pg.query(`update listing_desired_states set stock_locked=true where listing_id=$1`, [s.s.listingId])],
    ['mapping changed', s => t.pg.query(`update platform_listings set external_listing_id='111' where id=$1`, [s.s.listingId])],
  ]
  for (const [name, mutate] of refusals) {
    it(`refuses: ${name}`, async () => {
      const { seed, id, version } = await adopt()
      await mutate(seed)
      const res = await rb(seed, id, version)
      assert.equal(res.reverted, false)
      assert.equal((await events(seed, LEGACY_ADOPTION_REVERT_EVENT)).length, 0)
    })
  }
  it('requires the lease', async () => {
    const { seed, id, version } = await adopt()
    const res = await withPublicationLease(leasesFor(), target(seed), () => rb(seed, id, version))
    assert.equal(res?.reverted, false)
    assert.equal((res as { reason: string }).reason, 'LEASE_BUSY')
  })
})

describe('decision table (pure)', () => {
  const facts = (): AdoptionFacts => ({
    listingId: 'l', accountId: 'a', environment: 'PRODUCTION', marketplace: 'allegro-hu', offerId: '1', sku: 's', archived: false, verifiedMissing: false, siblingCount: 1, version: 'v',
    desiredStatus: 'ACTIVE', desiredStock: 0, stockAutoPaused: true, stockLocked: false, priceLocked: true, autoStockSync: true, intentSource: null, intentId: null, intentAtPresent: false,
    updatedBy: 'COMMERCE_HUB_INVENTORY', updatedAt: null, remoteStatus: 'ACTIVE', remoteStock: 5, remoteLastSyncedAt: 'x', remoteAgeMs: 1000, manualEvidenceCount: 0, unknownSourceCount: 0,
    latestPublicationEventId: null, latestStockEventId: null, unresolvedPublicationCommand: false, unresolvedStockCommand: false, unresolvedLegacySync: false, campaignProtected: false, unendedScheduleCount: 0,
    activeInventoryConnectionCount: 1, connectionId: 'c', importRunId: 'r', importStatus: 'SUCCESS', importRowsImported: 2, importAgeMs: 1000, sourceItemCount: 0, sourceMaxStock: 0,
  })
  const now = new Date(); const live: LiveOfferObservation = { observedAt: now, httpStatus: 200, id: '1', status: 'ACTIVE', complete: true }
  const decide = (f: AdoptionFacts, l: LiveOfferObservation | null = live) => decideLegacyAdoption({ facts: f, sessionAccountId: 'a', sessionEnvironment: 'PRODUCTION', live: l, now })
  it('adoptable baseline; positive-stock legacy (1.100-143.0 shape) and promo rows are refused', () => {
    assert.equal(decide(facts()).verdict, 'ADOPTABLE')
    assert.ok(decide({ ...facts(), desiredStock: 22, sourceMaxStock: 22 }).reasons.includes('SOURCE_STOCK_POSITIVE'))
    assert.ok(decide({ ...facts(), unendedScheduleCount: 1 }).reasons.includes('PRICE_SCHEDULE_PROTECTED'))
    assert.ok(decide({ ...facts(), intentSource: 'AUTOMATIC', intentId: 'i', intentAtPresent: true }).reasons.includes('NOT_LEGACY_INTENT'))
  })
  it('stale live read, account mismatch, missing live', () => {
    assert.ok(decide(facts(), { ...live, observedAt: new Date(now.getTime() - 200_000) }).reasons.includes('LIVE_OBSERVATION_STALE'))
    assert.ok(decide(facts(), { ...live, id: '2' }).reasons.includes('LIVE_OFFER_MISMATCH'))
    assert.ok(decide({ ...facts(), accountId: 'b' }).reasons.includes('SCOPE_MISMATCH'))
    assert.ok(decide(facts(), null).reasons.includes('LIVE_OFFER_UNAVAILABLE'))
  })
})

describe('route', () => {
  const U = '7b0b3c4e-0000-4000-8000-000000000001'
  it('flag: only the exact value true enables confirm', () => {
    for (const v of [undefined, '', 'false', 'TRUE', 'True', '1', ' true', 'true ', 'yes']) assert.equal(isLegacyAdoptionConfirmEnabled({ COMMERCE_HUB_LEGACY_ADOPTION_CONFIRM_ENABLED: v }), false, String(v))
    assert.equal(isLegacyAdoptionConfirmEnabled({ COMMERCE_HUB_LEGACY_ADOPTION_CONFIRM_ENABLED: 'true' }), true)
    assert.equal(isLegacyAdoptionConfirmEnabled({}), false)
  })
  it('validation and limits', () => {
    const bad = (b: unknown) => assert.equal(parseLegacyAdoptionBody(b).ok, false)
    bad(null); bad([]); bad({}); bad({ items: [] }); bad({ items: [{ listingId: 'x' }] })
    bad({ items: Array.from({ length: 6 }, (_, i) => ({ listingId: `7b0b3c4e-0000-4000-8000-00000000000${i}` })) })
    bad({ items: [{ listingId: U }], force: true }); bad({ items: [{ listingId: U, force: true }] }); bad({ items: [{ listingId: U, actor: 'x' }] })
    bad({ items: [{ listingId: U }], confirm: 'true' })
    bad({ items: [{ listingId: U }], confirm: true, operatorAttestation: true, operatorAttestationReason: 'r' }) // missing reviewed binding
    bad({ items: [{ listingId: U }, { listingId: U }] })
    const two = [{ listingId: U, expectedDesiredVersion: 'v', expectedImportRunId: U }, { listingId: '7b0b3c4e-0000-4000-8000-000000000002', expectedDesiredVersion: 'v', expectedImportRunId: U }]
    const att = { operatorAttestation: true, operatorAttestationReason: 'reviewed' }
    bad({ items: two, confirm: true, ...att })
    assert.equal(parseLegacyAdoptionBody({ items: [{ listingId: U }, { listingId: '7b0b3c4e-0000-4000-8000-000000000002' }] }).ok, true)
    assert.equal(parseLegacyAdoptionBody({ items: [two[0]], confirm: true, ...att }).ok, true)
    // D2 attestation: missing, false, blank, oversized, wrong type, valid
    for (const extra of [{}, { operatorAttestation: false, operatorAttestationReason: 'r' }, { operatorAttestation: true }, { operatorAttestation: true, operatorAttestationReason: '   ' },
      { operatorAttestation: true, operatorAttestationReason: 'x'.repeat(501) }, { operatorAttestation: 'true', operatorAttestationReason: 'r' }, { operatorAttestation: true, operatorAttestationReason: 5 }]) {
      assert.equal(parseLegacyAdoptionBody({ items: [two[0]], confirm: true, ...extra }).ok, false, JSON.stringify(extra).slice(0, 60))
    }
    const okBody = parseLegacyAdoptionBody({ items: [two[0]], confirm: true, operatorAttestation: true, operatorAttestationReason: '  ok reason  ' })
    assert.equal(okBody.ok && okBody.request.attestationReason, 'ok reason')
    assert.equal(parseLegacyAdoptionBody({ items: [two[0]], confirm: true, operatorAttestation: true, operatorAttestationReason: 'x'.repeat(500) }).ok, true)
    // dry-run needs no attestation
  })
  it('dry-run through the route writes nothing and reports the binding; confirm applies exactly one', async () => {
    const seed = await seedLegacy()
    const allegro = new FakeAllegro(seed.s.offerId)
    const ports = portsFor(seed, allegro)
    const beforeJ = await journal(t.pg, seed.s.listingId)
    const res = await runLegacyAdoptionRoute(ports, { items: [{ listingId: seed.s.listingId }], confirm: false })
    const r = (res.body.results as Array<Record<string, any>>)[0]
    assert.equal(r.verdict, 'ADOPTABLE'); assert.equal(r.wouldWrite.allegroWrites, 0)
    assert.deepEqual(await journal(t.pg, seed.s.listingId), beforeJ)
    assert.match(String(res.body.auditLimitation), /without a journal event/)
    const done = await runLegacyAdoptionRoute(ports, { items: [{ listingId: seed.s.listingId, expectedDesiredVersion: r.binding.expectedDesiredVersion, expectedImportRunId: r.binding.expectedImportRunId }], confirm: true, attestationReason: 'reviewed in Allegro UI' })
    assert.equal((done.body.results as Array<Record<string, unknown>>)[0].outcome, 'APPLIED')
    assert.ok(allegro.log.every(line => line.startsWith('GET')))
  })
})
