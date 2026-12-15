import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { before, after, describe, it } from 'node:test'

import {
  createTestDatabase,
  type TestDatabase,
} from './support/postgres.js'

import {
  persistInventoryRefreshState,
} from '../src/inventory-refresh-persistence.js'

import {
  inventoryExecutionLeaseName,
} from '../src/inventory-execution-lease.js'

import type {
  InventoryRefreshState,
} from '../src/inventory-refresh-workflow.js'

let db: TestDatabase

before(async () => {
  db = await createTestDatabase()
})

after(async () => {
  await db?.pg.close()
})

async function fixture() {
  const connectionId = randomUUID()
  const runId = randomUUID()
  const ownerId = randomUUID()
  const name = inventoryExecutionLeaseName(connectionId)

  await db.pg.query(`
    insert into data_connections (
      id, name, purpose, source_type, is_active
    ) values (
      $1, 'Persistence test', 'INVENTORY',
      'GOOGLE_SHEETS', true
    )
  `, [connectionId])

  await db.pg.query(`
    insert into data_connection_runs (
      id, connection_id, status, trigger_type,
      automation_details_json
    ) values ($1, $2, 'RUNNING', 'MANUAL', 'original')
  `, [runId, connectionId])

  await db.pg.query(`
    insert into scheduler_leases (
      name, owner_id, locked_until
    ) values ($1, $2, now() + interval '5 minutes')
  `, [name, ownerId])

  const state: InventoryRefreshState = {
    status: 'FAILED',
    importStatus: 'SUCCESS',
    rowsImported: 1,
    changedItemCount: 0,
    automationDetailsJson: 'updated',
    error: 'Inventory source safety: IMPORT_STALE',
    finishedAt: new Date(),
  }

  return {
    connectionId,
    runId,
    lease: { name, ownerId },
    state,
  }
}

async function readRun(runId: string) {
  const result = await db.pg.query(`
    select status, automation_details_json, error
    from data_connection_runs
    where id = $1
  `, [runId])

  return result.rows[0]
}

async function assertUnchanged(runId: string) {
  assert.deepEqual(await readRun(runId), {
    status: 'RUNNING',
    automation_details_json: 'original',
    error: null,
  })
}

describe('Inventory refresh fenced persistence', () => {
  it('01 permits the current lease owner', async () => {
    const f = await fixture()

    await persistInventoryRefreshState(db.db, f)

    assert.deepEqual(await readRun(f.runId), {
      status: 'FAILED',
      automation_details_json: 'updated',
      error: f.state.error,
    })
  })

  it('02 rejects a different lease owner', async () => {
    const f = await fixture()

    await assert.rejects(
      persistInventoryRefreshState(db.db, {
        ...f,
        lease: { ...f.lease, ownerId: randomUUID() },
      }),
    )

    await assertUnchanged(f.runId)
  })

  it('03 rejects an expired lease', async () => {
    const f = await fixture()

    await db.pg.query(`
      update scheduler_leases
      set locked_until = now() - interval '1 second'
      where name = $1
    `, [f.lease.name])

    await assert.rejects(
      persistInventoryRefreshState(db.db, f),
    )

    await assertUnchanged(f.runId)
  })

  it('04 rejects a missing lease', async () => {
    const f = await fixture()

    await db.pg.query(`
      delete from scheduler_leases where name = $1
    `, [f.lease.name])

    await assert.rejects(
      persistInventoryRefreshState(db.db, f),
    )

    await assertUnchanged(f.runId)
  })

  it('05 rejects a mismatched lease scope', async () => {
    const f = await fixture()

    await assert.rejects(
      persistInventoryRefreshState(db.db, {
        ...f,
        lease: {
          ...f.lease,
          name: inventoryExecutionLeaseName(randomUUID()),
        },
      }),
      /scope mismatch/,
    )

    await assertUnchanged(f.runId)
  })

  it('06 rejects a run belonging to another connection', async () => {
    const first = await fixture()
    const second = await fixture()

    await assert.rejects(
      persistInventoryRefreshState(db.db, {
        ...first,
        runId: second.runId,
      }),
    )

    await assertUnchanged(first.runId)
    await assertUnchanged(second.runId)
  })

  it('07 cannot overwrite a completed run', async () => {
    const f = await fixture()

    await db.pg.query(`
      update data_connection_runs
      set status = 'COMPLETED', finished_at = now()
      where id = $1
    `, [f.runId])

    await assert.rejects(
      persistInventoryRefreshState(db.db, f),
    )

    assert.deepEqual(await readRun(f.runId), {
      status: 'COMPLETED',
      automation_details_json: 'original',
      error: null,
    })
  })

  it('08 permits progress followed by finalization', async () => {
    const f = await fixture()

    await persistInventoryRefreshState(db.db, {
      ...f,
      state: {
        ...f.state,
        status: 'RUNNING',
        error: null,
        finishedAt: null,
      },
    })

    await persistInventoryRefreshState(db.db, f)

    assert.equal(
      (await readRun(f.runId))?.status,
      'FAILED',
    )
  })

  it('09 rejects writes after lease ownership changes', async () => {
    const f = await fixture()

    await db.pg.query(`
      update scheduler_leases
      set owner_id = $2
      where name = $1
    `, [f.lease.name, randomUUID()])

    await assert.rejects(
      persistInventoryRefreshState(db.db, f),
    )

    await assertUnchanged(f.runId)
  })

  it('10 rejects repeated finalization', async () => {
    const f = await fixture()

    await persistInventoryRefreshState(db.db, f)

    const finalized = await readRun(f.runId)

    await assert.rejects(
      persistInventoryRefreshState(db.db, {
        ...f,
        state: {
          ...f.state,
          error: 'Unexpected overwrite',
        },
      }),
    )

    assert.deepEqual(await readRun(f.runId), finalized)
  })
})
