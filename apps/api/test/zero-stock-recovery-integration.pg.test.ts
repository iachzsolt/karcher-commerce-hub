/*
 * Inventory integration of the stale zero-stock auto-pause recovery (R3).
 *
 * Real code: syncAllegroInventoryRows, runStaleZeroStockRecovery, the atomic
 * recovery statement (with the inventory-source binding), the publication
 * lease store, the journal writers and the real executePublicationOperation
 * (given the caller-held lease), all on PGlite with every migration applied.
 * Only Allegro is faked (strict per-command-id task reports).
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, describe, it } from 'node:test'
import {
  createTestDatabase,
  journal,
  readDesired,
  seedListing,
  setRemotePublication,
  type SeededListing,
  type TestDatabase,
} from './support/postgres.ts'
import { beginAutomaticActivateIntent, classifyPublicationOwnership } from '../src/allegro-publication-intent.ts'
import {
  createPublicationLeaseStore,
  latestPublicationCommand,
  persistPublicationObservation,
  publicationCommandAttemptedAt,
  readPublicationSnapshot,
} from '../src/allegro-publication-store.ts'
import { recordPublicationAudit } from './support/publication-audit.ts'

import {
  executePublicationOperation,
  mapPublicationResultToPushStatus,
  publicationLeaseName,
  withPublicationLease,
  type PublicationAdapter,
  type PublicationAudit,
  type PublicationLease,
  type PublicationResult,
  type PublicationTarget,
} from '../src/allegro-publication-operation.ts'
import { lookupPublicationTask, publicationCommandDiagnostic, type PublicationTaskLookup } from '../src/allegro-publication-task.ts'
import {
  findInventoryImportRunIdForRun,
  runStaleZeroStockRecovery,
  syncAllegroInventoryRows,
  type AllegroInventoryAdapter,
  type AllegroInventoryActionResult,
  type AllegroInventorySyncRow,
} from '../src/allegro-inventory-sync.ts'
import { createSliceBudget, INVENTORY_REFRESH_SLICE_DEFAULTS, type InventorySliceBudget } from '../src/inventory-refresh-slice.ts'

let t: TestDatabase

before(async () => {
  t = await createTestDatabase()
})

after(async () => {
  await t.close()
})

/* ------------------------------------------------------------------ *
 * Fake Allegro
 * ------------------------------------------------------------------ */

type SendBehavior = 'APPLY' | 'ACCEPT_WITHOUT_EFFECT' | 'LOSE_RESPONSE_PENDING' | 'RATE_LIMITED' | 'REFUSED_422'

class FakeAllegro {
  remote = new Map<string, string>()
  puts: Array<{ commandId: string; action: string; applied: boolean }> = []
  sendBehavior: SendBehavior = 'APPLY'

  taskResponse(commandId: string, offerId: string): Response {
    const put = this.puts.find(entry => entry.commandId === commandId)
    if (!put) return new Response(JSON.stringify({ errors: [{ code: 'NOT_FOUND', message: 'Command not found' }] }), { status: 404 })
    return new Response(JSON.stringify({ tasks: [{ offer: { id: offerId }, status: put.applied ? 'SUCCESS' : 'NEW' }] }), { status: 200 })
  }

  complete(offerId: string) {
    const put = this.puts.at(-1)!
    put.applied = true
    this.remote.set(offerId, put.action === 'END' ? 'ENDED' : 'ACTIVE')
  }
}

const targetOf = (s: SeededListing): PublicationTarget => ({ listingId: s.listingId, offerId: s.offerId, accountId: s.accountId })
const scopeOf = (s: SeededListing) => ({ accountId: s.accountId, environment: s.environment })

/** The production publication executor on PGlite, optionally under a caller-held lease. */
async function runPublication(s: SeededListing, allegro: FakeAllegro, options: { lease?: PublicationLease; attempts?: number } = {}): Promise<PublicationResult> {
  const snapshot = await readPublicationSnapshot(t.db, s.listingId, s.accountId, s.environment)
  assert.ok(snapshot, 'listing snapshot')
  const lookups = new Map<string, PublicationTaskLookup>()
  const adapter: PublicationAdapter = {
    leases: createPublicationLeaseStore(t.db),
    readLocal: () => readPublicationSnapshot(t.db, s.listingId, s.accountId, s.environment),
    readRemote: async () => {
      const status = allegro.remote.get(s.offerId)
      if (!status) throw new Error('Allegro publication GET: HTTP 404')
      return { status, observedAt: new Date() }
    },
    persistObservation: observation => persistPublicationObservation(t.db, targetOf(s), observation),
    latestCommand: () => latestPublicationCommand(t.db, targetOf(s)),
    audit: (event: PublicationAudit) => recordPublicationAudit(t.db, targetOf(s), event),
    campaignSafe: async () => true,
    send: async (action, commandId) => {
      if (allegro.sendBehavior === 'RATE_LIMITED') return { accepted: false, reason: 'RATE_LIMITED' }
      if (allegro.sendBehavior === 'REFUSED_422') return { accepted: false, reason: 'Allegro publication command: HTTP 422' }
      const applied = allegro.sendBehavior === 'APPLY'
      allegro.puts.push({ commandId, action, applied })
      if (applied) allegro.remote.set(s.offerId, action === 'END' ? 'ENDED' : 'ACTIVE')
      if (allegro.sendBehavior === 'LOSE_RESPONSE_PENDING') throw new Error('socket hang up')
      return { accepted: true }
    },
    task: async commandId => {
      const lookup = await lookupPublicationTask(async () => allegro.taskResponse(commandId, s.offerId), s.offerId)
      lookups.set(commandId, lookup)
      return lookup.state
    },
    describeCommand: async (command, ambiguous) => publicationCommandDiagnostic({
      command,
      lastLookup: lookups.get(command.commandId) ?? null,
      ambiguousDispatch: ambiguous,
      attemptedAt: await publicationCommandAttemptedAt(t.db, targetOf(s), command.commandId),
    }),
    wait: async () => {},
  }
  return executePublicationOperation(targetOf(s), adapter, {
    action: snapshot.desiredPublication === 'INACTIVE' ? 'END' : 'ACTIVATE',
    intentVersion: snapshot.intentVersion,
    publicationIntentId: snapshot.publicationIntentId ?? null,
    attempts: options.attempts ?? 2,
    ...(options.lease ? { lease: options.lease } : {}),
  })
}

/* ------------------------------------------------------------------ *
 * Seeding
 * ------------------------------------------------------------------ */

const OTHER_COMMAND = '33333333-3333-4333-8333-333333333333'
const ACTIVATE_COMMAND = '22222222-2222-4222-8222-222222222222'

async function insertJournal(listingId: string, eventType: string, source: string, action: string, status: string, occurredAt: Date, metadata: Record<string, unknown>) {
  await t.pg.query(
    `insert into allegro_change_events (listing_id, event_type, source, old_value, new_value, metadata_json, occurred_at)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [listingId, eventType, source, action, status, JSON.stringify(metadata), occurredAt.toISOString()],
  )
}

type ImportRunSpec = { status: string; startedAgoMin: number; finishedAgoMin: number | null; rowsImported: number }

async function addImportRun(connectionId: string, spec: ImportRunSpec) {
  const id = randomUUID()
  await t.pg.query(
    `insert into inventory_import_runs (id, connection_id, status, rows_read, rows_imported, started_at, finished_at)
     values ($1, $2, $3, $4, $4, now() - ($5 || ' minutes')::interval, ${spec.finishedAgoMin === null ? 'null' : `now() - ($6 || ' minutes')::interval`})`,
    spec.finishedAgoMin === null
      ? [id, connectionId, spec.status, spec.rowsImported, String(spec.startedAgoMin)]
      : [id, connectionId, spec.status, spec.rowsImported, String(spec.startedAgoMin), String(spec.finishedAgoMin)],
  )
  return id
}

async function addConnection(options: { purpose?: string; active?: boolean } = {}) {
  const id = randomUUID()
  await t.pg.query(
    `insert into data_connections (id, name, source_type, purpose, is_active) values ($1, 'Test source', 'GOOGLE_SHEETS', $2, $3)`,
    [id, options.purpose ?? 'INVENTORY', options.active ?? true],
  )
  return id
}

async function addSourceItem(connectionId: string, sku: string, stock: number) {
  await t.pg.query(`insert into inventory_source_items (connection_id, sku, stock) values ($1, $2, $3)`, [connectionId, sku, stock])
}

const GOOD_IMPORT: ImportRunSpec = { status: 'SUCCESS', startedAgoMin: 3, finishedAgoMin: 2, rowsImported: 2 }

/**
 * A stale zero-stock auto-pause exactly as production leaves it: ACTIVE offer,
 * stock_auto_paused, AUTOMATIC intent from an ACTIVATE with task-confirmed
 * evidence, a terminal stock operation, and a fresh remote observation; plus
 * a complete inventory import on the run's connection.
 */
async function seedStale(options: { source?: 'MISSING' | number; imports?: ImportRunSpec[] | 'NONE' } = {}) {
  const sku = `SKU-${randomUUID().slice(0, 8)}`
  const seeded = await seedListing(t.pg, {
    sku, desiredStock: 0, desiredPublicationStatus: 'ACTIVE', stockAutoPaused: true,
    remotePublicationStatus: 'ACTIVE', remoteStock: 10, autoStockSync: true,
  })
  const before = await readDesired(t.pg, seeded.listingId)
  const intentId = await beginAutomaticActivateIntent(t.db, seeded.listingId, {
    desiredPublicationStatus: before.desired_publication_status,
    publicationIntentId: before.publication_intent_id,
  })
  assert.ok(intentId, 'seeded ACTIVATE intent')
  const intentAt = new Date((await readDesired(t.pg, seeded.listingId)).publication_intent_at!)
  const metadata = { intentId, commandId: ACTIVATE_COMMAND, offerId: seeded.offerId, accountId: seeded.accountId }
  await insertJournal(seeded.listingId, 'PUBLICATION_OPERATION', 'ALLEGRO_PUBLICATION_OPERATION', 'ACTIVATE', 'ATTEMPTED',
    new Date(intentAt.getTime() + 1), { ...metadata, attempt: 1 })
  await insertJournal(seeded.listingId, 'PUBLICATION_OPERATION', 'ALLEGRO_PUBLICATION_OPERATION', 'ACTIVATE', 'SUCCESS',
    new Date(intentAt.getTime() + 2), { ...metadata, commandEvidence: 'ALLEGRO_TASK_SUCCESS' })
  await insertJournal(seeded.listingId, 'STOCK_OPERATION', 'INVENTORY_AUTOMATION', 'STOCK_UPDATE', 'SUCCESS',
    new Date(intentAt.getTime() + 3), { commandId: OTHER_COMMAND, offerId: seeded.offerId, accountId: seeded.accountId })

  const connectionId = await addConnection()
  await addSourceItem(connectionId, `OTHER-${randomUUID().slice(0, 8)}`, 7)
  const source = options.source ?? 0
  if (source !== 'MISSING') await addSourceItem(connectionId, sku, source)
  let importRunId: string | null = null
  if (options.imports !== 'NONE') {
    for (const spec of options.imports ?? [GOOD_IMPORT]) importRunId = await addImportRun(connectionId, spec)
  }
  return { s: seeded, sku, connectionId, importRunId, intentId, sourceMissing: source === 'MISSING' }
}

type Stale = Awaited<ReturnType<typeof seedStale>>

/** A plain zero-stock ACTIVE listing: not paused, no intent (the normal END path). */
async function seedNormal(accountId?: string): Promise<Stale> {
  const sku = `SKU-${randomUUID().slice(0, 8)}`
  const seeded = await seedListing(t.pg, { sku, accountId, desiredStock: 0, desiredPublicationStatus: 'ACTIVE', stockAutoPaused: false, remotePublicationStatus: 'ACTIVE', remoteStock: 10 })
  return { s: seeded, sku, connectionId: await addConnection(), importRunId: null, intentId: '', sourceMissing: false }
}

async function inventoryRow(s: SeededListing, sku: string, targetStock: number, sourceMissing = false): Promise<AllegroInventorySyncRow> {
  const desired = await readDesired(t.pg, s.listingId)
  const { rows } = await t.pg.query<{ publication_status: string; stock_available: number }>(
    'select publication_status, stock_available from listing_remote_states where listing_id = $1', [s.listingId])
  return {
    sku, listingId: s.listingId, offerId: s.offerId, targetStock,
    remoteStock: rows[0].stock_available, desiredStock: targetStock,
    stockLocked: desired.stock_locked, stockAutoPaused: desired.stock_auto_paused, autoStockSync: true,
    publicationStatus: rows[0].publication_status, desiredPublicationStatus: desired.desired_publication_status,
    publicationIntentSource: desired.publication_intent_source, publicationIntentId: desired.publication_intent_id,
    duplicateOfferCount: 1, sourceMissing,
    archivedAt: null, verifiedMissingAt: null, verifiedMissingReason: null,
  }
}

/* ------------------------------------------------------------------ *
 * Adapter / run harness
 * ------------------------------------------------------------------ */

type Ctx = {
  allegro: FakeAllegro
  /** Everything the adapter was asked to do, in order. */
  calls: string[]
  executionChecks: number
  /** 1-based assertExecutionOwned call that fails (EXECUTION_LEASE_LOST). */
  failExecutionCheckAt?: number
  connectionId?: string
  importRunId?: string | null
  runId?: string | null
  findImportRunId?: typeof findInventoryImportRunIdForRun
  resolveValidatedImport?: () => Promise<string>
  assertSourceSafe?: (listingId: string) => Promise<void>
  omitRecover?: boolean
  recoverThrows?: (listingId: string) => Error | null
  executeOverride?: (target: PublicationTarget, lease: PublicationLease, run: () => Promise<PublicationResult>, s: SeededListing) => Promise<PublicationResult>
  attempts?: number
}

function newCtx(extra: Partial<Ctx> = {}): Ctx {
  return { allegro: new FakeAllegro(), calls: [], executionChecks: 0, ...extra }
}

function stub(ctx: Ctx, stale: Stale): AllegroInventoryAdapter {
  const { s } = stale
  const pushStatus = async (listingId: string): Promise<AllegroInventoryActionResult> => {
    ctx.calls.push(`pushStatus:${listingId}`)
    const result = await runPublication(s, ctx.allegro, { attempts: ctx.attempts })
    const mapped = mapPublicationResultToPushStatus(result, { listingId, offerId: s.offerId, desiredPublication: 'INACTIVE' })
    return { ok: mapped.httpStatus >= 200 && mapped.httpStatus < 300, status: mapped.httpStatus, details: mapped.body }
  }
  const adapter: AllegroInventoryAdapter = {
    ...(ctx.assertSourceSafe ? { assertSourceSafe: ctx.assertSourceSafe } : {}),
    pushStock: async listingId => { ctx.calls.push(`pushStock:${listingId}`); return { ok: true, status: 200, details: { status: 'ok' } } },
    pushStatus,
    reconcileOwnership: async () => ({ cleared: false }),
    refresh: async () => ({ ok: true, details: null }),
  }
  if (!ctx.omitRecover) {
    adapter.recoverStaleZeroStock = async input => {
      ctx.calls.push(`recover:${input.listingId}`)
      const thrown = ctx.recoverThrows?.(input.listingId)
      if (thrown) throw thrown
      return runStaleZeroStockRecovery({
        database: t.db,
        leases: createPublicationLeaseStore(t.db),
        scope: input.scope,
        connectionId: ctx.connectionId ?? stale.connectionId,
        importRunId: ctx.importRunId === undefined ? stale.importRunId : ctx.importRunId,
        runId: ctx.runId,
        findImportRunId: ctx.findImportRunId,
        resolveValidatedImport: ctx.resolveValidatedImport,
        assertExecutionOwned: async () => {
          ctx.executionChecks += 1
          if (ctx.failExecutionCheckAt === ctx.executionChecks) throw new Error('EXECUTION_LEASE_LOST')
        },
        execute: (target, lease) => {
          const run = () => runPublication(s, ctx.allegro, { lease, attempts: ctx.attempts })
          return ctx.executeOverride ? ctx.executeOverride(target, lease, run, s) : run()
        },
      }, input)
    }
  }
  return adapter
}

async function runSync(rows: AllegroInventorySyncRow[], adapter: AllegroInventoryAdapter, options: { scope?: { accountId: string; environment: string } | null; slice?: InventorySliceBudget; database?: typeof t.db } = {}) {
  const slice = options.slice ?? createSliceBudget(INVENTORY_REFRESH_SLICE_DEFAULTS, 0)
  const result = await syncAllegroInventoryRows(options.database ?? t.db, rows, adapter, {
    slice, sliceWait: async () => {}, now: () => 0, remoteUnverified: new Map(),
    ...(options.scope === null ? {} : { publicationOwnership: options.scope }),
  })
  return { result, slice, outcome: result.results[0] as Record<string, unknown> & { status: string; action: string; details?: Record<string, unknown> } }
}

async function runStale(stale: Stale, ctx: Ctx, options: { targetStock?: number } = {}) {
  const row = await inventoryRow(stale.s, stale.sku, options.targetStock ?? 0, stale.sourceMissing)
  return { ...(await runSync([row], stub(ctx, stale), { scope: scopeOf(stale.s) })), calls: ctx.calls }
}

const attemptedEvents = async (s: SeededListing) =>
  (await journal(t.pg, s.listingId)).filter(e => e.event_type === 'PUBLICATION_OPERATION' && e.new_value === 'ATTEMPTED')

async function assertStaleUntouched(stale: Stale, ctx: Ctx) {
  const row = await readDesired(t.pg, stale.s.listingId)
  assert.equal(row.stock_auto_paused, true, 'flag untouched')
  assert.equal(row.desired_publication_status, 'ACTIVE')
  assert.equal(row.publication_intent_id, stale.intentId, 'intent untouched')
  assert.equal(ctx.allegro.puts.length, 0, 'no PUT')
  assert.equal((await attemptedEvents(stale.s)).filter(e => e.old_value === 'END').length, 0, 'no END ATTEMPTED')
}

async function assertPendingAutomatic(stale: Stale) {
  const row = await readDesired(t.pg, stale.s.listingId)
  assert.equal(classifyPublicationOwnership({
    stockAutoPaused: row.stock_auto_paused, desiredPublicationStatus: row.desired_publication_status,
    publicationIntentSource: row.publication_intent_source, publicationIntentId: row.publication_intent_id,
  }), 'PENDING_AUTOMATIC')
  assert.notEqual(row.publication_intent_id, stale.intentId, 'a new END intent')
  return row
}

const publicationLeaseRows = async (s: SeededListing) =>
  (await t.pg.query(`select 1 from scheduler_leases where name = $1`, [publicationLeaseName(targetOf(s))])).rows.length

/* ------------------------------------------------------------------ *
 * Success path
 * ------------------------------------------------------------------ */

describe('stale zero-stock recovery through syncAllegroInventoryRows', () => {
  it('success: recovery + exactly one END PUT + confirmed automatic ownership, one budget slot, lease released', async () => {
    const stale = await seedStale()
    const ctx = newCtx()
    ctx.allegro.remote.set(stale.s.offerId, 'ACTIVE')
    const { result, slice, outcome, calls } = await runStale(stale, ctx)

    assert.equal(outcome.action, 'END')
    assert.equal(outcome.status, 'SUCCESS')
    assert.equal(ctx.allegro.puts.length, 1)
    assert.equal(ctx.allegro.puts[0].action, 'END')
    assert.deepEqual(calls, [`recover:${stale.s.listingId}`], 'the existing pushStatus path is not used')
    assert.equal(slice.mutationAttempts, 1, 'one reservation, attempted => no refund')
    assert.equal(result.summary.autoPaused, 1)
    assert.equal(result.summary.attempted, 1)
    assert.equal(result.summary.failed, 0)

    const row = await readDesired(t.pg, stale.s.listingId)
    assert.equal(row.desired_publication_status, 'INACTIVE')
    assert.equal(row.stock_auto_paused, true, 'ownership confirmed from END evidence')
    assert.equal(classifyPublicationOwnership({
      stockAutoPaused: row.stock_auto_paused, desiredPublicationStatus: row.desired_publication_status,
      publicationIntentSource: row.publication_intent_source, publicationIntentId: row.publication_intent_id,
    }), 'CONFIRMED_AUTOMATIC')

    const events = await journal(t.pg, stale.s.listingId)
    const attempted = events.filter(e => e.event_type === 'PUBLICATION_OPERATION' && e.old_value === 'END' && e.new_value === 'ATTEMPTED')
    assert.equal(attempted.length, 1)
    assert.equal(attempted[0].metadata.intentId, row.publication_intent_id, 'END bound to the recovery intent')
    const audit = events.find(e => e.event_type === 'OWNERSHIP' && e.metadata.reason === 'STALE_AUTO_PAUSE_RECOVERED_FOR_ZERO_STOCK')
    assert.ok(audit, 'recovery audited')
    assert.equal(audit.metadata.inventoryConnectionId, stale.connectionId)
    assert.equal(audit.metadata.inventoryImportRunId, stale.importRunId)
    assert.equal(await publicationLeaseRows(stale.s), 0, 'publication lease released')
  })

  it('success for a SKU missing from a complete source (missing SKU = 0 contract)', async () => {
    const stale = await seedStale({ source: 'MISSING' })
    const ctx = newCtx()
    ctx.allegro.remote.set(stale.s.offerId, 'ACTIVE')
    const { outcome } = await runStale(stale, ctx)
    assert.equal(outcome.status, 'SUCCESS')
    assert.equal(ctx.allegro.puts.length, 1)
  })

  it('success without a known import run id binds to the connection\'s latest complete import', async () => {
    const stale = await seedStale()
    const ctx = newCtx({ importRunId: null })
    ctx.allegro.remote.set(stale.s.offerId, 'ACTIVE')
    const { outcome } = await runStale(stale, ctx)
    assert.equal(outcome.status, 'SUCCESS')
  })

  it('NO_CHANGE is a complete import', async () => {
    const stale = await seedStale({ imports: [{ status: 'NO_CHANGE', startedAgoMin: 3, finishedAgoMin: 2, rowsImported: 2 }] })
    const ctx = newCtx()
    ctx.allegro.remote.set(stale.s.offerId, 'ACTIVE')
    assert.equal((await runStale(stale, ctx)).outcome.status, 'SUCCESS')
  })

  it('findInventoryImportRunIdForRun resolves the import of a run and rejects non-uuid run ids', async () => {
    const stale = await seedStale()
    const parent = randomUUID()
    await t.pg.query(`insert into data_connection_runs (id, connection_id) values ($1, $2)`, [parent, stale.connectionId])
    const runId = await addImportRun(stale.connectionId, { ...GOOD_IMPORT, startedAgoMin: 1, finishedAgoMin: 0 })
    await t.pg.query(`update inventory_import_runs set parent_run_id = $1 where id = $2`, [parent, runId])
    assert.equal(await findInventoryImportRunIdForRun(t.db, stale.connectionId, parent), runId)
    assert.equal(await findInventoryImportRunIdForRun(t.db, stale.connectionId, 'not-a-uuid'), null)
    assert.equal(await findInventoryImportRunIdForRun(t.db, stale.connectionId, undefined), null)
    assert.equal(await findInventoryImportRunIdForRun(t.db, randomUUID(), parent), null)
  })
})

/* ------------------------------------------------------------------ *
 * Not recovered / binding
 * ------------------------------------------------------------------ */

describe('recovery refused (NOT_RECOVERED): skip, refund, nothing written', () => {
  async function expectNotRecovered(stale: Stale, ctx: Ctx) {
    const { outcome, slice, result } = await runStale(stale, ctx)
    assert.equal(outcome.action, 'SKIP')
    assert.equal(outcome.status, 'STALE_AUTO_PAUSE_NOT_RECOVERABLE')
    assert.equal(slice.mutationAttempts, 0, 'slot refunded')
    assert.equal(result.summary.failed, 0, 'not a FAILED row')
    assert.equal(result.summary.skipped, 1)
    await assertStaleUntouched(stale, ctx)
  }

  it('stale remote observation', async () => {
    const stale = await seedStale()
    await t.pg.query(`update listing_remote_states set last_synced_at = now() - interval '1 hour' where listing_id = $1`, [stale.s.listingId])
    await expectNotRecovered(stale, newCtx())
  })

  it('positive source stock', async () => {
    const stale = await seedStale({ source: 3 })
    await expectNotRecovered(stale, newCtx())
  })

  const wrongImports: Array<[string, ImportRunSpec[] | 'NONE']> = [
    ['no import run at all', 'NONE'],
    ['latest import RUNNING', [GOOD_IMPORT, { status: 'RUNNING', startedAgoMin: 1, finishedAgoMin: null, rowsImported: 0 }]],
    ['latest import FAILED', [GOOD_IMPORT, { status: 'FAILED', startedAgoMin: 1, finishedAgoMin: 0, rowsImported: 0 }]],
    ['latest import FAILED although it recorded rows', [GOOD_IMPORT, { status: 'FAILED', startedAgoMin: 1, finishedAgoMin: 0, rowsImported: 2 }]],
    ['latest import RUNNING although rows and a finish time are recorded', [GOOD_IMPORT, { status: 'RUNNING', startedAgoMin: 1, finishedAgoMin: 0, rowsImported: 2 }]],
    ['import only RUNNING', [{ status: 'RUNNING', startedAgoMin: 1, finishedAgoMin: null, rowsImported: 0 }]],
    ['import older than the freshness bound', [{ status: 'SUCCESS', startedAgoMin: 190, finishedAgoMin: 180, rowsImported: 2 }]],
    ['import without rows', [{ status: 'SUCCESS', startedAgoMin: 3, finishedAgoMin: 2, rowsImported: 0 }]],
    ['import that never finished', [{ status: 'SUCCESS', startedAgoMin: 3, finishedAgoMin: null, rowsImported: 2 }]],
  ]
  for (const [name, imports] of wrongImports) {
    it(`incomplete/failed/stale import (${name}) with a missing SKU does not count as zero`, async () => {
      const stale = await seedStale({ source: 'MISSING', imports })
      await expectNotRecovered(stale, newCtx())
    })
    it(`incomplete/failed/stale import (${name}) with a zero item`, async () => {
      const stale = await seedStale({ source: 0, imports })
      await expectNotRecovered(stale, newCtx())
    })
  }

  it('bound import run is not the latest import', async () => {
    const stale = await seedStale()
    await addImportRun(stale.connectionId, { status: 'SUCCESS', startedAgoMin: 1, finishedAgoMin: 0, rowsImported: 2 })
    await expectNotRecovered(stale, newCtx())
  })

  it('bound import run id that belongs to nothing', async () => {
    const stale = await seedStale()
    await expectNotRecovered(stale, newCtx({ importRunId: randomUUID() }))
  })

  it('wrong inventory connection: unknown, inactive, non-inventory, or one that has stock for the SKU', async () => {
    const inactive = await addConnection({ active: false })
    await addImportRun(inactive, GOOD_IMPORT)
    const wrongPurpose = await addConnection({ purpose: 'CATALOG' })
    await addImportRun(wrongPurpose, GOOD_IMPORT)
    for (const connectionId of [randomUUID(), inactive, wrongPurpose]) {
      const stale = await seedStale()
      await expectNotRecovered(stale, newCtx({ connectionId, importRunId: null }))
    }
    // A different, fully valid connection that reports stock for this SKU refuses it...
    const stale = await seedStale()
    const other = await addConnection()
    await addSourceItem(other, stale.sku, 9)
    await addImportRun(other, GOOD_IMPORT)
    await expectNotRecovered(stale, newCtx({ connectionId: other, importRunId: null }))
  })

  it('the binding is per connection: stock for the SKU on ANOTHER connection does not block the run\'s own connection', async () => {
    const stale = await seedStale()
    const other = await addConnection()
    await addSourceItem(other, stale.sku, 9)
    await addImportRun(other, GOOD_IMPORT)
    const ctx = newCtx()
    ctx.allegro.remote.set(stale.s.offerId, 'ACTIVE')
    assert.equal((await runStale(stale, ctx)).outcome.status, 'SUCCESS')
  })

  it('bound SKU that is not the listing\'s product SKU', async () => {
    const stale = await seedStale()
    const row = await inventoryRow(stale.s, 'SOME-OTHER-SKU', 0)
    const ctx = newCtx()
    const { outcome, slice } = await runSync([row], stub(ctx, stale), { scope: scopeOf(stale.s) })
    assert.equal(outcome.status, 'STALE_AUTO_PAUSE_NOT_RECOVERABLE')
    assert.equal(slice.mutationAttempts, 0)
    await assertStaleUntouched(stale, ctx)
  })

  it('campaign and price-schedule guards block recovery in the integration', async () => {
    const campaign = await seedStale()
    await t.pg.query(`insert into listing_campaigns (id, listing_id, external_campaign_id, external_application_id, campaign_status, application_status)
      values (gen_random_uuid(), $1, 'camp-1', 'app-1', 'ACTIVE', 'PROCESSED')`, [campaign.s.listingId])
    await expectNotRecovered(campaign, newCtx())

    const promo = await seedStale()
    await t.pg.query(`insert into listing_price_schedules (id, listing_id, promotional_price_minor, valid_from, valid_to, enabled)
      values (gen_random_uuid(), $1, 99900, now() - interval '1 hour', now() + interval '1 hour', true)`, [promo.s.listingId])
    await expectNotRecovered(promo, newCtx())
  })

  describe('caller-supplied run id must resolve to an import run (fail closed)', () => {
    async function expectUnresolved(stale: Stale, ctx: Ctx) {
      const { outcome, slice, result } = await runStale(stale, ctx)
      assert.equal(outcome.action, 'SKIP')
      assert.equal(outcome.status, 'STALE_AUTO_PAUSE_RECOVERY_FAILED')
      assert.equal(outcome.reason, 'IMPORT_RUN_UNRESOLVED')
      assert.equal(slice.mutationAttempts, 0, 'slot refunded')
      assert.equal(result.summary.failed, 0)
      assert.deepEqual(result.slice?.pendingListingIds, [])
      await assertStaleUntouched(stale, ctx)
    }

    it('runId given but no import run has it as parent', async () => {
      const stale = await seedStale()
      await expectUnresolved(stale, newCtx({ runId: randomUUID() }))
    })

    it('runId given and the lookup throws', async () => {
      const stale = await seedStale()
      await expectUnresolved(stale, newCtx({ runId: randomUUID(), findImportRunId: async () => { throw new Error('db down') } }))
    })

    it('non-UUID and empty runId', async () => {
      for (const runId of ['not-a-uuid', '']) {
        const stale = await seedStale()
        await expectUnresolved(stale, newCtx({ runId }))
      }
    })

    it('runId given and resolving to the latest import recovers; runId absent (scheduled path) still recovers', async () => {
      const stale = await seedStale()
      const parent = randomUUID()
      await t.pg.query(`insert into data_connection_runs (id, connection_id) values ($1, $2)`, [parent, stale.connectionId])
      await t.pg.query(`update inventory_import_runs set parent_run_id = $1 where id = $2`, [parent, stale.importRunId])
      const ctx = newCtx({ runId: parent, importRunId: null })
      ctx.allegro.remote.set(stale.s.offerId, 'ACTIVE')
      assert.equal((await runStale(stale, ctx)).outcome.status, 'SUCCESS')

      const absent = await seedStale()
      const ctx2 = newCtx({ runId: undefined, importRunId: null })
      ctx2.allegro.remote.set(absent.s.offerId, 'ACTIVE')
      assert.equal((await runStale(absent, ctx2)).outcome.status, 'SUCCESS')
    })
  })

  it('snapshot read failure (nothing external possible): SKIP RECOVERY_FAILED, refund, not pending', async () => {
    const stale = await seedStale()
    const ctx = newCtx()
    const failing = new Proxy(t.db, {
      get(target, prop, receiver) {
        if (prop === 'execute') {
          return (query: unknown) => {
            if (JSON.stringify(query).includes('to_jsonb(d)::text as version')) return Promise.reject(new Error('SNAPSHOT_DB_DOWN'))
            return (target.execute as (q: unknown) => unknown)(query)
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    })
    const row = await inventoryRow(stale.s, stale.sku, 0)
    const { outcome, slice, result } = await runSync([row], stub(ctx, stale), { scope: scopeOf(stale.s), database: failing })
    assert.equal(outcome.action, 'SKIP')
    assert.equal(outcome.status, 'STALE_AUTO_PAUSE_RECOVERY_FAILED')
    assert.equal(outcome.reason, 'SNAPSHOT_DB_DOWN')
    assert.equal(slice.mutationAttempts, 0)
    assert.equal(result.summary.pending, 0)
    assert.deepEqual(result.slice?.pendingListingIds, [])
    assert.equal(ctx.calls.filter(c => c.startsWith('recover')).length, 0, 'adapter never called')
    await assertStaleUntouched(stale, ctx)
  })

  it('(f) an existing unresolved publication operation: no recovery, not FAILED', async () => {
    const stale = await seedStale()
    await insertJournal(stale.s.listingId, 'PUBLICATION_OPERATION', 'ALLEGRO_PUBLICATION_OPERATION', 'ACTIVATE', 'PENDING',
      new Date(Date.now() + 60_000), { intentId: stale.intentId, commandId: randomUUID(), offerId: stale.s.offerId, accountId: stale.s.accountId })
    await expectNotRecovered(stale, newCtx())
  })

  it('a non-stale state in the same adapter does not call recovery at all (manual INACTIVE is untouched)', async () => {
    const stale = await seedStale()
    await t.pg.query(
      `update listing_desired_states set stock_auto_paused = false, desired_publication_status = 'INACTIVE',
         publication_intent_source = 'MANUAL', publication_intent_id = gen_random_uuid(), publication_intent_at = now() where listing_id = $1`,
      [stale.s.listingId])
    const before = await readDesired(t.pg, stale.s.listingId)
    const ctx = newCtx()
    const { outcome, calls, slice } = await runStale(stale, ctx)
    assert.equal(outcome.status, 'MANUAL_INACTIVE')
    assert.deepEqual(calls, [], 'no recovery, no pushStatus')
    assert.equal(slice.mutationAttempts, 0)
    assert.deepEqual(await readDesired(t.pg, stale.s.listingId), before)
    assert.equal(ctx.allegro.puts.length, 0)
  })
})

/* ------------------------------------------------------------------ *
 * Unchanged behavior without the new adapter method
 * ------------------------------------------------------------------ */

describe('existing behavior is unchanged', () => {
  it('stale state without recoverStaleZeroStock keeps skipping with PUBLICATION_INTENT_CHANGED', async () => {
    const stale = await seedStale()
    const ctx = newCtx({ omitRecover: true })
    const { outcome, calls } = await runStale(stale, ctx)
    assert.equal(outcome.status, 'PUBLICATION_INTENT_CHANGED')
    assert.deepEqual(calls, [])
    await assertStaleUntouched(stale, ctx)
  })

  it('stale state without a session scope is not recovered', async () => {
    const stale = await seedStale()
    const ctx = newCtx()
    const { outcome } = await runSync([await inventoryRow(stale.s, stale.sku, 0)], stub(ctx, stale), { scope: null })
    assert.equal(outcome.status, 'PUBLICATION_INTENT_CHANGED')
    assert.equal(ctx.calls.filter(c => c.startsWith('recover')).length, 0)
    await assertStaleUntouched(stale, ctx)
  })

  it('a normal zero-stock ACTIVE listing is ended through pushStatus, never through recovery', async () => {
    const stale = await seedNormal()
    const ctx = newCtx()
    ctx.allegro.remote.set(stale.s.offerId, 'ACTIVE')
    const { outcome, calls, slice } = await runStale(stale, ctx)
    assert.equal(outcome.status, 'SUCCESS')
    assert.deepEqual(calls, [`pushStatus:${stale.s.listingId}`])
    assert.equal(ctx.allegro.puts.length, 1)
    assert.equal(slice.mutationAttempts, 1)
  })
})

/* ------------------------------------------------------------------ *
 * Budget / classification matrix
 * ------------------------------------------------------------------ */

describe('classification and budget', () => {
  it('BUSY (publication lease held elsewhere): SKIP PUBLICATION_OPERATION_BUSY, refund, one reservation only', async () => {
    const stale = await seedStale()
    const holder = randomUUID()
    assert.equal(await createPublicationLeaseStore(t.db).acquire(publicationLeaseName(targetOf(stale.s)), holder), true)
    const ctx = newCtx()
    const { outcome, slice, result } = await runStale(stale, ctx)
    assert.equal(outcome.action, 'SKIP')
    assert.equal(outcome.status, 'PUBLICATION_OPERATION_BUSY')
    assert.equal(slice.mutationAttempts, 0)
    assert.equal(result.summary.failed, 0)
    await assertStaleUntouched(stale, ctx)
    assert.equal(ctx.calls.filter(c => c.startsWith('pushStatus')).length, 0, 'no second attempt through pushStatus')
    await createPublicationLeaseStore(t.db).release(publicationLeaseName(targetOf(stale.s)), holder)
  })

  it('execution lease lost BEFORE recovery: SKIP RECOVERY_FAILED, refund, row untouched', async () => {
    const stale = await seedStale()
    const ctx = newCtx({ failExecutionCheckAt: 1 })
    const { outcome, slice } = await runStale(stale, ctx)
    assert.equal(outcome.status, 'STALE_AUTO_PAUSE_RECOVERY_FAILED')
    assert.equal(outcome.reason, 'EXECUTION_LEASE_LOST')
    assert.equal((outcome.details as { recoveredIntentId: string | null }).recoveredIntentId, null)
    assert.equal(slice.mutationAttempts, 0)
    await assertStaleUntouched(stale, ctx)
  })

  it('execution lease lost BEFORE dispatch (after the recovery commit): no PUT, refund, row is PENDING_AUTOMATIC; (d) retry ENDs exactly once', async () => {
    const stale = await seedStale()
    const ctx = newCtx({ failExecutionCheckAt: 3 })
    ctx.allegro.remote.set(stale.s.offerId, 'ACTIVE')
    const first = await runStale(stale, ctx)
    assert.equal(first.outcome.status, 'STALE_AUTO_PAUSE_RECOVERY_FAILED')
    assert.equal(first.outcome.reason, 'EXECUTION_LEASE_LOST')
    const details = first.outcome.details as { recoveredIntentId: string; ownership: string; mutationDispatched: boolean }
    assert.equal(details.ownership, 'PENDING_AUTOMATIC')
    assert.equal(details.mutationDispatched, false)
    assert.equal(first.slice.mutationAttempts, 0)
    assert.equal(ctx.allegro.puts.length, 0)
    const pending = await assertPendingAutomatic(stale)
    assert.equal(pending.publication_intent_id, details.recoveredIntentId)
    assert.equal(await publicationLeaseRows(stale.s), 0)

    // Retry: the existing PENDING_AUTOMATIC path ENDs once; no re-recovery.
    const retry = newCtx({ allegro: ctx.allegro })
    const second = await runStale(stale, retry)
    assert.equal(second.outcome.status, 'SUCCESS')
    assert.deepEqual(retry.calls, [`pushStatus:${stale.s.listingId}`])
    assert.equal(ctx.allegro.puts.length, 1, 'exactly one END PUT overall')
    const attempted = (await attemptedEvents(stale.s)).filter(e => e.old_value === 'END')
    assert.equal(attempted.length, 1)
    assert.equal(attempted[0].metadata.intentId, pending.publication_intent_id, 'same intent as the recovery')
    assert.equal((await readDesired(t.pg, stale.s.listingId)).stock_auto_paused, true)
  })

  it('(b) retry with positive stock after a committed recovery reverts the END intent, no END PUT', async () => {
    const stale = await seedStale()
    const ctx = newCtx({ failExecutionCheckAt: 3 })
    await runStale(stale, ctx)
    await assertPendingAutomatic(stale)

    const retry = newCtx({ allegro: ctx.allegro })
    const { outcome } = await runStale(stale, retry, { targetStock: 5 })
    assert.ok(outcome, 'row processed')
    assert.equal(retry.calls.filter(c => c.startsWith('recover')).length, 0, 'no re-recovery')
    assert.equal(retry.calls.filter(c => c.startsWith('pushStatus')).length, 0, 'no END')
    assert.equal(ctx.allegro.puts.length, 0)
    const row = await readDesired(t.pg, stale.s.listingId)
    assert.equal(row.desired_publication_status, 'ACTIVE', 'END intent reverted')
  })

  it('(c) a manual decision made before the retry: no END', async () => {
    const stale = await seedStale()
    const ctx = newCtx({ failExecutionCheckAt: 3 })
    await runStale(stale, ctx)
    await assertPendingAutomatic(stale)
    await t.pg.query(
      `update listing_desired_states set desired_publication_status = 'INACTIVE', publication_intent_source = 'MANUAL',
         publication_intent_id = gen_random_uuid(), publication_intent_at = now() where listing_id = $1`, [stale.s.listingId])
    const retry = newCtx({ allegro: ctx.allegro })
    const { outcome } = await runStale(stale, retry)
    assert.equal(outcome.status, 'MANUAL_INACTIVE')
    assert.deepEqual(retry.calls, [])
    assert.equal(ctx.allegro.puts.length, 0)
  })

  it('publication lease taken over between recovery and dispatch: PUBLICATION_LEASE_LOST, no PUT, refund; retry ENDs once', async () => {
    const stale = await seedStale()
    const ctx = newCtx({
      executeOverride: async (target, _lease, run) => {
        await t.pg.query(`update scheduler_leases set owner_id = $2 where name = $1`, [publicationLeaseName(target), randomUUID()])
        return run()
      },
    })
    ctx.allegro.remote.set(stale.s.offerId, 'ACTIVE')
    const { outcome, slice } = await runStale(stale, ctx)
    assert.equal(outcome.status, 'STALE_AUTO_PAUSE_RECOVERY_FAILED')
    assert.equal(outcome.reason, 'PUBLICATION_LEASE_LOST')
    assert.equal(slice.mutationAttempts, 0)
    assert.equal(ctx.allegro.puts.length, 0)
    assert.equal((await attemptedEvents(stale.s)).filter(e => e.old_value === 'END').length, 0)
    await assertPendingAutomatic(stale)
    // (the foreign lease row expires on its own; clear it for the retry)
    await t.pg.query(`delete from scheduler_leases where name = $1`, [publicationLeaseName(targetOf(stale.s))])
    const retry = newCtx({ allegro: ctx.allegro })
    assert.equal((await runStale(stale, retry)).outcome.status, 'SUCCESS')
    assert.equal(ctx.allegro.puts.length, 1)
  })

  it('forged and released lease handles given to the executor: refused before any call, refund', async () => {
    const forged = await seedStale()
    const ctxForged = newCtx({ executeOverride: async (_t, _l, _run, s) => runPublication(s, ctxForged.allegro, { lease: { __publicationLease: true } as unknown as PublicationLease }) })
    const a = await runStale(forged, ctxForged)
    assert.equal(a.outcome.status, 'STALE_AUTO_PAUSE_RECOVERY_FAILED')
    assert.equal(a.outcome.reason, 'PUBLICATION_LEASE_INVALID')
    assert.equal(a.slice.mutationAttempts, 0)
    assert.equal(ctxForged.allegro.puts.length, 0)
    assert.equal((await attemptedEvents(forged.s)).filter(e => e.old_value === 'END').length, 0)

    const released = await seedStale()
    const captured = await withPublicationLease(createPublicationLeaseStore(t.db), targetOf(released.s), async (_a, lease) => lease)
    assert.ok(captured)
    const ctxReleased = newCtx({ executeOverride: async (_t, _l, _run, s) => runPublication(s, ctxReleased.allegro, { lease: captured }) })
    const b = await runStale(released, ctxReleased)
    assert.equal(b.outcome.reason, 'PUBLICATION_LEASE_INVALID')
    assert.equal(b.slice.mutationAttempts, 0)
    assert.equal(ctxReleased.allegro.puts.length, 0)
  })

  it('wrong-target lease given to the executor: refused before any call', async () => {
    const stale = await seedStale()
    const other = await seedStale()
    const ctx = newCtx({
      executeOverride: async (_t, _l, _run, s) => {
        const wrong = await withPublicationLease(createPublicationLeaseStore(t.db), targetOf(other.s), async (_a, lease) => runPublication(s, ctx.allegro, { lease }))
        assert.ok(wrong)
        return wrong
      },
    })
    const { outcome, slice } = await runStale(stale, ctx)
    assert.equal(outcome.reason, 'PUBLICATION_LEASE_INVALID')
    assert.equal(slice.mutationAttempts, 0)
    assert.equal(ctx.allegro.puts.length, 0)
  })

  it('exception before any send (config missing from the executor): SKIP RECOVERY_FAILED, refund, PENDING_AUTOMATIC reported', async () => {
    const stale = await seedStale()
    const ctx = newCtx({ executeOverride: async () => { throw new Error('PUBLICATION_CONFIGURATION_MISSING') } })
    const { outcome, slice, result } = await runStale(stale, ctx)
    assert.equal(outcome.status, 'STALE_AUTO_PAUSE_RECOVERY_FAILED')
    assert.equal(outcome.reason, 'PUBLICATION_CONFIGURATION_MISSING')
    assert.equal((outcome.details as { ownership: string }).ownership, 'PENDING_AUTOMATIC')
    assert.equal(slice.mutationAttempts, 0)
    assert.equal(result.summary.attempted, 0)
    assert.equal(result.summary.failed, 0)
    await assertPendingAutomatic(stale)
  })

  it('exception AFTER the attempt was journalled: unknown/pending, NO refund, counted as pending', async () => {
    const stale = await seedStale()
    const ctx = newCtx({
      executeOverride: async (_t, _l, run) => { await run(); throw new Error('POST_SEND_FAILURE') },
    })
    ctx.allegro.remote.set(stale.s.offerId, 'ACTIVE')
    const { outcome, slice, result } = await runStale(stale, ctx)
    assert.equal(outcome.action, 'END')
    assert.equal(outcome.status, 'PENDING')
    assert.equal((outcome.details as { reason: string }).reason, 'POST_SEND_FAILURE')
    assert.equal(slice.mutationAttempts, 1, 'slot stays consumed')
    assert.equal(result.summary.pending, 1)
    assert.equal(result.summary.skipped, 0)
    assert.equal(ctx.allegro.puts.length, 1)
    assert.deepEqual(result.slice?.pendingListingIds, [stale.s.listingId])
  })

  it('adapter-level throw: unknown, NO refund, isolated per listing', async () => {
    const stale = await seedStale()
    const ctx = newCtx({ recoverThrows: () => new Error('boom') })
    const { outcome, slice } = await runStale(stale, ctx)
    assert.equal(outcome.status, 'PENDING')
    assert.equal(slice.mutationAttempts, 1)
  })

  it('(e) send applied but response lost: PENDING; the retry does not resend and confirms through the task lookup', async () => {
    const stale = await seedStale()
    const ctx = newCtx()
    ctx.allegro.remote.set(stale.s.offerId, 'ACTIVE')
    ctx.allegro.sendBehavior = 'LOSE_RESPONSE_PENDING'
    const first = await runStale(stale, ctx)
    assert.equal(first.outcome.status, 'PENDING')
    assert.equal(first.slice.mutationAttempts, 1)
    assert.equal(ctx.allegro.puts.length, 1)

    // Allegro executes the command later; a refresh then shows ENDED.
    ctx.allegro.complete(stale.s.offerId)
    await setRemotePublication(t.pg, stale.s.listingId, 'ENDED')
    const retry = newCtx({ allegro: ctx.allegro })
    const second = await runStale(stale, retry)
    assert.equal(second.outcome.status, 'SUCCESS')
    assert.equal(second.outcome.reason, 'AUTOMATIC_OWNERSHIP_CONFIRMED')
    assert.equal(ctx.allegro.puts.length, 1, 'no second PUT')
    assert.equal((await attemptedEvents(stale.s)).filter(e => e.old_value === 'END').length, 1)
    assert.equal(retry.calls.filter(c => c.startsWith('recover')).length, 0)
  })
})

/* ------------------------------------------------------------------ *
 * Post-dispatch handling shared with the existing pushStatus path
 * ------------------------------------------------------------------ */

describe('dispatch results feed the existing post-pushStatus handling', () => {
  it('hard refusal (HTTP 422): FAILED counter with httpStatus, no refund', async () => {
    const stale = await seedStale()
    const ctx = newCtx()
    ctx.allegro.remote.set(stale.s.offerId, 'ACTIVE')
    ctx.allegro.sendBehavior = 'REFUSED_422'
    const { outcome, slice, result } = await runStale(stale, ctx)
    assert.equal(outcome.action, 'END')
    assert.equal(outcome.status, 'FAILED')
    assert.equal(outcome.httpStatus, 502)
    assert.equal((outcome.details as { reason: string }).reason, 'Allegro publication command: HTTP 422')
    assert.equal(result.summary.failed, 1)
    assert.equal(slice.mutationAttempts, 1)
    await assertPendingAutomatic(stale)
  })

  it('accepted but unresolved (202): PENDING, pending counter, slice pending reconciliation', async () => {
    const stale = await seedStale()
    const ctx = newCtx()
    ctx.allegro.remote.set(stale.s.offerId, 'ACTIVE')
    ctx.allegro.sendBehavior = 'ACCEPT_WITHOUT_EFFECT'
    const { outcome, slice, result } = await runStale(stale, ctx)
    assert.equal(outcome.status, 'PENDING')
    assert.equal(result.summary.pending, 1)
    assert.equal(slice.mutationAttempts, 1)
    assert.equal(result.slice?.stopReason, 'PENDING_RECONCILIATION')
    assert.equal(ctx.allegro.puts.length, 1)
  })

  it('rate limit (429): slice stops, later rows are not processed, slot consumed', async () => {
    const first = await seedStale()
    const second = await seedStale()
    const ctx = newCtx()
    ctx.allegro.remote.set(first.s.offerId, 'ACTIVE')
    ctx.allegro.remote.set(second.s.offerId, 'ACTIVE')
    ctx.allegro.sendBehavior = 'RATE_LIMITED'
    const adapterFirst = stub(ctx, first)
    const secondAdapter = stub(ctx, second)
    // One adapter serving both listings (routes recovery by listing).
    const adapter: AllegroInventoryAdapter = {
      ...adapterFirst,
      recoverStaleZeroStock: input => (input.listingId === first.s.listingId ? adapterFirst : secondAdapter).recoverStaleZeroStock!(input),
    }
    const rows = [await inventoryRow(first.s, first.sku, 0), await inventoryRow(second.s, second.sku, 0)]
    const { result, slice } = await runSync(rows, adapter, { scope: scopeOf(first.s) })
    assert.equal(result.results.length, 0, 'the 429 row is left unprocessed and the slice stops')
    assert.equal(slice.stopReason, 'RATE_LIMIT')
    assert.equal(slice.mutationAttempts, 1)
    assert.equal(ctx.calls.filter(c => c.startsWith('recover')).length, 1, 'second row never reached')
  })

  it('per-listing failure isolation: row 1 fails before the send, row 2 (normal zero-stock END) is still dispatched', async () => {
    const stale = await seedStale()
    const normal = await seedNormal(stale.s.accountId)
    const ctx = newCtx({
      executeOverride: async (_t, _l, _run, s) => { if (s.listingId === stale.s.listingId) throw new Error('PUBLICATION_CONFIGURATION_MISSING'); return _run() },
    })
    ctx.allegro.remote.set(stale.s.offerId, 'ACTIVE')
    ctx.allegro.remote.set(normal.s.offerId, 'ACTIVE')
    const staleAdapter = stub(ctx, stale)
    const normalAdapter = stub(ctx, normal)
    const adapter: AllegroInventoryAdapter = {
      ...staleAdapter,
      recoverStaleZeroStock: input => staleAdapter.recoverStaleZeroStock!(input),
      pushStatus: listingId => normalAdapter.pushStatus(listingId),
    }
    const rows = [await inventoryRow(stale.s, stale.sku, 0), await inventoryRow(normal.s, normal.sku, 0)]
    const { result, slice } = await runSync(rows, adapter, { scope: scopeOf(stale.s) })
    assert.equal(result.results.length, 2)
    assert.equal((result.results[0] as { status: string }).status, 'STALE_AUTO_PAUSE_RECOVERY_FAILED')
    assert.equal((result.results[1] as { status: string }).status, 'SUCCESS')
    assert.equal(result.summary.attempted, 1)
    assert.equal(slice.mutationAttempts, 1, 'row 1 refunded, row 2 consumed')
    assert.equal(ctx.allegro.puts.length, 1)
    assert.equal(ctx.allegro.puts[0].action, 'END')
  })
})

/* ------------------------------------------------------------------ *
 * Wiring evidence (no auth test hooks are exported or used)
 * ------------------------------------------------------------------ */

describe('production wiring', () => {
  const source = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8')

  it('the inventory module stays free of the auth module; the route wires the same adapter for every caller', () => {
    assert.ok(!/from\s+['"]\.\/allegro-auth/.test(source('allegro-inventory-sync.ts')), 'no circular import')
    const auth = source('allegro-auth.ts')
    const route = auth.slice(auth.indexOf("allegroAuth.post('/inventory-sync'"), auth.indexOf("allegroAuth.get('/connect'"))
    assert.ok(route.includes('recoverStaleZeroStock:'), 'adapter method wired inside /inventory-sync')
    assert.match(route, /executeAllegroPublicationTarget\(\s*publicationTarget,\s*undefined,\s*\{\s*lease/)
    assert.ok(route.includes('assertExecutionOwned: async () => {'), 'execution lease assertion injected')
    assert.ok(route.includes('resolveValidatedImport: async () => {'))
    assert.ok(route.includes('validateInventoryRefreshSource('))
    assert.ok(/if \(!currentSession\) \{\s*await restoreAllegroSession\(\)/.test(route), 'session restored at route entry (not env-gated)')
    // Scheduled and manual runs both reach this route through allegroAuth.request('/inventory-sync').
    assert.ok(source('platform-automation.ts').includes("'/inventory-sync'"))
    assert.ok(auth.includes('mapPublicationResultToPushStatus(result, {'), '/push-status uses the shared mapping')
  })
})


describe('snapshot-bound inventory recovery safety', () => {
  it('uses the validated import instead of the coordinator run id', async () => {
    const stale = await seedStale()
    let resolved = 0

    const ctx = newCtx({
      runId: randomUUID(),
      findImportRunId: async () => {
        assert.fail('Legacy parent lookup must not be used')
      },
      resolveValidatedImport: async () => {
        resolved += 1
        assert.equal(await publicationLeaseRows(stale.s), 1)
        return stale.importRunId!
      },
    })

    ctx.allegro.remote.set(stale.s.offerId, 'ACTIVE')

    const { outcome } = await runStale(stale, ctx)

    assert.equal(outcome.status, 'SUCCESS')
    assert.equal(resolved, 1)
    assert.equal(ctx.allegro.puts.length, 1)

    const events = await journal(t.pg, stale.s.listingId)
    const audit = events.find(e =>
      e.event_type === 'OWNERSHIP' &&
      e.metadata.reason === 'STALE_AUTO_PAUSE_RECOVERED_FOR_ZERO_STOCK'
    )

    assert.ok(audit)
    assert.equal(audit.metadata.inventoryImportRunId, stale.importRunId)
  })

  it('refuses a changed snapshot under the publication lease', async () => {
    const stale = await seedStale()
    const before = await readDesired(t.pg, stale.s.listingId)

    const ctx = newCtx({
      resolveValidatedImport: async () => {
        assert.equal(await publicationLeaseRows(stale.s), 1)
        throw new Error('INVENTORY_SOURCE_SNAPSHOT_CHANGED')
      },
    })

    const { outcome, slice } = await runStale(stale, ctx)

    assert.equal(outcome.status, 'STALE_AUTO_PAUSE_RECOVERY_FAILED')
    assert.equal(outcome.reason, 'INVENTORY_SOURCE_SNAPSHOT_CHANGED')
    assert.equal(slice.mutationAttempts, 0)
    assert.equal(ctx.allegro.puts.length, 0)
    assert.deepEqual(await readDesired(t.pg, stale.s.listingId), before)
    assert.equal(await publicationLeaseRows(stale.s), 0)
  })

  it('refuses source failure at the new pre-recovery ownership check', async () => {
    const stale = await seedStale()
    const ctx = newCtx({ failExecutionCheckAt: 2 })

    const { outcome, slice } = await runStale(stale, ctx)

    assert.equal(outcome.status, 'STALE_AUTO_PAUSE_RECOVERY_FAILED')
    assert.equal(outcome.reason, 'EXECUTION_LEASE_LOST')
    assert.equal(slice.mutationAttempts, 0)
    await assertStaleUntouched(stale, ctx)
    assert.equal(await publicationLeaseRows(stale.s), 0)
  })

  it('does not create an automatic END intent after source rejection', async () => {
    const normal = await seedNormal()
    const before = await readDesired(t.pg, normal.s.listingId)
    let checks = 0

    const ctx = newCtx({
      assertSourceSafe: async listingId => {
        assert.equal(listingId, normal.s.listingId)
        checks += 1
        throw new Error('INVENTORY_SOURCE_IMPORT_STALE')
      },
    })

    ctx.allegro.remote.set(normal.s.offerId, 'ACTIVE')

    await assert.rejects(
      runStale(normal, ctx),
      /INVENTORY_SOURCE_IMPORT_STALE/,
    )

    assert.equal(checks, 1)
    assert.equal(ctx.allegro.puts.length, 0)
    assert.deepEqual(ctx.calls, [])
    assert.deepEqual(await readDesired(t.pg, normal.s.listingId), before)
  })
})

describe('source safety mutation budget', () => {
  it('normal END rejection refunds the mutation slot and leaves state untouched', async () => {
    const normal = await seedNormal()
    const before = await readDesired(t.pg, normal.s.listingId)
    const journalBefore = await attemptedEvents(normal.s)
    const slice = createSliceBudget(INVENTORY_REFRESH_SLICE_DEFAULTS, 0)
    let checks = 0

    const ctx = newCtx({
      assertSourceSafe: async listingId => {
        assert.equal(listingId, normal.s.listingId)
        checks += 1
        throw new Error('INVENTORY_SOURCE_IMPORT_STALE')
      },
    })

    ctx.allegro.remote.set(normal.s.offerId, 'ACTIVE')

    const row = await inventoryRow(normal.s, normal.sku, 0)

    await assert.rejects(
      runSync([row], stub(ctx, normal), {
        scope: scopeOf(normal.s),
        slice,
      }),
      /INVENTORY_SOURCE_IMPORT_STALE/,
    )

    assert.equal(checks, 1)
    assert.equal(slice.mutationAttempts, 0)
    assert.equal(ctx.allegro.puts.length, 0)
    assert.deepEqual(ctx.calls, [])
    assert.deepEqual(await readDesired(t.pg, normal.s.listingId), before)
    assert.deepEqual(await attemptedEvents(normal.s), journalBefore)
  })

  it('ACTIVATE rejection refunds the mutation slot and preserves confirmed END ownership', async () => {
    const normal = await seedNormal()
    const initial = newCtx()

    initial.allegro.remote.set(normal.s.offerId, 'ACTIVE')

    const ended = await runStale(normal, initial)

    assert.equal(ended.outcome.status, 'SUCCESS')
    assert.equal(initial.allegro.puts.length, 1)
    assert.equal(initial.allegro.puts[0].action, 'END')

    await setRemotePublication(t.pg, normal.s.listingId, 'ENDED')

    await t.pg.query(
      'update listing_remote_states set stock_available = $2 where listing_id = $1',
      [normal.s.listingId, 10],
    )

    const before = await readDesired(t.pg, normal.s.listingId)
    assert.equal(before.stock_auto_paused, true)
    assert.equal(before.desired_publication_status, 'INACTIVE')

    const journalBefore = await attemptedEvents(normal.s)
    const slice = createSliceBudget(INVENTORY_REFRESH_SLICE_DEFAULTS, 0)
    let checks = 0

    const ctx = newCtx({
      allegro: initial.allegro,
      assertSourceSafe: async listingId => {
        assert.equal(listingId, normal.s.listingId)
        checks += 1
        throw new Error('INVENTORY_SOURCE_SNAPSHOT_CHANGED')
      },
    })

    const row = await inventoryRow(normal.s, normal.sku, 10)

    assert.equal(row.remoteStock, row.targetStock)

    await assert.rejects(
      runSync([row], stub(ctx, normal), {
        scope: scopeOf(normal.s),
        slice,
      }),
      /INVENTORY_SOURCE_SNAPSHOT_CHANGED/,
    )

    assert.equal(checks, 1)
    assert.equal(slice.mutationAttempts, 0)
    assert.equal(ctx.allegro.puts.length, 1, 'only the initial END')
    assert.deepEqual(ctx.calls, [])
    assert.deepEqual(await readDesired(t.pg, normal.s.listingId), before)
    assert.deepEqual(await attemptedEvents(normal.s), journalBefore)
  })
})

describe('guarded recovery slice interruption', () => {
  it('aborts on a changed snapshot and refunds the unused mutation slot', async () => {
    const stale = await seedStale()
    const before = await readDesired(t.pg, stale.s.listingId)
    const journalBefore = await attemptedEvents(stale.s)
    const slice = createSliceBudget(INVENTORY_REFRESH_SLICE_DEFAULTS, 0)

    const ctx = newCtx({
      assertSourceSafe: async () => {},
      resolveValidatedImport: async () => {
        assert.equal(await publicationLeaseRows(stale.s), 1)
        throw new Error('INVENTORY_SOURCE_SNAPSHOT_CHANGED')
      },
    })

    ctx.allegro.remote.set(stale.s.offerId, 'ACTIVE')

    const row = await inventoryRow(stale.s, stale.sku, 0)

    await assert.rejects(
      runSync([row], stub(ctx, stale), {
        scope: scopeOf(stale.s),
        slice,
      }),
      /INVENTORY_SOURCE_SNAPSHOT_CHANGED/,
    )

    assert.equal(slice.mutationAttempts, 0)
    assert.equal(ctx.allegro.puts.length, 0)
    assert.deepEqual(await readDesired(t.pg, stale.s.listingId), before)
    assert.deepEqual(await attemptedEvents(stale.s), journalBefore)
    assert.equal(await publicationLeaseRows(stale.s), 0)
  })
})
