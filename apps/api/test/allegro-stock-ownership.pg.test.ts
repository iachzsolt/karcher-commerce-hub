/*
 * Behavioral coverage for the ACTIVATE ownership release against real
 * PostgreSQL (PGlite, all migrations applied) and real journal writers:
 * executePublicationOperation and recordPublicationAudit produce the
 * ATTEMPTED/SUCCESS PUBLICATION_OPERATION rows under test. Available
 * harness: apps/api/test/support/postgres.ts (development-only PGlite).
 */
import { randomUUID } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  createTestDatabase, seedListing, readDesired, journal,
} from './support/postgres.js'
import { beginAutomaticActivateIntent } from '../src/allegro-publication-intent.js'
import {
  createPublicationLeaseStore, latestPublicationCommand, persistPublicationObservation,
  readPublicationSnapshot,
} from '../src/allegro-publication-store.js'
import { recordPublicationAudit } from './support/publication-audit.ts'

import {
  executePublicationOperation, publicationLeaseName, type PublicationTarget,
} from '../src/allegro-publication-operation.js'
import {
  readStockOwnershipSnapshot, reconcileStockOwnership,
} from '../src/allegro-stock-ownership.js'

const COMMAND = '22222222-2222-4222-8222-222222222222'
const OTHER_COMMAND = '33333333-3333-4333-8333-333333333333'

async function remoteObservation(pg: Awaited<ReturnType<typeof createTestDatabase>>['pg'], listingId: string) {
  const { rows } = await pg.query<{ publication_status: string; stock_available: number | null; last_synced_at: Date }>(
    `select publication_status, stock_available, last_synced_at from listing_remote_states where listing_id = $1`,
    [listingId],
  )
  const row = rows[0]
  return {
    publicationStatus: row.publication_status,
    stockAvailable: row.stock_available,
    lastSyncedAt: new Date(row.last_synced_at),
  }
}

async function insertJournal(pg: Awaited<ReturnType<typeof createTestDatabase>>['pg'], input: {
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

async function publicationPair(pg: Awaited<ReturnType<typeof createTestDatabase>>['pg'], input: {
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

async function beginSeededActivateIntent(pg: Awaited<ReturnType<typeof createTestDatabase>>['pg'], db: PgliteDb, listingId: string) {
  const row = await readDesired(pg, listingId)
  const intentId = await beginAutomaticActivateIntent(db as never, listingId, {
    desiredPublicationStatus: row.desired_publication_status,
    publicationIntentId: row.publication_intent_id,
  })
  assert.ok(intentId, 'seeded AUTOMATIC ACTIVATE intent')
  return intentId
}

async function seedAutoPaused(pg: Awaited<ReturnType<typeof createTestDatabase>>['pg'], db: PgliteDb) {
  const seeded = await seedListing(pg, {
    stockAutoPaused: true, desiredStock: 5, remoteStock: 5,
    desiredPublicationStatus: 'ACTIVE', remotePublicationStatus: 'ACTIVE',
  })
  const intentId = await beginSeededActivateIntent(pg, db, seeded.listingId)
  return { seeded, intentId }
}

const scopeOf = (seeded: Awaited<ReturnType<typeof seedListing>>) => ({
  accountId: seeded.accountId, environment: seeded.environment,
})

type PgliteDb = Awaited<ReturnType<typeof createTestDatabase>>['db']

/** Drive the real publication executor (ATTEMPTED/PENDING/SUCCESS journal) with a stateful fake Allegro. */
async function dispatchActivate(db: PgliteDb, seeded: Awaited<ReturnType<typeof seedListing>>, intentId: string, task: 'PENDING' | 'SUCCESS', attempts: number) {
  const target: PublicationTarget = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }
  const snapshotBefore = await readPublicationSnapshot(db as never, seeded.listingId, seeded.accountId, seeded.environment)
  assert.ok(snapshotBefore)
  let sent = false
  const adapter = {
    leases: createPublicationLeaseStore(db as never),
    readLocal: () => readPublicationSnapshot(db as never, seeded.listingId, seeded.accountId, seeded.environment),
    readRemote: async () => ({ status: sent ? 'ACTIVE' : 'ENDED', observedAt: new Date() }),
    persistObservation: (observation: { status: string; observedAt: Date }) => persistPublicationObservation(db as never, target, observation),
    latestCommand: () => latestPublicationCommand(db as never, target),
    audit: (event: Parameters<typeof recordPublicationAudit>[1]) => recordPublicationAudit(db as never, target, event),
    campaignSafe: async () => true,
    send: async () => { sent = true; return { accepted: true } },
    task: async (): Promise<'PENDING' | 'SUCCESS' | 'FAILED'> => task,
    wait: async () => {},
  }
  return executePublicationOperation(target, adapter as never, {
    action: 'ACTIVATE', intentVersion: snapshotBefore.intentVersion, publicationIntentId: intentId, attempts,
  })
}

async function seedForDispatch(pg: Awaited<ReturnType<typeof createTestDatabase>>['pg'], db: PgliteDb) {
  const seeded = await seedListing(pg, {
    stockAutoPaused: true, desiredStock: 5, remoteStock: 5,
    desiredPublicationStatus: 'ACTIVE', remotePublicationStatus: 'ENDED',
  })
  const intentId = await beginSeededActivateIntent(pg, db, seeded.listingId)
  return { seeded, intentId }
}

let harness: Awaited<ReturnType<typeof createTestDatabase>>
let scoped: { pg: Awaited<ReturnType<typeof createTestDatabase>>['pg']; db: never }

before(async () => {
  harness = await createTestDatabase()
  scoped = { pg: harness.pg, db: harness.db as never }
})

after(async () => {
  await harness.close()
})

describe('ACTIVATE ownership release (PGlite)', () => {

  it('real-journal ACTIVATE evidence releases ownership and audits the pinned evidence', async () => {
    const { seeded, intentId } = await seedAutoPaused(scoped.pg, scoped.db)
    const before = await readDesired(scoped.pg, seeded.listingId)
    const intentAt = new Date(before.publication_intent_at!)
    const pair = await publicationPair(scoped.pg, {
      listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId,
      intentId: intentId,
      attemptedAt: new Date(intentAt.getTime() + 1_000),
      successAt: new Date(intentAt.getTime() + 2_000),
    })
    // A later terminal STOCK_UPDATE must not invalidate current-cycle evidence.
    await insertJournal(scoped.pg, {
      listingId: seeded.listingId, eventType: 'STOCK_OPERATION', source: 'INVENTORY_AUTOMATION',
      action: 'STOCK_UPDATE', status: 'SUCCESS', occurredAt: new Date(intentAt.getTime() + 3_000),
      metadata: { commandId: OTHER_COMMAND, offerId: seeded.offerId, accountId: seeded.accountId },
    })

    const snapshot = await readStockOwnershipSnapshot(scoped.db, seeded.listingId)
    const observation = await remoteObservation(scoped.pg, seeded.listingId)
    const result = await reconcileStockOwnership(scoped.db, snapshot, observation, scopeOf(seeded))

    assert.equal(result.cleared, true, result.reason)
    assert.equal(result.reason, 'CONFIRMED_REACTIVATION_OBSERVED')
    const after = await readDesired(scoped.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, false)
    assert.equal(after.publication_intent_source, 'AUTOMATIC')
    assert.equal(after.publication_intent_id, intentId)
    assert.ok(new Date(after.publication_intent_at!).getTime() > intentAt.getTime(), 'intent_at re-advanced')
    const audits = (await journal(scoped.pg, seeded.listingId)).filter(e => e.event_type === 'OWNERSHIP')
    assert.equal(audits.length, 1)
    assert.equal(audits[0].metadata.evidenceEventId, pair.successId)
    assert.equal(audits[0].metadata.attemptedEventId, pair.attemptedId)
    assert.equal(audits[0].metadata.commandId, COMMAND)
    assert.equal(audits[0].metadata.intentId, intentId)
  })

  it('executor-produced ATTEMPTED+ALLEGRO_TASK_SUCCESS journal releases ownership', async () => {
    const { seeded, intentId } = await seedForDispatch(scoped.pg, scoped.db)
    const outcome = await dispatchActivate(scoped.db, seeded, intentId, 'SUCCESS', 2)
    assert.equal(outcome.outcome, 'FIXED', outcome.reason)

    const snapshot = await readStockOwnershipSnapshot(scoped.db, seeded.listingId)
    const observation = await remoteObservation(scoped.pg, seeded.listingId)
    const result = await reconcileStockOwnership(scoped.db, snapshot, observation, scopeOf(seeded))
    assert.equal(result.cleared, true, result.reason)
    const after = await readDesired(scoped.pg, seeded.listingId)
    assert.equal(after.stock_auto_paused, false)
    assert.equal(after.publication_intent_id, intentId)
  })

  it('executor REMOTE_STATE_ONLY success never releases ownership', async () => {
    const { seeded, intentId } = await seedForDispatch(scoped.pg, scoped.db)
    const outcome = await dispatchActivate(scoped.db, seeded, intentId, 'PENDING', 1)
    assert.equal(outcome.outcome, 'FIXED')
    const events = await journal(scoped.pg, seeded.listingId)
    const success = events.find(e => e.event_type === 'PUBLICATION_OPERATION' && e.new_value === 'SUCCESS')
    assert.equal(success?.metadata.commandEvidence, 'REMOTE_STATE_ONLY')

    const snapshot = await readStockOwnershipSnapshot(scoped.db, seeded.listingId)
    const observation = await remoteObservation(scoped.pg, seeded.listingId)
    const result = await reconcileStockOwnership(scoped.db, snapshot, observation, scopeOf(seeded))
    assert.equal(result.cleared, false)
    assert.equal(result.reason, 'NO_COMPLETED_REACTIVATION_EVIDENCE')
    assert.equal((await readDesired(scoped.pg, seeded.listingId)).stock_auto_paused, true)
  })

  it('ATTEMPTED for a different command does not confirm the SUCCESS command', async () => {
    const { seeded, intentId } = await seedAutoPaused(scoped.pg, scoped.db)
    const intentAt = new Date((await readDesired(scoped.pg, seeded.listingId)).publication_intent_at!)
    await publicationPair(scoped.pg, {
      listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId,
      intentId: intentId, commandId: COMMAND,
      attemptedAt: new Date(intentAt.getTime() + 1_000),
      successAt: new Date(intentAt.getTime() + 2_000),
    })
    // Re-journal: SUCCESS under OTHER_COMMAND without its ATTEMPTED is the latest row.
    await insertJournal(scoped.pg, {
      listingId: seeded.listingId, eventType: 'PUBLICATION_OPERATION',
      source: 'ALLEGRO_PUBLICATION_OPERATION', action: 'ACTIVATE', status: 'SUCCESS',
      occurredAt: new Date(intentAt.getTime() + 3_000),
      metadata: { intentId: intentId, commandId: OTHER_COMMAND, offerId: seeded.offerId, accountId: seeded.accountId, commandEvidence: 'ALLEGRO_TASK_SUCCESS' },
    })
    const snapshot = await readStockOwnershipSnapshot(scoped.db, seeded.listingId)
    const result = await reconcileStockOwnership(scoped.db, snapshot, await remoteObservation(scoped.pg, seeded.listingId), scopeOf(seeded))
    assert.equal(result.cleared, false)
    assert.equal(result.reason, 'NO_COMPLETED_REACTIVATION_EVIDENCE')
  })

  it('evidence attempted before publication_intent_at is a previous lifecycle', async () => {
    const { seeded, intentId } = await seedAutoPaused(scoped.pg, scoped.db)
    const intentAt = new Date((await readDesired(scoped.pg, seeded.listingId)).publication_intent_at!)
    await publicationPair(scoped.pg, {
      listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId,
      intentId: intentId,
      attemptedAt: new Date(intentAt.getTime() - 60_000),
      successAt: new Date(intentAt.getTime() + 60_000),
    })
    const snapshot = await readStockOwnershipSnapshot(scoped.db, seeded.listingId)
    const result = await reconcileStockOwnership(scoped.db, snapshot, await remoteObservation(scoped.pg, seeded.listingId), scopeOf(seeded))
    assert.equal(result.cleared, false)
    assert.equal(result.reason, 'NO_COMPLETED_REACTIVATION_EVIDENCE')
    assert.equal((await readDesired(scoped.pg, seeded.listingId)).stock_auto_paused, true)
  })

  it('a superseding END command after the ACTIVATE evidence blocks release', async () => {
    const { seeded, intentId } = await seedAutoPaused(scoped.pg, scoped.db)
    const intentAt = new Date((await readDesired(scoped.pg, seeded.listingId)).publication_intent_at!)
    await publicationPair(scoped.pg, {
      listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId,
      intentId: intentId,
      attemptedAt: new Date(intentAt.getTime() + 1_000),
      successAt: new Date(intentAt.getTime() + 2_000),
    })
    await publicationPair(scoped.pg, {
      listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId,
      intentId: intentId, action: 'END', commandId: OTHER_COMMAND,
      attemptedAt: new Date(intentAt.getTime() + 3_000),
      successAt: new Date(intentAt.getTime() + 4_000),
    })
    const snapshot = await readStockOwnershipSnapshot(scoped.db, seeded.listingId)
    const result = await reconcileStockOwnership(scoped.db, snapshot, await remoteObservation(scoped.pg, seeded.listingId), scopeOf(seeded))
    assert.equal(result.cleared, false)
    assert.equal(result.reason, 'NO_COMPLETED_REACTIVATION_EVIDENCE')
  })

  it('newer unresolved publication or stock commands pend; terminal stock then releases', async () => {
    const { seeded, intentId } = await seedAutoPaused(scoped.pg, scoped.db)
    const intentAt = new Date((await readDesired(scoped.pg, seeded.listingId)).publication_intent_at!)
    await publicationPair(scoped.pg, {
      listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId,
      intentId: intentId,
      attemptedAt: new Date(intentAt.getTime() + 1_000),
      successAt: new Date(intentAt.getTime() + 2_000),
    })
    await insertJournal(scoped.pg, {
      listingId: seeded.listingId, eventType: 'STOCK_OPERATION', source: 'INVENTORY_AUTOMATION',
      action: 'STOCK_UPDATE', status: 'PENDING', occurredAt: new Date(intentAt.getTime() + 3_000),
      metadata: { commandId: OTHER_COMMAND, offerId: seeded.offerId, accountId: seeded.accountId },
    })
    let snapshot = await readStockOwnershipSnapshot(scoped.db, seeded.listingId)
    let result = await reconcileStockOwnership(scoped.db, snapshot, await remoteObservation(scoped.pg, seeded.listingId), scopeOf(seeded))
    assert.equal(result.reason, 'TRANSITION_PENDING')

    await insertJournal(scoped.pg, {
      listingId: seeded.listingId, eventType: 'STOCK_OPERATION', source: 'INVENTORY_AUTOMATION',
      action: 'STOCK_UPDATE', status: 'SUCCESS', occurredAt: new Date(intentAt.getTime() + 4_000),
      metadata: { commandId: OTHER_COMMAND, offerId: seeded.offerId, accountId: seeded.accountId },
    })
    snapshot = await readStockOwnershipSnapshot(scoped.db, seeded.listingId)
    result = await reconcileStockOwnership(scoped.db, snapshot, await remoteObservation(scoped.pg, seeded.listingId), scopeOf(seeded))
    assert.equal(result.cleared, true, result.reason)

    const { seeded: freshSeeded, intentId: freshIntentId } = await seedAutoPaused(scoped.pg, scoped.db)
    const freshAt = new Date((await readDesired(scoped.pg, freshSeeded.listingId)).publication_intent_at!)
    await publicationPair(scoped.pg, {
      listingId: freshSeeded.listingId, offerId: freshSeeded.offerId, accountId: freshSeeded.accountId,
      intentId: freshIntentId,
      attemptedAt: new Date(freshAt.getTime() + 1_000),
      successAt: new Date(freshAt.getTime() + 2_000),
    })
    await insertJournal(scoped.pg, {
      listingId: freshSeeded.listingId, eventType: 'PUBLICATION_OPERATION',
      source: 'ALLEGRO_PUBLICATION_OPERATION', action: 'ACTIVATE', status: 'PENDING',
      occurredAt: new Date(freshAt.getTime() + 3_000),
      metadata: { intentId: freshIntentId, commandId: OTHER_COMMAND, offerId: freshSeeded.offerId, accountId: freshSeeded.accountId, taskState: 'TASK_NOT_FOUND' },
    })
    const freshSnapshot = await readStockOwnershipSnapshot(scoped.db, freshSeeded.listingId)
    const freshResult = await reconcileStockOwnership(scoped.db, freshSnapshot, await remoteObservation(scoped.pg, freshSeeded.listingId), scopeOf(freshSeeded))
    assert.equal(freshResult.cleared, false)
    assert.equal(freshResult.reason, 'TRANSITION_PENDING', 'TASK_NOT_FOUND diagnostic is unresolved, not terminal failure')
  })

  it('legacy NULL intent never auto-clears even with fabricated perfect evidence', async () => {
    const seeded = await seedListing(scoped.pg, {
      stockAutoPaused: true, desiredStock: 5, remoteStock: 5,
      desiredPublicationStatus: 'ACTIVE', remotePublicationStatus: 'ACTIVE',
    })
    const fabricatedIntent = randomUUID()
    const now = new Date()
    await publicationPair(scoped.pg, {
      listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId,
      intentId: fabricatedIntent,
      attemptedAt: new Date(now.getTime() - 2_000),
      successAt: new Date(now.getTime() - 1_000),
    })
    const snapshot = await readStockOwnershipSnapshot(scoped.db, seeded.listingId)
    const result = await reconcileStockOwnership(scoped.db, snapshot, await remoteObservation(scoped.pg, seeded.listingId), scopeOf(seeded))
    assert.equal(result.cleared, false)
    assert.equal(result.reason, 'LEGACY_INTENT_AMBIGUOUS')
    assert.equal((await readDesired(scoped.pg, seeded.listingId)).stock_auto_paused, true)
  })

  it('manual current intent and foreign scope never clear', async () => {
    const { seeded, intentId } = await seedAutoPaused(scoped.pg, scoped.db)
    const manualIntent = randomUUID()
    await scoped.pg.query(
      `update listing_desired_states set publication_intent_source = 'MANUAL',
         publication_intent_id = $2, publication_intent_at = now() where listing_id = $1`,
      [seeded.listingId, manualIntent],
    )
    const intentAt = new Date((await readDesired(scoped.pg, seeded.listingId)).publication_intent_at!)
    await publicationPair(scoped.pg, {
      listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId,
      intentId: manualIntent,
      attemptedAt: new Date(intentAt.getTime() + 1_000),
      successAt: new Date(intentAt.getTime() + 2_000),
    })
    let snapshot = await readStockOwnershipSnapshot(scoped.db, seeded.listingId)
    let result = await reconcileStockOwnership(scoped.db, snapshot, await remoteObservation(scoped.pg, seeded.listingId), scopeOf(seeded))
    assert.equal(result.cleared, false)
    assert.equal(result.reason, 'SUPERSEDED_BY_MANUAL_INTENT')
    assert.equal(intentId !== manualIntent, true)

    const { seeded: foreignSeeded, intentId: foreignIntentId } = await seedAutoPaused(scoped.pg, scoped.db)
    const foreignAt = new Date((await readDesired(scoped.pg, foreignSeeded.listingId)).publication_intent_at!)
    await publicationPair(scoped.pg, {
      listingId: foreignSeeded.listingId, offerId: foreignSeeded.offerId, accountId: foreignSeeded.accountId,
      intentId: foreignIntentId,
      attemptedAt: new Date(foreignAt.getTime() + 1_000),
      successAt: new Date(foreignAt.getTime() + 2_000),
    })
    snapshot = await readStockOwnershipSnapshot(scoped.db, foreignSeeded.listingId)
    result = await reconcileStockOwnership(scoped.db, snapshot, await remoteObservation(scoped.pg, foreignSeeded.listingId), {
      accountId: randomUUID(), environment: 'PRODUCTION',
    })
    assert.equal(result.cleared, false)
    assert.equal(result.reason, 'OWNERSHIP_SCOPE_MISMATCH')
  })

  it('journal offer mismatch and full-row CAS drift block in evaluator and atomic SQL', async () => {
    const { seeded, intentId } = await seedAutoPaused(scoped.pg, scoped.db)
    const intentAt = new Date((await readDesired(scoped.pg, seeded.listingId)).publication_intent_at!)
    await publicationPair(scoped.pg, {
      listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId,
      intentId: intentId, offerOverride: '99999999999',
      attemptedAt: new Date(intentAt.getTime() + 1_000),
      successAt: new Date(intentAt.getTime() + 2_000),
    })
    let snapshot = await readStockOwnershipSnapshot(scoped.db, seeded.listingId)
    let result = await reconcileStockOwnership(scoped.db, snapshot, await remoteObservation(scoped.pg, seeded.listingId), scopeOf(seeded))
    assert.equal(result.cleared, false)
    assert.equal(result.reason, 'NO_COMPLETED_REACTIVATION_EVIDENCE')

    const { seeded: casSeeded, intentId: casIntentId } = await seedAutoPaused(scoped.pg, scoped.db)
    const casAt = new Date((await readDesired(scoped.pg, casSeeded.listingId)).publication_intent_at!)
    await publicationPair(scoped.pg, {
      listingId: casSeeded.listingId, offerId: casSeeded.offerId, accountId: casSeeded.accountId,
      intentId: casIntentId,
      attemptedAt: new Date(casAt.getTime() + 1_000),
      successAt: new Date(casAt.getTime() + 2_000),
    })
    snapshot = await readStockOwnershipSnapshot(scoped.db, casSeeded.listingId)
    const observation = await remoteObservation(scoped.pg, casSeeded.listingId)
    await scoped.pg.query(`update listing_desired_states set desired_stock = 6 where listing_id = $1`, [casSeeded.listingId])
    result = await reconcileStockOwnership(scoped.db, snapshot, observation, scopeOf(casSeeded))
    assert.equal(result.cleared, false)
    assert.equal(result.reason, 'CONCURRENT_OR_RUNNING_TRANSITION')
    assert.equal((await readDesired(scoped.pg, casSeeded.listingId)).stock_auto_paused, true)

    const { seeded: staleSeeded, intentId: staleIntentId } = await seedAutoPaused(scoped.pg, scoped.db)
    const staleAt = new Date((await readDesired(scoped.pg, staleSeeded.listingId)).publication_intent_at!)
    await publicationPair(scoped.pg, {
      listingId: staleSeeded.listingId, offerId: staleSeeded.offerId, accountId: staleSeeded.accountId,
      intentId: staleIntentId,
      attemptedAt: new Date(staleAt.getTime() + 1_000),
      successAt: new Date(staleAt.getTime() + 2_000),
    })
    snapshot = await readStockOwnershipSnapshot(scoped.db, staleSeeded.listingId)
    const staleObservation = await remoteObservation(scoped.pg, staleSeeded.listingId)
    await scoped.pg.query(`update listing_remote_states set stock_available = 99 where listing_id = $1`, [staleSeeded.listingId])
    result = await reconcileStockOwnership(scoped.db, snapshot, staleObservation, scopeOf(staleSeeded))
    assert.equal(result.cleared, false)
    assert.equal(result.reason, 'CONCURRENT_OR_RUNNING_TRANSITION')
  })

  it('held publication lease blocks release until the dispatch finishes', async () => {
    const { seeded, intentId } = await seedAutoPaused(scoped.pg, scoped.db)
    const intentAt = new Date((await readDesired(scoped.pg, seeded.listingId)).publication_intent_at!)
    await publicationPair(scoped.pg, {
      listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId,
      intentId: intentId,
      attemptedAt: new Date(intentAt.getTime() + 1_000),
      successAt: new Date(intentAt.getTime() + 2_000),
    })
    const leases = createPublicationLeaseStore(scoped.db)
    const target = { listingId: seeded.listingId, offerId: seeded.offerId, accountId: seeded.accountId }
    const owner = randomUUID()
    assert.equal(await leases.acquire(publicationLeaseName(target), owner), true)
    try {
      const snapshot = await readStockOwnershipSnapshot(scoped.db, seeded.listingId)
      const result = await reconcileStockOwnership(scoped.db, snapshot, await remoteObservation(scoped.pg, seeded.listingId), scopeOf(seeded))
      assert.equal(result.cleared, false)
      assert.equal(result.reason, 'PUBLICATION_BUSY')
    } finally {
      await leases.release(publicationLeaseName(target), owner)
    }
    const snapshot = await readStockOwnershipSnapshot(scoped.db, seeded.listingId)
    const result = await reconcileStockOwnership(scoped.db, snapshot, await remoteObservation(scoped.pg, seeded.listingId), scopeOf(seeded))
    assert.equal(result.cleared, true, result.reason)
  })
})
