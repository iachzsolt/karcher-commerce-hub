import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  evaluateInventoryRefreshSource,
  INVENTORY_REFRESH_SOURCE_MAX_AGE_MS,
  type InventoryRefreshSourceEvidence,
} from '../src/inventory-refresh-source-safety.js'
import { requiresInventoryDispatchGuard } from '../src/inventory-refresh-dispatch-safety.js'

const now = Date.parse('2026-12-15T08:00:00Z')

function evidence(
  overrides: Partial<InventoryRefreshSourceEvidence> = {},
): InventoryRefreshSourceEvidence {
  return {
    connectionActive: true,
    connectionPurpose: 'INVENTORY',
    latestImportId: 'import-1',
    latestImportStatus: 'SUCCESS',
    latestImportStartedAt: '2026-12-15T07:50:00Z',
    latestImportFinishedAt: '2026-12-15T07:55:00Z',
    rowsImported: 5995,
    sourceSnapshotId: 'snapshot-1',
    snapshotComplete: true,
    expectedSnapshotId: 'snapshot-1',
    ...overrides,
  }
}

function evaluate(
  overrides: Partial<InventoryRefreshSourceEvidence> = {},
) {
  return evaluateInventoryRefreshSource(evidence(overrides), now)
}

describe('Inventory automation dispatch context classification', () => {
  it('keeps ordinary manual requests outside the automation guard', () => {
    assert.equal(requiresInventoryDispatchGuard({}), false)
  })

  it('requires the guard for SLICED execution without other context fields', () => {
    assert.equal(requiresInventoryDispatchGuard({ executionMode: 'SLICED' }), true)
  })

  it('requires the guard when any automation identity field is present', () => {
    assert.equal(requiresInventoryDispatchGuard({ runId: 'run-1' }), true)
    assert.equal(requiresInventoryDispatchGuard({ sourceSnapshotId: 'snapshot-1' }), true)
    assert.equal(requiresInventoryDispatchGuard({
      executionLease: { name: 'inventory-refresh:connection-1', ownerId: 'owner-1' },
    }), true)
  })
})

describe('Inventory refresh source safety', () => {
  it('01 accepts a fresh complete SUCCESS import', () => {
    assert.deepEqual(evaluate(), {
      ok: true,
      snapshotId: 'snapshot-1',
      importId: 'import-1',
    })
  })

  it('02 accepts verified NO_CHANGE with the same snapshot', () => {
    assert.deepEqual(evaluate({
      latestImportId: 'import-2',
      latestImportStatus: 'NO_CHANGE',
    }), {
      ok: true,
      snapshotId: 'snapshot-1',
      importId: 'import-2',
    })
  })

  it('03 rejects an inactive connection', () => {
    assert.deepEqual(evaluate({
      connectionActive: false,
    }), { ok: false, reason: 'INVALID_CONNECTION' })
  })

  it('04 rejects a non-inventory connection', () => {
    assert.deepEqual(evaluate({
      connectionPurpose: 'PRICE',
    }), { ok: false, reason: 'INVALID_CONNECTION' })
  })

  for (const status of ['FAILED', 'RUNNING', null]) {
    it(`rejects import status ${status}`, () => {
      assert.deepEqual(evaluate({
        latestImportStatus: status,
      }), { ok: false, reason: 'IMPORT_NOT_COMPLETE' })
    })
  }

  it('08 rejects a missing import ID', () => {
    assert.deepEqual(evaluate({
      latestImportId: null,
    }), { ok: false, reason: 'IMPORT_NOT_COMPLETE' })
  })

  for (const rows of [0, -1, 0.5, NaN, Infinity]) {
    it(`rejects invalid row count ${rows}`, () => {
      assert.deepEqual(evaluate({
        rowsImported: rows,
      }), { ok: false, reason: 'IMPORT_NOT_COMPLETE' })
    })
  }

  it('14 rejects a missing completion timestamp', () => {
    assert.deepEqual(evaluate({
      latestImportFinishedAt: null,
    }), { ok: false, reason: 'INVALID_IMPORT_TIMESTAMP' })
  })

  it('15 rejects a malformed start timestamp', () => {
    assert.deepEqual(evaluate({
      latestImportStartedAt: 'invalid',
    }), { ok: false, reason: 'INVALID_IMPORT_TIMESTAMP' })
  })

  it('16 rejects completion before import start', () => {
    assert.deepEqual(evaluate({
      latestImportStartedAt: '2026-12-15T07:56:00Z',
    }), { ok: false, reason: 'INVALID_IMPORT_TIMESTAMP' })
  })

  it('17 rejects completion in the future', () => {
    assert.deepEqual(evaluate({
      latestImportFinishedAt: '2026-12-15T08:01:00Z',
    }), { ok: false, reason: 'INVALID_IMPORT_TIMESTAMP' })
  })

  it('18 accepts the exact freshness boundary', () => {
    const finishedAt = now - INVENTORY_REFRESH_SOURCE_MAX_AGE_MS

    assert.equal(evaluate({
      latestImportStartedAt:
        new Date(finishedAt - 1000).toISOString(),
      latestImportFinishedAt:
        new Date(finishedAt).toISOString(),
    }).ok, true)
  })

  it('19 rejects an import one millisecond beyond the boundary', () => {
    const finishedAt =
      now - INVENTORY_REFRESH_SOURCE_MAX_AGE_MS - 1

    assert.deepEqual(evaluate({
      latestImportStartedAt:
        new Date(finishedAt - 1000).toISOString(),
      latestImportFinishedAt:
        new Date(finishedAt).toISOString(),
    }), { ok: false, reason: 'IMPORT_STALE' })
  })

  it('20 rejects an incomplete snapshot', () => {
    assert.deepEqual(evaluate({
      snapshotComplete: false,
    }), { ok: false, reason: 'SNAPSHOT_INCOMPLETE' })
  })

  it('21 rejects a missing source snapshot', () => {
    assert.deepEqual(evaluate({
      sourceSnapshotId: null,
    }), { ok: false, reason: 'SNAPSHOT_INCOMPLETE' })
  })

  it('22 rejects an unbound cursor', () => {
    assert.deepEqual(evaluate({
      expectedSnapshotId: null,
    }), { ok: false, reason: 'SNAPSHOT_BINDING_MISSING' })
  })

  it('23 rejects a changed snapshot', () => {
    assert.deepEqual(evaluate({
      sourceSnapshotId: 'snapshot-2',
    }), { ok: false, reason: 'SNAPSHOT_CHANGED' })
  })

  it('24 rejects an unverified NO_CHANGE chain', () => {
    assert.deepEqual(evaluate({
      latestImportStatus: 'NO_CHANGE',
      snapshotComplete: false,
    }), { ok: false, reason: 'SNAPSHOT_INCOMPLETE' })
  })

  it('25 rejects an invalid clock', () => {
    assert.deepEqual(
      evaluateInventoryRefreshSource(evidence(), NaN),
      { ok: false, reason: 'INVALID_IMPORT_TIMESTAMP' },
    )
  })
})
