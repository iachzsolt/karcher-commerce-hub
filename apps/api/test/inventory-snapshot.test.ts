import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateInventorySnapshot } from '../src/inventory-snapshot.js'

const connection = { id: 'conn-1', purpose: 'INVENTORY', isActive: true }
const run = {
  id: 'run-1',
  connectionId: 'conn-1',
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
const items = [
  { sku: 'SKU1', stock: 5, sourceStockValue: '5', normalizedToZero: false, observedAt: '2026-01-01T00:00:00.000Z', connectionId: 'conn-1', lastImportRunId: 'run-1' },
  { sku: 'SKU2', stock: 0, sourceStockValue: '0', normalizedToZero: true, observedAt: '2026-01-01T00:00:00.000Z', connectionId: 'conn-1', lastImportRunId: 'run-1' },
]

test('valid successful snapshot', () => {
  const r = validateInventorySnapshot({ connection, latestRun: run, items })
  assert.equal(r.ok, true)
  if (r.ok) assert.equal(r.snapshot.items.length, 2)
})

test('empty snapshot is valid', () => {
  const emptyRun = { ...run, rowsRead: 0, rowsImported: 0, changedItemCount: 0 }
  const r = validateInventorySnapshot({ connection, latestRun: emptyRun, items: [] })
  assert.equal(r.ok, true)
})

test('NO_CHANGE scenario keeps previous SUCCESS run valid', () => {
  const r = validateInventorySnapshot({ connection, latestRun: run, items })
  assert.equal(r.ok, true)
})

test('missing snapshot rejected', () => {
  const r = validateInventorySnapshot({ connection, latestRun: null, items: [] })
  assert.equal(r.ok, false)
  if (!r.ok) assert.equal(r.reason, 'NO_SUCCESSFUL_SNAPSHOT')
})

test('invalid run status rejected', () => {
  const r = validateInventorySnapshot({ connection, latestRun: { ...run, status: 'FAILED' }, items })
  assert.equal(r.ok, false)
  if (!r.ok) assert.equal(r.reason, 'NO_SUCCESSFUL_SNAPSHOT')
})

test('connection mismatch rejected', () => {
  const r = validateInventorySnapshot({ connection, latestRun: { ...run, connectionId: 'other' }, items })
  assert.equal(r.ok, false)
  if (!r.ok) assert.equal(r.reason, 'RUN_CONNECTION_MISMATCH')
})

test('item connection mismatch rejected', () => {
  const bad = [{ ...items[0], connectionId: 'other' }, items[1]]
  const r = validateInventorySnapshot({ connection, latestRun: run, items: bad })
  assert.equal(r.ok, false)
  if (!r.ok) assert.equal(r.reason, 'ITEM_CONNECTION_MISMATCH')
})

test('item run mismatch rejected', () => {
  const bad = [{ ...items[0], lastImportRunId: 'other' }, items[1]]
  const r = validateInventorySnapshot({ connection, latestRun: run, items: bad })
  assert.equal(r.ok, false)
  if (!r.ok) assert.equal(r.reason, 'ITEM_RUN_MISMATCH')
})

test('row count mismatch rejected', () => {
  const r = validateInventorySnapshot({ connection, latestRun: run, items: [items[0]] })
  assert.equal(r.ok, false)
  if (!r.ok) assert.equal(r.reason, 'ROW_COUNT_MISMATCH')
})

test('inactive connection rejected', () => {
  const r = validateInventorySnapshot({ connection: { ...connection, isActive: false }, latestRun: run, items })
  assert.equal(r.ok, false)
  if (!r.ok) assert.equal(r.reason, 'CONNECTION_INACTIVE')
})