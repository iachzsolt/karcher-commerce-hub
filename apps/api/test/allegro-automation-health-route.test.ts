import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { Hono } from 'hono'

import {
  formatAutomationHealthResponse,
  type AutomationHealthSnapshot,
} from '../src/allegro-automation-health-route.ts'

type Listing = AutomationHealthSnapshot['listings'][number]
type Issue = Listing['issues'][number]

function makeListing(
  index: number,
  severity: Listing['severity'] = 'WARNING',
  codes: string[] = ['LEGACY_OWNERSHIP'],
): Listing {
  return {
    listingId: `listing-${index}`,
    offerId: `offer-${index}`,
    sku: `SKU-${String(index).padStart(4, '0')}`,
    sourceStock: 0,
    cachedRemoteStock: 7,
    cachedRemoteStatus: 'ACTIVE',
    normalizedToZero: false,
    remoteLastSyncedAt: '2026-12-15T08:00:00Z',
    importFinishedAt: '2026-12-15T08:00:00Z',
    importFreshness: 'FRESH',
    remoteFreshness: 'FRESH',
    cachedZeroStockExposure: true,
    freshZeroStockExposure: severity === 'CRITICAL',
    desiredStateMissing: false,
    severity,
    issues: codes.map(code => ({
      code,
      severity: severity ?? 'INFO',
      message: code,
    } as Issue)),
  }
}

function snapshot(
  listings: Listing[],
): AutomationHealthSnapshot {
  return {
    evaluatedAt: '2026-12-15T08:01:00Z',
    remoteObservationMode: 'CACHED',
    inventoryConnectionCount: 1,
    importRunId: 'test-import',
    summary: {
      evaluatedListings: listings.length,
      missingDesiredStateListings: listings.filter(
        l => l.desiredStateMissing,
      ).length,
      criticalListings: listings.filter(
        l => l.severity === 'CRITICAL',
      ).length,
      warningListings: listings.filter(
        l => l.severity === 'WARNING',
      ).length,
      cachedZeroStockExposure: listings.filter(
        l => l.cachedZeroStockExposure,
      ).length,
      freshZeroStockExposure: listings.filter(
        l => l.freshZeroStockExposure,
      ).length,
    },
    listings,
  }
}

describe('automation health response', () => {

  it('01: empty portfolio returns valid empty response', () => {
    const out = formatAutomationHealthResponse(snapshot([]))

    assert.equal(out.status, 'ok')
    assert.equal(out.summary.evaluatedListings, 0)
    assert.equal(out.summary.problemListings, 0)
    assert.equal(out.detailsTruncated, false)
    assert.deepEqual(out.listings, [])
  })

  it('02: healthy listings are excluded from details', () => {
    const healthy = makeListing(1, null, [])

    const out = formatAutomationHealthResponse(
      snapshot([healthy, makeListing(2)]),
    )

    assert.equal(out.summary.evaluatedListings, 2)
    assert.equal(out.summary.problemListings, 1)
    assert.equal(out.listings[0].listingId, 'listing-2')
  })

  it('03: severity ordering is deterministic', () => {
    const out = formatAutomationHealthResponse(snapshot([
      makeListing(1, 'INFO'),
      makeListing(2, 'WARNING'),
      makeListing(3, 'CRITICAL'),
    ]))

    assert.deepEqual(
      out.listings.map(l => l.severity),
      ['CRITICAL', 'WARNING', 'INFO'],
    )
  })

  it('04: same severity sorts by SKU', () => {
    const out = formatAutomationHealthResponse(snapshot([
      makeListing(3),
      makeListing(1),
      makeListing(2),
    ]))

    assert.deepEqual(
      out.listings.map(l => l.sku),
      ['SKU-0001', 'SKU-0002', 'SKU-0003'],
    )
  })

  it('05: details capped at 200, totals remain complete', () => {
    const rows = Array.from(
      { length: 250 },
      (_, i) => makeListing(i),
    )

    const out = formatAutomationHealthResponse(snapshot(rows))

    assert.equal(out.detailLimit, 200)
    assert.equal(out.listings.length, 200)
    assert.equal(out.summary.evaluatedListings, 250)
    assert.equal(out.summary.problemListings, 250)
    assert.equal(out.summary.legacyOwnershipListings, 250)
    assert.equal(out.detailsTruncated, true)
  })

  it('06: exactly 200 details are not truncated', () => {
    const rows = Array.from(
      { length: 200 },
      (_, i) => makeListing(i),
    )

    const out = formatAutomationHealthResponse(snapshot(rows))

    assert.equal(out.listings.length, 200)
    assert.equal(out.detailsTruncated, false)
  })

  it('07: multiple issue codes counted independently', () => {
    const out = formatAutomationHealthResponse(snapshot([
      makeListing(1, 'WARNING', [
        'LEGACY_OWNERSHIP',
        'PUBLICATION_COMMAND_UNRESOLVED',
        'PUBLICATION_COMMAND_AGED',
        'STOCK_COMMAND_UNRESOLVED',
      ]),
    ]))

    assert.equal(out.summary.legacyOwnershipListings, 1)
    assert.equal(out.summary.unresolvedPublicationListings, 1)
    assert.equal(out.summary.agedPublicationListings, 1)
    assert.equal(out.summary.unresolvedStockListings, 1)
    assert.equal(out.summary.problemListings, 1)
  })

  it('08: missing desired state remains in details', () => {
    const row = {
      ...makeListing(1, null, []),
      desiredStateMissing: true,
    }

    const out = formatAutomationHealthResponse(snapshot([row]))

    assert.equal(out.summary.missingDesiredStateListings, 1)
    assert.equal(out.listings.length, 1)
  })

  it('09: formatter does not mutate input', () => {
    const input = snapshot([
      makeListing(3),
      makeListing(1),
    ])

    const before = JSON.stringify(input)

    formatAutomationHealthResponse(input)

    assert.equal(JSON.stringify(input), before)
  })
})

describe('automation health HTTP guards', () => {

  async function call(
    user: { role: string; email: string } | null,
  ) {
    const { allegroAuth } = await import('../src/allegro-auth.ts')

    const app = new Hono()

    app.use('*', async (context, next) => {
      if (user) {
        context.set('commerceHubUser' as never, user as never)
      }

      await next()
    })

    app.route('/', allegroAuth)

    return app.request('/automation-health', {
      method: 'GET',
    })
  }

  it('10: unauthenticated and non-admin users are refused', async () => {
    for (const user of [
      null,
      { role: 'VIEWER', email: 'viewer@test' },
      { role: 'OPERATOR', email: 'operator@test' },
    ]) {
      const response = await call(user)

      assert.equal(response.status, 403)
      assert.equal(
        response.headers.get('cache-control'),
        'no-store',
      )
    }
  })

  it('11: missing database configuration returns 503', async () => {
    const previous = process.env.DATABASE_URL

    delete process.env.DATABASE_URL

    try {
      const response = await call({
        role: 'ADMIN',
        email: 'admin@test',
      })

      assert.equal(response.status, 503)
      assert.equal(
        response.headers.get('cache-control'),
        'no-store',
      )

      const body = await response.json() as {
        message: string
      }

      assert.equal(
        body.message,
        'Database configuration is missing.',
      )
    } finally {
      if (previous === undefined) {
        delete process.env.DATABASE_URL
      } else {
        process.env.DATABASE_URL = previous
      }
    }
  })

  it('12: endpoint remains read-only and scoped', () => {
    const source = readFileSync(
      new URL('../src/allegro-auth.ts', import.meta.url),
      'utf8',
    ).replace(/\r\n/g, '\n')

    const start = source.indexOf(
      "allegroAuth.get('/automation-health'",
    )

    const end = source.indexOf(
      "allegroAuth.get('/inventory-sync-settings'",
      start,
    )

    assert.ok(start >= 0 && end > start)

    const route = source.slice(start, end)

    assert.match(route, /getCommerceHubUser\(context\)/)
    assert.match(route, /user\?\.role !== 'ADMIN'/)
    assert.match(route, /assertAllegroEnvironmentConfiguration\(\)/)
    assert.match(route, /eq\(platformAccounts\.active, true\)/)
    assert.match(route, /eq\(platforms\.code, 'ALLEGRO'\)/)
    assert.match(route, /resolveAutomationHealth\(\{/)
    assert.match(route, /findActiveAccounts: async/)
    assert.match(route, /eq\(platformAccounts\.environment, environment\)/)
    assert.match(route, /\.limit\(2\)/)
    assert.match(route, /loadSnapshot: accountId =>/)
    assert.match(route, /loadAutomationHealth\(database, \{\s*accountId,\s*environment,/)
    assert.match(route, /context\.json\(result\.body, result\.httpStatus\)/)

    assert.doesNotMatch(
      route,
      /restoreAllegroSession|refreshAllegroSessionIfNeeded|allegroFetch|executePublicationOperation|withPublicationLease/,
    )

    assert.doesNotMatch(
      route,
      /\.(insert|update|delete)\s*\(/,
    )
  })
})

describe('automation health account resolution', () => {

  async function resolver() {
    const module = await import(
      '../src/allegro-automation-health-route.ts'
    )

    return module.resolveAutomationHealth
  }

  it('13: no active account returns 409', async () => {
    const resolve = await resolver()

    const out = await resolve({
      findActiveAccounts: async () => [],
      loadSnapshot: async () => {
        assert.fail('Snapshot must not be loaded')
      },
    })

    assert.equal(out.httpStatus, 409)
    assert.equal(
      (out.body as { reason: string }).reason,
      'ALLEGRO_ACCOUNT_UNAVAILABLE',
    )
  })

  it('14: ambiguous accounts return 409', async () => {
    const resolve = await resolver()

    const out = await resolve({
      findActiveAccounts: async () => [
        { id: 'account-a' },
        { id: 'account-b' },
      ],
      loadSnapshot: async () => {
        assert.fail('Snapshot must not be loaded')
      },
    })

    assert.equal(out.httpStatus, 409)
    assert.equal(
      (out.body as { reason: string }).reason,
      'ALLEGRO_ACCOUNT_AMBIGUOUS',
    )
  })

  it('15: exactly one account loads scoped snapshot', async () => {
    const resolve = await resolver()
    const calls: string[] = []

    const out = await resolve({
      findActiveAccounts: async () => [
        { id: 'account-a' },
      ],
      loadSnapshot: async accountId => {
        calls.push(accountId)
        return snapshot([makeListing(1)])
      },
    })

    assert.equal(out.httpStatus, 200)
    assert.equal(out.body.status, 'ok')
    assert.deepEqual(calls, ['account-a'])
  })

  it('16: account lookup failure returns sanitized 503', async () => {
    const resolve = await resolver()

    const out = await resolve({
      findActiveAccounts: async () => {
        throw new Error('SYNTHETIC_SECRET_MARKER')
      },
      loadSnapshot: async () => {
        assert.fail('Snapshot must not be loaded')
      },
    })

    assert.equal(out.httpStatus, 503)
    assert.doesNotMatch(
      JSON.stringify(out.body),
      /SYNTHETIC_SECRET_MARKER/,
    )
  })

  it('17: snapshot failure returns sanitized 503', async () => {
    const resolve = await resolver()

    const out = await resolve({
      findActiveAccounts: async () => [
        { id: 'account-a' },
      ],
      loadSnapshot: async () => {
        throw new Error('SYNTHETIC_SQL_ERROR')
      },
    })

    assert.equal(out.httpStatus, 503)
    assert.doesNotMatch(
      JSON.stringify(out.body),
      /SYNTHETIC_SQL_ERROR/,
    )
  })

  it('18: successful empty snapshot remains valid', async () => {
    const resolve = await resolver()

    const out = await resolve({
      findActiveAccounts: async () => [
        { id: 'account-a' },
      ],
      loadSnapshot: async () => snapshot([]),
    })

    assert.equal(out.httpStatus, 200)

    if (out.httpStatus === 200) {
      assert.equal(out.body.summary.evaluatedListings, 0)
      assert.deepEqual(out.body.listings, [])
    }
  })

  it('19: resolved snapshot preserves full portfolio totals', async () => {
    const resolve = await resolver()

    const out = await resolve({
      findActiveAccounts: async () => [
        { id: 'account-a' },
      ],
      loadSnapshot: async () => snapshot(
        Array.from(
          { length: 250 },
          (_, i) => makeListing(i),
        ),
      ),
    })

    assert.equal(out.httpStatus, 200)

    if (out.httpStatus === 200) {
      assert.equal(out.body.summary.evaluatedListings, 250)
      assert.equal(out.body.listings.length, 200)
      assert.equal(out.body.detailsTruncated, true)
    }
  })
})
