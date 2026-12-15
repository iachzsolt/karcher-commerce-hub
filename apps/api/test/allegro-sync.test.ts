import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Hono } from 'hono'
import { dataConnectionsApi } from '../src/data-connections.ts'
import { loadLatestValidInventorySnapshot } from '../src/inventory-snapshot.ts'
import { coordinateInventoryRefresh } from '../src/inventory-refresh-coordinator.ts'
import { InventoryRefreshError } from '../src/inventory-refresh-api.ts'
import {
  executeInventoryRefreshSlice,
  type InventoryRefreshState,
} from '../src/inventory-refresh-workflow.ts'
import {
  createEmptyBatchState,
  readInventoryRefreshCursor,
  serializeAutomationDetailsWithCursor,
  type InventoryRefreshCursor,
} from '../src/inventory-refresh-slice.ts'
import {
  classifyInventoryRefreshRun,
  type InventoryRefreshRunRow,
} from '../src/inventory-refresh-resume.ts'
import type { InventoryRefreshSliceRunResult } from '../src/platform-automation.ts'

const CONNECTION_ID = '11111111-1111-4111-8111-111111111111'
const SYNC_RUN_ID = '22222222-2222-4222-8222-222222222222'
const SNAPSHOT_RUN_ID = '33333333-3333-4333-8333-333333333333'

const snapshotConnection = { id: CONNECTION_ID, purpose: 'INVENTORY', isActive: true }
const snapshotRun = {
  id: SNAPSHOT_RUN_ID,
  connectionId: CONNECTION_ID,
  status: 'SUCCESS',
  rowsRead: 2,
  rowsImported: 2,
  rowsNormalizedToZero: 0,
  changedItemCount: 1,
  removedItemCount: 0,
  sourceFingerprint: 'fp',
  startedAt: '2026-01-01T00:00:00.000Z',
  finishedAt: '2026-01-01T00:00:01.000Z',
}
const snapshotItems = [
  { sku: 'SKU1', stock: 5, sourceStockValue: '5', normalizedToZero: false, observedAt: '2026-01-01T00:00:00.000Z', connectionId: CONNECTION_ID, lastImportRunId: SNAPSHOT_RUN_ID },
  { sku: 'SKU2', stock: 0, sourceStockValue: '0', normalizedToZero: true, observedAt: '2026-01-01T00:00:00.000Z', connectionId: CONNECTION_ID, lastImportRunId: SNAPSHOT_RUN_ID },
]

function allegroCursor(overrides: Partial<InventoryRefreshCursor> = {}): InventoryRefreshCursor {
  return {
    version: 1,
    runId: SYNC_RUN_ID,
    connectionId: CONNECTION_ID,
    phase: 'AUTOMATION',
    planIndex: 0,
    plans: [{
      kind: 'ALLEGRO',
      accountId: 'account-1',
      historyGroupId: 'history-1',
      batches: [['listing-1', 'listing-2']],
      batchIndex: 0,
      completedListingIds: [],
      partial: createEmptyBatchState(),
      completedBatches: [],
      skippedReason: null,
    }],
    nextAdvanceAt: null,
    lastStopReason: null,
    ...overrides,
  }
}

function runningRow(overrides: Partial<InventoryRefreshRunRow> = {}): InventoryRefreshRunRow {
  return {
    id: SYNC_RUN_ID,
    connectionId: CONNECTION_ID,
    triggerType: 'MANUAL',
    status: 'RUNNING',
    automationDetailsJson: serializeAutomationDetailsWithCursor({ version: 1, platforms: [] }, allegroCursor()),
    ...overrides,
  }
}

/* ------------------------------------------------------------------ *
 * POST /:connectionId/allegro-sync HTTP guards.
 *
 * Only the pre-database guards run over HTTP here: a fully valid
 * ADMIN request would call beginAllegroOnlyInventorySync, which
 * resolves the module-level DATABASE_URL database and cannot be
 * pointed at a fake without changing production code. The success
 * and failure paths are covered below through the injectable seams
 * that function delegates to (snapshot loader, coordinator, slice
 * workflow).
 * ------------------------------------------------------------------ */

function appAs(role: 'ADMIN' | 'VIEWER' | null) {
  const app = new Hono()
  app.use('*', async (context, next) => {
    if (role) context.set('commerceHubUser' as never, { email: 'x@example.com', role, subject: null } as never)
    await next()
  })
  app.route('/', dataConnectionsApi)
  return app
}

async function postAllegroSync(
  role: 'ADMIN' | 'VIEWER' | null,
  body: unknown,
  connectionId: string = CONNECTION_ID,
) {
  return appAs(role).request(`/${connectionId}/allegro-sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

void describe('POST allegro-sync route guards', () => {
  void it('rejects viewers and anonymous callers with 403 before body validation', async () => {
    for (const role of ['VIEWER', null] as const) {
      const response = await postAllegroSync(role, { confirm: true, runId: SYNC_RUN_ID })
      assert.equal(response.status, 403, String(role))
      assert.deepEqual(await response.json(), { message: 'Administrator access required' })

      const garbled = await postAllegroSync(role, '{')
      assert.equal(garbled.status, 403, String(role))
    }
  })

  void it('rejects missing confirm or runId shapes with 400', async () => {
    const bodies: unknown[] = [
      {},
      { confirm: true },
      { runId: SYNC_RUN_ID },
      { confirm: false, runId: SYNC_RUN_ID },
      { confirm: true, runId: 'not-a-uuid' },
      { confirm: true, runId: 42 },
      '{',
    ]

    for (const body of bodies) {
      const response = await postAllegroSync('ADMIN', body)
      assert.equal(response.status, 400, JSON.stringify(body))
      assert.deepEqual(await response.json(), {
        message: 'Valid connectionId, runId and confirm=true are required',
      })
    }
  })

  void it('rejects a non-uuid connectionId with 400', async () => {
    const response = await postAllegroSync('ADMIN', { confirm: true, runId: SYNC_RUN_ID }, 'not-a-uuid')
    assert.equal(response.status, 400)
    assert.deepEqual(await response.json(), {
      message: 'Valid connectionId, runId and confirm=true are required',
    })
  })
})

/* ------------------------------------------------------------------ *
 * Snapshot loading (mock DB): the loader beginAllegroOnlyInventorySync
 * awaits before it is allowed to insert a run row.
 * ------------------------------------------------------------------ */

function fakeSnapshotDatabase(queuedResults: unknown[][]) {
  const writes: string[] = []
  const queue = [...queuedResults]
  const nextRows = () => {
    const rows = queue.shift()
    assert.ok(rows, 'fake snapshot database received an unexpected extra query')
    return rows
  }
  const forbiddenWrite = (verb: string) => () => {
    writes.push(verb)
    throw new Error(`snapshot loading must be read-only, attempted ${verb}`)
  }

  const database = {
    select: () => {
      const builder: Record<string, unknown> = {
        from: () => builder,
        where: () => builder,
        orderBy: () => builder,
        limit: async () => nextRows(),
        then: (
          onFulfilled: (value: unknown[]) => unknown,
          onRejected?: (reason: unknown) => unknown,
        ) => Promise.resolve(nextRows()).then(onFulfilled, onRejected),
      }
      return builder
    },
    insert: forbiddenWrite('insert'),
    update: forbiddenWrite('update'),
    delete: forbiddenWrite('delete'),
  }

  return { database, writes }
}

void describe('allegro-sync snapshot loading', () => {
  void it('loads the latest valid snapshot read-only', async () => {
    const { database, writes } = fakeSnapshotDatabase([
      [snapshotConnection],
      [snapshotRun],
      snapshotItems,
    ])

    const snapshot = await loadLatestValidInventorySnapshot(database, CONNECTION_ID)

    assert.equal(snapshot.connectionId, CONNECTION_ID)
    assert.equal(snapshot.runId, SNAPSHOT_RUN_ID)
    assert.equal(snapshot.status, 'SUCCESS')
    assert.equal(snapshot.rowsImported, 2)
    assert.equal(snapshot.items.length, 2)
    assert.deepEqual(snapshot.items[0], snapshotItems[0])
    assert.deepEqual(writes, [])
  })

  void it('rejects a missing snapshot without any write', async () => {
    const { database, writes } = fakeSnapshotDatabase([
      [snapshotConnection],
      [],
    ])

    await assert.rejects(
      () => loadLatestValidInventorySnapshot(database, CONNECTION_ID),
      /Invalid inventory snapshot: NO_SUCCESSFUL_SNAPSHOT/,
    )
    assert.deepEqual(writes, [])
  })

  void it('rejects a non-success latest run and an inactive connection', async () => {
    const failedRun = fakeSnapshotDatabase([
      [snapshotConnection],
      [{ ...snapshotRun, status: 'FAILED' }],
      snapshotItems,
    ])
    await assert.rejects(
      () => loadLatestValidInventorySnapshot(failedRun.database, CONNECTION_ID),
      /Invalid inventory snapshot: NO_SUCCESSFUL_SNAPSHOT/,
    )
    assert.deepEqual(failedRun.writes, [])

    const inactive = fakeSnapshotDatabase([
      [{ ...snapshotConnection, isActive: false }],
      [snapshotRun],
      snapshotItems,
    ])
    await assert.rejects(
      () => loadLatestValidInventorySnapshot(inactive.database, CONNECTION_ID),
      /Invalid inventory snapshot: CONNECTION_INACTIVE/,
    )
    assert.deepEqual(inactive.writes, [])
  })

  void it('rejects item-level snapshot corruption without any write', async () => {
    const shortItems = fakeSnapshotDatabase([
      [snapshotConnection],
      [snapshotRun],
      [snapshotItems[0]],
    ])
    await assert.rejects(
      () => loadLatestValidInventorySnapshot(shortItems.database, CONNECTION_ID),
      /Invalid inventory snapshot: ROW_COUNT_MISMATCH/,
    )
    assert.deepEqual(shortItems.writes, [])

    const foreignRunItem = { ...snapshotItems[0], lastImportRunId: 'other-run' }
    const mismatched = fakeSnapshotDatabase([
      [snapshotConnection],
      [snapshotRun],
      [foreignRunItem, snapshotItems[1]],
    ])
    await assert.rejects(
      () => loadLatestValidInventorySnapshot(mismatched.database, CONNECTION_ID),
      /Invalid inventory snapshot: ITEM_RUN_MISMATCH/,
    )
    assert.deepEqual(mismatched.writes, [])
  })

  void it('creates no run row when snapshot validation fails before coordination', async () => {
    const { database, writes } = fakeSnapshotDatabase([
      [snapshotConnection],
      [],
    ])
    const insertedRuns: string[] = []

    const start = async () => {
      await loadLatestValidInventorySnapshot(database, CONNECTION_ID)
      insertedRuns.push(SYNC_RUN_ID)
    }

    await assert.rejects(start, /Invalid inventory snapshot: NO_SUCCESSFUL_SNAPSHOT/)
    assert.deepEqual(insertedRuns, [])
    assert.deepEqual(writes, [])
  })
})

/* ------------------------------------------------------------------ *
 * Start coordination: the guards coordinateInventoryRefresh applies
 * around the MANUAL allegro-only execute step.
 * ------------------------------------------------------------------ */

function coordinatorHarness(options: {
  existingRuns?: Array<{ triggerType: string; id: string } | null>
  recentRun?: { id: string }
  recoverError?: Error
  executeError?: Error
} = {}) {
  const calls: string[] = []
  const inserted: Array<Record<string, unknown>> = []
  const existingQueue = [...(options.existingRuns ?? [])]

  const coordinate = () => coordinateInventoryRefresh({
    trigger: 'MANUAL',
    existing: async () => {
      calls.push('existing')
      return existingQueue.shift() ?? null
    },
    withLease: async action => {
      calls.push('lease')
      return action({} as never)
    },
    recoverOrphanedRun: async () => {
      calls.push('recover')
      if (options.recoverError) throw options.recoverError
    },
    recentRun: async () => {
      calls.push('recentRun')
      return options.recentRun
    },
    execute: async () => {
      calls.push('execute')
      if (options.executeError) throw options.executeError
      inserted.push({
        id: SYNC_RUN_ID,
        status: 'RUNNING',
        importStatus: 'ALLEGRO_ONLY',
        rowsImported: 0,
        changedItemCount: 0,
      })
      return { runId: SYNC_RUN_ID, status: 'RUNNING', importStatus: 'ALLEGRO_ONLY' }
    },
  })

  return { calls, inserted, coordinate }
}

void describe('allegro-sync start coordination', () => {
  void it('starts a fresh run through lease, recovery and recent-run guards, with no import', async () => {
    const { calls, inserted, coordinate } = coordinatorHarness()

    const result = await coordinate()

    assert.deepEqual(calls, ['existing', 'lease', 'existing', 'recover', 'recentRun', 'execute'])
    assert.deepEqual(inserted, [{
      id: SYNC_RUN_ID,
      status: 'RUNNING',
      importStatus: 'ALLEGRO_ONLY',
      rowsImported: 0,
      changedItemCount: 0,
    }])
    assert.deepEqual(result, { runId: SYNC_RUN_ID, status: 'RUNNING', importStatus: 'ALLEGRO_ONLY' })
  })

  void it('rejects with 409 while another run is RUNNING and inserts nothing', async () => {
    const { calls, inserted, coordinate } = coordinatorHarness({
      recentRun: { id: 'active-run' },
    })

    const error = await coordinate().catch((caught: unknown) => caught)

    assert.ok(error instanceof InventoryRefreshError)
    assert.equal(error.status, 409)
    assert.match(error.message, /Recent unfinished inventory run: active-run/)
    assert.deepEqual(calls, ['existing', 'lease', 'existing', 'recover', 'recentRun'])
    assert.deepEqual(inserted, [])
  })

  void it('returns the existing MANUAL run for a duplicate start without touching the lease', async () => {
    const existingRun = { triggerType: 'MANUAL', id: SYNC_RUN_ID }
    const { calls, inserted, coordinate } = coordinatorHarness({
      existingRuns: [existingRun],
    })

    const result = await coordinate()

    assert.deepEqual(result, existingRun)
    assert.deepEqual(calls, ['existing'])
    assert.deepEqual(inserted, [])
  })

  void it('returns a run that completed during lease acquisition instead of executing twice', async () => {
    const existingRun = { triggerType: 'MANUAL', id: SYNC_RUN_ID }
    const { calls, inserted, coordinate } = coordinatorHarness({
      existingRuns: [null, existingRun],
    })

    const result = await coordinate()

    assert.deepEqual(result, existingRun)
    assert.deepEqual(calls, ['existing', 'lease', 'existing'])
    assert.deepEqual(inserted, [])
  })

  void it('rejects a runId owned by a scheduled execution with 409', async () => {
    const { calls, inserted, coordinate } = coordinatorHarness({
      existingRuns: [{ triggerType: 'SCHEDULED', id: SYNC_RUN_ID }],
    })

    const error = await coordinate().catch((caught: unknown) => caught)

    assert.ok(error instanceof InventoryRefreshError)
    assert.equal(error.status, 409)
    assert.equal(error.message, 'Run ID belongs to a scheduled execution')
    assert.deepEqual(calls, ['existing'])
    assert.deepEqual(inserted, [])
  })

  void it('does not execute when orphan recovery fails', async () => {
    const recoverError = new Error('orphan recovery failed')
    const { calls, inserted, coordinate } = coordinatorHarness({ recoverError })

    const error = await coordinate().catch((caught: unknown) => caught)

    assert.equal(error, recoverError)
    assert.deepEqual(calls, ['existing', 'lease', 'existing', 'recover'])
    assert.deepEqual(inserted, [])
  })

  void it('propagates an execute failure unchanged and does not retry', async () => {
    const executeError = new Error('cursor build failed')
    const { calls, inserted, coordinate } = coordinatorHarness({ executeError })

    const error = await coordinate().catch((caught: unknown) => caught)

    assert.equal(error, executeError)
    assert.equal(calls.filter(call => call === 'execute').length, 1)
    assert.deepEqual(inserted, [])
  })
})

/* ------------------------------------------------------------------ *
 * Slice execution and advance/resume compatibility. The allegro-only
 * begin persists importStatus ALLEGRO_ONLY plus a frozen cursor
 * before the first slice; these tests drive that exact state shape
 * through the shared slice workflow and resume classifier.
 * ------------------------------------------------------------------ */

function sliceHarness(
  advance: (cursor: InventoryRefreshCursor) => Promise<InventoryRefreshSliceRunResult>,
  initialCursor: InventoryRefreshCursor,
) {
  const persisted: InventoryRefreshState[] = []
  let leaseChecks = 0

  const run = () => executeInventoryRefreshSlice({
    trigger: 'MANUAL',
    runId: SYNC_RUN_ID,
    cursor: initialCursor,
    state: {
      status: 'RUNNING',
      importStatus: 'ALLEGRO_ONLY',
      rowsImported: 0,
      changedItemCount: 0,
      automationDetailsJson: serializeAutomationDetailsWithCursor({ version: 1, platforms: [] }, initialCursor),
      error: null,
      finishedAt: null,
    },
    assertOwned: async () => {
      leaseChecks += 1
    },
    persist: async next => {
      persisted.push({ ...next })
    },
    advance,
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  })

  return { persisted, run, leaseChecks: () => leaseChecks }
}

const successfulAllegroResult = {
  platform: 'ALLEGRO',
  accountId: 'account-1',
  outcome: 'SUCCESS' as const,
  ok: true,
  status: 204,
  details: { attempted: 2 },
}

void describe('allegro-only slice execution', () => {
  void it('completes without import and drops the cursor from the final details', async () => {
    const captured: { cursor: InventoryRefreshCursor | null } = { cursor: null }
    const { persisted, run, leaseChecks } = sliceHarness(async cursor => {
      captured.cursor = cursor
      return {
        cursor,
        done: true,
        results: [successfulAllegroResult],
        stopReason: null,
        nextAdvanceAt: 0,
        mutationAttempts: 2,
      }
    }, allegroCursor())

    const result = await run()

    assert.equal(captured.cursor?.runId, SYNC_RUN_ID)
    assert.equal(captured.cursor?.connectionId, CONNECTION_ID)
    // Ownership is checked before validation, advance and persistence.
    assert.equal(leaseChecks(), 3)
    assert.equal(result.status, 'COMPLETED')
    assert.equal(result.importStatus, 'ALLEGRO_ONLY')
    assert.equal(result.rowsImported, 0)
    assert.equal(result.changedItemCount, 0)
    assert.equal(result.advance.done, true)
    assert.equal(result.finishedAt?.toISOString(), '2026-01-01T00:00:00.000Z')

    const last = persisted[persisted.length - 1]
    assert.ok(last)
    assert.equal(last.importStatus, 'ALLEGRO_ONLY')
    assert.equal(readInventoryRefreshCursor(last.automationDetailsJson), null)
  })

  void it('keeps an unfinished slice RUNNING and resumable at its nextAdvanceAt', async () => {
    const { persisted, run } = sliceHarness(async cursor => ({
      cursor: { ...cursor, nextAdvanceAt: 5_000 },
      done: false,
      results: [successfulAllegroResult],
      stopReason: 'WRITE_BUDGET' as const,
      nextAdvanceAt: 5_000,
      mutationAttempts: 5,
    }), allegroCursor())

    const result = await run()

    assert.equal(result.status, 'RUNNING')
    assert.equal(result.finishedAt, null)
    assert.equal(result.advance.done, false)
    assert.equal(result.advance.stopReason, 'WRITE_BUDGET')
    assert.equal(result.advance.nextAdvanceAt, 5_000)

    const last = persisted[persisted.length - 1]
    assert.ok(last)
    const persistedCursor = readInventoryRefreshCursor(last.automationDetailsJson)
    assert.equal(persistedCursor?.runId, SYNC_RUN_ID)
    assert.equal(persistedCursor?.nextAdvanceAt, 5_000)
    assert.equal(persistedCursor?.lastStopReason, 'WRITE_BUDGET')

    const row = runningRow({ automationDetailsJson: last.automationDetailsJson })
    const coolingDown = classifyInventoryRefreshRun(row, 4_999)
    assert.equal(coolingDown.resumable ? null : coolingDown.reason, 'COOLDOWN')
    assert.equal(classifyInventoryRefreshRun(row, 4_999, { requireDue: false }).resumable, true)
    assert.equal(classifyInventoryRefreshRun(row, 5_000).resumable, true)
  })

  void it('keeps the persisted cursor on slice failure so the run stays resumable, not orphaned', async () => {
    const transportError = new Error('Allegro slice transport failed')
    const { persisted, run } = sliceHarness(async () => {
      throw transportError
    }, allegroCursor())

    const error = await run().catch((caught: unknown) => caught)

    assert.equal(error, transportError)
    assert.equal(persisted.length, 1)
    const last = persisted[0]
    assert.ok(last)
    assert.equal(last.status, 'RUNNING')
    assert.equal(last.finishedAt, null)
    assert.equal(last.error, null)
    assert.equal(last.importStatus, 'ALLEGRO_ONLY')

    const persistedCursor = readInventoryRefreshCursor(last.automationDetailsJson)
    assert.equal(persistedCursor?.runId, SYNC_RUN_ID)
    assert.equal(persistedCursor?.connectionId, CONNECTION_ID)

    const eligibility = classifyInventoryRefreshRun(
      runningRow({ automationDetailsJson: last.automationDetailsJson }),
      0,
    )
    assert.equal(eligibility.resumable, true)
  })
})

void describe('allegro-only advance/resume row compatibility', () => {
  void it('classifies the persisted allegro-only RUNNING row as resumable', () => {
    const eligibility = classifyInventoryRefreshRun(runningRow(), 0)

    assert.deepEqual(eligibility.resumable ? eligibility.target : null, {
      connectionId: CONNECTION_ID,
      runId: SYNC_RUN_ID,
      triggerType: 'MANUAL',
      nextAdvanceAt: null,
    })
  })

  void it('treats the cursor-less row from the insert window as not resumable', () => {
    const eligibility = classifyInventoryRefreshRun(
      runningRow({ automationDetailsJson: null }),
      0,
    )

    assert.equal(eligibility.resumable, false)
    assert.equal(eligibility.resumable ? null : eligibility.reason, 'NO_CURSOR')
  })

  void it('never resumes a cursor bound to another run', () => {
    const eligibility = classifyInventoryRefreshRun(
      runningRow({
        automationDetailsJson: serializeAutomationDetailsWithCursor(
          { version: 1, platforms: [] },
          allegroCursor({ runId: 'other-run' }),
        ),
      }),
      0,
    )

    assert.equal(eligibility.resumable, false)
    assert.equal(eligibility.resumable ? null : eligibility.reason, 'RUN_MISMATCH')
  })
})
