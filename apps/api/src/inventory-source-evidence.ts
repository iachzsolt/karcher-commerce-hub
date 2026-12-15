/**
 * Shared source snapshot evidence.
 *
 * The calling query must provide selected_connection(id).
 * No external requests or database mutations.
 */
import { sql } from 'drizzle-orm'

export function inventorySourceEvidenceCtes() {
  return sql`
    latest_import as (
      select ir.*
      from inventory_import_runs ir
      join selected_connection c
        on c.id = ir.connection_id
      order by ir.started_at desc,
        ir.created_at desc, ir.id desc
      limit 1
    ),
    latest_success as (
      select ir.*
      from inventory_import_runs ir
      join selected_connection c
        on c.id = ir.connection_id
      where ir.status = 'SUCCESS'
      order by ir.started_at desc,
        ir.created_at desc, ir.id desc
      limit 1
    ),
    import_evidence as (
      select
        li.id,
        li.connection_id,
        li.status,
        li.rows_imported,
        li.started_at,
        li.finished_at,
        ls.id as source_run_id,
        coalesce((
          li.status in ('SUCCESS', 'NO_CHANGE')
          and li.finished_at is not null
          and li.rows_imported > 0
          and ls.finished_at is not null
          and ls.rows_imported = li.rows_imported
          and li.finished_at <= statement_timestamp()
          and li.finished_at >= li.started_at
          and ls.finished_at <= li.finished_at
          and ls.finished_at >= ls.started_at
          and (
            select count(*)
            from inventory_source_items snapshot_item
            where snapshot_item.connection_id = li.connection_id
          ) = li.rows_imported
          and not exists (
            select 1
            from inventory_source_items snapshot_item
            where snapshot_item.connection_id = li.connection_id
              and snapshot_item.last_import_run_id
                is distinct from ls.id
          )
          and (
            li.id = ls.id
            or (
              li.status = 'NO_CHANGE'
              and li.source_fingerprint is not null
              and li.source_fingerprint = ls.source_fingerprint
              and not exists (
                select 1
                from inventory_import_runs intermediate
                where intermediate.connection_id = li.connection_id
                  and (
                    intermediate.started_at,
                    intermediate.created_at,
                    intermediate.id
                  ) > (
                    ls.started_at, ls.created_at, ls.id
                  )
                  and (
                    intermediate.status is distinct from 'NO_CHANGE'
                    or intermediate.source_fingerprint
                      is distinct from li.source_fingerprint
                    or intermediate.finished_at is null
                    or intermediate.finished_at > statement_timestamp()
                    or intermediate.finished_at < intermediate.started_at
                    or intermediate.rows_imported
                      is distinct from li.rows_imported
                  )
              )
            )
          )
        ), false) as chain_valid
      from latest_import li
      left join latest_success ls
        on ls.connection_id = li.connection_id
    )
  `
}
