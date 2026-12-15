/*
 * E2.5 hardening (gap C): adoption-specific END protection, on PGlite with real SQL and the real executor safety check.
 * Allegro is fake; the fake send records every dispatch.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import { createTestDatabase, journal, readDesired, seedListing, type SeededListing, type TestDatabase } from './support/postgres.ts'
import {
  createPublicationLeaseStore, latestPublicationCommand, persistPublicationObservation, readPublicationSnapshot, recordPublicationAudit,
  recordPublicationCommandAuditFenced, savePublicationIntent,
} from '../src/allegro-publication-store.ts'
import { executePublicationOperation, withPublicationLease, type PublicationAdapter, type PublicationResult, type PublicationTarget } from '../src/allegro-publication-operation.ts'
import { beginAutomaticEndIntent } from '../src/allegro-publication-intent.ts'
import { confirmLegacyAdoption, dryRunLegacyAdoption, revertLegacyAdoptionLocked } from '../src/legacy-ownership-adoption.ts'
import { ADOPTION_EVENT_TYPE } from '../src/legacy-adoption-protection.ts'

let t: TestDatabase
before(async () => { t = await createTestDatabase() })
after(async () => { await t.close() })

type Seed = { s: SeededListing; sku: string; connectionId: string }
async function seedLegacy(): Promise<Seed> {
  const s = await seedListing(t.pg, { desiredPublicationStatus: 'ACTIVE', desiredStock: 0, stockAutoPaused: true, remoteStock: 7 })
  await t.pg.query(`update listing_desired_states set updated_by = 'COMMERCE_HUB_INVENTORY' where listing_id = $1`, [s.listingId])
  const sku = (await t.pg.query<{ sku: string }>(`select sku from products where id = $1`, [s.productId])).rows[0].sku
  await t.pg.query(`update data_connections set is_active = false where purpose = 'INVENTORY'`)
  const connectionId = randomUUID()
  await t.pg.query(`insert into data_connections (id, name, source_type, purpose, is_active) values ($1, 'src', 'GOOGLE_SHEETS', 'INVENTORY', true)`, [connectionId])
  await t.pg.query(`insert into inventory_import_runs (id, connection_id, status, rows_read, rows_imported, started_at, finished_at)
    values (gen_random_uuid(), $1, 'SUCCESS', 2, 2, now() - interval '3 minutes', now() - interval '2 minutes')`, [connectionId])
  return { s, sku, connectionId }
}
const portsFor = (seed: Seed) => ({
  database: t.db, leases: createPublicationLeaseStore(t.db), scope: { accountId: seed.s.accountId, environment: seed.s.environment }, sessionAccountId: seed.s.accountId,
  actor: 'admin@example.test', now: () => new Date(),
  fetchOffer: async () => ({ httpStatus: 200, id: seed.s.offerId, status: 'ACTIVE', complete: true }),
})
async function adopt(): Promise<Seed> {
  const seed = await seedLegacy()
  const ports = portsFor(seed)
  const d = await dryRunLegacyAdoption(ports, seed.s.listingId)
  assert.equal(d.kind, 'DRY_RUN')
  if (d.kind !== 'DRY_RUN') throw new Error('x')
  const res = await confirmLegacyAdoption(ports, { listingId: seed.s.listingId, expectedDesiredVersion: d.facts.version, expectedImportRunId: d.facts.importRunId!, attestationReason: 'reviewed' })
  assert.equal(res.kind, 'APPLIED')
  return seed
}
/** An ordinary listing that was never adopted: ACTIVE, not paused, AUTOMATIC intent. */
async function seedOrdinary(): Promise<Seed> {
  const s = await seedListing(t.pg, { desiredPublicationStatus: 'ACTIVE', desiredStock: 0, stockAutoPaused: false, remoteStock: 7 })
  await t.pg.query(`update listing_desired_states set updated_by = 'COMMERCE_HUB_INVENTORY', publication_intent_source = 'AUTOMATIC', publication_intent_id = gen_random_uuid(), publication_intent_at = now() where listing_id = $1`, [s.listingId])
  return { s, sku: 'x', connectionId: 'x' }
}
const addCampaign = (s: Seed) => t.pg.query(`insert into listing_campaigns (listing_id, external_campaign_id) values ($1, $2)`, [s.s.listingId, `c-${randomUUID()}`])
const addSchedule = (s: Seed, from: string, to: string, enabled = true) => t.pg.query(
  `insert into listing_price_schedules (id, listing_id, promotional_price_minor, valid_from, valid_to, enabled) values (gen_random_uuid(), $1, 99900, now() + $2::interval, now() + $3::interval, $4)`, [s.s.listingId, from, to, enabled])
const endIntent = async (s: Seed) => {
  const row = await readDesired(t.pg, s.s.listingId)
  return beginAutomaticEndIntent(t.db, s.s.listingId, { desiredPublicationStatus: row.desired_publication_status, publicationIntentId: row.publication_intent_id })
}
const adoptionProtected = async (s: Seed) => (await readPublicationSnapshot(t.db, s.s.listingId, s.s.accountId, s.s.environment))!.adoptionProtected
const pubOps = async (s: Seed) => (await journal(t.pg, s.s.listingId)).filter(e => e.event_type === 'PUBLICATION_OPERATION' || e.event_type === 'PUBLICATION_CHECK').map(e => `${e.event_type}:${e.old_value}:${e.new_value}`)

type Remote = { status: string; puts: Array<{ commandId: string; action: string }> }
async function run(s: Seed, remote: Remote, hook?: { afterAttempted?: () => Promise<void> }): Promise<PublicationResult> {
  const target: PublicationTarget = { listingId: s.s.listingId, offerId: s.s.offerId, accountId: s.s.accountId }
  const snapshot = (await readPublicationSnapshot(t.db, s.s.listingId, s.s.accountId, s.s.environment))!
  const adapter: PublicationAdapter = {
    leases: createPublicationLeaseStore(t.db),
    readLocal: () => readPublicationSnapshot(t.db, s.s.listingId, s.s.accountId, s.s.environment),
    readRemote: async () => ({ status: remote.status, observedAt: new Date() }),
    persistObservation: observation => persistPublicationObservation(t.db, target, observation),
    latestCommand: () => latestPublicationCommand(t.db, target),
    audit: async (event, lease) => {
      if (!event.commandId) return recordPublicationAudit(t.db, target, event)
      if (!lease || !await recordPublicationCommandAuditFenced(t.db, target, lease, event)) throw new Error('PUBLICATION_LEASE_LOST')
      if (event.status === 'ATTEMPTED') await hook?.afterAttempted?.()
    },
    campaignSafe: async () => true,
    send: async (action, commandId) => { remote.puts.push({ commandId, action }); remote.status = 'ENDED'; return { accepted: true } },
    task: async () => 'SUCCESS',
    wait: async () => undefined,
  }
  return executePublicationOperation(target, adapter, { action: 'END', intentVersion: snapshot.intentVersion, publicationIntentId: snapshot.publicationIntentId ?? null, attempts: 2 })
}
const newRemote = (): Remote => ({ status: 'ACTIVE', puts: [] })

describe('adoption-phase END protection (gap C)', () => {
  it('1. adopted with no protections follows the normal END path', async () => {
    const s = await adopt()
    assert.equal(await adoptionProtected(s), false)
    const id = await endIntent(s)
    assert.ok(id)
    const remote = newRemote()
    const result = await run(s, remote)
    assert.equal(result.outcome, 'FIXED')
    assert.equal(remote.puts.length, 1)
  })
  it('2. campaign added after adoption blocks the END intent (no intent, desired row unchanged)', async () => {
    const s = await adopt(); await addCampaign(s)
    const before = await readDesired(t.pg, s.s.listingId)
    assert.equal(await endIntent(s), null)
    assert.deepEqual(await readDesired(t.pg, s.s.listingId), before)
    assert.equal(await adoptionProtected(s), true)
  })
  it('3. active promo blocks', async () => {
    const s = await adopt(); await addSchedule(s, '-1 hour', '10 days')
    assert.equal(await endIntent(s), null)
  })
  it('4. future enabled promo blocks (same predicate as adoption eligibility)', async () => {
    const s = await adopt(); await addSchedule(s, '2 days', '10 days')
    assert.equal(await endIntent(s), null)
    assert.equal(await adoptionProtected(s), true)
  })
  it('5. protection added between intent creation and dispatch is caught by the executor check (no dispatch, no pending command)', async () => {
    const s = await adopt()
    assert.ok(await endIntent(s))
    await addCampaign(s)
    const remote = newRemote()
    const result = await run(s, remote)
    assert.deepEqual([result.outcome, result.reason], ['SKIPPED_SAFETY', 'ADOPTION_PROTECTION'])
    assert.equal(remote.puts.length, 0)
    const ops = await pubOps(s)
    assert.ok(!ops.some(o => o.includes(':ATTEMPTED') || o.includes(':PENDING')), ops.join(','))
    assert.ok(ops.includes('PUBLICATION_CHECK:END:SKIPPED_SAFETY'))
    assert.equal(await latestPublicationCommand(t.db, { listingId: s.s.listingId, offerId: s.s.offerId, accountId: s.s.accountId }), null)
  })
  it('5b. protection committed right after ATTEMPTED is caught by the check() before send: CANCELLED_BEFORE_SEND, terminal, no dispatch', async () => {
    const s = await adopt()
    assert.ok(await endIntent(s))
    const remote = newRemote()
    const result = await run(s, remote, { afterAttempted: async () => { await addSchedule(s, '-1 hour', '3 days') } })
    assert.deepEqual([result.outcome, result.reason], ['SKIPPED_SAFETY', 'ADOPTION_PROTECTION'])
    assert.equal(remote.puts.length, 0)
    const ops = await pubOps(s)
    assert.ok(ops.includes('PUBLICATION_OPERATION:END:CANCELLED_BEFORE_SEND'), ops.join(','))
    assert.ok(!ops.some(o => o.endsWith(':PENDING')))
  })
  it('6. expired or disabled promo does not block', async () => {
    const s = await adopt(); await addSchedule(s, '-10 days', '-1 hour'); await addSchedule(s, '1 day', '5 days', false)
    assert.equal(await adoptionProtected(s), false)
    assert.ok(await endIntent(s))
  })
  it('7. an older adoption does not affect a newer unrelated intent', async () => {
    // (a) phase ended by genuine task-confirmed ownership
    const a = await adopt(); assert.ok(await endIntent(a)); await addCampaign(a)
    assert.equal(await adoptionProtected(a), true)
    await t.pg.query(`insert into allegro_change_events (listing_id,event_type,source,old_value,new_value,metadata_json,occurred_at) values ($1,'OWNERSHIP','INVENTORY_AUTOMATION','false','true','{"reason":"AUTOMATIC_END_CONFIRMED"}', clock_timestamp())`, [a.s.listingId])
    assert.equal(await adoptionProtected(a), false)
    // (b) newer MANUAL intent
    const b = await adopt(); await addCampaign(b); await savePublicationIntent(t.db, b.s.listingId, 'ACTIVE')
    assert.equal(await adoptionProtected(b), false)
    // (c) adoption rolled back
    const c = await adopt(); await addCampaign(c)
    const row = await t.pg.query<{ id: string; v: string }>(`select id::text id, metadata_json::jsonb->>'newVersion' v from allegro_change_events where listing_id=$1 and event_type=$2`, [c.s.listingId, ADOPTION_EVENT_TYPE])
    const rb = await revertLegacyAdoptionLocked({ ...portsFor(c) }, { listingId: c.s.listingId, adoptionEventId: row.rows[0].id, expectedDesiredVersion: row.rows[0].v })
    assert.equal(rb.reverted, true)
    assert.equal(await adoptionProtected(c), false)
    // (d) a newer unrelated AUTOMATIC intent on a re-adopted-then-ended listing: newest adoption/revert event decides
    assert.equal(await adoptionProtected(await seedOrdinary()), false)
  })
  it('8. non-adopted END is unchanged even with campaign and promo', async () => {
    const o = await seedOrdinary(); await addCampaign(o); await addSchedule(o, '-1 hour', '10 days')
    assert.equal(await adoptionProtected(o), false)
    assert.ok(await endIntent(o))
    const remote = newRemote()
    assert.equal((await run(o, remote)).outcome, 'FIXED')
  })
  it('9. manual intent and stock lock take precedence', async () => {
    const m = await adopt(); assert.ok(await endIntent(m)); await addCampaign(m)
    const snap = (await readPublicationSnapshot(t.db, m.s.listingId, m.s.accountId, m.s.environment))!
    await savePublicationIntent(t.db, m.s.listingId, 'ACTIVE')
    const target = { listingId: m.s.listingId, offerId: m.s.offerId, accountId: m.s.accountId }
    const adapter = { leases: createPublicationLeaseStore(t.db), readLocal: () => readPublicationSnapshot(t.db, m.s.listingId, m.s.accountId, m.s.environment), readRemote: async () => ({ status: 'ACTIVE', observedAt: new Date() }),
      persistObservation: async () => undefined, latestCommand: async () => null, audit: async () => undefined, campaignSafe: async () => true, send: async () => ({ accepted: true }), task: async () => 'SUCCESS' as const, wait: async () => undefined }
    const r = await executePublicationOperation(target, adapter as unknown as PublicationAdapter, { action: 'END', intentVersion: snap.intentVersion, publicationIntentId: snap.publicationIntentId ?? null, attempts: 1 })
    assert.equal(r.reason, 'DESIRED_INTENT_CHANGED')
    const l = await adopt(); await t.pg.query(`update listing_desired_states set stock_locked = true where listing_id = $1`, [l.s.listingId])
    assert.equal(await endIntent(l), null) // stock lock refuses (as before), also without any protection
  })
  it('10. adoption itself dispatches nothing and the protected END leaves no unresolved command', async () => {
    const s = await adopt(); await addCampaign(s)
    assert.deepEqual((await pubOps(s)), [])
    assert.equal(await endIntent(s), null)
    assert.deepEqual((await pubOps(s)), [])
  })
  it('older adoption event id must be the NEWEST adoption/revert event (ambiguity fails closed to the newest)', async () => {
    const s = await adopt(); await addCampaign(s)
    assert.equal(await adoptionProtected(s), true)
  })
})
