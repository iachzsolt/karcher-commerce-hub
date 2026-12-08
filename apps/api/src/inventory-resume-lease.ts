import { and, eq } from 'drizzle-orm'
import { schedulerLeases } from '@karcher-commerce-hub/database'

/**
 * Release the inventory refresh resume scheduler lease.
 *
 * Conditional on ownerId: a stale executor can never release a newer
 * owner's lease. Returns the number of rows deleted (0 if stale owner,
 * 1 if released).
 */
export async function releaseInventoryResumeSchedulerLease(
  database: ReturnType<typeof import('@karcher-commerce-hub/database').createDatabase>,
  ownerId: string,
): Promise<number> {
  const released = await database
    .delete(schedulerLeases)
    .where(
      and(
        eq(schedulerLeases.name, 'inventory-refresh-resume'),
        eq(schedulerLeases.ownerId, ownerId),
      ),
    )
    .returning({ ownerId: schedulerLeases.ownerId })

  return released.length
}
