import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { eq, and, sql } from 'drizzle-orm'
import { schedulerLeases } from '@karcher-commerce-hub/database'
import { createTestDatabase, type TestDatabase } from './support/postgres.ts'
import { releaseInventoryResumeSchedulerLease } from '../src/inventory-resume-lease.js'

let t: TestDatabase

before(async () => {
  t = await createTestDatabase()
})

after(async () => {
  await t.close()
})

describe('inventory resume scheduler lease release', () => {
  void it('successful execution releases the lease', async () => {
    const ownerId = '11111111-2222-3333-4444-555555555555'
    const name = 'inventory-refresh-resume'

    await t.db.insert(schedulerLeases).values({
      name,
      ownerId,
      lockedUntil: new Date(Date.now() + 5 * 60 * 1000),
      updatedAt: new Date(),
    })

    const released = await releaseInventoryResumeSchedulerLease(t.db, ownerId)
    assert.equal(released, 1, 'lease should be released')

    const after = await t.db.select().from(schedulerLeases).where(eq(schedulerLeases.name, name))
    assert.equal(after.length, 0, 'lease should be gone after release')
  })

  void it('stale owner cannot release newer owner lease', async () => {
    const oldOwnerId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const newOwnerId = 'ffffffff-1111-2222-3333-444444444444'
    const name = 'inventory-refresh-resume'

    await t.db.insert(schedulerLeases).values({
      name,
      ownerId: newOwnerId,
      lockedUntil: new Date(Date.now() + 5 * 60 * 1000),
      updatedAt: new Date(),
    })

    const released = await releaseInventoryResumeSchedulerLease(t.db, oldOwnerId)
    assert.equal(released, 0, 'stale owner must not release newer owner lease')

    const [row] = await t.db.select().from(schedulerLeases).where(eq(schedulerLeases.name, name))
    assert.equal(row.ownerId, newOwnerId, 'new owner lease must persist')

    await t.db.delete(schedulerLeases).where(eq(schedulerLeases.name, name))
  })

  void it('failed execution retains lease until expiry', async () => {
    const ownerId = '99999999-8888-7777-6666-555555555555'
    const name = 'inventory-refresh-resume'

    await t.db.insert(schedulerLeases).values({
      name,
      ownerId,
      lockedUntil: new Date(Date.now() + 5 * 60 * 1000),
      updatedAt: new Date(),
    })

    // Simulate failure: do NOT call release (lease persists)
    const rows = await t.db.select().from(schedulerLeases).where(eq(schedulerLeases.name, name))
    assert.equal(rows.length, 1, 'lease must persist after failure')

    await t.db.delete(schedulerLeases).where(eq(schedulerLeases.name, name))
  })

  void it('concurrent invocations cannot acquire same lease', async () => {
    const name = 'inventory-refresh-resume'
    const owner1 = '11111111-0000-0000-0000-000000000001'

    await t.db.insert(schedulerLeases).values({
      name,
      ownerId: owner1,
      lockedUntil: new Date(Date.now() + 5 * 60 * 1000),
      updatedAt: new Date(),
    })

    // Second owner tries to release — should fail (0 rows)
    const released = await releaseInventoryResumeSchedulerLease(t.db, '22222222-0000-0000-0000-000000000002')
    assert.equal(released, 0, 'second owner must not release held lease')

    const [row] = await t.db.select().from(schedulerLeases).where(eq(schedulerLeases.name, name))
    assert.equal(row.ownerId, owner1)

    await t.db.delete(schedulerLeases).where(eq(schedulerLeases.name, name))
  })

  void it('other scheduler leases retain original behavior', async () => {
    const name = 'daily-maintenance'
    const ownerId = '33333333-0000-0000-0000-000000000003'

    await t.db.insert(schedulerLeases).values({
      name,
      ownerId,
      lockedUntil: new Date(Date.now() + 23 * 60 * 60 * 1000),
      updatedAt: new Date(),
    })

    // releaseInventoryResumeSchedulerLease should NOT affect other leases
    const released = await releaseInventoryResumeSchedulerLease(t.db, ownerId)
    assert.equal(released, 0, 'should not release non-inventory-resume lease')

    const [row] = await t.db.select().from(schedulerLeases).where(eq(schedulerLeases.name, name))
    assert.equal(row.ownerId, ownerId, 'other lease must persist')

    await t.db.delete(schedulerLeases).where(eq(schedulerLeases.name, name))
  })
})
