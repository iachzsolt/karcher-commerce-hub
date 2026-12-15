/**
 * E2.6: scoped, read-only automation health snapshot.
 * No external requests, leases or database mutations.
 */

import { sql } from 'drizzle-orm'
import { inventorySourceEvidenceCtes } from './inventory-source-evidence.js'
import type { createDatabase } from '@karcher-commerce-hub/database'

import {
  evaluateAutomationHealth,
  type AutomationHealthFacts,
  type HealthCommand,
} from './allegro-automation-health.js'

import {
  listingHasProtectingCampaignSql,
} from './campaign-protection.js'

import {
  adoptionPhaseSql,
  unendedScheduleCountSql,
} from './legacy-adoption-protection.js'

type Database = ReturnType<typeof createDatabase>
type Row = Record<string, unknown>

export type AutomationHealthScope = {
  accountId: string
  environment: string
}

const str = (value: unknown): string | null =>
  value === null || value === undefined
    ? null
    : String(value)

const num = (value: unknown): number | null => {
  if (value === null || value === undefined) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

const flag = (value: unknown): boolean =>
  value === true || value === 't' || value === 'true'

function command(
  id: unknown,
  status: unknown,
  occurredAt: unknown,
): HealthCommand | null {
  if (!id) return null

  return {
    status: str(status),
    occurredAt: str(occurredAt),
  }
}

export function mapAutomationHealthRow(
  row: Row,
): AutomationHealthFacts {
  const sourceBound = flag(row.source_bound)

  return {
    listingId: String(row.listing_id),
    offerId: String(row.offer_id),
    sku: String(row.sku),

    sourceStock: sourceBound
      ? num(row.source_stock)
      : null,

    normalizedToZero:
      sourceBound && flag(row.normalized_to_zero),

    importStatus: str(row.import_status),
    importRowsImported: num(row.import_rows_imported),
    importFinishedAt: str(row.import_finished_at),

    remoteStatus: str(row.remote_status),
    remoteStock: num(row.remote_stock),
    remoteLastSyncedAt: str(row.remote_last_synced_at),

    desiredStatus: str(row.desired_status),
    intentSource: str(row.intent_source),
    intentId: str(row.intent_id),
    stockAutoPaused: flag(row.stock_auto_paused),
    autoStockSync: flag(row.auto_stock_sync),
    stockLocked: flag(row.stock_locked),

    campaignProtected: flag(row.campaign_protected),
    priceScheduleProtected: flag(row.price_schedule_protected),
    adoptionPhase: flag(row.adoption_phase),

    publicationCommand: command(
      row.publication_event_id,
      row.publication_command_status,
      row.publication_command_at,
    ),

    stockCommand: command(
      row.stock_event_id,
      row.stock_command_status,
      row.stock_command_at,
    ),

    legacySyncPending: flag(row.legacy_sync_pending),
  }
}

export async function loadAutomationHealth(
  database: Database,
  scope: AutomationHealthScope,
) {
  const result = await database.execute(sql`
    with active_connections as (
      select id
      from data_connections
      where purpose = 'INVENTORY'
        and is_active = true
    ),
    selected_connection as (
      select id
      from active_connections
      where (select count(*) from active_connections) = 1
    ),
    ${inventorySourceEvidenceCtes()}
    select
      pl.id::text as listing_id,
      pl.external_listing_id as offer_id,
      pr.sku,

      (select count(*)::int from active_connections)
        as inventory_connection_count,

      ie.id::text as import_run_id,
      ie.status as import_status,
      ie.rows_imported as import_rows_imported,
      ie.finished_at::text as import_finished_at,

      isi.stock as source_stock,
      isi.normalized_to_zero,
      coalesce(
        ie.chain_valid
        and isi.last_import_run_id = ie.source_run_id,
        false
      ) as source_bound,

      r.publication_status::text as remote_status,
      r.stock_available as remote_stock,
      r.last_synced_at::text as remote_last_synced_at,

      (d.listing_id is null) as desired_state_missing,
      d.desired_publication_status::text as desired_status,
      d.publication_intent_source as intent_source,
      d.publication_intent_id::text as intent_id,
      d.stock_auto_paused,
      d.auto_stock_sync,
      d.stock_locked,

      ${sql.raw(
        listingHasProtectingCampaignSql('pl.id')
      )} as campaign_protected,

      (${sql.raw(
        unendedScheduleCountSql('d', 'statement_timestamp()')
      )} > 0) as price_schedule_protected,

      ${sql.raw(adoptionPhaseSql('d'))} as adoption_phase,

      pub.id::text as publication_event_id,
      pub.new_value as publication_command_status,
      pub.occurred_at::text as publication_command_at,

      stk.id::text as stock_event_id,
      stk.new_value as stock_command_status,
      stk.occurred_at::text as stock_command_at,

      coalesce((
        (
          legacy.old_value in (
            'END', 'ACTIVATE', 'STOCK_UPDATE_AND_ACTIVATE'
          )
          and legacy.new_value = 'PENDING'
        )
        or legacy.new_value = 'REACTIVATION_IN_PROGRESS'
      ), false) as legacy_sync_pending,

      statement_timestamp()::text as evaluated_at

    from platform_listings pl
    left join listing_desired_states d on d.listing_id = pl.id
    join platform_accounts pa on pa.id = pl.account_id
    join platforms p on p.id = pa.platform_id
    join products pr on pr.id = pl.product_id

    left join listing_remote_states r
      on r.listing_id = pl.id

    left join import_evidence ie on true

    left join inventory_source_items isi
      on isi.connection_id = ie.connection_id
      and isi.sku = pr.sku

    left join lateral (
      select e.id, e.new_value, e.occurred_at
      from allegro_change_events e
      where e.listing_id = pl.id
        and e.event_type = 'PUBLICATION_OPERATION'
      order by e.occurred_at desc, e.id desc
      limit 1
    ) pub on true

    left join lateral (
      select e.id, e.new_value, e.occurred_at
      from allegro_change_events e
      where e.listing_id = pl.id
        and e.event_type = 'STOCK_OPERATION'
      order by e.occurred_at desc, e.id desc
      limit 1
    ) stk on true

    left join lateral (
      select e.old_value, e.new_value
      from allegro_change_events e
      where e.listing_id = pl.id
        and e.event_type = 'SYNC'
        and e.source = 'INVENTORY_AUTOMATION'
      order by e.occurred_at desc, e.id desc
      limit 1
    ) legacy on true

    where pl.account_id = ${scope.accountId}::uuid
      and pa.environment = ${scope.environment}
      and pa.active = true
      and p.code = 'ALLEGRO'
      and pl.marketplace = 'allegro-hu'
      and pl.archived_at is null
      and pl.verified_missing_at is null

    order by pr.sku, pl.id
  `)

  const rows = result.rows as Row[]

  const evaluatedAt = rows.length > 0
    ? new Date(String(rows[0].evaluated_at))
    : new Date()

  const listings = rows.map(row => {
    const evaluated = evaluateAutomationHealth(
      mapAutomationHealthRow(row),
      evaluatedAt,
    )

    const desiredStateMissing = flag(row.desired_state_missing)

    return {
      ...evaluated,
      desiredStateMissing,
      severity: desiredStateMissing && evaluated.severity !== 'CRITICAL'
        ? 'WARNING' as const
        : evaluated.severity,
    }
  })

  const inventoryConnectionCount =
    num(rows[0]?.inventory_connection_count)

  return {
    evaluatedAt: evaluatedAt.toISOString(),
    remoteObservationMode: 'CACHED' as const,
    inventoryConnectionCount,
    importRunId: str(rows[0]?.import_run_id),
    summary: {
      evaluatedListings: listings.length,
      missingDesiredStateListings: listings.filter(
        l => l.desiredStateMissing
      ).length,
      criticalListings: listings.filter(
        l => l.severity === 'CRITICAL'
      ).length,
      warningListings: listings.filter(
        l => l.severity === 'WARNING'
      ).length,
      cachedZeroStockExposure: listings.filter(
        l => l.cachedZeroStockExposure
      ).length,
      freshZeroStockExposure: listings.filter(
        l => l.freshZeroStockExposure
      ).length,
    },
    listings,
  }
}
