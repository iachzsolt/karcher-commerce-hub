import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  evaluateAutomationHealth,
  healthAgeMs,
  healthFreshness,
  HEALTH_COMMAND_WARNING_MS,
  HEALTH_COMMAND_OLD_MS,
  type AutomationHealthFacts,
} from '../src/allegro-automation-health.js'

import {
  PUBLICATION_TERMINAL_STATUSES,
} from '../src/allegro-publication-operation.js'

const now = new Date('2026-12-15T08:00:00.000Z')

const ago = (ms: number) =>
  new Date(now.getTime() - ms).toISOString()

const minute = 60_000

function fixture(
  overrides: Partial<AutomationHealthFacts> = {},
): AutomationHealthFacts {
  return {
    listingId: 'listing-1',
    offerId: 'offer-1',
    sku: '1.100-001.0',

    sourceStock: 10,
    normalizedToZero: false,

    importStatus: 'SUCCESS',
    importRowsImported: 5995,
    importFinishedAt: ago(5 * minute),

    remoteStatus: 'ACTIVE',
    remoteStock: 10,
    remoteLastSyncedAt: ago(2 * minute),

    desiredStatus: 'ACTIVE',
    intentSource: 'AUTOMATIC',
    intentId: 'intent-1',
    stockAutoPaused: false,
    autoStockSync: true,
    stockLocked: false,

    campaignProtected: false,
    priceScheduleProtected: false,
    adoptionPhase: false,

    publicationCommand: null,
    stockCommand: null,
    legacySyncPending: false,

    ...overrides,
  }
}

function evaluate(
  overrides: Partial<AutomationHealthFacts> = {},
) {
  return evaluateAutomationHealth(fixture(overrides), now)
}

function codes(
  overrides: Partial<AutomationHealthFacts> = {},
) {
  return evaluate(overrides).issues.map(issue => issue.code)
}

test('healthy active offer has no issues', () => {
  const result = evaluate()

  assert.deepEqual(result.issues, [])
  assert.equal(result.severity, null)
  assert.equal(result.importFreshness, 'FRESH')
  assert.equal(result.remoteFreshness, 'FRESH')
})

test('fresh cached active offer with zero source stock is critical', () => {
  const result = evaluate({
    sourceStock: 0,
    remoteStock: 730,
  })

  assert.equal(result.cachedZeroStockExposure, true)
  assert.equal(result.freshZeroStockExposure, true)
  assert.equal(result.cachedRemoteStock, 730)
  assert.equal(result.severity, 'CRITICAL')
})

test('NO_CHANGE is accepted as a completed import', () => {
  const result = evaluate({
    importStatus: 'NO_CHANGE',
    sourceStock: 0,
  })

  assert.equal(result.importFreshness, 'FRESH')
  assert.equal(result.freshZeroStockExposure, true)
})

test('ended offer with zero stock is not an active exposure', () => {
  const result = evaluate({
    sourceStock: 0,
    remoteStatus: 'ENDED',
  })

  assert.equal(result.cachedZeroStockExposure, false)
  assert.equal(result.freshZeroStockExposure, false)
})

test('missing source stock is not treated as zero', () => {
  const result = evaluate({ sourceStock: null })

  assert.equal(result.cachedZeroStockExposure, false)
  assert.ok(
    result.issues.some(i => i.code === 'SOURCE_STOCK_UNKNOWN'),
  )
})

for (const stock of [-1, 0.5, NaN, Infinity]) {
  test(`invalid source stock ${stock} remains unknown`, () => {
    const result = evaluate({ sourceStock: stock })

    assert.equal(result.cachedZeroStockExposure, false)
    assert.ok(
      result.issues.some(i => i.code === 'SOURCE_STOCK_UNKNOWN'),
    )
  })
}

test('normalized zero is not fresh confirmed exposure', () => {
  const result = evaluate({
    sourceStock: 0,
    normalizedToZero: true,
  })

  assert.equal(result.cachedZeroStockExposure, true)
  assert.equal(result.freshZeroStockExposure, false)
  assert.equal(result.severity, 'WARNING')
  assert.ok(
    result.issues.some(i => i.code === 'NORMALIZED_ZERO_STOCK'),
  )
})

test('stale import downgrades cached exposure', () => {
  const result = evaluate({
    sourceStock: 0,
    importFinishedAt: ago(61 * minute),
  })

  assert.equal(result.importFreshness, 'STALE')
  assert.equal(result.freshZeroStockExposure, false)
  assert.equal(result.severity, 'WARNING')
})

test('stale remote state downgrades cached exposure', () => {
  const result = evaluate({
    sourceStock: 0,
    remoteLastSyncedAt: ago(16 * minute),
  })

  assert.equal(result.remoteFreshness, 'STALE')
  assert.equal(result.freshZeroStockExposure, false)
  assert.equal(result.severity, 'WARNING')
})

for (const status of ['FAILED', 'RUNNING', null]) {
  test(`import status ${status} is incomplete`, () => {
    const result = evaluate({
      importStatus: status,
      sourceStock: 0,
    })

    assert.equal(result.importFreshness, 'UNKNOWN')
    assert.equal(result.freshZeroStockExposure, false)
    assert.ok(
      result.issues.some(i => i.code === 'IMPORT_NOT_COMPLETE'),
    )
  })
}

test('zero imported rows cannot establish fresh exposure', () => {
  const result = evaluate({
    sourceStock: 0,
    importRowsImported: 0,
  })

  assert.equal(result.importFreshness, 'UNKNOWN')
  assert.equal(result.freshZeroStockExposure, false)
})

test('unknown remote status is reported', () => {
  const result = evaluate({
    sourceStock: 0,
    remoteStatus: null,
  })

  assert.equal(result.cachedZeroStockExposure, false)
  assert.ok(
    result.issues.some(i => i.code === 'REMOTE_STATE_UNKNOWN'),
  )
})

test('legacy paused listing is detected', () => {
  const issues = codes({
    stockAutoPaused: true,
    intentSource: null,
    intentId: null,
  })

  assert.ok(issues.includes('LEGACY_OWNERSHIP'))
  assert.ok(issues.includes('AUTO_PAUSE_ACTIVE_MISMATCH'))
})

test('automatic ownership is not classified as legacy', () => {
  const issues = codes({
    stockAutoPaused: true,
    intentSource: 'AUTOMATIC',
  })

  assert.ok(!issues.includes('LEGACY_OWNERSHIP'))
  assert.ok(issues.includes('AUTO_PAUSE_ACTIVE_MISMATCH'))
})

test('multiple exposure conditions remain visible', () => {
  const result = evaluate({
    sourceStock: 0,
    stockLocked: true,
    autoStockSync: false,
    intentSource: 'MANUAL',
    campaignProtected: true,
    priceScheduleProtected: true,
  })

  const found = result.issues.map(i => i.code)

  assert.ok(found.includes('ZERO_STOCK_ACTIVE_OFFER'))
  assert.ok(found.includes('STOCK_LOCKED'))
  assert.ok(found.includes('AUTO_STOCK_SYNC_DISABLED'))
  assert.ok(found.includes('MANUAL_PUBLICATION_INTENT'))
  assert.ok(found.includes('CAMPAIGN_PROTECTED'))
  assert.ok(found.includes('PRICE_SCHEDULE_PROTECTED'))
  assert.equal(result.severity, 'CRITICAL')
})

for (const status of PUBLICATION_TERMINAL_STATUSES) {
  test(`terminal publication status ${status} is not unresolved`, () => {
    const issues = codes({
      publicationCommand: {
        status,
        occurredAt: ago(HEALTH_COMMAND_OLD_MS),
      },
    })

    assert.ok(!issues.includes('PUBLICATION_COMMAND_UNRESOLVED'))
    assert.ok(!issues.includes('PUBLICATION_COMMAND_AGED'))
    assert.ok(!issues.includes('PUBLICATION_COMMAND_OLD'))
  })
}

test('recent pending command is unresolved but not aged', () => {
  const issues = codes({
    publicationCommand: {
      status: 'PENDING',
      occurredAt: ago(minute),
    },
  })

  assert.ok(issues.includes('PUBLICATION_COMMAND_UNRESOLVED'))
  assert.ok(!issues.includes('PUBLICATION_COMMAND_AGED'))
  assert.ok(!issues.includes('PUBLICATION_COMMAND_OLD'))
})

test('publication warning threshold is inclusive', () => {
  const issues = codes({
    publicationCommand: {
      status: 'ATTEMPTED',
      occurredAt: ago(HEALTH_COMMAND_WARNING_MS),
    },
  })

  assert.ok(issues.includes('PUBLICATION_COMMAND_UNRESOLVED'))
  assert.ok(issues.includes('PUBLICATION_COMMAND_AGED'))
})

test('72 hour publication command is classified as old', () => {
  const issues = codes({
    publicationCommand: {
      status: 'PENDING',
      occurredAt: ago(HEALTH_COMMAND_OLD_MS),
    },
  })

  assert.ok(issues.includes('PUBLICATION_COMMAND_UNRESOLVED'))
  assert.ok(issues.includes('PUBLICATION_COMMAND_OLD'))
})

test('unknown publication command status remains unresolved', () => {
  const issues = codes({
    publicationCommand: {
      status: null,
      occurredAt: null,
    },
  })

  assert.ok(issues.includes('PUBLICATION_COMMAND_UNRESOLVED'))
})

for (const status of [
  'SUCCESS',
  'FAILED',
  'CANCELLED_BEFORE_SEND',
]) {
  test(`terminal stock status ${status} is not unresolved`, () => {
    const issues = codes({
      stockCommand: {
        status,
        occurredAt: ago(minute),
      },
    })

    assert.ok(!issues.includes('STOCK_COMMAND_UNRESOLVED'))
  })
}

test('pending stock command is reported', () => {
  const issues = codes({
    stockCommand: {
      status: 'PENDING',
      occurredAt: ago(minute),
    },
  })

  assert.ok(issues.includes('STOCK_COMMAND_UNRESOLVED'))
})

test('legacy sync pending is reported', () => {
  assert.ok(
    codes({ legacySyncPending: true }).includes(
      'LEGACY_SYNC_PENDING',
    ),
  )
})

test('open adoption phase is informational', () => {
  const result = evaluate({ adoptionPhase: true })

  assert.equal(result.severity, 'INFO')
  assert.ok(
    result.issues.some(i => i.code === 'ADOPTION_PHASE_OPEN'),
  )
})

test('missing, invalid and future timestamps are unknown', () => {
  for (const timestamp of [
    null,
    '',
    'invalid',
    new Date(now.getTime() + minute).toISOString(),
  ]) {
    assert.equal(healthAgeMs(timestamp, now), null)
    assert.equal(
      healthFreshness(timestamp, now, minute),
      'UNKNOWN',
    )
  }
})

test('freshness boundaries are inclusive', () => {
  assert.equal(
    healthFreshness(ago(minute), now, minute),
    'FRESH',
  )

  assert.equal(
    healthFreshness(ago(minute + 1), now, minute),
    'STALE',
  )
})

test('import freshness boundary is exactly 60 minutes', () => {
  assert.equal(
    evaluate({
      importFinishedAt: ago(60 * minute),
    }).importFreshness,
    'FRESH',
  )

  assert.equal(
    evaluate({
      importFinishedAt: ago(60 * minute + 1),
    }).importFreshness,
    'STALE',
  )
})

test('remote freshness boundary is exactly 15 minutes', () => {
  assert.equal(
    evaluate({
      remoteLastSyncedAt: ago(15 * minute),
    }).remoteFreshness,
    'FRESH',
  )

  assert.equal(
    evaluate({
      remoteLastSyncedAt: ago(15 * minute + 1),
    }).remoteFreshness,
    'STALE',
  )
})
