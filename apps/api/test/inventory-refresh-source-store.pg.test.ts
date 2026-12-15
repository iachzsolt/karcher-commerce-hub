import {
  validateInventoryDispatch,
  type InventoryDispatchScope,
} from '../src/inventory-refresh-dispatch-safety.js'

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, it } from 'node:test'

import {
  createTestDatabase,
  type TestDatabase,
} from './support/postgres.js'

import {
  validateInventoryRefreshSource,
} from '../src/inventory-refresh-source-store.js'

let db: TestDatabase

before(async () => {
  db = await createTestDatabase()
})

after(async () => {
  await db?.pg.close()
})

async function fixture() {
  const connectionId = randomUUID()
  const snapshotId = randomUUID()

  await db.pg.query(`
    insert into data_connections (
      id, name, purpose, source_type, is_active
    ) values (
      $1, 'Source safety test', 'INVENTORY',
      'GOOGLE_SHEETS', true
    )
  `, [connectionId])

  await db.pg.query(`
    insert into inventory_import_runs (
      id, connection_id, status,
      rows_read, rows_imported, source_fingerprint,
      started_at, finished_at
    ) values (
      $1, $2, 'SUCCESS', 1, 1, 'fingerprint-a',
      now() - interval '5 minutes',
      now() - interval '4 minutes'
    )
  `, [snapshotId, connectionId])

  await db.pg.query(`
    insert into inventory_source_items (
      connection_id, sku, stock,
      last_import_run_id, observed_at
    ) values ($1, 'TEST-SKU', 10, $2, now())
  `, [connectionId, snapshotId])

  return { connectionId, snapshotId }
}

describe('Inventory refresh source store', () => {
  it('01 accepts a fresh bound snapshot', async () => {
    const f = await fixture()

    assert.deepEqual(
      await validateInventoryRefreshSource(
        db.db, f.connectionId, f.snapshotId,
      ),
      {
        ok: true,
        snapshotId: f.snapshotId,
        importId: f.snapshotId,
      },
    )
  })

  it('02 rejects an unknown connection', async () => {
    assert.deepEqual(
      await validateInventoryRefreshSource(
        db.db, randomUUID(), randomUUID(),
      ),
      { ok: false, reason: 'INVALID_CONNECTION' },
    )
  })

  it('03 rejects an inactive connection', async () => {
    const f = await fixture()

    await db.pg.query(`
      update data_connections
      set is_active = false where id = $1
    `, [f.connectionId])

    assert.deepEqual(
      await validateInventoryRefreshSource(
        db.db, f.connectionId, f.snapshotId,
      ),
      { ok: false, reason: 'INVALID_CONNECTION' },
    )
  })

  it('04 rejects a stale import', async () => {
    const f = await fixture()

    await db.pg.query(`
      update inventory_import_runs
      set started_at = now() - interval '62 minutes',
          finished_at = now() - interval '61 minutes'
      where id = $1
    `, [f.snapshotId])

    assert.deepEqual(
      await validateInventoryRefreshSource(
        db.db, f.connectionId, f.snapshotId,
      ),
      { ok: false, reason: 'IMPORT_STALE' },
    )
  })

  it('05 rejects a different snapshot binding', async () => {
    const f = await fixture()

    assert.deepEqual(
      await validateInventoryRefreshSource(
        db.db, f.connectionId, randomUUID(),
      ),
      { ok: false, reason: 'SNAPSHOT_CHANGED' },
    )
  })

  it('06 rejects a legacy cursor without binding', async () => {
    const f = await fixture()

    assert.deepEqual(
      await validateInventoryRefreshSource(
        db.db, f.connectionId, null,
      ),
      { ok: false, reason: 'SNAPSHOT_BINDING_MISSING' },
    )
  })

  it('07 rejects an incomplete snapshot', async () => {
    const f = await fixture()

    await db.pg.query(`
      delete from inventory_source_items
      where connection_id = $1
    `, [f.connectionId])

    assert.deepEqual(
      await validateInventoryRefreshSource(
        db.db, f.connectionId, f.snapshotId,
      ),
      { ok: false, reason: 'SNAPSHOT_INCOMPLETE' },
    )
  })

  it('08 accepts NO_CHANGE bound to the original snapshot', async () => {
    const f = await fixture()
    const importId = randomUUID()

    await db.pg.query(`
      insert into inventory_import_runs (
        id, connection_id, status,
        rows_read, rows_imported, source_fingerprint,
        started_at, finished_at
      ) values (
        $1, $2, 'NO_CHANGE', 1, 1, 'fingerprint-a',
        now() - interval '2 minutes',
        now() - interval '1 minute'
      )
    `, [importId, f.connectionId])

    assert.deepEqual(
      await validateInventoryRefreshSource(
        db.db, f.connectionId, f.snapshotId,
      ),
      {
        ok: true,
        snapshotId: f.snapshotId,
        importId,
      },
    )
  })

  it('09 rejects a newer failed import', async () => {
    const f = await fixture()

    await db.pg.query(`
      insert into inventory_import_runs (
        id, connection_id, status,
        rows_read, rows_imported,
        started_at, finished_at
      ) values (
        $1, $2, 'FAILED', 0, 0,
        now() - interval '2 minutes',
        now() - interval '1 minute'
      )
    `, [randomUUID(), f.connectionId])

    assert.deepEqual(
      await validateInventoryRefreshSource(
        db.db, f.connectionId, f.snapshotId,
      ),
      { ok: false, reason: 'IMPORT_NOT_COMPLETE' },
    )
  })

  it('10 keeps independent connections isolated', async () => {
    const first = await fixture()
    const second = await fixture()

    assert.equal(
      (await validateInventoryRefreshSource(
        db.db, first.connectionId, first.snapshotId,
      )).ok,
      true,
    )

    assert.deepEqual(
      await validateInventoryRefreshSource(
        db.db, first.connectionId, second.snapshotId,
      ),
      { ok: false, reason: 'SNAPSHOT_CHANGED' },
    )
  })
})

describe('Inventory dispatch scope safety', () => {
  function scope(connectionId = randomUUID()): InventoryDispatchScope {
    return {
      connectionId,
      runId: randomUUID(),
      sourceSnapshotId: randomUUID(),
      accountId: randomUUID(),
      listingId: randomUUID(),
      executionLease: {
        name: `inventory-refresh:${connectionId}`,
        ownerId: randomUUID(),
      },
    }
  }

  it('rejects malformed identifiers', async () => {
    for (const field of [
      'connectionId',
      'runId',
      'sourceSnapshotId',
      'accountId',
      'listingId',
    ] as const) {
      assert.equal(
        await validateInventoryDispatch(db.db, {
          ...scope(),
          [field]: 'invalid',
        }),
        'INVENTORY_DISPATCH_SCOPE_INVALID',
      )
    }
  })

  it('rejects a lease belonging to another connection', async () => {
    const s = scope()

    s.executionLease.name = `inventory-refresh:${randomUUID()}`

    assert.equal(
      await validateInventoryDispatch(db.db, s),
      'INVENTORY_DISPATCH_LEASE_INVALID',
    )
  })

  it('rejects a malformed lease owner', async () => {
    const s = scope()
    s.executionLease.ownerId = 'invalid'

    assert.equal(
      await validateInventoryDispatch(db.db, s),
      'INVENTORY_DISPATCH_LEASE_INVALID',
    )
  })

  it('rejects a missing execution lease in the database', async () => {
    await assert.rejects(
      () => validateInventoryDispatch(db.db, scope()),
      /Inventory execution lease lost/,
    )
  })

  it('rejects an expired execution lease', async () => {
    const s = scope()

    await db.pg.query(`
      insert into scheduler_leases (
        name, owner_id, locked_until
      ) values ($1, $2, now() - interval '1 minute')
    `, [
      s.executionLease.name,
      s.executionLease.ownerId,
    ])

    await assert.rejects(
      () => validateInventoryDispatch(db.db, s),
      /Inventory execution lease lost/,
    )
  })

  it('rejects a lease held by another executor', async () => {
    const s = scope()

    await db.pg.query(`
      insert into scheduler_leases (
        name, owner_id, locked_until
      ) values ($1, $2, now() + interval '10 minutes')
    `, [
      s.executionLease.name,
      randomUUID(),
    ])

    await assert.rejects(
      () => validateInventoryDispatch(db.db, s),
      /Inventory execution lease lost/,
    )
  })

  it('rejects an unknown run even with a valid lease', async () => {
    const f = await fixture()
    const s = scope(f.connectionId)
    s.sourceSnapshotId = f.snapshotId

    await db.pg.query(`
      insert into scheduler_leases (
        name, owner_id, locked_until
      ) values ($1, $2, now() + interval '10 minutes')
    `, [
      s.executionLease.name,
      s.executionLease.ownerId,
    ])

    assert.equal(
      await validateInventoryDispatch(db.db, s),
      'INVENTORY_DISPATCH_RUN_NOT_ACTIVE',
    )
  })
})

describe('Inventory dispatch full validation', () => {
  async function dispatchFixture() {
    const f = await fixture()

    const s: InventoryDispatchScope = {
      connectionId: f.connectionId,
      sourceSnapshotId: f.snapshotId,
      runId: randomUUID(),
      accountId: randomUUID(),
      listingId: randomUUID(),
      executionLease: {
        name: `inventory-refresh:${f.connectionId}`,
        ownerId: randomUUID(),
      },
    }

    const plan = {
      kind: 'ALLEGRO',
      accountId: s.accountId,
      historyGroupId: randomUUID(),
      batches: [[s.listingId], [randomUUID()]],
      batchIndex: 0,
      completedListingIds: [] as string[],
      partial: {},
      completedBatches: [],
      skippedReason: null,
    }

    const cursor = {
      version: 1,
      runId: s.runId,
      connectionId: s.connectionId,
      sourceSnapshotId: s.sourceSnapshotId as string | undefined,
      phase: 'AUTOMATION',
      planIndex: 0,
      plans: [plan],
      nextAdvanceAt: null,
      lastStopReason: null,
    }

    await db.pg.query(`
      insert into data_connection_runs (
        id, connection_id, status, trigger_type,
        automation_details_json
      ) values ($1, $2, 'RUNNING', 'MANUAL', $3)
    `, [
      s.runId,
      s.connectionId,
      JSON.stringify({
        version: 1,
        platforms: [],
        cursor,
      }),
    ])

    await db.pg.query(`
      insert into scheduler_leases (
        name, owner_id, locked_until
      ) values ($1, $2, now() + interval '10 minutes')
    `, [
      s.executionLease.name,
      s.executionLease.ownerId,
    ])

    async function saveCursor() {
      await db.pg.query(`
        update data_connection_runs
        set automation_details_json = $2
        where id = $1
      `, [
        s.runId,
        JSON.stringify({
          version: 1,
          platforms: [],
          cursor,
        }),
      ])
    }

    return {
      s,
      cursor,
      plan,
      saveCursor,
      validate: () => validateInventoryDispatch(db.db, s),
    }
  }

  it('01 accepts a valid active dispatch scope', async () => {
    const f = await dispatchFixture()
    assert.equal(await f.validate(), null)
  })

  it('02 rejects a terminal run', async () => {
    const f = await dispatchFixture()

    await db.pg.query(`
      update data_connection_runs
      set status = 'FAILED'
      where id = $1
    `, [f.s.runId])

    assert.equal(
      await f.validate(),
      'INVENTORY_DISPATCH_RUN_NOT_ACTIVE',
    )
  })

  it('03 rejects a cursor belonging to another run', async () => {
    const f = await dispatchFixture()

    f.cursor.runId = randomUUID()
    await f.saveCursor()

    assert.equal(
      await f.validate(),
      'INVENTORY_DISPATCH_CURSOR_INVALID',
    )
  })

  it('04 rejects a cursor belonging to another connection', async () => {
    const f = await dispatchFixture()

    f.cursor.connectionId = randomUUID()
    await f.saveCursor()

    assert.equal(
      await f.validate(),
      'INVENTORY_DISPATCH_CURSOR_INVALID',
    )
  })

  it('05 rejects an account outside the active plan', async () => {
    const f = await dispatchFixture()

    f.s.accountId = randomUUID()

    assert.equal(
      await f.validate(),
      'INVENTORY_DISPATCH_ACCOUNT_MISMATCH',
    )
  })

  it('06 rejects a listing in a future batch', async () => {
    const f = await dispatchFixture()

    f.s.listingId = f.plan.batches[1][0]

    assert.equal(
      await f.validate(),
      'INVENTORY_DISPATCH_LISTING_OUTSIDE_BATCH',
    )
  })

  it('07 rejects an already completed listing', async () => {
    const f = await dispatchFixture()

    f.plan.completedListingIds.push(f.s.listingId)
    await f.saveCursor()

    assert.equal(
      await f.validate(),
      'INVENTORY_DISPATCH_LISTING_ALREADY_COMPLETED',
    )
  })

  it('08 rejects a cursor without a snapshot binding', async () => {
    const f = await dispatchFixture()

    f.cursor.sourceSnapshotId = undefined
    await f.saveCursor()

    assert.equal(
      await f.validate(),
      'INVENTORY_DISPATCH_SNAPSHOT_MISSING',
    )
  })

  it('09 rejects a different requested snapshot', async () => {
    const f = await dispatchFixture()

    f.s.sourceSnapshotId = randomUUID()

    assert.equal(
      await f.validate(),
      'INVENTORY_DISPATCH_SNAPSHOT_MISMATCH',
    )
  })

  it('10 rejects stale inventory evidence', async () => {
    const f = await dispatchFixture()

    await db.pg.query(`
      update inventory_import_runs
      set started_at = now() - interval '62 minutes',
          finished_at = now() - interval '61 minutes'
      where id = $1
    `, [f.s.sourceSnapshotId])

    assert.equal(
      await f.validate(),
      'INVENTORY_SOURCE_IMPORT_STALE',
    )
  })

  it('11 accepts NO_CHANGE on the original snapshot', async () => {
    const f = await dispatchFixture()

    await db.pg.query(`
      insert into inventory_import_runs (
        id, connection_id, status,
        rows_read, rows_imported, source_fingerprint,
        started_at, finished_at
      ) values (
        $1, $2, 'NO_CHANGE', 1, 1, 'fingerprint-a',
        now() - interval '2 minutes',
        now() - interval '1 minute'
      )
    `, [randomUUID(), f.s.connectionId])

    assert.equal(await f.validate(), null)
  })

  it('12 rejects a newly replaced source snapshot', async () => {
    const f = await dispatchFixture()
    const newSnapshotId = randomUUID()

    await db.pg.query(`
      insert into inventory_import_runs (
        id, connection_id, status,
        rows_read, rows_imported, source_fingerprint,
        started_at, finished_at
      ) values (
        $1, $2, 'SUCCESS', 1, 1, 'fingerprint-b',
        now() - interval '2 minutes',
        now() - interval '1 minute'
      )
    `, [newSnapshotId, f.s.connectionId])

    await db.pg.query(`
      update inventory_source_items
      set last_import_run_id = $2,
          stock = 0,
          observed_at = now()
      where connection_id = $1
    `, [f.s.connectionId, newSnapshotId])

    assert.equal(
      await f.validate(),
      'INVENTORY_SOURCE_SNAPSHOT_CHANGED',
    )
  })

  it('13 measures source validation across a synthetic 6000-item, 240-batch portfolio', async () => {
    const f = await dispatchFixture()

    await db.pg.query(`
      delete from inventory_source_items
      where connection_id = $1
    `, [f.s.connectionId])

    await db.pg.query(`
      update inventory_import_runs
      set rows_read = 6000,
          rows_imported = 6000
      where id = $1
    `, [f.s.sourceSnapshotId])

    await db.pg.query(`
      insert into inventory_source_items (
        connection_id, sku, stock, last_import_run_id
      )
      select
        $1,
        'PERF-SKU-' || lpad(i::text, 4, '0'),
        (i % 20),
        $2
      from generate_series(1, 6000) i
    `, [f.s.connectionId, f.s.sourceSnapshotId])

    f.plan.batches = Array.from({ length: 240 }, (_, batchIndex) =>
      Array.from({ length: 25 }, (_, itemIndex) =>
        batchIndex === 0 && itemIndex === 0
          ? f.s.listingId
          : randomUUID(),
      ),
    )
    f.plan.batchIndex = 0
    await f.saveCursor()

    const startedAt = performance.now()
    for (let batchIndex = 0; batchIndex < f.plan.batches.length; batchIndex += 1) {
      f.plan.batchIndex = batchIndex
      f.s.listingId = f.plan.batches[batchIndex][0]
      await f.saveCursor()
      assert.equal(await f.validate(), null)
    }
    const elapsedMs = performance.now() - startedAt

    console.info('Synthetic PGlite 6000-item/240-batch source guard measurement', {
      elapsedMs: Number(elapsedMs.toFixed(1)),
      validations: 240,
      averageMs: Number((elapsedMs / 240).toFixed(1)),
    })
  })
})
