/*
 * Behavioral coverage for recoverStaleAutoPauseForZeroStockBound against real
 * PostgreSQL (PGlite, all migrations applied) and real journal writers.
 *
 * This tests the atomic recovery primitive that clears stale stock_auto_paused
 * on zero-stock listings and transitions to a fresh AUTOMATIC END intent.
 * Only the ACTIVATE ownership evidence (PUBLICATION_OPERATION ATTEMPTED→SUCCESS
 * with ALLEGRO_TASK_SUCCESS for the CURRENT intent) is authoritative.
 */
import { randomUUID } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  createTestDatabase, seedListing, readDesired, journal,
} from './support/postgres.ts'
import {
  beginAutomaticActivateIntent,
  recoverStaleAutoPauseForZeroStockBound,
  type ZeroStockInventoryBinding,
  classifyPublicationOwnership,
  type ZeroStockRecoverySnapshot,
  type ZeroStockRecoveryResult,
} from '../src/allegro-publication-intent.ts'
import {
  createPublicationLeaseStore, savePublicationIntent,
} from '../src/allegro-publication-store.ts'
import {
  publicationLeaseName, resolvePublicationLease, type PublicationAdapter, type PublicationLease, type PublicationTarget,
  withPublicationLease,
} from '../src/allegro-publication-operation.ts'

const COMMAND = '22222222-2222-4222-8222-222222222222'
const OTHER_COMMAND = '33333333-3333-4333-8333-333333333333'

type TestDb = Awaited<ReturnType<typeof createTestDatabase>>

async function insertJournal(pg: TestDb['pg'], input: {
  listingId: string
  eventType: string
  source: string
  action: string
  status: string
  occurredAt: Date
  metadata: Record<string, unknown>
}) {
  const { rows } = await pg.query<{ id: string }>(
    `insert into allegro_change_events (listing_id, event_type, source, old_value, new_value, metadata_json, occurred_at)
     values ($1, $2, $3, $4, $5, $6, $7) returning id::text as id`,
    [input.listingId, input.eventType, input.source, input.action, input.status,
      JSON.stringify(input.metadata), input.occurredAt.toISOString()],
  )
  return rows[0].id
}

async function publicationPair(pg: TestDb['pg'], input: {
  listingId: string
  offerId: string
  accountId: string
  intentId: string
  commandId?: string
  attemptedAt: Date
  successAt: Date
  action?: string
  successEvidence?: string
  offerOverride?: string
}) {
  const commandId = input.commandId ?? COMMAND
  const offerId = input.offerOverride ?? input.offerId
  const attemptedId = await insertJournal(pg, {
    listingId: input.listingId, eventType: 'PUBLICATION_OPERATION',
    source: 'ALLEGRO_PUBLICATION_OPERATION', action: input.action ?? 'ACTIVATE', status: 'ATTEMPTED',
    occurredAt: input.attemptedAt,
    metadata: { intentId: input.intentId, commandId, offerId, accountId: input.accountId, attempt: 1 },
  })
  const successId = await insertJournal(pg, {
    listingId: input.listingId, eventType: 'PUBLICATION_OPERATION',
    source: 'ALLEGRO_PUBLICATION_OPERATION', action: input.action ?? 'ACTIVATE', status: 'SUCCESS',
    occurredAt: input.successAt,
    metadata: { intentId: input.intentId, commandId, offerId, accountId: input.accountId, commandEvidence: input.successEvidence ?? 'ALLEGRO_TASK_SUCCESS' },
  })
  return { attemptedId, successId, commandId }
}

async function beginSeededActivateIntent(pg: TestDb['pg'], db: TestDb['db'], listingId: string) {
  const row = await readDesired(pg, listingId)
  const intentId = await beginAutomaticActivateIntent(db, listingId, {
    desiredPublicationStatus: row.desired_publication_status,
    publicationIntentId: row.publication_intent_id,
  })
  assert.ok(intentId, 'seeded AUTOMATIC ACTIVATE intent')
  return intentId
}

async function buildRecoverySnapshot(pg: TestDb['pg'], seeded: Awaited<ReturnType<typeof seedListing>>): Promise<ZeroStockRecoverySnapshot> {
  const desired = await readDesired(pg, seeded.listingId)
  const { rows } = await pg.query<{ last_synced_at: string; publication_status: string; stock_available: number | null }>(
    `select last_synced_at::text as last_synced_at, publication_status, stock_available from listing_remote_states where listing_id = $1`,
    [seeded.listingId]
  )
  const remote = rows[0]
  const { rows: versionRows } = await pg.query<{ version: string }>(
    `select to_jsonb(d)::text as version from listing_desired_states d where d.listing_id = $1`,
    [seeded.listingId]
  )
  return {
    desiredStock: desired.desired_stock ?? 0,
    desiredPublicationStatus: desired.desired_publication_status,
    stockAutoPaused: desired.stock_auto_paused,
    stockLocked: desired.stock_locked,
    autoStockSync: desired.auto_stock_sync ?? true,
    publicationIntentSource: desired.publication_intent_source,
    publicationIntentId: desired.publication_intent_id,
    version: versionRows[0].version,
    offerId: seeded.offerId,
    lastSyncedAt: remote.last_synced_at,
    remotePublicationStatus: remote.publication_status,
    remoteStockAvailable: remote.stock_available,
  }
}

async function seedZeroStockAutoPaused(pg: TestDb['pg'], db: TestDb['db']) {
  const seeded = await seedListing(pg, {
    desiredStock: 0,
    desiredPublicationStatus: 'ACTIVE',
    stockAutoPaused: true,
    remotePublicationStatus: 'ACTIVE',
    remoteStock: 10,
    autoStockSync: true,
  })
  // Create the AUTOMATIC ACTIVATE intent that established ownership
  const intentId = await beginSeededActivateIntent(pg, db, seeded.listingId)
  // Authoritative ACTIVATE evidence for this intent
  const intentAt = new Date((await readDesired(pg, seeded.listingId)).publication_intent_at!)
  await publicationPair(pg, {
    listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId,
    intentId, attemptedAt: new Date(intentAt.getTime() + 1_000), successAt: new Date(intentAt.getTime() + 2_000),
  })
  // Terminal STOCK_OPERATION to satisfy the recovery guard
  await insertJournal(pg, {
    listingId: seeded.listingId, eventType: 'STOCK_OPERATION', source: 'INVENTORY_AUTOMATION',
    action: 'STOCK_UPDATE', status: 'SUCCESS', occurredAt: new Date(intentAt.getTime() + 3_000),
    metadata: { commandId: OTHER_COMMAND, offerId: seeded.offerId, accountId: seeded.accountId },
  })
  const snapshot = await buildRecoverySnapshot(pg, seeded)
  return { seeded, intentId, snapshot }
}

/**
 * Seed exactly what the inventory-source binding predicate requires for the
 * listing's product: an active INVENTORY connection, a latest SUCCESS import
 * (rows_imported > 0, finished recently) and no stock > 0 source item for
 * (connection, sku) (a missing item means zero).
 */
async function seedInventoryBinding(pg: TestDb['pg'], listingId: string): Promise<ZeroStockInventoryBinding> {
  const { rows } = await pg.query<{ sku: string }>(
    `select pr.sku from platform_listings pl join products pr on pr.id = pl.product_id where pl.id = $1`, [listingId])
  const connectionId = randomUUID()
  await pg.query(
    `insert into data_connections (id, name, source_type, purpose, is_active) values ($1, 'Test source', 'GOOGLE_SHEETS', 'INVENTORY', true)`,
    [connectionId])
  const importRunId = randomUUID()
  await pg.query(
    `insert into inventory_import_runs (id, connection_id, status, rows_read, rows_imported, started_at, finished_at)
     values ($1, $2, 'SUCCESS', 2, 2, now() - interval '3 minutes', now() - interval '2 minutes')`,
    [importRunId, connectionId])
  return { connectionId, sku: rows[0].sku, importRunId }
}

const scopeOf = (seeded: Awaited<ReturnType<typeof seedListing>>) => ({
  accountId: seeded.accountId, environment: seeded.environment,
})

/** Run recovery with caller-owned lease. */
async function runRecovery(
  db: TestDb['db'],
  listingId: string,
  snapshot: ZeroStockRecoverySnapshot,
  scope: ReturnType<typeof scopeOf>,
  target: PublicationTarget,
): Promise<ZeroStockRecoveryResult | null> {
  return withPublicationLease(createPublicationLeaseStore(db), target, async (_assertOwned, lease) => {
    return recoverStaleAutoPauseForZeroStockBound(db, listingId, snapshot, scope, lease, await seedInventoryBinding(harness.pg, listingId))
  })
}

let harness: TestDb

before(async () => {
  harness = await createTestDatabase()
})

after(async () => {
  await harness.close()
})

describe('recoverStaleAutoPauseForZeroStockBound (PGlite)', () => {

  it('successful atomic recovery + audit with correct ownership and evidence', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.ok(result, 'recovery should succeed and return result with new intent id')
    assert.ok(result.newIntentId, 'new END intent id present')
    assert.notEqual(result.newIntentId, intentId, 'new END intent should have different ID from ACTIVATE intent')
    assert.ok(result.evidenceEventId, 'evidenceEventId pinned')
    assert.ok(result.attemptedEventId, 'attemptedEventId pinned')
    assert.ok(result.commandId, 'commandId pinned')

    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, false, 'stock_auto_paused cleared')
    assert.equal(after.desired_publication_status, 'INACTIVE', 'desired publication status transitions to INACTIVE')
    assert.equal(after.publication_intent_source, 'AUTOMATIC', 'source remains AUTOMATIC')
    assert.equal(after.publication_intent_id, result.newIntentId, 'new intent id persisted')

    // Audit event recorded with all required fields
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 1, 'exactly one OWNERSHIP audit')
    assert.equal(audits[0].old_value, 'true')
    assert.equal(audits[0].new_value, 'false')
    assert.equal(audits[0].metadata.reason, 'STALE_AUTO_PAUSE_RECOVERED_FOR_ZERO_STOCK')
    assert.equal(audits[0].metadata.intentId, result.newIntentId)
    assert.equal(audits[0].metadata.evidenceIntentId, intentId)
    assert.equal(audits[0].metadata.evidenceEventId, result.evidenceEventId)
    assert.equal(audits[0].metadata.attemptedEventId, result.attemptedEventId)
    assert.equal(audits[0].metadata.commandId, result.commandId)
    assert.equal(audits[0].metadata.offerId, seeded.offerId)
    assert.equal(audits[0].metadata.accountId, seeded.accountId)

    // Classify returns PENDING_AUTOMATIC after recovery (stale flag cleared, INACTIVE by AUTOMATIC)
    const ownership = classifyPublicationOwnership({
      stockAutoPaused: after.stock_auto_paused,
      desiredPublicationStatus: after.desired_publication_status,
      publicationIntentSource: after.publication_intent_source,
      publicationIntentId: after.publication_intent_id,
    })
    assert.equal(ownership, 'PENDING_AUTOMATIC', 'now pending automatic END')
  })

  it('missing ACTIVATE evidence rejects recovery', async () => {
    const seeded = await seedListing(harness.pg, {
      desiredStock: 0,
      desiredPublicationStatus: 'ACTIVE',
      stockAutoPaused: true,
      remotePublicationStatus: 'ACTIVE',
      remoteStock: 10,
      autoStockSync: true,
    })
    // No ACTIVATE evidence at all - just the ACTIVATE intent
    await beginSeededActivateIntent(harness.pg, harness.db, seeded.listingId)
    // Terminal STOCK_OPERATION
    await insertJournal(harness.pg, {
      listingId: seeded.listingId, eventType: 'STOCK_OPERATION', source: 'INVENTORY_AUTOMATION',
      action: 'STOCK_UPDATE', status: 'SUCCESS', occurredAt: new Date(),
      metadata: { commandId: OTHER_COMMAND, offerId: seeded.offerId, accountId: seeded.accountId },
    })
    const snapshot = await buildRecoverySnapshot(harness.pg, seeded)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail without ACTIVATE evidence')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true, 'stock_auto_paused unchanged')

    // No new OWNERSHIP audit for rejected recovery
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0, 'no OWNERSHIP audit for rejected recovery')
  })

  it('mismatched ACTIVATE evidence (wrong intent ID) rejects recovery', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Add mismatched evidence: SUCCESS for different intentId
    await insertJournal(harness.pg, {
      listingId: seeded.listingId, eventType: 'PUBLICATION_OPERATION',
      source: 'ALLEGRO_PUBLICATION_OPERATION', action: 'ACTIVATE', status: 'SUCCESS',
      occurredAt: new Date(expected.publication_intent_at!.getTime() + 10_000),
      metadata: { intentId: '99999999-9999-4999-8999-999999999999', commandId: OTHER_COMMAND, offerId: seeded.offerId, accountId: seeded.accountId, commandEvidence: 'ALLEGRO_TASK_SUCCESS' },
    })

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail with mismatched intent ID')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('matching ATTEMPTED + REMOTE_STATE_ONLY SUCCESS rejects recovery', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Add matching ATTEMPTED + SUCCESS with REMOTE_STATE_ONLY (no ALLEGRO_TASK_SUCCESS)
    await insertJournal(harness.pg, {
      listingId: seeded.listingId, eventType: 'PUBLICATION_OPERATION',
      source: 'ALLEGRO_PUBLICATION_OPERATION', action: 'ACTIVATE', status: 'ATTEMPTED',
      occurredAt: new Date(expected.publication_intent_at!.getTime() + 30_000),
      metadata: { intentId, commandId: COMMAND, offerId: seeded.offerId, accountId: seeded.accountId, attempt: 1 },
    })
    await insertJournal(harness.pg, {
      listingId: seeded.listingId, eventType: 'PUBLICATION_OPERATION',
      source: 'ALLEGRO_PUBLICATION_OPERATION', action: 'ACTIVATE', status: 'SUCCESS',
      occurredAt: new Date(expected.publication_intent_at!.getTime() + 31_000),
      metadata: { intentId, commandId: COMMAND, offerId: seeded.offerId, accountId: seeded.accountId, commandEvidence: 'REMOTE_STATE_ONLY' },
    })

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail with REMOTE_STATE_ONLY evidence')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('legacy auto-pause (no AUTOMATIC intent) rejects recovery', async () => {
    const seeded = await seedListing(harness.pg, {
      desiredStock: 0,
      desiredPublicationStatus: 'ACTIVE',
      stockAutoPaused: true,
      remotePublicationStatus: 'ACTIVE',
      remoteStock: 10,
      autoStockSync: true,
    })
    // No intent at all - legacy state
    const expected = await readDesired(harness.pg, seeded.listingId)
    assert.equal(expected.publication_intent_source, null)
    assert.equal(expected.publication_intent_id, null)

    // Add fake ACTIVATE evidence (shouldn't matter without AUTOMATIC intent)
    await insertJournal(harness.pg, {
      listingId: seeded.listingId, eventType: 'PUBLICATION_OPERATION',
      source: 'ALLEGRO_PUBLICATION_OPERATION', action: 'ACTIVATE', status: 'SUCCESS',
      occurredAt: new Date(),
      metadata: { intentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', commandId: COMMAND, offerId: seeded.offerId, accountId: seeded.accountId, commandEvidence: 'ALLEGRO_TASK_SUCCESS' },
    })
    await insertJournal(harness.pg, {
      listingId: seeded.listingId, eventType: 'STOCK_OPERATION', source: 'INVENTORY_AUTOMATION',
      action: 'STOCK_UPDATE', status: 'SUCCESS', occurredAt: new Date(),
      metadata: { commandId: OTHER_COMMAND, offerId: seeded.offerId, accountId: seeded.accountId },
    })
    const snapshot = await buildRecoverySnapshot(harness.pg, seeded)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail for legacy auto-pause')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('manual ownership (MANUAL intent) rejects recovery', async () => {
    const seeded = await seedListing(harness.pg, {
      desiredStock: 0,
      desiredPublicationStatus: 'ACTIVE',
      stockAutoPaused: true,
      remotePublicationStatus: 'ACTIVE',
      remoteStock: 10,
      autoStockSync: true,
    })
    // Set a MANUAL intent directly on THIS listing (stale auto-pause flag kept).
    await harness.pg.query(
      `update listing_desired_states set publication_intent_source='MANUAL', publication_intent_id=gen_random_uuid(), publication_intent_at=now(), stock_auto_paused=true, desired_publication_status='ACTIVE' where listing_id=$1`,
      [seeded.listingId]
    )
    const expected = await readDesired(harness.pg, seeded.listingId)
    assert.equal(expected.publication_intent_source, 'MANUAL')
    assert.equal(expected.stock_auto_paused, true)
    const snapshot = await buildRecoverySnapshot(harness.pg, seeded)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail for MANUAL ownership')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.publication_intent_source, 'MANUAL')
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('changed desired-state version (concurrent update) rejects recovery', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Concurrent update changes version (e.g., price update)
    await harness.pg.query(
      `update listing_desired_states set regular_price_minor = 12345, updated_by = 'MANUAL' where listing_id = $1`,
      [seeded.listingId]
    )

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail when version changed')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const { rows } = await harness.pg.query<{ regular_price_minor: number | null }>(
      `select regular_price_minor from listing_desired_states where listing_id = $1`,
      [seeded.listingId],
    )
    assert.equal(rows[0].regular_price_minor, 12345)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('changed remote observation (last_synced_at mismatch) rejects recovery', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Update remote state - changes last_synced_at
    await harness.pg.query(
      `update listing_remote_states set stock_available = 15, updated_at = now(), last_synced_at = now() where listing_id = $1`,
      [seeded.listingId]
    )

    // Use stale snapshot (with old last_synced_at)
    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail when remote observation changed')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('stale remote observation (updated_at > 15 min) rejects recovery', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Make remote observation stale in DB
    await harness.pg.query(
      `update listing_remote_states set updated_at = now() - interval '20 minutes', last_synced_at = now() - interval '20 minutes' where listing_id = $1`,
      [seeded.listingId]
    )

    // Build fresh snapshot (which will now have stale last_synced_at)
    const staleSnapshot = await buildRecoverySnapshot(harness.pg, seeded)

    const result = await runRecovery(harness.db, seeded.listingId, staleSnapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail with stale remote observation (freshness check)')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('future remote observation (last_synced_at in future) rejects recovery', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Make remote observation in the future
    await harness.pg.query(
      `update listing_remote_states set updated_at = now() + interval '10 minutes', last_synced_at = now() + interval '10 minutes' where listing_id = $1`,
      [seeded.listingId]
    )

    // Build fresh snapshot (which will now have future last_synced_at)
    const futureSnapshot = await buildRecoverySnapshot(harness.pg, seeded)

    const result = await runRecovery(harness.db, seeded.listingId, futureSnapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail with future remote observation (freshness check)')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('unresolved publication command (PENDING) rejects recovery', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Add a newer unresolved PUBLICATION_OPERATION (END) that is PENDING
    await insertJournal(harness.pg, {
      listingId: seeded.listingId, eventType: 'PUBLICATION_OPERATION',
      source: 'ALLEGRO_PUBLICATION_OPERATION', action: 'END', status: 'PENDING',
      occurredAt: new Date(expected.publication_intent_at!.getTime() + 10_000),
      metadata: { intentId: expected.publication_intent_id, commandId: OTHER_COMMAND, offerId: seeded.offerId, accountId: seeded.accountId },
    })

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail with unresolved publication command')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('unresolved stock command (PENDING) rejects recovery', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Add a newer unresolved STOCK_OPERATION (PENDING)
    await insertJournal(harness.pg, {
      listingId: seeded.listingId, eventType: 'STOCK_OPERATION', source: 'INVENTORY_AUTOMATION',
      action: 'STOCK_UPDATE', status: 'PENDING', occurredAt: new Date(expected.publication_intent_at!.getTime() + 10_000),
      metadata: { commandId: OTHER_COMMAND, offerId: seeded.offerId, accountId: seeded.accountId },
    })

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail with unresolved stock command')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('ACTIVE campaign rejects recovery', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Add a campaign with ACTIVE status (should block recovery)
    await harness.pg.query(`
      insert into listing_campaigns (id, listing_id, external_campaign_id, external_application_id, campaign_status, application_status)
      values (gen_random_uuid(), $1, 'camp-1', 'app-1', 'ACTIVE', 'PROCESSED')
    `, [seeded.listingId])

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail with ACTIVE campaign')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('FINISH_FAILED campaign rejects recovery', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Add a campaign with FINISH_FAILED status (should block recovery)
    await harness.pg.query(`
      insert into listing_campaigns (id, listing_id, external_campaign_id, external_application_id, campaign_status, application_status)
      values (gen_random_uuid(), $1, 'camp-1', 'app-1', 'FINISH_FAILED', 'PROCESSED')
    `, [seeded.listingId])

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail with FINISH_FAILED campaign')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('campaign with missing external_application_id but PREPARED status does NOT block', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Add a campaign with PREPARED status, no external_application_id - should NOT block (per production logic)
    await harness.pg.query(`
      insert into listing_campaigns (id, listing_id, external_campaign_id, campaign_status, application_status)
      values (gen_random_uuid(), $1, 'camp-1', 'PREPARED', 'PREPARED')
    `, [seeded.listingId])

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.ok(result, 'recovery should succeed with PREPARED campaign without external_application_id')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, false)
  })

  it('enabled promotional price schedule rejects recovery', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Add an enabled price schedule covering now
    await harness.pg.query(`
      insert into listing_price_schedules (id, listing_id, promotional_price_minor, valid_from, valid_to, enabled)
      values (gen_random_uuid(), $1, 99900, now() - interval '1 hour', now() + interval '1 hour', true)
    `, [seeded.listingId])

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail with enabled price schedule')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('archived listing rejects recovery', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Archive the listing
    await harness.pg.query(
      `update platform_listings set archived_at = now() where id = $1`,
      [seeded.listingId]
    )

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail for archived listing')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('verified missing listing rejects recovery', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Mark listing as verified missing
    await harness.pg.query(
      `update platform_listings set verified_missing_at = now() where id = $1`,
      [seeded.listingId]
    )

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail for verified missing listing')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('duplicate offer (multiple platform_listings for same product/account) rejects recovery', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Create a duplicate listing for same product + account + marketplace
    await harness.pg.query(`
      insert into platform_listings (id, product_id, platform_id, account_id, external_listing_id, marketplace)
      select gen_random_uuid(), product_id, platform_id, account_id, 'DUPLICATE-OFFER', marketplace
      from platform_listings where id = $1
    `, [seeded.listingId])

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail with duplicate offer')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('repeated recovery attempt (already recovered) is idempotent and returns null', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // First recovery succeeds
    const firstResult = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)
    assert.ok(firstResult, 'first recovery should succeed')

    // Second attempt with fresh snapshot (state changed) should return null
    const secondSnapshot = await buildRecoverySnapshot(harness.pg, seeded)
    const secondResult = await runRecovery(harness.db, seeded.listingId, secondSnapshot, scopeOf(seeded), target)

    assert.equal(secondResult, null, 'second recovery should return null')

    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, false)
    assert.equal(after.publication_intent_id, firstResult.newIntentId)

    // Only ONE audit event for the recovery
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 1, 'exactly one OWNERSHIP audit for the recovery')
  })

  it('non-zero desired stock rejects recovery', async () => {
    const { seeded, intentId } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }
    // Change desired stock to non-zero
    await harness.pg.query(
      `update listing_desired_states set desired_stock = 5 where listing_id = $1`,
      [seeded.listingId]
    )
    const snapshot = await buildRecoverySnapshot(harness.pg, seeded)
    assert.equal(snapshot.desiredStock, 5, 'snapshot genuinely carries the non-zero desired stock')

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail when desired_stock != 0')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('remote stock not > 0 rejects recovery', async () => {
    const { seeded, intentId } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }
    // Set remote stock to 0
    await harness.pg.query(
      `update listing_remote_states set stock_available = 0 where listing_id = $1`,
      [seeded.listingId]
    )
    const snapshot = await buildRecoverySnapshot(harness.pg, seeded)

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail when remote stock <= 0')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('remote publication status not ACTIVE rejects recovery', async () => {
    const { seeded, intentId } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }
    // Set remote publication to ENDED
    await harness.pg.query(
      `update listing_remote_states set publication_status = 'ENDED' where listing_id = $1`,
      [seeded.listingId]
    )
    const snapshot = await buildRecoverySnapshot(harness.pg, seeded)

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail when remote status != ACTIVE')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('stock_locked rejects recovery', async () => {
    const { seeded, intentId } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }
    await harness.pg.query(
      `update listing_desired_states set stock_locked = true where listing_id = $1`,
      [seeded.listingId]
    )
    const snapshot = await buildRecoverySnapshot(harness.pg, seeded)

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail when stock_locked = true')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('auto_stock_sync disabled rejects recovery', async () => {
    const { seeded, intentId } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }
    await harness.pg.query(
      `update listing_desired_states set auto_stock_sync = false where listing_id = $1`,
      [seeded.listingId]
    )
    const snapshot = await buildRecoverySnapshot(harness.pg, seeded)
    assert.equal(snapshot.autoStockSync, false, 'snapshot genuinely carries auto_stock_sync = false')

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail when auto_stock_sync = false')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('ACTIVATE evidence before publication_intent_at rejects recovery', async () => {
    const seeded = await seedListing(harness.pg, {
      desiredStock: 0,
      desiredPublicationStatus: 'ACTIVE',
      stockAutoPaused: true,
      remotePublicationStatus: 'ACTIVE',
      remoteStock: 10,
      autoStockSync: true,
    })
    const intentId = await beginSeededActivateIntent(harness.pg, harness.db, seeded.listingId)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const intentAt = new Date(expected.publication_intent_at!)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // ATTEMPTED before publication_intent_at - previous lifecycle
    await insertJournal(harness.pg, {
      listingId: seeded.listingId, eventType: 'PUBLICATION_OPERATION',
      source: 'ALLEGRO_PUBLICATION_OPERATION', action: 'ACTIVATE', status: 'ATTEMPTED',
      occurredAt: new Date(intentAt.getTime() - 60_000),
      metadata: { intentId, commandId: COMMAND, offerId: seeded.offerId, accountId: seeded.accountId, attempt: 1 },
    })
    await insertJournal(harness.pg, {
      listingId: seeded.listingId, eventType: 'PUBLICATION_OPERATION',
      source: 'ALLEGRO_PUBLICATION_OPERATION', action: 'ACTIVATE', status: 'SUCCESS',
      occurredAt: new Date(intentAt.getTime() + 1_000),
      metadata: { intentId, commandId: COMMAND, offerId: seeded.offerId, accountId: seeded.accountId, commandEvidence: 'ALLEGRO_TASK_SUCCESS' },
    })
    await insertJournal(harness.pg, {
      listingId: seeded.listingId, eventType: 'STOCK_OPERATION', source: 'INVENTORY_AUTOMATION',
      action: 'STOCK_UPDATE', status: 'SUCCESS', occurredAt: new Date(),
      metadata: { commandId: OTHER_COMMAND, offerId: seeded.offerId, accountId: seeded.accountId },
    })

    const snapshot = await buildRecoverySnapshot(harness.pg, seeded)

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail when ATTEMPTED before publication_intent_at')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('superseding END command after ACTIVATE evidence rejects recovery', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const intentAt = new Date(expected.publication_intent_at!)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Add a superseding END command after the ACTIVATE evidence
    await insertJournal(harness.pg, {
      listingId: seeded.listingId, eventType: 'PUBLICATION_OPERATION',
      source: 'ALLEGRO_PUBLICATION_OPERATION', action: 'END', status: 'ATTEMPTED',
      occurredAt: new Date(intentAt.getTime() + 10_000),
      metadata: { intentId: expected.publication_intent_id, commandId: OTHER_COMMAND, offerId: seeded.offerId, accountId: seeded.accountId, attempt: 1 },
    })
    await insertJournal(harness.pg, {
      listingId: seeded.listingId, eventType: 'PUBLICATION_OPERATION',
      source: 'ALLEGRO_PUBLICATION_OPERATION', action: 'END', status: 'SUCCESS',
      occurredAt: new Date(intentAt.getTime() + 11_000),
      metadata: { intentId: expected.publication_intent_id, commandId: OTHER_COMMAND, offerId: seeded.offerId, accountId: seeded.accountId, commandEvidence: 'ALLEGRO_TASK_SUCCESS' },
    })

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail when superseding END exists')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('wrong account scope rejects recovery', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Try with wrong account (the lease is held for that same wrong account, so
    // the handle check passes and the SQL scope predicate must reject it).
    const wrongAccountId = randomUUID()
    const result = await runRecovery(harness.db, seeded.listingId, snapshot, { accountId: wrongAccountId, environment: seeded.environment },
      { ...target, accountId: wrongAccountId })

    assert.equal(result, null, 'recovery should fail with wrong account')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('wrong environment scope rejects recovery', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Try with wrong environment
    const result = await runRecovery(harness.db, seeded.listingId, snapshot, { accountId: seeded.accountId, environment: 'SANDBOX' }, target)

    assert.equal(result, null, 'recovery should fail with wrong environment')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('incorrect offer ID in evidence rejects recovery', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Add evidence with wrong offerId
    await insertJournal(harness.pg, {
      listingId: seeded.listingId, eventType: 'PUBLICATION_OPERATION',
      source: 'ALLEGRO_PUBLICATION_OPERATION', action: 'ACTIVATE', status: 'ATTEMPTED',
      occurredAt: new Date(expected.publication_intent_at!.getTime() + 30_000),
      metadata: { intentId: expected.publication_intent_id, commandId: COMMAND, offerId: 'WRONG-OFFER', accountId: seeded.accountId, attempt: 1 },
    })
    await insertJournal(harness.pg, {
      listingId: seeded.listingId, eventType: 'PUBLICATION_OPERATION',
      source: 'ALLEGRO_PUBLICATION_OPERATION', action: 'ACTIVATE', status: 'SUCCESS',
      occurredAt: new Date(expected.publication_intent_at!.getTime() + 31_000),
      metadata: { intentId: expected.publication_intent_id, commandId: COMMAND, offerId: 'WRONG-OFFER', accountId: seeded.accountId, commandEvidence: 'ALLEGRO_TASK_SUCCESS' },
    })

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail when offer ID in evidence does not match')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('incorrect account ID in evidence rejects recovery', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Add evidence with wrong accountId
    await insertJournal(harness.pg, {
      listingId: seeded.listingId, eventType: 'PUBLICATION_OPERATION',
      source: 'ALLEGRO_PUBLICATION_OPERATION', action: 'ACTIVATE', status: 'ATTEMPTED',
      occurredAt: new Date(expected.publication_intent_at!.getTime() + 30_000),
      metadata: { intentId: expected.publication_intent_id, commandId: COMMAND, offerId: seeded.offerId, accountId: 'WRONG-ACCOUNT', attempt: 1 },
    })
    await insertJournal(harness.pg, {
      listingId: seeded.listingId, eventType: 'PUBLICATION_OPERATION',
      source: 'ALLEGRO_PUBLICATION_OPERATION', action: 'ACTIVATE', status: 'SUCCESS',
      occurredAt: new Date(expected.publication_intent_at!.getTime() + 31_000),
      metadata: { intentId: expected.publication_intent_id, commandId: COMMAND, offerId: seeded.offerId, accountId: 'WRONG-ACCOUNT', commandEvidence: 'ALLEGRO_TASK_SUCCESS' },
    })

    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.equal(result, null, 'recovery should fail when account ID in evidence does not match')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, true)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0)
  })

  it('multiple matching ATTEMPTED events - latest SUCCESS is authoritative', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const intentAt = new Date(expected.publication_intent_at!)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Add a later ATTEMPTED+SUCCESS pair (latest SUCCESS is authoritative)
    const extraPair = await publicationPair(harness.pg, {
      listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId,
      intentId, commandId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
      attemptedAt: new Date(intentAt.getTime() + 5_000), successAt: new Date(intentAt.getTime() + 6_000),
    })

    // The latest SUCCESS (from seedZeroStockAutoPaused) should be authoritative
    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.ok(result, 'recovery should succeed with multiple ATTEMPTED events')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, false)
    // The latest SUCCESS (the extra pair, later than the seeded one) is authoritative
    assert.equal(result.evidenceEventId, extraPair.successId)
    assert.equal(result.attemptedEventId, extraPair.attemptedId)
    assert.equal(result.commandId, extraPair.commandId)
  })

  // NOTE: this exercises withPublicationLease contention only (the callback, and
  // therefore recovery, never runs). It is NOT lease-safety proof for the
  // recovery SQL; see the "recovery lease safety" tests below.
  it('publication lease contention returns null (graceful failure)', async () => {
    const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const expected = await readDesired(harness.pg, seeded.listingId)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

    // Hold the lease manually
    const leaseStore = createPublicationLeaseStore(harness.db)
    const name = publicationLeaseName(target)
    const owner = randomUUID()
    const acquired = await leaseStore.acquire(name, owner)
    assert.ok(acquired, 'lease acquired for contention test')

    try {
      const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

      assert.equal(result, null, 'recovery should return null when lease unavailable')
      const after = await readDesired(harness.pg, seeded.listingId)
      assert.equal(after.stock_auto_paused, true, 'state unchanged when lease lost')
    } finally {
      await leaseStore.release(name, owner)
    }
  })

  describe('recovery lease safety (handle-based, enforced in the atomic statement)', () => {
    const targetOf = (s: Awaited<ReturnType<typeof seedListing>>): PublicationTarget =>
      ({ listingId: s.listingId, offerId: s.offerId, accountId: s.accountId })

    /** Nothing may change: desired state identical, no OWNERSHIP audit, stale flag intact. */
    async function assertUntouched(seeded: Awaited<ReturnType<typeof seedListing>>, before: Awaited<ReturnType<typeof readDesired>>) {
      const after = await readDesired(harness.pg, seeded.listingId)
      assert.equal(after.stock_auto_paused, true, 'stock_auto_paused unchanged')
      assert.deepEqual(after, before, 'desired state and intent unchanged')
      const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
      assert.equal(audits.length, 0, 'no OWNERSHIP audit')
    }

    it('(a) lease row released in the database mid-flight returns null', async () => {
      const { seeded, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
      const target = targetOf(seeded)
      const before = await readDesired(harness.pg, seeded.listingId)
      const result = await withPublicationLease(createPublicationLeaseStore(harness.db), target, async (_assertOwned, lease) => {
        await harness.pg.query(`delete from scheduler_leases where name = $1`, [publicationLeaseName(target)])
        return recoverStaleAutoPauseForZeroStockBound(harness.db, seeded.listingId, snapshot, scopeOf(seeded), lease, await seedInventoryBinding(harness.pg, seeded.listingId))
      })
      assert.equal(result, null)
      await assertUntouched(seeded, before)
    })

    it('(b) expired lease returns null', async () => {
      const { seeded, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
      const target = targetOf(seeded)
      const before = await readDesired(harness.pg, seeded.listingId)
      const result = await withPublicationLease(createPublicationLeaseStore(harness.db), target, async (_assertOwned, lease) => {
        await harness.pg.query(`update scheduler_leases set locked_until = now() - interval '1 second' where name = $1`,
          [publicationLeaseName(target)])
        return recoverStaleAutoPauseForZeroStockBound(harness.db, seeded.listingId, snapshot, scopeOf(seeded), lease, await seedInventoryBinding(harness.pg, seeded.listingId))
      })
      assert.equal(result, null)
      await assertUntouched(seeded, before)
    })

    it('(c) lease taken over by another owner returns null', async () => {
      const { seeded, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
      const target = targetOf(seeded)
      const before = await readDesired(harness.pg, seeded.listingId)
      const result = await withPublicationLease(createPublicationLeaseStore(harness.db), target, async (_assertOwned, lease) => {
        await harness.pg.query(
          `update scheduler_leases set owner_id = $2, locked_until = now() + interval '1 hour' where name = $1`,
          [publicationLeaseName(target), randomUUID()])
        return recoverStaleAutoPauseForZeroStockBound(harness.db, seeded.listingId, snapshot, scopeOf(seeded), lease, await seedInventoryBinding(harness.pg, seeded.listingId))
      })
      assert.equal(result, null)
      await assertUntouched(seeded, before)
      // The successor's lease must survive our owner-qualified release.
      const { rows } = await harness.pg.query(`select 1 from scheduler_leases where name = $1`, [publicationLeaseName(target)])
      assert.equal(rows.length, 1, 'successor lease untouched')
      await harness.pg.query(`delete from scheduler_leases where name = $1`, [publicationLeaseName(target)])
    })

    it('(d) released handle used after withPublicationLease returned throws PUBLICATION_LEASE_INVALID', async () => {
      const { seeded, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
      const target = targetOf(seeded)
      const before = await readDesired(harness.pg, seeded.listingId)
      let captured: PublicationLease | null = null
      await withPublicationLease(createPublicationLeaseStore(harness.db), target, async (_assertOwned, lease) => {
        captured = lease
        assert.ok(resolvePublicationLease(lease), 'resolvable while held')
      })
      assert.ok(captured)
      assert.equal(resolvePublicationLease(captured), null, 'released handle no longer resolves')
      await assert.rejects(
        recoverStaleAutoPauseForZeroStockBound(harness.db, seeded.listingId, snapshot, scopeOf(seeded), captured, await seedInventoryBinding(harness.pg, seeded.listingId)),
        /PUBLICATION_LEASE_INVALID/)
      await assertUntouched(seeded, before)
    })

    it('(e) handle for a different listing or offer throws PUBLICATION_LEASE_INVALID', async () => {
      const { seeded, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
      const other = await seedListing(harness.pg, { accountId: seeded.accountId, desiredStock: 0 })
      const before = await readDesired(harness.pg, seeded.listingId)
      const store = createPublicationLeaseStore(harness.db)

      // Different listing (same account).
      await withPublicationLease(store, targetOf(other), async (_assertOwned, lease) => {
        await assert.rejects(
          recoverStaleAutoPauseForZeroStockBound(harness.db, seeded.listingId, snapshot, scopeOf(seeded), lease, await seedInventoryBinding(harness.pg, seeded.listingId)),
          /PUBLICATION_LEASE_INVALID/)
      })
      // Same listing, different offer.
      await withPublicationLease(store, { ...targetOf(seeded), offerId: 'OTHER-OFFER' }, async (_assertOwned, lease) => {
        await assert.rejects(
          recoverStaleAutoPauseForZeroStockBound(harness.db, seeded.listingId, snapshot, scopeOf(seeded), lease, await seedInventoryBinding(harness.pg, seeded.listingId)),
          /PUBLICATION_LEASE_INVALID/)
      })
      // Same listing/offer, different account than the scope.
      await withPublicationLease(store, { ...targetOf(seeded), accountId: randomUUID() }, async (_assertOwned, lease) => {
        await assert.rejects(
          recoverStaleAutoPauseForZeroStockBound(harness.db, seeded.listingId, snapshot, scopeOf(seeded), lease, await seedInventoryBinding(harness.pg, seeded.listingId)),
          /PUBLICATION_LEASE_INVALID/)
      })
      await assertUntouched(seeded, before)
    })

    it('(f) forged handles (plain objects with the real owner/name) throw PUBLICATION_LEASE_INVALID', async () => {
      const { seeded, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
      const target = targetOf(seeded)
      const before = await readDesired(harness.pg, seeded.listingId)
      await withPublicationLease(createPublicationLeaseStore(harness.db), target, async (_assertOwned, lease) => {
        const { rows } = await harness.pg.query<{ name: string; owner_id: string }>(
          `select name, owner_id::text as owner_id from scheduler_leases where name = $1`, [publicationLeaseName(target)])
        assert.equal(rows.length, 1)
        const forgeries: unknown[] = [
          { name: rows[0].name, owner: rows[0].owner_id },
          { name: rows[0].name, owner: rows[0].owner_id, target, released: false },
          Object.freeze({ name: rows[0].name, owner: rows[0].owner_id, target }),
          { ...lease },
          Object.create(lease),
          null, undefined, 'lease', 42,
        ]
        const binding = await seedInventoryBinding(harness.pg, seeded.listingId)
        for (const forged of forgeries) {
          await assert.rejects(
            recoverStaleAutoPauseForZeroStockBound(harness.db, seeded.listingId, snapshot, scopeOf(seeded), forged as PublicationLease, binding),
            /PUBLICATION_LEASE_INVALID/)
        }
      })
      await assertUntouched(seeded, before)
    })

    it('(g) tampering with a legitimate handle fails; recovery still uses the authoritative values', async () => {
      const { seeded, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
      const target = targetOf(seeded)
      const result = await withPublicationLease(createPublicationLeaseStore(harness.db), target, async (_assertOwned, lease) => {
        const writable = lease as unknown as Record<string, unknown>
        assert.ok(Object.isFrozen(lease), 'handle is frozen')
        assert.throws(() => { writable.name = 'forged' }, TypeError)
        assert.throws(() => { writable.owner = randomUUID() }, TypeError)
        assert.throws(() => { writable.target = { ...target, listingId: randomUUID() } }, TypeError)
        assert.throws(() => Object.defineProperty(lease, 'name', { value: 'forged' }), TypeError)
        assert.throws(() => Object.defineProperty(lease, 'owner', { value: randomUUID() }), TypeError)
        const resolved = resolvePublicationLease(lease)
        assert.ok(resolved)
        assert.ok(Object.isFrozen(resolved) && Object.isFrozen(resolved.target), 'resolved data is frozen')
        assert.throws(() => { (resolved.target as { listingId: string }).listingId = randomUUID() }, TypeError)
        assert.equal(resolved.name, publicationLeaseName(target))
        assert.deepEqual({ ...resolved.target }, target)
        return recoverStaleAutoPauseForZeroStockBound(harness.db, seeded.listingId, snapshot, scopeOf(seeded), lease, await seedInventoryBinding(harness.pg, seeded.listingId))
      })
      assert.ok(result, 'valid handle still authorizes recovery after failed tampering')
      const after = await readDesired(harness.pg, seeded.listingId)
      assert.equal(after.stock_auto_paused, false)
      assert.equal(after.publication_intent_id, result.newIntentId)
    })
  })

  describe('unresolved commands and manual writes', () => {
    for (const [eventType, source, action] of [
      ['PUBLICATION_OPERATION', 'ALLEGRO_PUBLICATION_OPERATION', 'END'],
      ['STOCK_OPERATION', 'INVENTORY_AUTOMATION', 'STOCK_UPDATE'],
    ] as const) {
      for (const status of ['ATTEMPTED', 'UNKNOWN']) {
        it(`latest ${eventType} ${status} without terminal event rejects recovery`, async () => {
          const { seeded, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
          const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }
          const before = await readDesired(harness.pg, seeded.listingId)
          await insertJournal(harness.pg, {
            listingId: seeded.listingId, eventType, source, action, status,
            occurredAt: new Date(before.publication_intent_at!.getTime() + 10_000),
            metadata: { intentId: before.publication_intent_id, commandId: OTHER_COMMAND, offerId: seeded.offerId, accountId: seeded.accountId },
          })

          const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

          assert.equal(result, null, `recovery should fail with unresolved ${eventType} ${status}`)
          assert.deepEqual(await readDesired(harness.pg, seeded.listingId), before, 'no mutation')
          const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
          assert.equal(audits.length, 0)
        })
      }
    }

    it('manual publication write between snapshot and recovery rejects recovery and preserves the manual decision', async () => {
      const { seeded, intentId, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
      const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }

      // Real manual writer (new MANUAL intent, clears the auto-pause flag).
      await savePublicationIntent(harness.db, seeded.listingId, 'INACTIVE')
      const manual = await readDesired(harness.pg, seeded.listingId)
      assert.equal(manual.publication_intent_source, 'MANUAL')
      assert.notEqual(manual.publication_intent_id, intentId)

      const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

      assert.equal(result, null, 'recovery must not override a manual decision made after the snapshot')
      assert.deepEqual(await readDesired(harness.pg, seeded.listingId), manual, 'manual state preserved')
      const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
      assert.equal(audits.length, 0)
    })
  })

  it('successful recovery using actual production publication journal writer', async () => {
    // This test uses the real executePublicationOperation to create the ACTIVATE evidence
    // instead of manually inserting journal entries
    const seeded = await seedListing(harness.pg, {
      desiredStock: 0,
      desiredPublicationStatus: 'ACTIVE',
      stockAutoPaused: true,
      remotePublicationStatus: 'ENDED', // Start with ENDED so ACTIVATE can be dispatched
      remoteStock: 10,
      autoStockSync: true,
    })

    // Create ACTIVATE intent
    const intentId = await beginSeededActivateIntent(harness.pg, harness.db, seeded.listingId)
    const intentAt = new Date((await readDesired(harness.pg, seeded.listingId)).publication_intent_at!)

    // Use real publication executor to dispatch ACTIVATE (which writes journal)
    const { executePublicationOperation } = await import('../src/allegro-publication-operation.ts')
    const { readPublicationSnapshot, persistPublicationObservation, latestPublicationCommand, createPublicationLeaseStore } = await import('../src/allegro-publication-store.ts')
    const { recordPublicationAudit } = await import('./support/publication-audit.ts')

    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }
    let remoteProbeCount = 0
    const adapter: PublicationAdapter = {
      leases: createPublicationLeaseStore(harness.db),
      readLocal: () => readPublicationSnapshot(harness.db, seeded.listingId, seeded.accountId, seeded.environment),
      readRemote: async () => {
        remoteProbeCount += 1
        // First observation reports ENDED (dispatch pending), later observations report ACTIVE
        return { status: remoteProbeCount === 1 ? 'ENDED' : 'ACTIVE', observedAt: new Date() }
      },
      persistObservation: obs => persistPublicationObservation(harness.db, target, obs),
      latestCommand: () => latestPublicationCommand(harness.db, target),
      audit: event => recordPublicationAudit(harness.db, target, event),
      campaignSafe: async () => true,
      send: async () => ({ accepted: true }),
      task: async () => 'SUCCESS',
      wait: async () => {},
    }

    // Dispatch ACTIVATE using real executor
    const activateResult = await executePublicationOperation(target, adapter, {
      action: 'ACTIVATE',
      intentVersion: (await readPublicationSnapshot(harness.db, seeded.listingId, seeded.accountId, seeded.environment))?.intentVersion ?? '',
      publicationIntentId: intentId,
      attempts: 1,
    })

    assert.equal(activateResult.outcome, 'FIXED', 'ACTIVATE should succeed')

    // Update remote state to ACTIVE with stock > 0 (simulating the zero-stock scenario)
    await harness.pg.query(
      `update listing_remote_states set publication_status = 'ACTIVE', stock_available = 10, last_synced_at = now(), updated_at = now() where listing_id = $1`,
      [seeded.listingId]
    )

    // Terminal STOCK_OPERATION
    await insertJournal(harness.pg, {
      listingId: seeded.listingId, eventType: 'STOCK_OPERATION', source: 'INVENTORY_AUTOMATION',
      action: 'STOCK_UPDATE', status: 'SUCCESS', occurredAt: new Date(intentAt.getTime() + 10_000),
      metadata: { commandId: OTHER_COMMAND, offerId: seeded.offerId, accountId: seeded.accountId },
    })

    const snapshot = await buildRecoverySnapshot(harness.pg, seeded)

    // Now run recovery
    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)

    assert.ok(result, 'recovery should succeed with real publication journal writer')
    assert.ok(result.newIntentId)
    assert.ok(result.evidenceEventId)
    assert.ok(result.attemptedEventId)
    assert.ok(result.commandId)

    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, false)
    assert.equal(after.desired_publication_status, 'INACTIVE')
    assert.equal(after.publication_intent_source, 'AUTOMATIC')
    assert.equal(after.publication_intent_id, result.newIntentId)

    // Verify audit has exact expected evidence event IDs
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 1)
    assert.equal(audits[0].metadata.evidenceEventId, result.evidenceEventId)
    assert.equal(audits[0].metadata.attemptedEventId, result.attemptedEventId)
    assert.equal(audits[0].metadata.commandId, result.commandId)
    assert.equal(audits[0].metadata.offerId, seeded.offerId)
    assert.equal(audits[0].metadata.accountId, seeded.accountId)
  })
})

describe('recoverStaleAutoPauseForZeroStockBound: binding is mandatory (production-facing API)', () => {
  const targetFor = (s: Awaited<ReturnType<typeof seedListing>>): PublicationTarget =>
    ({ accountId: s.accountId, listingId: s.listingId, offerId: s.offerId })

  async function attempt(bindingOf: (seeded: Awaited<ReturnType<typeof seedListing>>) => Promise<unknown>) {
    const { seeded, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const before = await readDesired(harness.pg, seeded.listingId)
    const result = await withPublicationLease(createPublicationLeaseStore(harness.db), targetFor(seeded), async (_assertOwned, lease) => {
      const binding = await bindingOf(seeded)
      return recoverStaleAutoPauseForZeroStockBound(
        harness.db, seeded.listingId, snapshot, scopeOf(seeded), lease, binding as ZeroStockInventoryBinding)
    })
    return { seeded, before, result }
  }

  async function assertNoRecovery(seeded: Awaited<ReturnType<typeof seedListing>>, before: Awaited<ReturnType<typeof readDesired>>) {
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.deepEqual(after, before, 'desired state unchanged')
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 0, 'no OWNERSHIP audit')
  }

  const addConnection = async (purpose: string, active: boolean) => {
    const id = randomUUID()
    await harness.pg.query(
      `insert into data_connections (id, name, source_type, purpose, is_active) values ($1, 'Test source', 'GOOGLE_SHEETS', $2, $3)`,
      [id, purpose, active])
    return id
  }
  const addImport = (connectionId: string) => harness.pg.query(
    `insert into inventory_import_runs (id, connection_id, status, rows_read, rows_imported, started_at, finished_at)
     values ($1, $2, 'SUCCESS', 2, 2, now() - interval '3 minutes', now() - interval '2 minutes')`,
    [randomUUID(), connectionId])

  const malformed: Array<[string, (valid: ZeroStockInventoryBinding) => unknown]> = [
    ['undefined', () => undefined],
    ['null', () => null],
    ['empty object', () => ({})],
    ['non-UUID connectionId', v => ({ ...v, connectionId: 'not-a-uuid' })],
    ['empty sku', v => ({ ...v, sku: '' })],
    ['whitespace sku', v => ({ ...v, sku: '   ' })],
    ['non-UUID importRunId', v => ({ ...v, importRunId: 'not-a-uuid' })],
  ]
  for (const [name, mutate] of malformed) {
    it(`${name} binding returns null and writes nothing`, async () => {
      const { seeded, before, result } = await attempt(async s => mutate(await seedInventoryBinding(harness.pg, s.listingId)))
      assert.equal(result, null)
      await assertNoRecovery(seeded, before)
    })
  }

  it('well-formed binding to a non-existent connection returns null and writes nothing', async () => {
    const { seeded, before, result } = await attempt(async s => ({
      ...(await seedInventoryBinding(harness.pg, s.listingId)), connectionId: randomUUID(), importRunId: null,
    }))
    assert.equal(result, null)
    await assertNoRecovery(seeded, before)
  })

  it('well-formed binding to an inactive connection returns null and writes nothing', async () => {
    const { seeded, before, result } = await attempt(async s => {
      const connectionId = await addConnection('INVENTORY', false)
      await addImport(connectionId)
      const { sku } = await seedInventoryBinding(harness.pg, s.listingId)
      return { connectionId, sku }
    })
    assert.equal(result, null)
    await assertNoRecovery(seeded, before)
  })

  it('well-formed binding to a non-INVENTORY connection returns null and writes nothing', async () => {
    const { seeded, before, result } = await attempt(async s => {
      const connectionId = await addConnection('PRICING', true)
      await addImport(connectionId)
      const { sku } = await seedInventoryBinding(harness.pg, s.listingId)
      return { connectionId, sku }
    })
    assert.equal(result, null)
    await assertNoRecovery(seeded, before)
  })

  it('positive control: the valid binding authorizes recovery', async () => {
    const { seeded, result } = await attempt(s => seedInventoryBinding(harness.pg, s.listingId))
    assert.ok(result, 'valid binding recovers')
    const after = await readDesired(harness.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, false)
    assert.equal(after.publication_intent_id, result.newIntentId)
    const audits = (await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 1)
  })

  it('the module exports no unbound recovery function', async () => {
    const names = Object.keys(await import('../src/allegro-publication-intent.ts')).filter(k => /recover/i.test(k))
    assert.deepEqual(names, ['recoverStaleAutoPauseForZeroStockBound'])
  })
})

describe('E2.3 campaign protection consumers (recovery predicate + publication snapshot)', () => {
  const EXPIRED_MSG = 'Automatic submission stopped because the campaign period expired: 2026-09-20T21:59:00.000Z'
  const ALREADY_MSG = 'Submission period already expired: 2026-09-20T21:59:00.000Z'
  const BB18 = '{"errors":[{"code":"BB18","message":"Invalid campaign","details":null,"path":"campaign.id","metadata":{}}]}'
  const BB42 = '{"errors":[{"code":"BB42","message":"A kampány lezárult, ezért módosításra már nincs lehetőség.","details":null,"path":"campaign.id","userMessage":"A kampány lezárult, ezért módosításra már nincs lehetőség.","metadata":{}}]}'

  type CampaignFixture = {
    campaignStatus: string | null
    applicationStatus: string | null
    externalApplicationId?: string | null
    applicationError?: string | null
    retryCount?: number
    finishError?: string | null
    validTo?: string | null
  }

  async function insertCampaign(listingId: string, key: string, f: CampaignFixture) {
    const { rows } = await harness.pg.query<{ id: string }>(
      `insert into listing_campaigns (listing_id, external_campaign_id, campaign_status, application_status, external_application_id,
         application_error, retry_count, finish_error, valid_to)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id::text as id`,
      [listingId, key, f.campaignStatus, f.applicationStatus, f.externalApplicationId ?? null, f.applicationError ?? null,
        f.retryCount ?? 0, f.finishError ?? null, f.validTo ?? null])
    return rows[0].id
  }

  async function recoverWith(fixtures: CampaignFixture[]) {
    const { seeded, snapshot } = await seedZeroStockAutoPaused(harness.pg, harness.db)
    const ids: string[] = []
    for (const [i, f] of fixtures.entries()) ids.push(await insertCampaign(seeded.listingId, `e23-${i}`, f))
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }
    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)
    return { seeded, result, ids, snapshot, target }
  }

  it('DRAFT membership that was never dispatched does not block recovery', async () => {
    const { seeded, result } = await recoverWith([{ campaignStatus: 'DRAFT', applicationStatus: null }])
    assert.ok(result, 'recovers')
    assert.equal((await readDesired(harness.pg, seeded.listingId)).stock_auto_paused, false)
  })

  it('pre-dispatch expired FAILED rows with retry_count 0 do not block recovery', async () => {
    for (const message of [EXPIRED_MSG, ALREADY_MSG]) {
      const { result } = await recoverWith([{ campaignStatus: 'PREPARED', applicationStatus: 'FAILED', applicationError: message }])
      assert.ok(result, message)
    }
  })

  it('the same FAILED rows with retry_count 1 block recovery', async () => {
    for (const message of [EXPIRED_MSG, ALREADY_MSG]) {
      const { seeded, result } = await recoverWith([{ campaignStatus: 'PREPARED', applicationStatus: 'FAILED', applicationError: message, retryCount: 1 }])
      assert.equal(result, null, message)
      assert.equal((await readDesired(harness.pg, seeded.listingId)).stock_auto_paused, true)
    }
  })

  it('ambiguous never-confirmed rows block recovery (BB18 JSON, exception text, SUBMISSION_UNKNOWN, SUBMITTING, SCHEDULED retry>0)', async () => {
    const blockers: CampaignFixture[] = [
      { campaignStatus: 'PREPARED', applicationStatus: 'FAILED', applicationError: BB18 },
      { campaignStatus: 'PREPARED', applicationStatus: 'FAILED', applicationError: 'fetch failed: ETIMEDOUT' },
      { campaignStatus: 'PREPARED', applicationStatus: 'FAILED', applicationError: 'Automatic submission stopped after 3 failed attempts' },
      { campaignStatus: 'PREPARED', applicationStatus: 'SUBMISSION_UNKNOWN' },
      { campaignStatus: 'PREPARED', applicationStatus: 'SUBMITTING' },
      { campaignStatus: 'PREPARED', applicationStatus: 'SCHEDULED', retryCount: 2 },
    ]
    for (const blocker of blockers) {
      const { seeded, result } = await recoverWith([blocker])
      assert.equal(result, null, JSON.stringify(blocker))
      assert.equal((await readDesired(harness.pg, seeded.listingId)).stock_auto_paused, true)
      assert.equal((await journal(harness.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP').length, 0)
    }
  })

  it('FINISHING / ACTIVE / FINISH_FAILED (with application id) block recovery', async () => {
    for (const campaignStatus of ['FINISHING', 'ACTIVE', 'FINISH_FAILED']) {
      const { result } = await recoverWith([{ campaignStatus, applicationStatus: 'PROCESSED', externalApplicationId: 'app-1' }])
      assert.equal(result, null, campaignStatus)
    }
  })

  it('FINISH_FAILED blocks before reconciliation and no longer after applyCampaignReconciliation FINISHED', async () => {
    const { seeded, snapshot, target } = await seedZeroStockAutoPaused(harness.pg, harness.db).then(s => ({ ...s, target: { listingId: s.seeded.listingId, offerId: s.seeded.offerId, accountId: s.seeded.accountId } }))
    const id = await insertCampaign(seeded.listingId, 'stale', {
      campaignStatus: 'FINISH_FAILED', applicationStatus: 'PROCESSED', externalApplicationId: 'app-1', finishError: BB42,
      validTo: new Date(Date.now() - 3 * 3_600_000).toISOString(),
    })
    assert.equal(await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target), null, 'blocked before reconciliation')
    const { rows } = await harness.pg.query<{ v: string }>(`select to_jsonb(lc)::text as v from listing_campaigns lc where id = $1`, [id])
    const { applyCampaignReconciliation } = await import('../src/campaign-reconciliation-recovery.ts')
    const applied = await applyCampaignReconciliation(harness.db, {
      membershipId: id, expectedVersion: rows[0].v, decision: { action: 'FINISH' }, actor: 'admin@example.test',
      evidenceSummary: { evidenceKind: 'BADGE_ABSENT_AFTER_END', bb42History: true, matchingStatuses: [], pages: 1, httpStatuses: [200], badgeCountForOffer: 0, validTo: null, externalApplicationId: 'app-1' },
    })
    assert.equal(applied.applied, true)
    const result = await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target)
    assert.ok(result, 'recovers after reconciliation')
    assert.equal((await readDesired(harness.pg, seeded.listingId)).stock_auto_paused, false)
  })

  it('overlapping: reconciled expired membership + live ACTIVE membership still blocks', async () => {
    const { seeded, snapshot, target } = await seedZeroStockAutoPaused(harness.pg, harness.db).then(s => ({ ...s, target: { listingId: s.seeded.listingId, offerId: s.seeded.offerId, accountId: s.seeded.accountId } }))
    const expired = await insertCampaign(seeded.listingId, 'expired', {
      campaignStatus: 'FINISH_FAILED', applicationStatus: 'PROCESSED', externalApplicationId: 'app-1', finishError: BB42,
      validTo: new Date(Date.now() - 3 * 3_600_000).toISOString(),
    })
    await insertCampaign(seeded.listingId, 'live', {
      campaignStatus: 'ACTIVE', applicationStatus: 'PROCESSED', externalApplicationId: 'app-2', validTo: new Date(Date.now() + 86_400_000).toISOString(),
    })
    const { rows } = await harness.pg.query<{ v: string }>(`select to_jsonb(lc)::text as v from listing_campaigns lc where id = $1`, [expired])
    const { applyCampaignReconciliation } = await import('../src/campaign-reconciliation-recovery.ts')
    assert.equal((await applyCampaignReconciliation(harness.db, {
      membershipId: expired, expectedVersion: rows[0].v, decision: { action: 'FINISH' }, actor: 'admin@example.test',
      evidenceSummary: { evidenceKind: 'BADGE_ABSENT_AFTER_END', bb42History: true, matchingStatuses: [], pages: 1, httpStatuses: [200], badgeCountForOffer: 0, validTo: null, externalApplicationId: 'app-1' },
    })).applied, true)
    assert.equal(await runRecovery(harness.db, seeded.listingId, snapshot, scopeOf(seeded), target), null)
    assert.equal((await readDesired(harness.pg, seeded.listingId)).stock_auto_paused, true)
  })

  it('readPublicationSnapshot().campaignBlocked matches the classifier for the same fixtures', async () => {
    const { readPublicationSnapshot } = await import('../src/allegro-publication-store.ts')
    const { classifyCampaignMembership } = await import('../src/campaign-protection.ts')
    const fixtures: CampaignFixture[] = [
      { campaignStatus: 'DRAFT', applicationStatus: null },
      { campaignStatus: 'PREPARED', applicationStatus: 'PREPARED' },
      { campaignStatus: 'PREPARED', applicationStatus: 'SCHEDULED' },
      { campaignStatus: 'PREPARED', applicationStatus: 'SCHEDULED', retryCount: 1 },
      { campaignStatus: 'PREPARED', applicationStatus: 'FAILED', applicationError: EXPIRED_MSG },
      { campaignStatus: 'PREPARED', applicationStatus: 'FAILED', applicationError: EXPIRED_MSG, retryCount: 1 },
      { campaignStatus: 'PREPARED', applicationStatus: 'FAILED', applicationError: BB18 },
      { campaignStatus: 'PREPARED', applicationStatus: 'SUBMISSION_UNKNOWN' },
      { campaignStatus: 'PREPARED', applicationStatus: 'SUBMITTING' },
      { campaignStatus: 'FINISH_FAILED', applicationStatus: 'PROCESSED', externalApplicationId: 'a' },
      { campaignStatus: 'FINISHING', applicationStatus: 'PROCESSED', externalApplicationId: 'a' },
      { campaignStatus: 'ACTIVE', applicationStatus: 'PROCESSED', externalApplicationId: 'a' },
      { campaignStatus: 'FINISHED', applicationStatus: 'PROCESSED', externalApplicationId: 'a' },
      { campaignStatus: 'DECLINED', applicationStatus: 'DECLINED' },
    ]
    for (const fixture of fixtures) {
      const seeded = await seedListing(harness.pg, {})
      await insertCampaign(seeded.listingId, 'only', fixture)
      const snap = await readPublicationSnapshot(harness.db, seeded.listingId, seeded.accountId, seeded.environment)
      assert.ok(snap, 'snapshot found')
      const expected = classifyCampaignMembership({ ...fixture, externalApplicationId: fixture.externalApplicationId ?? null, applicationError: fixture.applicationError ?? null, retryCount: fixture.retryCount ?? 0 }) === 'PROTECTING'
      assert.equal(snap.campaignBlocked, expected, JSON.stringify(fixture))
    }
    // No memberships at all, and mixed memberships.
    const none = await seedListing(harness.pg, {})
    assert.equal((await readPublicationSnapshot(harness.db, none.listingId, none.accountId, none.environment))?.campaignBlocked, false)
    const mixed = await seedListing(harness.pg, {})
    await insertCampaign(mixed.listingId, 'a', { campaignStatus: 'FINISHED', applicationStatus: 'PROCESSED', externalApplicationId: 'a' })
    await insertCampaign(mixed.listingId, 'b', { campaignStatus: 'ACTIVE', applicationStatus: 'PROCESSED', externalApplicationId: 'b' })
    assert.equal((await readPublicationSnapshot(harness.db, mixed.listingId, mixed.accountId, mixed.environment))?.campaignBlocked, true)
  })
})
