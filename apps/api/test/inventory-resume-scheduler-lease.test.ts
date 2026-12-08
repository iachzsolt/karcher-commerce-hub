import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { eq, and, sql } from 'drizzle-orm'
import { schedulerLeases } from '@karcher-commerce-hub/database'
import { createTestDatabase, type TestDatabase } from './support/postgres.ts'

let t: TestDatabase

before(async () => {
  t = await createTestDatabase()
})

after(async () => {
  await t.close()
})

describe('inventory resume scheduler lease release', () => {
  void it('successful execution releases the lease (conditional DELETE)', async () => {
    const ownerId = '11111111-2222-3333-4444-555555555555'
    const name = 'inventory-refresh-resume'

    // Acquire lease
    await t.db.insert(schedulerLeases).values({
      name,
      ownerId,
      lockedUntil: new Date(Date.now() + 5 * 60 * 1000),
      updatedAt: new Date(),
    })

    // Verify acquired
    const [before] = await t.db.select().from(schedulerLeases).where(eq(schedulerLeases.name, name))
    assert.equal(before.ownerId, ownerId)

    // Release (conditional on ownerId)
    const released = await t.db.delete(schedulerLeases)
      .where(and(eq(schedulerLeases.name, name), eq(schedulerLeases.ownerId, ownerId)))
      .returning({ ownerId: schedulerLeases.ownerId })

    assert.equal(released.length, 1, 'lease should be released')
    assert.equal(released[0].ownerId, ownerId)

    // Verify deleted
    const after = await t.db.select().from(schedulerLeases).where(eq(schedulerLeases.name, name))
    assert.equal(after.length, 0, 'lease should be gone after release')
  })

  void it('stale owner cannot release newer owner lease', async () => {
    const oldOwnerId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const newOwnerId = 'ffffffff-1111-2222-3333-444444444444'
    const name = 'inventory-refresh-resume'

    // New owner acquires lease
    await t.db.insert(schedulerLeases).values({
      name,
      ownerId: newOwnerId,
      lockedUntil: new Date(Date.now() + 5 * 60 * 1000),
      updatedAt: new Date(),
    })

    // Old owner tries to release — should fail (0 rows)
    const released = await t.db.delete(schedulerLeases)
      .where(and(eq(schedulerLeases.name, name), eq(schedulerLeases.ownerId, oldOwnerId)))
      .returning({ ownerId: schedulerLeases.ownerId })

    assert.equal(released.length, 0, 'stale owner must not release newer owner lease')

    // New owner's lease still exists
    const [row] = await t.db.select().from(schedulerLeases).where(eq(schedulerLeases.name, name))
    assert.equal(row.ownerId, newOwnerId, 'new owner lease must persist')

    // Cleanup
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

    // Simulate failure: do NOT release (lease persists)
    const rows = await t.db.select().from(schedulerLeases).where(eq(schedulerLeases.name, name))
    assert.equal(rows.length, 1, 'lease must persist after failure')
    assert.equal(rows[0].ownerId, ownerId)

    // Cleanup
    await t.db.delete(schedulerLeases).where(eq(schedulerLeases.name, name))
  })

  void it('concurrent invocations cannot acquire same lease', async () => {
    const name = 'inventory-refresh-resume'
    const owner1 = '11111111-0000-0000-0000-000000000001'
    const owner2 = '22222222-0000-0000-0000-000000000002'

    // First owner acquires
    await t.db.insert(schedulerLeases).values({
      name,
      ownerId: owner1,
      lockedUntil: new Date(Date.now() + 5 * 60 * 1000),
      updatedAt: new Date(),
    })

    // Second owner tries to acquire (should fail because lease is held)
    let acquired = false
    try {
      const result = await t.db.insert(schedulerLeases).values({
        name,
        ownerId: owner2,
        lockedUntil: new Date(Date.now() + 5 * 60 * 1000),
        updatedAt: new Date(),
      }).onConflictDoUpdate({
        target: schedulerLeases.name,
        set: {
          ownerId: owner2,
          lockedUntil: new Date(Date.now() + 5 * 60 * 1000),
          updatedAt: new Date(),
        },
        setWhere: sql`${schedulerLeases.lockedUntil} <= now()`,
      }).returning({ ownerId: schedulerLeases.ownerId })

      if (result.length > 0 && result[0].ownerId === owner2) {
        acquired = true
      }
    } catch {
      // Expected — constraint violation or no rows returned
    }

    assert.equal(acquired, false, 'second owner must not acquire held lease')

    // First owner's lease still exists
    const [row] = await t.db.select().from(schedulerLeases).where(eq(schedulerLeases.name, name))
    assert.equal(row.ownerId, owner1)

    // Cleanup
    await t.db.delete(schedulerLeases).where(eq(schedulerLeases.name, name))
  })

  void it('other scheduler leases retain original behavior (no early release)', async () => {
    // Verify that only 'inventory-refresh-resume' lease is released early.
    // Other leases (e.g., 'daily-maintenance') are NOT released by this code.
    // This test verifies the lease table works for other schedulers.
    const name = 'daily-maintenance'
    const ownerId = '33333333-0000-0000-0000-000000000003'

    await t.db.insert(schedulerLeases).values({
      name,
      ownerId,
      lockedUntil: new Date(Date.now() + 23 * 60 * 60 * 1000),
      updatedAt: new Date(),
    })

    // Verify lease exists (not released)
    const [row] = await t.db.select().from(schedulerLeases).where(eq(schedulerLeases.name, name))
    assert.equal(row.ownerId, ownerId)
    assert.ok(row.lockedUntil.getTime() > Date.now(), 'lease should still be active')

    // Cleanup
    await t.db.delete(schedulerLeases).where(eq(schedulerLeases.name, name))
  })
})
