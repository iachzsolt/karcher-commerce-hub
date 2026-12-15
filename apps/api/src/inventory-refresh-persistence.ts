import { sql } from 'drizzle-orm'
import type { createDatabase } from '@karcher-commerce-hub/database'
import type { InventoryRefreshState } from './inventory-refresh-workflow.js'
import { inventoryExecutionLeaseName } from './inventory-execution-lease.js'

type Database = ReturnType<typeof createDatabase>

export async function persistInventoryRefreshState(
  database: Database,
  input: {
    connectionId: string
    runId: string
    lease: {
      name: string
      ownerId: string
    }
    state: InventoryRefreshState
  },
): Promise<void> {
  const { connectionId, runId, lease, state } = input

  if (lease.name !== inventoryExecutionLeaseName(connectionId)) {
    throw new Error('Inventory persistence lease scope mismatch')
  }

  const results = await database.batch([
    database.execute(sql`
      with acquired_lease as materialized (
        select name
        from scheduler_leases
        where name = ${lease.name}
          and owner_id = ${lease.ownerId}::uuid
          and locked_until > clock_timestamp()
        for update
      ),
      acquired_run as materialized (
        select id
        from data_connection_runs
        where id = ${runId}::uuid
          and connection_id = ${connectionId}::uuid
          and status = 'RUNNING'
          and exists (select 1 from acquired_lease)
        for update
      )
      select
        1 / (select count(*)::integer from acquired_lease) as lease_guard,
        1 / (select count(*)::integer from acquired_run) as run_guard
    `),
    database.execute(sql`
      with locked_lease as materialized (
        select name
        from scheduler_leases
        where name = ${lease.name}
          and owner_id = ${lease.ownerId}::uuid
          and locked_until > clock_timestamp()
        for update
      ),
      locked_run as materialized (
        select id
        from data_connection_runs
        where id = ${runId}::uuid
          and connection_id = ${connectionId}::uuid
          and status = 'RUNNING'
          and exists (select 1 from locked_lease)
        for update
      )
      update data_connection_runs as r
      set
        status = ${state.status},
        import_status = ${state.importStatus},
        rows_imported = ${state.rowsImported},
        changed_item_count = ${state.changedItemCount},
        automation_details_json = ${state.automationDetailsJson},
        error = ${state.error},
        finished_at = ${state.finishedAt?.toISOString() ?? null}::timestamptz
      from locked_run
      where r.id = locked_run.id
        and r.status = 'RUNNING'
        and exists (
          select 1
          from scheduler_leases
          where name = ${lease.name}
            and owner_id = ${lease.ownerId}::uuid
            and locked_until > clock_timestamp()
        )
      returning r.id
    `),
  ])

  if (
    results[0].rows.length !== 1 ||
    results[1].rows.length !== 1
  ) {
    throw new Error('Inventory refresh persistence rejected')
  }
}
