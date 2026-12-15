import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, it } from 'node:test'

import {
  createTestDatabase,
  journal,
  readDesired,
  seedListing,
  type TestDatabase,
} from './support/postgres.ts'

import {
  loadAutomationHealth,
} from '../src/allegro-automation-health-store.ts'

let t: TestDatabase

before(async () => {
  t = await createTestDatabase()
})

after(async () => {
  await t?.close()
})

async function seedHealth() {
  const s = await seedListing(t.pg, {
    desiredPublicationStatus: 'ACTIVE',
    desiredStock: 0,
    stockAutoPaused: false,
    remoteStock: 7,
    remotePublicationStatus: 'ACTIVE',
  })

  const sku = (await t.pg.query<{ sku: string }>(
    `select sku from products where id = $1`,
    [s.productId],
  )).rows[0].sku

  await t.pg.query(
    `update data_connections
     set is_active = false
     where purpose = 'INVENTORY'`,
  )

  const connectionId = randomUUID()
  const importRunId = randomUUID()

  await t.pg.query(
    `insert into data_connections
      (id, name, source_type, purpose, is_active)
     values ($1, 'health-test', 'GOOGLE_SHEETS', 'INVENTORY', true)`,
    [connectionId],
  )

  await t.pg.query(
    `insert into inventory_import_runs
      (id, connection_id, status, rows_read, rows_imported,
       source_fingerprint, started_at, finished_at)
     values ($1, $2, 'SUCCESS', 1, 1, 'fingerprint-a',
       now() - interval '5 minutes',
       now() - interval '4 minutes')`,
    [importRunId, connectionId],
  )

  await t.pg.query(
    `insert into inventory_source_items
      (connection_id, sku, stock, last_import_run_id,
       normalized_to_zero)
     values ($1, $2, 0, $3, false)`,
    [connectionId, sku, importRunId],
  )

  await t.pg.query(
    `update listing_remote_states
     set last_synced_at = now()
     where listing_id = $1`,
    [s.listingId],
  )

  return { s, sku, connectionId, importRunId }
}

type Seed = Awaited<ReturnType<typeof seedHealth>>

async function load(seed: Seed) {
  return loadAutomationHealth(t.db, {
    accountId: seed.s.accountId,
    environment: seed.s.environment,
  })
}

async function listing(seed: Seed) {
  const out = await load(seed)

  const matches = out.listings.filter(
    l => l.listingId === seed.s.listingId,
  )

  assert.equal(matches.length, 1)

  return matches[0]
}

async function appendImport(
  seed: Seed,
  status = 'NO_CHANGE',
  fingerprint = 'fingerprint-a',
  minutesAgo = 2,
) {
  const id = randomUUID()

  await t.pg.query(
    `insert into inventory_import_runs
      (id, connection_id, status, rows_read, rows_imported,
       source_fingerprint, started_at, finished_at)
     values ($1, $2, $3, 1, 1, $4,
       now() - ($5::int * interval '1 minute'),
       now() - ($5::int * interval '1 minute')
         + interval '10 seconds')`,
    [id, seed.connectionId, status, fingerprint, minutesAgo],
  )

  return id
}

async function addEvent(
  seed: Seed,
  type: string,
  status: string,
  minutesAgo = 1,
) {
  await t.pg.query(
    `insert into allegro_change_events
      (listing_id, event_type, source, old_value,
       new_value, metadata_json, occurred_at)
     values ($1, $2, 'INVENTORY_AUTOMATION', 'END',
       $3, '{}', now() - ($4::int * interval '1 minute'))`,
    [seed.s.listingId, type, status, minutesAgo],
  )
}

describe('automation health SQL integration', () => {

  it('01: SUCCESS import binds source stock', async () => {
    const seed = await seedHealth()
    const result = await listing(seed)

    assert.equal(result.sourceStock, 0)
    assert.equal(result.freshZeroStockExposure, true)
    assert.equal(result.severity, 'CRITICAL')
  })

  it('02: NO_CHANGE preserves valid source binding', async () => {
    const seed = await seedHealth()
    const runId = await appendImport(seed)

    const result = await load(seed)

    assert.equal(result.importRunId, runId)
    assert.equal(result.listings[0].sourceStock, 0)
    assert.equal(result.listings[0].freshZeroStockExposure, true)
  })

  it('03: multiple unchanged imports preserve binding', async () => {
    const seed = await seedHealth()

    await appendImport(seed, 'NO_CHANGE', 'fingerprint-a', 3)
    await appendImport(seed, 'NO_CHANGE', 'fingerprint-a', 1)

    assert.equal((await listing(seed)).sourceStock, 0)
  })

  it('04: fingerprint mismatch invalidates source binding', async () => {
    const seed = await seedHealth()

    await appendImport(seed, 'NO_CHANGE', 'fingerprint-b')

    const result = await listing(seed)

    assert.equal(result.sourceStock, null)
    assert.equal(result.freshZeroStockExposure, false)
  })

  it('05: interrupted import chain is not trusted', async () => {
    const seed = await seedHealth()

    await appendImport(seed, 'FAILED', 'fingerprint-a', 3)
    await appendImport(seed, 'NO_CHANGE', 'fingerprint-a', 1)

    assert.equal((await listing(seed)).sourceStock, null)
  })

  it('06: latest failed import invalidates source evidence', async () => {
    const seed = await seedHealth()

    await appendImport(seed, 'FAILED')

    const result = await listing(seed)

    assert.equal(result.sourceStock, null)
    assert.equal(result.importFreshness, 'UNKNOWN')
  })

  it('07: missing source item is unknown, not zero', async () => {
    const seed = await seedHealth()

    await t.pg.query(
      `delete from inventory_source_items
       where connection_id = $1 and sku = $2`,
      [seed.connectionId, seed.sku],
    )

    const result = await listing(seed)

    assert.equal(result.sourceStock, null)
    assert.equal(result.cachedZeroStockExposure, false)
  })

  it('08: unbound source item is not trusted', async () => {
    const seed = await seedHealth()

    await t.pg.query(
      `update inventory_source_items
       set last_import_run_id = null
       where connection_id = $1 and sku = $2`,
      [seed.connectionId, seed.sku],
    )

    assert.equal((await listing(seed)).sourceStock, null)
  })

  it('09: normalized zero remains uncertain', async () => {
    const seed = await seedHealth()

    await t.pg.query(
      `update inventory_source_items
       set normalized_to_zero = true
       where connection_id = $1 and sku = $2`,
      [seed.connectionId, seed.sku],
    )

    const result = await listing(seed)

    assert.equal(result.normalizedToZero, true)
    assert.equal(result.cachedZeroStockExposure, true)
    assert.equal(result.freshZeroStockExposure, false)
  })

  it('10: multiple active sources are ambiguous', async () => {
    const seed = await seedHealth()

    await t.pg.query(
      `insert into data_connections
       (id, name, source_type, purpose, is_active)
       values ($1, 'second-source',
       'GOOGLE_SHEETS', 'INVENTORY', true)`,
      [randomUUID()],
    )

    const result = await load(seed)

    assert.equal(result.inventoryConnectionCount, 2)
    assert.equal(result.listings[0].sourceStock, null)
  })

  it('11: other accounts are excluded', async () => {
    const seed = await seedHealth()
    const other = await seedListing(t.pg)

    assert.notEqual(seed.s.accountId, other.accountId)

    const result = await load(seed)

    assert.ok(
      !result.listings.some(l => l.listingId === other.listingId),
    )
  })

  it('12: wrong environment returns no listings', async () => {
    const seed = await seedHealth()

    const result = await loadAutomationHealth(t.db, {
      accountId: seed.s.accountId,
      environment: 'invalid-test-environment',
    })

    assert.equal(result.listings.length, 0)
  })

  it('13: archived listing is excluded', async () => {
    const seed = await seedHealth()

    await t.pg.query(
      `update platform_listings
       set archived_at = now()
       where id = $1`,
      [seed.s.listingId],
    )

    assert.equal((await load(seed)).listings.length, 0)
  })

  it('14: verified missing listing is excluded', async () => {
    const seed = await seedHealth()

    await t.pg.query(
      `update platform_listings
       set verified_missing_at = now()
       where id = $1`,
      [seed.s.listingId],
    )

    assert.equal((await load(seed)).listings.length, 0)
  })

  it('15: latest terminal publication event closes warning', async () => {
    const seed = await seedHealth()

    await addEvent(seed, 'PUBLICATION_OPERATION', 'PENDING', 3)
    await addEvent(
      seed,
      'PUBLICATION_OPERATION',
      'RESOLVED_REMOTE_STATE_ONLY',
      1,
    )

    const result = await listing(seed)

    assert.ok(
      !result.issues.some(
        i => i.code === 'PUBLICATION_COMMAND_UNRESOLVED',
      ),
    )
  })

  it('16: pending publication command is detected', async () => {
    const seed = await seedHealth()

    await addEvent(seed, 'PUBLICATION_OPERATION', 'PENDING', 20)

    const result = await listing(seed)

    assert.ok(
      result.issues.some(
        i => i.code === 'PUBLICATION_COMMAND_AGED',
      ),
    )
  })

  it('17: pending stock command is detected', async () => {
    const seed = await seedHealth()

    await addEvent(seed, 'STOCK_OPERATION', 'PENDING')

    const result = await listing(seed)

    assert.ok(
      result.issues.some(
        i => i.code === 'STOCK_COMMAND_UNRESOLVED',
      ),
    )
  })

  it('18: legacy sync pending is detected', async () => {
    const seed = await seedHealth()

    await addEvent(seed, 'SYNC', 'PENDING')

    const result = await listing(seed)

    assert.ok(
      result.issues.some(i => i.code === 'LEGACY_SYNC_PENDING'),
    )
  })

  it('19: campaign and future schedule remain visible', async () => {
    const seed = await seedHealth()

    await t.pg.query(
      `insert into listing_campaigns
       (listing_id, external_campaign_id)
       values ($1, 'health-test-campaign')`,
      [seed.s.listingId],
    )

    await t.pg.query(
      `insert into listing_price_schedules
       (id, listing_id, promotional_price_minor,
        valid_from, valid_to, enabled)
       values ($1, $2, 99900,
         now() + interval '1 day',
         now() + interval '10 days', true)`,
      [randomUUID(), seed.s.listingId],
    )

    const result = await listing(seed)

    assert.ok(
      result.issues.some(i => i.code === 'CAMPAIGN_PROTECTED'),
    )

    assert.ok(
      result.issues.some(i => i.code === 'PRICE_SCHEDULE_PROTECTED'),
    )
  })

  it('20: health snapshot leaves desired state and journal unchanged', async () => {
    const seed = await seedHealth()

    const desiredBefore = await readDesired(
      t.pg, seed.s.listingId,
    )

    const journalBefore = await journal(
      t.pg, seed.s.listingId,
    )

    await load(seed)
    await load(seed)

    assert.deepEqual(
      await readDesired(t.pg, seed.s.listingId),
      desiredBefore,
    )

    assert.deepEqual(
      await journal(t.pg, seed.s.listingId),
      journalBefore,
    )
  })
})

describe('automation health hardening', () => {

  it('21: missing desired state remains visible', async () => {
    const seed = await seedHealth()

    await t.pg.query(
      `delete from listing_desired_states
       where listing_id = $1`,
      [seed.s.listingId],
    )

    const result = await load(seed)
    const row = result.listings.find(
      l => l.listingId === seed.s.listingId,
    )

    assert.ok(row)
    assert.equal(row.desiredStateMissing, true)
    assert.equal(row.sourceStock, 0)
    assert.equal(row.freshZeroStockExposure, true)
    assert.equal(result.summary.missingDesiredStateListings, 1)
  })

  it('22: inactive account is excluded', async () => {
    const seed = await seedHealth()

    await t.pg.query(
      `update platform_accounts
       set active = false where id = $1`,
      [seed.s.accountId],
    )

    assert.equal((await load(seed)).listings.length, 0)
  })

  it('23: incomplete source snapshot is not trusted', async () => {
    const seed = await seedHealth()

    await t.pg.query(
      `update inventory_import_runs
       set rows_imported = 2, rows_read = 2
       where id = $1`,
      [seed.importRunId],
    )

    const result = await listing(seed)

    assert.equal(result.sourceStock, null)
    assert.equal(result.freshZeroStockExposure, false)
  })

  it('24: additional unbound source item invalidates snapshot', async () => {
    const seed = await seedHealth()

    await t.pg.query(
      `insert into inventory_source_items
       (connection_id, sku, stock)
       values ($1, $2, 10)`,
      [seed.connectionId, randomUUID()],
    )

    await t.pg.query(
      `update inventory_import_runs
       set rows_imported = 2, rows_read = 2
       where id = $1`,
      [seed.importRunId],
    )

    assert.equal((await listing(seed)).sourceStock, null)
  })

  it('25: future import completion is rejected', async () => {
    const seed = await seedHealth()

    await t.pg.query(
      `update inventory_import_runs
       set finished_at = now() + interval '1 hour'
       where id = $1`,
      [seed.importRunId],
    )

    const result = await listing(seed)

    assert.equal(result.sourceStock, null)
    assert.equal(result.freshZeroStockExposure, false)
  })

  it('26: completion before import start is rejected', async () => {
    const seed = await seedHealth()

    await t.pg.query(
      `update inventory_import_runs
       set finished_at = started_at - interval '1 minute'
       where id = $1`,
      [seed.importRunId],
    )

    assert.equal((await listing(seed)).sourceStock, null)
  })

  it('27: future intermediate NO_CHANGE is rejected', async () => {
    const seed = await seedHealth()

    const intermediate = await appendImport(
      seed, 'NO_CHANGE', 'fingerprint-a', 3,
    )

    await appendImport(
      seed, 'NO_CHANGE', 'fingerprint-a', 1,
    )

    await t.pg.query(
      `update inventory_import_runs
       set finished_at = now() + interval '1 hour'
       where id = $1`,
      [intermediate],
    )

    assert.equal((await listing(seed)).sourceStock, null)
  })

  it('28: journal remains visible without desired state', async () => {
    const seed = await seedHealth()

    await addEvent(
      seed, 'PUBLICATION_OPERATION', 'PENDING', 20,
    )

    await t.pg.query(
      `delete from listing_desired_states
       where listing_id = $1`,
      [seed.s.listingId],
    )

    const result = await listing(seed)

    assert.equal(result.desiredStateMissing, true)

    assert.ok(
      result.issues.some(
        i => i.code === 'PUBLICATION_COMMAND_AGED',
      ),
    )
  })
})
