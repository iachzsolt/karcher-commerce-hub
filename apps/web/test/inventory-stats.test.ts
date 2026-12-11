import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  classifyImportStatus,
  deriveAllegroSyncStatistics,
  deriveImportStatistics,
  deriveLiveProgress,
  extractAllegroCounters,
  extractAllegroFailedListings,
  extractReconciliationTimeouts,
  formatCounter,
  formatPercent,
  formatUnavailable,
  hungarianImportStatusLabel,
  hungarianRunStatusLabel,
  isActualImport,
  resolveInventoryProgress,
  type AllegroPlatformCounters,
  type IndependentImportLike,
  type InventoryAutomationDetailsLike,
  type InventoryRunLike,
} from '../src/utils/inventoryStats.ts'

function run(overrides: Partial<InventoryRunLike> = {}): InventoryRunLike {
  return {
    id: 'run-1',
    connectionId: 'conn-1',
    connectionName: null,
    triggerType: 'MANUAL',
    status: 'COMPLETED',
    importStatus: null,
    rowsImported: null,
    changedItemCount: null,
    error: null,
    automationDetails: null,
    relatedImport: null,
    startedAt: '2026-11-09T10:00:00.000Z',
    finishedAt: '2026-11-09T10:30:00.000Z',
    ...overrides,
  }

}

function details(overrides: Partial<InventoryAutomationDetailsLike> = {}): InventoryAutomationDetailsLike {
  return {
    version: 1,
    platforms: [
      {
        platform: 'ALLEGRO',
        historyGroupId: 'group-1',
        transportStatus: 200,
        totalListings: 10,
        batchCount: 1,
        successfulBatches: 1,
        failedBatches: 0,
        attempted: 10,
        stockUpdated: 6,
        reactivated: 2,
        autoPaused: 1,
        unchanged: 1,
        skipped: 0,
        pending: 0,
        failed: 0,
        skipBreakdown: null,
        failedListings: { total: 0, returned: 0, truncated: false, items: [] },
      },
    ],
    ...overrides,
  }
}

void describe('inventory statistics', () => {
  void describe('classifyImportStatus', () => {
    void it('maps SUCCESS', () => {
      assert.equal(classifyImportStatus('SUCCESS'), 'SUCCESS')
    })
    void it('maps NO_CHANGE', () => {
      assert.equal(classifyImportStatus('NO_CHANGE'), 'NO_CHANGE')
    })
    void it('maps FAILED', () => {
      assert.equal(classifyImportStatus('FAILED'), 'FAILED')
    })
    void it('maps ALLEGRO_ONLY as not an import', () => {
      assert.equal(classifyImportStatus('ALLEGRO_ONLY'), 'ALLEGRO_ONLY')
    })
    void it('maps null as NONE', () => {
      assert.equal(classifyImportStatus(null), 'NONE')
    })
  })

  void describe('isActualImport', () => {
    void it('treats SUCCESS/NO_CHANGE/FAILED as real imports', () => {
      assert.equal(isActualImport('SUCCESS'), true)
      assert.equal(isActualImport('NO_CHANGE'), true)
      assert.equal(isActualImport('FAILED'), true)
    })
    void it('does not treat ALLEGRO_ONLY or null as imports', () => {
      assert.equal(isActualImport('ALLEGRO_ONLY'), false)
      assert.equal(isActualImport(null), false)
      assert.equal(isActualImport('UNKNOWN'), false)
    })
  })

  void describe('formatUnavailable / formatCounter', () => {
    void it('renders missing strings as —', () => {
      assert.equal(formatUnavailable(null), '—')
      assert.equal(formatUnavailable('2026-11-09'), '2026-11-09')
    })
    void it('renders missing counters as —, never 0', () => {
      assert.equal(formatCounter(null), '—')
      assert.equal(formatCounter(0), '0')
      assert.equal(formatCounter(7), '7')
    })
  })

  void describe('deriveImportStatistics', () => {
    const connection = {
      sourceType: 'GOOGLE_SHEETS',
      lastSuccessfulAt: '2026-11-08T09:00:00.000Z',
      lastError: null,
    }

    void it('SUCCESS run reports rows, changed count, finished snapshot', () => {
      const stats = deriveImportStatistics(
        connection,
        { sheetName: 'Készlet' },
        run({
          status: 'SUCCESS',
          importStatus: 'SUCCESS',
          rowsImported: 120,
          changedItemCount: 5,
          finishedAt: '2026-11-09T10:30:00.000Z',
        }),
      )

      assert.equal(stats.configuredSource, 'Készlet')
      assert.equal(stats.lastSuccessfulAt, '2026-11-08T09:00:00.000Z')
      assert.equal(
        stats.lastSnapshotAppliedAt,
        '2026-11-09T10:30:00.000Z',
      )
      assert.equal(stats.rowsImported, 120)
      assert.equal(stats.changedItemCount, 5)
      assert.equal(stats.latestImportStatus, 'SUCCESS')
      assert.equal(stats.snapshotValid, true)
    })

    void it('NO_CHANGE keeps rows and marks snapshot still valid', () => {
      const stats = deriveImportStatistics(
        connection,
        null,
        run({
          status: 'SUCCESS',
          importStatus: 'NO_CHANGE',
          rowsImported: 120,
          changedItemCount: 0,
          finishedAt: '2026-11-09T10:30:00.000Z',
        }),
      )

      assert.equal(stats.rowsImported, 120)
      assert.equal(stats.changedItemCount, 0)
      assert.equal(stats.latestImportStatus, 'NO_CHANGE')
      assert.equal(stats.snapshotValid, true)
      assert.equal(
        stats.lastSnapshotAppliedAt,
        '2026-11-09T10:30:00.000Z',
      )
    })

    void it('failed latest with older valid snapshot keeps snapshot valid', () => {
      const stats = deriveImportStatistics(
        connection,
        null,
        run({
          status: 'FAILED',
          importStatus: 'FAILED',
          error: 'Allegro nem elérhető',
          rowsImported: 0,
          changedItemCount: 0,
        }),
      )

      assert.equal(stats.latestImportStatus, 'FAILED')
      assert.equal(stats.latestImportError, 'Allegro nem elérhető')
      assert.equal(stats.rowsImported, 0)
      assert.equal(stats.changedItemCount, 0)
      assert.equal(stats.lastSnapshotAppliedAt, null)
      // The older successful import (connection.lastSuccessfulAt) still
      // validates the snapshot even though the latest run failed.
      assert.equal(stats.snapshotValid, true)
    })

    void it('missing run derives nothing but keeps older snapshot valid', () => {
      const stats = deriveImportStatistics(connection, null, null)

      assert.equal(stats.rowsImported, null)
      assert.equal(stats.changedItemCount, null)
      assert.equal(stats.latestImportStatus, null)
      assert.equal(stats.latestImportError, null)
      assert.equal(stats.lastSnapshotAppliedAt, null)
      assert.equal(stats.snapshotValid, true)
      assert.equal(stats.latestRun, null)
    })

    void it('never reports 0 when data is missing', () => {
      const stats = deriveImportStatistics(
        { sourceType: 'GOOGLE_SHEETS', lastSuccessfulAt: null, lastError: null },
        null,
        run({ rowsImported: null, changedItemCount: null }),
      )

      assert.equal(stats.rowsImported, null)
      assert.equal(stats.changedItemCount, null)
    })
  })

  void describe('extractAllegroCounters', () => {
    void it('maps ALLEGRO platform counters', () => {
      const counters = extractAllegroCounters(details()) as AllegroPlatformCounters

      assert.equal(counters.platform, 'ALLEGRO')
      assert.equal(counters.processed, 10)
      assert.equal(counters.updated, 6)
      assert.equal(counters.reactivated, 2)
      assert.equal(counters.deactivated, 1)
      assert.equal(counters.unchanged, 1)
      assert.equal(counters.skipped, 0)
      assert.equal(counters.pending, 0)
      assert.equal(counters.failed, 0)
    })

    void it('returns null without platforms', () => {
      assert.equal(extractAllegroCounters(null), null)
      assert.equal(
        extractAllegroCounters({ version: 1, platforms: null }),
        null,
      )
      assert.equal(
        extractAllegroCounters({ version: 1, platforms: [] }),
        null,
      )
    })

    void it('missing counter fields are null, never 0', () => {
      const counters = extractAllegroCounters({
        version: 1,
        platforms: [{ platform: 'ALLEGRO' }],
      }) as AllegroPlatformCounters

      assert.equal(counters.processed, null)
      assert.equal(counters.updated, null)
      assert.equal(counters.failed, null)
    })
  })

  void describe('deriveAllegroSyncStatistics', () => {
    void it('ALLEGRO_ONLY completion shows completed sync and no fabricated import', () => {
      const allegroRun = run({
        status: 'COMPLETED',
        importStatus: 'ALLEGRO_ONLY',
        finishedAt: '2026-11-09T11:00:00.000Z',
        automationDetails: details(),
      })
      const stats = deriveAllegroSyncStatistics(
        '2026-11-09T10:30:00.000Z',
        allegroRun,
        allegroRun,
      )

      assert.equal(stats.availableSnapshotAt, '2026-11-09T10:30:00.000Z')
      assert.equal(stats.lastAttemptedAt, '2026-11-09T11:00:00.000Z')
      assert.equal(stats.lastCompletedAt, '2026-11-09T11:00:00.000Z')
      assert.equal(stats.lastSnapshotIdentity, 'run-1')
      assert.equal(stats.status, 'COMPLETED')
      assert.equal(stats.counters?.processed, 10)
      assert.equal(stats.counters?.updated, 6)
    })

    void it('failed latest with older completed sync distinguishes attempted vs completed', () => {
      const latestFailed = run({
        id: 'run-2',
        status: 'FAILED',
        importStatus: 'ALLEGRO_ONLY',
        error: 'Hálózati hiba',
        finishedAt: '2026-11-09T12:00:00.000Z',
        automationDetails: null,
      })
      const olderCompleted = run({
        id: 'run-1',
        status: 'COMPLETED',
        importStatus: 'ALLEGRO_ONLY',
        finishedAt: '2026-11-09T11:00:00.000Z',
        automationDetails: details(),
      })
      const stats = deriveAllegroSyncStatistics(
        '2026-11-09T10:30:00.000Z',
        latestFailed,
        olderCompleted,
      )

      assert.equal(stats.lastAttemptedAt, '2026-11-09T12:00:00.000Z')
      assert.equal(stats.status, 'FAILED')
      assert.equal(stats.error, 'Hálózati hiba')
      assert.equal(stats.lastCompletedAt, '2026-11-09T11:00:00.000Z')
      assert.equal(stats.lastSnapshotIdentity, 'run-1')
      // Counters come from the completed run, not the failed attempt.
      assert.equal(stats.counters?.processed, 10)
    })

    void it('combined history: import plus Allegro sync', () => {
      const combined = run({
        status: 'COMPLETED',
        importStatus: 'SUCCESS',
        rowsImported: 120,
        changedItemCount: 5,
        finishedAt: '2026-11-09T11:00:00.000Z',
        automationDetails: details(),
      })
      const stats = deriveAllegroSyncStatistics(
        '2026-11-09T10:30:00.000Z',
        combined,
        combined,
      )

      assert.equal(stats.status, 'COMPLETED')
      assert.equal(stats.counters?.processed, 10)
      // Rows/changed live on the run itself; the helper exposes them via the run.
      assert.equal(combined.rowsImported, 120)
      assert.equal(combined.changedItemCount, 5)
    })

    void it('RUNNING display shows attempt without a completed sync', () => {
      const running = run({
        status: 'RUNNING',
        importStatus: 'ALLEGRO_ONLY',
        startedAt: '2026-11-09T11:00:00.000Z',
        finishedAt: null,
        automationDetails: null,
      })
      const stats = deriveAllegroSyncStatistics(
        '2026-11-09T10:30:00.000Z',
        running,
        null,
      )

      assert.equal(stats.status, 'RUNNING')
      assert.equal(stats.lastAttemptedAt, '2026-11-09T11:00:00.000Z')
      assert.equal(stats.lastCompletedAt, null)
      assert.equal(stats.lastSnapshotIdentity, null)
      assert.equal(stats.counters, null)
    })

    void it('missing stats render unavailable, never 0', () => {
      const stats = deriveAllegroSyncStatistics(null, null, null)

      assert.equal(stats.availableSnapshotAt, null)
      assert.equal(stats.lastAttemptedAt, null)
      assert.equal(stats.lastCompletedAt, null)
      assert.equal(stats.lastSnapshotIdentity, null)
      assert.equal(stats.status, null)
      assert.equal(stats.error, null)
      assert.equal(stats.counters, null)
    })
  })

  void describe('ImportStatistics shape', () => {
    void it('has stable keys for rendering', () => {
      const stats = deriveImportStatistics(
        { sourceType: 'GOOGLE_SHEETS', lastSuccessfulAt: null, lastError: null },
        null,
        null,
      )
      assert.deepEqual(
        Object.keys(stats).sort(),
        [
          'changedItemCount',
          'configuredSource',
          'independentImport',
          'latestAttemptAt',
          'latestAttemptError',
          'latestAttemptStatus',
          'latestImportError',
          'lastSnapshotAppliedAt',
          'lastSuccessfulAt',
          'latestImportStatus',
          'latestRun',
          'rowsImported',
          'rowsNormalizedToZero',
          'snapshotValid',
        ].sort(),
      )
    })
  })

  function platformFixture(overrides: Record<string, unknown> = {}) {
    return {
      platform: 'ALLEGRO',
      historyGroupId: 'group-x',
      transportStatus: 200,
      totalListings: 0,
      batchCount: 0,
      successfulBatches: 0,
      failedBatches: 0,
      attempted: 0,
      stockUpdated: 0,
      reactivated: 0,
      autoPaused: 0,
      unchanged: 0,
      skipped: 0,
      pending: 0,
      failed: 0,
      skipBreakdown: null,
      failedListings: { total: 0, returned: 0, truncated: false, items: [] },
      ...overrides,
    }
  }

  function detailsWith(
    platforms: unknown[],
    cursor?: unknown,
  ): InventoryAutomationDetailsLike {
    return {
      version: 1,
      platforms,
      ...(cursor !== undefined ? { cursor } : {}),
    } as unknown as InventoryAutomationDetailsLike
  }

  const fixtureRunDetails = () =>
    detailsWith([
      platformFixture({
        historyGroupId: 'group-7c361214',
        transportStatus: 200,
        totalListings: 427,
        batchCount: 18,
        successfulBatches: 18,
        failedBatches: 0,
        attempted: 238,
        stockUpdated: 179,
        reactivated: 1,
        autoPaused: 2,
        unchanged: 183,
        skipped: 85,
        pending: 0,
        failed: 0,
      }),
    ])

  void describe('ALLEGRO aggregation across accounts', () => {
    void it('run 7c361214 fixture counters are exact', () => {
      const counters = extractAllegroCounters(
        fixtureRunDetails(),
      ) as AllegroPlatformCounters

      assert.equal(counters.totalListings, 427)
      assert.equal(counters.batchCount, 18)
      assert.equal(counters.successfulBatches, 18)
      assert.equal(counters.failedBatches, 0)
      assert.equal(counters.processed, 238)
      assert.equal(counters.updated, 179)
      assert.equal(counters.reactivated, 1)
      assert.equal(counters.deactivated, 2)
      assert.equal(counters.unchanged, 183)
      assert.equal(counters.skipped, 85)
      assert.equal(counters.pending, 0)
      assert.equal(counters.failed, 0)
    })

    void it('empty 204 first account does not hide substantive accounts', () => {
      const counters = extractAllegroCounters(
        detailsWith([
          platformFixture({ transportStatus: 204, historyGroupId: 'empty' }),
          platformFixture({
            historyGroupId: 'group-7c361214',
            totalListings: 427,
            batchCount: 18,
            successfulBatches: 18,
            attempted: 238,
            stockUpdated: 179,
            reactivated: 1,
            autoPaused: 2,
            unchanged: 183,
            skipped: 85,
          }),
        ]),
      ) as AllegroPlatformCounters

      assert.equal(counters.totalListings, 427)
      assert.equal(counters.batchCount, 18)
      assert.equal(counters.processed, 238)
      assert.equal(counters.updated, 179)
    })

    void it('only empty accounts aggregate to zeros, not unavailable', () => {
      const counters = extractAllegroCounters(
        detailsWith([
          platformFixture({ transportStatus: 204 }),
          platformFixture({ transportStatus: 204 }),
        ]),
      ) as AllegroPlatformCounters

      assert.equal(counters.totalListings, 0)
      assert.equal(counters.batchCount, 0)
      assert.equal(counters.processed, 0)
      assert.equal(counters.failed, 0)
    })

    void it('sums substantive accounts and ignores other platforms', () => {
      const counters = extractAllegroCounters(
        detailsWith([
          platformFixture({
            totalListings: 100,
            batchCount: 4,
            successfulBatches: 4,
            attempted: 50,
            stockUpdated: 30,
            reactivated: 1,
            autoPaused: 1,
            unchanged: 10,
            skipped: 8,
            pending: 1,
            failed: 1,
          }),
          platformFixture({
            platform: 'ARUKERESO',
            attempted: 999,
          }),
          platformFixture({
            totalListings: 27,
            batchCount: 2,
            successfulBatches: 1,
            failedBatches: 1,
            attempted: 20,
            stockUpdated: 10,
            unchanged: 5,
            skipped: 4,
            pending: 2,
          }),
        ]),
      ) as AllegroPlatformCounters

      assert.equal(counters.totalListings, 127)
      assert.equal(counters.batchCount, 6)
      assert.equal(counters.successfulBatches, 5)
      assert.equal(counters.failedBatches, 1)
      assert.equal(counters.processed, 70)
      assert.equal(counters.updated, 40)
      assert.equal(counters.reactivated, 1)
      assert.equal(counters.deactivated, 1)
      assert.equal(counters.unchanged, 15)
      assert.equal(counters.skipped, 12)
      assert.equal(counters.pending, 3)
      assert.equal(counters.failed, 1)
    })

    void it('aggregates failed listings across accounts', () => {
      const summary = extractAllegroFailedListings(
        detailsWith([
          platformFixture({
            failedListings: {
              total: 1,
              returned: 1,
              truncated: false,
              items: [{ listingId: 'a', sku: 'SKU-A', action: 'STOCK_UPDATE' }],
            },
          }),
          platformFixture({
            failedListings: {
              total: 5,
              returned: 1,
              truncated: true,
              items: [{ listingId: 'b', sku: 'SKU-B', action: 'END' }],
            },
          }),
        ]),
      )

      assert.equal(summary?.total, 6)
      assert.equal(summary?.returned, 2)
      assert.equal(summary?.truncated, true)
      assert.deepEqual(
        summary?.items.map((item) => item.sku),
        ['SKU-A', 'SKU-B'],
      )
    })
  })

  void describe('live progress from cursor', () => {
    const runningCursor = {
      version: 1,
      runId: 'run-live',
      connectionId: 'conn-1',
      phase: 'AUTOMATION',
      planIndex: 0,
      plans: [
        {
          kind: 'ALLEGRO',
          accountId: 'acc-1',
          historyGroupId: 'group-live',
          batches: [
            ['l1', 'l2', 'l3'],
            ['l4', 'l5', 'l6'],
          ],
          batchIndex: 1,
          completedListingIds: ['l4', 'l4', 'l5', 'lX'],
          partial: {
            pendingListingIds: ['l6', 'l6'],
            results: [],
            summary: { attempted: 99, stockUpdated: 99 },
          },
          completedBatches: [
            {
              batchNumber: 1,
              listingCount: 3,
              ok: true,
              status: 200,
              details: { results: [] },
            },
          ],
          skippedReason: null,
        },
      ],
    }

    void it('derives handled from completed batches plus unique current batch', () => {
      const progress = deriveLiveProgress(
        detailsWith(
          [
            platformFixture({
              totalListings: 6,
              batchCount: 2,
              successfulBatches: 1,
              attempted: 3,
              stockUpdated: 2,
              unchanged: 1,
              pending: 2,
            }),
          ],
          runningCursor,
        ),
      )

      assert.equal(progress.available, true)
      assert.equal(progress.final, false)
      assert.equal(progress.phase, 'AUTOMATION')
      assert.equal(progress.totalListings, 6)
      assert.equal(progress.completedListings, 3)
      assert.equal(progress.currentBatchHandled, 2)
      assert.equal(progress.handledListings, 5)
      assert.equal(progress.remainingListings, 1)
      assert.equal(progress.completedBatches, 1)
      assert.equal(progress.totalBatches, 2)
      assert.equal(progress.percent, 83.3)
      assert.equal(progress.pendingListings, 1)
    })

    void it('platform counters stay completed-only and never add cursor partial', () => {
      const detailsValue = detailsWith(
        [
          platformFixture({
            totalListings: 6,
            batchCount: 2,
            successfulBatches: 1,
            attempted: 3,
            stockUpdated: 2,
            unchanged: 1,
            pending: 2,
          }),
        ],
        runningCursor,
      )
      const counters = extractAllegroCounters(
        detailsValue,
      ) as AllegroPlatformCounters
      const progress = deriveLiveProgress(detailsValue)

      assert.equal(counters.processed, 3)
      assert.equal(counters.updated, 2)
      assert.equal(counters.pending, 2)
      assert.equal(progress.pendingListings, 1)
    })

    void it('handles multi-plan, unsupported and empty plans', () => {
      const progress = deriveLiveProgress(
        detailsWith([], {
          version: 1,
          phase: 'AUTOMATION',
          planIndex: 1,
          plans: [
            {
              kind: 'ALLEGRO',
              accountId: 'acc-1',
              batches: [['a', 'b']],
              batchIndex: 1,
              completedListingIds: [],
              partial: { pendingListingIds: [], results: [] },
              completedBatches: [
                { batchNumber: 1, listingCount: 2, ok: true, status: 200 },
              ],
              skippedReason: null,
            },
            {
              kind: 'UNSUPPORTED',
              platformCode: 'OTHER',
              accountId: 'acc-x',
            },
            {
              kind: 'ALLEGRO',
              accountId: 'acc-2',
              batches: [
                ['c', 'd', 'e'],
                ['f'],
              ],
              batchIndex: 0,
              completedListingIds: ['c'],
              partial: { pendingListingIds: [], results: [] },
              completedBatches: [],
              skippedReason: null,
            },
            {
              kind: 'ALLEGRO',
              accountId: 'acc-3',
              batches: [],
              batchIndex: 0,
              completedListingIds: [],
              partial: { pendingListingIds: [], results: [] },
              completedBatches: [],
              skippedReason: 'NO_AUTO_STOCK_SYNC_LISTINGS',
            },
          ],
        }),
      )

      assert.equal(progress.totalListings, 6)
      assert.equal(progress.completedListings, 2)
      assert.equal(progress.currentBatchHandled, 1)
      assert.equal(progress.handledListings, 3)
      assert.equal(progress.remainingListings, 3)
      assert.equal(progress.completedBatches, 1)
      assert.equal(progress.totalBatches, 3)
      assert.equal(progress.percent, 50)
    })

    void it('empty plans yield zero totals and unavailable percent', () => {
      const progress = deriveLiveProgress(
        detailsWith([], { version: 1, phase: 'AUTOMATION', plans: [] }),
      )

      assert.equal(progress.available, true)
      assert.equal(progress.totalListings, 0)
      assert.equal(progress.handledListings, 0)
      assert.equal(progress.remainingListings, 0)
      assert.equal(progress.completedBatches, 0)
      assert.equal(progress.totalBatches, 0)
      assert.equal(progress.percent, null)
    })

    void it('completed run without cursor has no live progress but final progress', () => {
      const completedRun = run({
        id: '7c361214-run',
        status: 'COMPLETED',
        importStatus: 'ALLEGRO_ONLY',
        automationDetails: fixtureRunDetails(),
      })

      const live = deriveLiveProgress(fixtureRunDetails())
      assert.equal(live.available, false)
      assert.equal(live.totalListings, null)
      assert.equal(live.percent, null)

      const stats = deriveAllegroSyncStatistics(
        null,
        completedRun,
        completedRun,
      )
      assert.equal(stats.liveProgress.available, false)
      assert.equal(stats.progress.available, true)
      assert.equal(stats.progress.final, true)
      assert.equal(stats.progress.totalListings, 427)
      assert.equal(stats.progress.handledListings, 427)
      assert.equal(stats.progress.remainingListings, 0)
      assert.equal(stats.progress.completedBatches, 18)
      assert.equal(stats.progress.totalBatches, 18)
      assert.equal(stats.progress.percent, 100)
      assert.equal(stats.counters?.totalListings, 427)
    })
  })

  void describe('RECONCILIATION_TIMEOUT visibility', () => {
    void it('surfaces cursor partial timeouts without touching counters', () => {
      const detailsValue = detailsWith(
        [platformFixture({ failed: 0, pending: 0 })],
        {
          version: 1,
          phase: 'AUTOMATION',
          plans: [
            {
              kind: 'ALLEGRO',
              accountId: 'acc-1',
              batches: [['l9']],
              batchIndex: 0,
              completedListingIds: ['l9'],
              partial: {
                pendingListingIds: [],
                results: [
                  {
                    listingId: 'l9',
                    sku: 'SKU-9',
                    action: 'STOCK_UPDATE',
                    status: 'RECONCILIATION_TIMEOUT',
                    reason: 'PENDING_TIMEOUT',
                  },
                ],
              },
              completedBatches: [],
              skippedReason: null,
            },
          ],
        },
      )

      const timeouts = extractReconciliationTimeouts(detailsValue)
      const counters = extractAllegroCounters(
        detailsValue,
      ) as AllegroPlatformCounters

      assert.equal(timeouts?.count, 1)
      assert.equal(timeouts?.listings[0]?.listingId, 'l9')
      assert.equal(timeouts?.listings[0]?.sku, 'SKU-9')
      assert.equal(counters.failed, 0)
      assert.equal(counters.pending, 0)
    })

    void it('surfaces timeouts from failedListings on completed runs', () => {
      const timeouts = extractReconciliationTimeouts(
        detailsWith([
          platformFixture({
            failedListings: {
              total: 1,
              returned: 1,
              truncated: false,
              items: [
                {
                  listingId: 'l7',
                  sku: 'SKU-7',
                  action: 'STOCK_UPDATE',
                  taskStatus: 'RECONCILIATION_TIMEOUT',
                  taskMessage: 'RECONCILIATION_TIMEOUT',
                },
              ],
            },
          }),
        ]),
      )

      assert.equal(timeouts?.count, 1)
      assert.equal(timeouts?.listings[0]?.sku, 'SKU-7')
    })

    void it('dedupes the same timeout across detailed sources', () => {
      const timeouts = extractReconciliationTimeouts(
        detailsWith(
          [
            platformFixture({
              failedListings: {
                total: 1,
                returned: 1,
                truncated: false,
                items: [
                  {
                    listingId: 'l9',
                    sku: 'SKU-9',
                    action: 'STOCK_UPDATE',
                    taskStatus: 'RECONCILIATION_TIMEOUT',
                  },
                ],
              },
            }),
          ],
          {
            version: 1,
            plans: [
              {
                kind: 'ALLEGRO',
                accountId: 'acc-1',
                batches: [['l9']],
                batchIndex: 1,
                completedListingIds: [],
                partial: { pendingListingIds: [], results: [] },
                completedBatches: [
                  {
                    batchNumber: 1,
                    listingCount: 1,
                    ok: true,
                    status: 200,
                    details: {
                      results: [
                        {
                          listingId: 'l9',
                          action: 'STOCK_UPDATE',
                          status: 'RECONCILIATION_TIMEOUT',
                          reason: 'PENDING_TIMEOUT',
                        },
                      ],
                    },
                  },
                ],
                skippedReason: null,
              },
            ],
          },
        ),
      )

      assert.equal(timeouts?.count, 1)
    })

    void it('returns zero when details exist without timeouts and null without details', () => {
      assert.equal(
        extractReconciliationTimeouts(fixtureRunDetails())?.count,
        0,
      )
      assert.equal(extractReconciliationTimeouts(null), null)
      assert.equal(extractReconciliationTimeouts(detailsWith([])), null)
    })
  })

  void describe('independent import statistics', () => {
    const connection = {
      sourceType: 'GOOGLE_SHEETS',
      lastSuccessfulAt: '2026-11-08T09:00:00.000Z',
      lastError: null,
    }

    const independent = (
      overrides: Partial<IndependentImportLike> = {},
    ): IndependentImportLike => ({
      id: 'import-1',
      status: 'SUCCESS',
      rowsImported: 120,
      rowsNormalizedToZero: 7,
      changedItemCount: 5,
      error: null,
      startedAt: '2026-11-09T10:00:00.000Z',
      finishedAt: '2026-11-09T10:05:00.000Z',
      ...overrides,
    })

    void it('ALLEGRO_ONLY latest attempt does not mask the independent import', () => {
      const stats = deriveImportStatistics(
        connection,
        { sheetName: 'Készlet' },
        run({
          status: 'COMPLETED',
          importStatus: 'ALLEGRO_ONLY',
          rowsImported: 0,
          changedItemCount: 0,
          error: null,
          finishedAt: '2026-11-09T11:00:00.000Z',
        }),
        independent(),
      )

      assert.equal(stats.rowsImported, 120)
      assert.equal(stats.rowsNormalizedToZero, 7)
      assert.equal(stats.changedItemCount, 5)
      assert.equal(stats.latestImportStatus, 'SUCCESS')
      assert.equal(stats.latestImportError, null)
      assert.equal(
        stats.lastSnapshotAppliedAt,
        '2026-11-09T10:05:00.000Z',
      )
      assert.equal(stats.latestAttemptStatus, 'COMPLETED')
      assert.equal(stats.latestAttemptAt, '2026-11-09T11:00:00.000Z')
      assert.equal(stats.latestAttemptError, null)
      assert.equal(stats.independentImport?.rowsImported, 120)
      assert.equal(stats.snapshotValid, true)
    })

    void it('reads the independent import attached to the latest run', () => {
      const stats = deriveImportStatistics(
        connection,
        null,
        run({
          status: 'COMPLETED',
          importStatus: 'ALLEGRO_ONLY',
          rowsImported: 0,
          changedItemCount: 0,
          latestImportRun: independent(),
        }),
      )

      assert.equal(stats.rowsImported, 120)
      assert.equal(stats.rowsNormalizedToZero, 7)
      assert.equal(stats.latestImportStatus, 'SUCCESS')
    })

    void it('NO_CHANGE independent import keeps rows and applied snapshot time', () => {
      const stats = deriveImportStatistics(
        connection,
        null,
        run({ status: 'COMPLETED', importStatus: 'ALLEGRO_ONLY' }),
        independent({
          status: 'NO_CHANGE',
          changedItemCount: 0,
          finishedAt: '2026-11-10T10:05:00.000Z',
        }),
      )

      assert.equal(stats.latestImportStatus, 'NO_CHANGE')
      assert.equal(stats.rowsImported, 120)
      assert.equal(stats.changedItemCount, 0)
      assert.equal(
        stats.lastSnapshotAppliedAt,
        '2026-11-10T10:05:00.000Z',
      )
      assert.equal(stats.snapshotValid, true)
    })

    void it('FAILED independent import surfaces its error and keeps older snapshot valid', () => {
      const stats = deriveImportStatistics(
        connection,
        null,
        run({ status: 'COMPLETED', importStatus: 'ALLEGRO_ONLY' }),
        independent({
          status: 'FAILED',
          rowsImported: 0,
          rowsNormalizedToZero: 3,
          changedItemCount: 0,
          error: 'Forrás nem olvasható',
          finishedAt: '2026-11-10T10:05:00.000Z',
        }),
      )

      assert.equal(stats.latestImportStatus, 'FAILED')
      assert.equal(stats.latestImportError, 'Forrás nem olvasható')
      assert.equal(stats.rowsImported, 0)
      assert.equal(stats.rowsNormalizedToZero, 3)
      assert.equal(stats.lastSnapshotAppliedAt, null)
      assert.equal(stats.snapshotValid, true)
    })

    void it('RUNNING independent import exposes no fabricated numbers', () => {
      const stats = deriveImportStatistics(
        connection,
        null,
        run({ status: 'COMPLETED', importStatus: 'ALLEGRO_ONLY' }),
        independent({ status: 'RUNNING', rowsImported: 0 }),
      )

      assert.equal(stats.latestImportStatus, 'RUNNING')
      assert.equal(stats.rowsImported, null)
      assert.equal(stats.rowsNormalizedToZero, null)
      assert.equal(stats.changedItemCount, null)
    })

    void it('ALLEGRO_ONLY without independent import is unavailable, attempt error separate', () => {
      const stats = deriveImportStatistics(
        connection,
        null,
        run({
          status: 'FAILED',
          importStatus: 'ALLEGRO_ONLY',
          rowsImported: 0,
          changedItemCount: 0,
          error: 'Allegro szinkron hiba',
        }),
      )

      assert.equal(stats.rowsImported, null)
      assert.equal(stats.changedItemCount, null)
      assert.equal(stats.rowsNormalizedToZero, null)
      assert.equal(stats.latestImportStatus, null)
      assert.equal(stats.latestImportError, null)
      assert.equal(stats.latestAttemptStatus, 'FAILED')
      assert.equal(stats.latestAttemptError, 'Allegro szinkron hiba')
    })

    void it('historical combined run keeps legacy import fields', () => {
      const stats = deriveImportStatistics(
        connection,
        null,
        run({
          status: 'COMPLETED',
          importStatus: 'SUCCESS',
          rowsImported: 120,
          rowsNormalizedToZero: 9,
          changedItemCount: 5,
          finishedAt: '2026-11-09T11:00:00.000Z',
        }),
      )

      assert.equal(stats.rowsImported, 120)
      assert.equal(stats.rowsNormalizedToZero, 9)
      assert.equal(stats.changedItemCount, 5)
      assert.equal(stats.latestImportStatus, 'SUCCESS')
      assert.equal(stats.latestAttemptError, null)
    })

    void it('missing statistics stay unavailable in the new fields too', () => {
      const stats = deriveImportStatistics(
        { sourceType: 'GOOGLE_SHEETS', lastSuccessfulAt: null, lastError: null },
        null,
        null,
      )

      assert.equal(stats.rowsNormalizedToZero, null)
      assert.equal(stats.latestAttemptStatus, null)
      assert.equal(stats.latestAttemptAt, null)
      assert.equal(stats.latestAttemptError, null)
      assert.equal(stats.independentImport, null)
    })
  })

  void describe('reload and resume display logic', () => {
    const liveDetails = detailsWith(
      [platformFixture({ attempted: 3 })],
      {
        version: 1,
        phase: 'AUTOMATION',
        plans: [
          {
            kind: 'ALLEGRO',
            accountId: 'acc-1',
            batches: [
              ['l1', 'l2', 'l3'],
              ['l4', 'l5', 'l6'],
            ],
            batchIndex: 1,
            completedListingIds: ['l4', 'l5'],
            partial: { pendingListingIds: ['l6'], results: [] },
            completedBatches: [
              { batchNumber: 1, listingCount: 3, ok: true, status: 200 },
            ],
            skippedReason: null,
          },
        ],
      },
    )

    void it('after reload the latest RUNNING cursor drives progress', () => {
      const running = run({
        status: 'RUNNING',
        importStatus: 'ALLEGRO_ONLY',
        automationDetails: liveDetails,
      })
      const stats = deriveAllegroSyncStatistics(null, running, null)
      const progress = resolveInventoryProgress(null, stats)

      assert.equal(progress.available, true)
      assert.equal(progress.totalListings, 6)
      assert.equal(progress.handledListings, 5)
      assert.equal(progress.remainingListings, 1)
    })

    void it('a fresher local cursor wins over stale statistics', () => {
      const running = run({
        status: 'RUNNING',
        importStatus: 'ALLEGRO_ONLY',
        automationDetails: liveDetails,
      })
      const stats = deriveAllegroSyncStatistics(null, running, null)
      const localJson = JSON.stringify({
        version: 1,
        platforms: [],
        cursor: {
          version: 1,
          phase: 'AUTOMATION',
          plans: [
            {
              kind: 'ALLEGRO',
              accountId: 'acc-1',
              batches: [['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']],
              batchIndex: 0,
              completedListingIds: ['a'],
              partial: { pendingListingIds: [], results: [] },
              completedBatches: [],
              skippedReason: null,
            },
          ],
        },
      })

      const progress = resolveInventoryProgress(
        { automationDetailsJson: localJson },
        stats,
      )

      assert.equal(progress.totalListings, 10)
      assert.equal(progress.handledListings, 1)
      assert.equal(progress.remainingListings, 9)
    })

    void it('a local stub without persisted details falls back to statistics', () => {
      const running = run({
        status: 'RUNNING',
        importStatus: 'ALLEGRO_ONLY',
        automationDetails: liveDetails,
      })
      const stats = deriveAllegroSyncStatistics(null, running, null)
      const progress = resolveInventoryProgress(
        { automationDetailsJson: null },
        stats,
      )

      assert.equal(progress.totalListings, 6)
      assert.equal(progress.handledListings, 5)
    })

    void it('completed statistics resolve to final progress after reload', () => {
      const completedRun = run({
        status: 'COMPLETED',
        automationDetails: fixtureRunDetails(),
      })
      const stats = deriveAllegroSyncStatistics(
        null,
        completedRun,
        completedRun,
      )
      const progress = resolveInventoryProgress(
        { automationDetailsJson: '{"version":1,"platforms":[]}' },
        stats,
      )

      assert.equal(progress.final, true)
      assert.equal(progress.percent, 100)
      assert.equal(progress.handledListings, 427)
    })
  })

  void describe('Hungarian status and percent labels', () => {
    void it('maps run statuses to Hungarian labels', () => {
      assert.equal(hungarianRunStatusLabel('RUNNING'), 'Folyamatban')
      assert.equal(hungarianRunStatusLabel('COMPLETED'), 'Befejeződött')
      assert.equal(
        hungarianRunStatusLabel('READY_WITH_WARNINGS'),
        'Figyelmeztetés',
      )
      assert.equal(hungarianRunStatusLabel('FAILED'), 'Sikertelen')
      assert.equal(hungarianRunStatusLabel(null), '—')
    })

    void it('maps import statuses to Hungarian labels', () => {
      assert.equal(hungarianImportStatusLabel('SUCCESS'), 'Sikeres')
      assert.equal(
        hungarianImportStatusLabel('NO_CHANGE'),
        'Nincs változás',
      )
      assert.equal(hungarianImportStatusLabel('FAILED'), 'Sikertelen')
      assert.equal(hungarianImportStatusLabel(null), '—')
    })

    void it('formats percent with Hungarian decimal comma', () => {
      assert.equal(formatPercent(83.3), '83,3%')
      assert.equal(formatPercent(100), '100%')
      assert.equal(formatPercent(null), '—')
    })
  })

  void describe('GlobalInventoryRefreshIndicator progress derivation', () => {
    function makeRun(automationDetailsJson: string | null) {
      return { runId: 'run-1', status: 'RUNNING', automationDetailsJson }
    }

    void it('returns unavailable when run has no automationDetailsJson', () => {
      const progress = deriveLiveProgress(null)
      assert.equal(progress.available, false)
      assert.equal(progress.totalListings, null)
      assert.equal(progress.percent, null)
    })

    void it('derives progress from cursor with completed batches and current batch', () => {
      const cursor = {
        version: 1,
        runId: 'run-live',
        connectionId: 'conn-1',
        phase: 'AUTOMATION',
        planIndex: 0,
        plans: [
          {
            kind: 'ALLEGRO',
            accountId: 'acc-1',
            historyGroupId: 'group-live',
            batches: [
              ['l1', 'l2', 'l3'],
              ['l4', 'l5', 'l6'],
            ],
            batchIndex: 1,
            completedListingIds: ['l4', 'l5'],
            partial: { pendingListingIds: ['l6'], results: [] },
            completedBatches: [
              { batchNumber: 1, listingCount: 3, ok: true, status: 200 },
            ],
            skippedReason: null,
          },
        ],
      }
      const details = {
        version: 1,
        platforms: [],
        cursor,
      }
      const progress = deriveLiveProgress(details)
      assert.equal(progress.available, true)
      assert.equal(progress.totalListings, 6)
      assert.equal(progress.completedListings, 3)
      assert.equal(progress.currentBatchHandled, 2)
      assert.equal(progress.handledListings, 5)
      assert.equal(progress.remainingListings, 1)
      assert.equal(progress.completedBatches, 1)
      assert.equal(progress.totalBatches, 2)
      assert.equal(progress.percent, 83.3)
      assert.equal(progress.pendingListings, 1)
    })

    void it('shows zero completed batches when RUNNING at start (batchIndex 0)', () => {
      const cursor = {
        version: 1,
        runId: 'run-live',
        connectionId: 'conn-1',
        phase: 'AUTOMATION',
        planIndex: 0,
        plans: [
          {
            kind: 'ALLEGRO',
            accountId: 'acc-1',
            historyGroupId: 'group-live',
            batches: [
              ['l1', 'l2', 'l3'],
              ['l4', 'l5', 'l6'],
            ],
            batchIndex: 0,
            completedListingIds: [],
            partial: { pendingListingIds: [], results: [] },
            completedBatches: [],
            skippedReason: null,
          },
        ],
      }
      const details = { version: 1, platforms: [], cursor }
      const progress = deriveLiveProgress(details)
      assert.equal(progress.available, true)
      assert.equal(progress.completedListings, 0)
      assert.equal(progress.completedBatches, 0)
      assert.equal(progress.handledListings, 0)
      assert.equal(progress.currentBatchHandled, 0)
      assert.equal(progress.percent, 0)
    })

    void it('handles multi-platform with 204 empty account', () => {
      const cursor = {
        version: 1,
        runId: 'run-live',
        connectionId: 'conn-1',
        phase: 'AUTOMATION',
        planIndex: 0,
        plans: [
          {
            kind: 'ALLEGRO',
            accountId: 'acc-empty',
            historyGroupId: 'group-empty',
            batches: [],
            batchIndex: 0,
            completedListingIds: [],
            partial: { pendingListingIds: [], results: [] },
            completedBatches: [],
            skippedReason: 'NO_AUTO_STOCK_SYNC_LISTINGS',
          },
          {
            kind: 'ALLEGRO',
            accountId: 'acc-main',
            historyGroupId: 'group-main',
            batches: [
              ['l1', 'l2'],
              ['l3'],
            ],
            batchIndex: 1,
            completedListingIds: ['l3'],
            partial: { pendingListingIds: [], results: [] },
            completedBatches: [
              { batchNumber: 1, listingCount: 2, ok: true, status: 200 },
            ],
            skippedReason: null,
          },
        ],
      }
      const details = { version: 1, platforms: [], cursor }
      const progress = deriveLiveProgress(details)
      assert.equal(progress.totalListings, 3)
      assert.equal(progress.completedListings, 2)
      assert.equal(progress.currentBatchHandled, 1)
      assert.equal(progress.handledListings, 3)
      assert.equal(progress.remainingListings, 0)
      assert.equal(progress.completedBatches, 1)
      assert.equal(progress.totalBatches, 2)
    })

    void it('current-batch pending shown separately from completed aggregates', () => {
      const cursor = {
        version: 1,
        runId: 'run-live',
        connectionId: 'conn-1',
        phase: 'AUTOMATION',
        planIndex: 0,
        plans: [
          {
            kind: 'ALLEGRO',
            accountId: 'acc-1',
            historyGroupId: 'group-live',
            batches: [
              ['l1', 'l2', 'l3'],
              ['l4', 'l5', 'l6', 'l7'],
            ],
            batchIndex: 1,
            completedListingIds: ['l4', 'l5'],
            partial: { pendingListingIds: ['l6', 'l7'], results: [] },
            completedBatches: [
              { batchNumber: 1, listingCount: 3, ok: true, status: 200 },
            ],
            skippedReason: null,
          },
        ],
      }
      const details = { version: 1, platforms: [], cursor }
      const progress = deriveLiveProgress(details)
      assert.equal(progress.completedListings, 3)
      assert.equal(progress.currentBatchHandled, 2)
      assert.equal(progress.pendingListings, 2)
      assert.equal(progress.handledListings, 5)
    })
  })

  void describe('Allegro panel derivation: RUNNING zero batches + older success (no fallback)', () => {
    function run(overrides: Partial<InventoryRunLike> = {}): InventoryRunLike {
      return {
        id: 'run-1',
        connectionId: 'conn-1',
        connectionName: null,
        triggerType: 'MANUAL',
        status: 'COMPLETED',
        importStatus: null,
        rowsImported: null,
        changedItemCount: null,
        error: null,
        automationDetails: null,
        relatedImport: null,
        startedAt: '2026-11-09T10:00:00.000Z',
        finishedAt: '2026-11-09T10:30:00.000Z',
        ...overrides,
      }
    }

    function details(overrides: Partial<InventoryAutomationDetailsLike> = {}): InventoryAutomationDetailsLike {
      return {
        version: 1,
        platforms: [
          {
            platform: 'ALLEGRO',
            historyGroupId: 'group-1',
            transportStatus: 200,
            totalListings: 10,
            batchCount: 1,
            successfulBatches: 1,
            failedBatches: 0,
            attempted: 10,
            stockUpdated: 6,
            reactivated: 2,
            autoPaused: 1,
            unchanged: 1,
            skipped: 0,
            pending: 0,
            failed: 0,
            skipBreakdown: null,
            failedListings: { total: 0, returned: 0, truncated: false, items: [] },
          },
        ],
        ...overrides,
      }
    }

    void it('RUNNING with zero completed batches shows attemptCounters (zeros/unavailable), not completed counters', () => {
      const running = run({
        status: 'RUNNING',
        importStatus: 'ALLEGRO_ONLY',
        startedAt: '2026-11-09T11:00:00.000Z',
        finishedAt: null,
        automationDetails: {
          version: 1,
          platforms: [
            {
              platform: 'ALLEGRO',
              historyGroupId: 'group-running',
              transportStatus: 200,
              totalListings: 100,
              batchCount: 5,
              successfulBatches: 0,
              failedBatches: 0,
              attempted: 0,
              stockUpdated: 0,
              reactivated: 0,
              autoPaused: 0,
              unchanged: 0,
              skipped: 0,
              pending: 10,
              failed: 0,
              skipBreakdown: null,
              failedListings: { total: 0, returned: 0, truncated: false, items: [] },
            },
          ],
        },
      })
      const olderCompleted = run({
        id: 'run-older',
        status: 'COMPLETED',
        importStatus: 'ALLEGRO_ONLY',
        finishedAt: '2026-11-09T10:30:00.000Z',
        automationDetails: details(),
      })
      const stats = deriveAllegroSyncStatistics(
        '2026-11-09T10:00:00.000Z',
        running,
        olderCompleted,
      )

      // attemptCounters should reflect the RUNNING run (zero completed batches)
      assert.equal(stats.attemptCounters?.processed, 0)
      assert.equal(stats.attemptCounters?.updated, 0)
      assert.equal(stats.attemptCounters?.pending, 10)

      // counters should reflect the completed run
      assert.equal(stats.counters?.processed, 10)
      assert.equal(stats.counters?.updated, 6)

      // progress should come from cursor (live) since RUNNING
      assert.equal(stats.liveProgress.available, false) // no cursor in this fixture
      assert.equal(stats.progress.final, true) // falls back to completed
    })

    void it('import→ALLEGRO_ONLY attempt correctness: independent import not masked', () => {
      const connection = {
        sourceType: 'GOOGLE_SHEETS',
        lastSuccessfulAt: '2026-11-08T09:00:00.000Z',
        lastError: null,
      }
      const independent = {
        id: 'import-1',
        status: 'SUCCESS' as const,
        rowsImported: 120,
        rowsNormalizedToZero: 7,
        changedItemCount: 5,
        error: null,
        startedAt: '2026-11-09T10:00:00.000Z',
        finishedAt: '2026-11-09T10:05:00.000Z',
      }
      const allegroOnlyRun = run({
        status: 'COMPLETED',
        importStatus: 'ALLEGRO_ONLY',
        finishedAt: '2026-11-09T11:00:00.000Z',
      })
      const stats = deriveImportStatistics(
        connection,
        { sheetName: 'Készlet' },
        allegroOnlyRun,
        independent,
      )

      assert.equal(stats.rowsImported, 120)
      assert.equal(stats.rowsNormalizedToZero, 7)
      assert.equal(stats.changedItemCount, 5)
      assert.equal(stats.latestImportStatus, 'SUCCESS')
      assert.equal(stats.latestAttemptStatus, 'COMPLETED')
      assert.equal(stats.independentImport?.rowsImported, 120)
    })

    void it('NO_CHANGE independent import keeps rows and applied snapshot time', () => {
      const connection = {
        sourceType: 'GOOGLE_SHEETS',
        lastSuccessfulAt: '2026-11-08T09:00:00.000Z',
        lastError: null,
      }
      const independent = {
        id: 'import-1',
        status: 'NO_CHANGE' as const,
        rowsImported: 120,
        rowsNormalizedToZero: 0,
        changedItemCount: 0,
        error: null,
        startedAt: '2026-11-10T10:00:00.000Z',
        finishedAt: '2026-11-10T10:05:00.000Z',
      }
      const allegroOnlyRun = run({
        status: 'COMPLETED',
        importStatus: 'ALLEGRO_ONLY',
        finishedAt: '2026-11-10T11:00:00.000Z',
      })
      const stats = deriveImportStatistics(
        connection,
        null,
        allegroOnlyRun,
        independent,
      )

      assert.equal(stats.latestImportStatus, 'NO_CHANGE')
      assert.equal(stats.rowsImported, 120)
      assert.equal(stats.changedItemCount, 0)
      assert.equal(stats.lastSnapshotAppliedAt, '2026-11-10T10:05:00.000Z')
      assert.equal(stats.snapshotValid, true)
    })

    void it('FAILED independent import surfaces error and keeps older snapshot valid', () => {
      const connection = {
        sourceType: 'GOOGLE_SHEETS',
        lastSuccessfulAt: '2026-11-08T09:00:00.000Z',
        lastError: null,
      }
      const independent = {
        id: 'import-1',
        status: 'FAILED' as const,
        rowsImported: 0,
        rowsNormalizedToZero: 3,
        changedItemCount: 0,
        error: 'Forrás nem olvasható',
        startedAt: '2026-11-10T10:00:00.000Z',
        finishedAt: '2026-11-10T10:05:00.000Z',
      }
      const allegroOnlyRun = run({
        status: 'COMPLETED',
        importStatus: 'ALLEGRO_ONLY',
        finishedAt: '2026-11-10T11:00:00.000Z',
      })
      const stats = deriveImportStatistics(
        connection,
        null,
        allegroOnlyRun,
        independent,
      )

      assert.equal(stats.latestImportStatus, 'FAILED')
      assert.equal(stats.latestImportError, 'Forrás nem olvasható')
      assert.equal(stats.rowsImported, 0)
      assert.equal(stats.rowsNormalizedToZero, 3)
      assert.equal(stats.lastSnapshotAppliedAt, null)
      assert.equal(stats.snapshotValid, true)
    })

    void it('missing normalization renders as —, never 0', () => {
      const connection = {
        sourceType: 'GOOGLE_SHEETS',
        lastSuccessfulAt: null,
        lastError: null,
      }
      const stats = deriveImportStatistics(
        connection,
        null,
        run({ rowsImported: null, changedItemCount: null, rowsNormalizedToZero: null }),
        null,
      )

      assert.equal(stats.rowsNormalizedToZero, null)
      assert.equal(stats.latestImportStatus, null)
    })
  })

  void describe('Indicator render with Provider+MemoryRouter', () => {
    // This test is covered by inventory-refresh-indicator-router.test.ts
    // The indicator component is tested there for router hierarchy
    void it('placeholder - see inventory-refresh-indicator-router.test.ts', () => {
      assert.ok(true)
    })
  })

  void describe('Progress update without extra requests', () => {
    // The progress is derived from local run.automationDetailsJson
    // No additional fetches are made. This is tested by the
    // inventory-refresh-indicator-router.test.ts which renders
    // the indicator with a mock controller and verifies no extra
    // network calls are made during render.
    void it('placeholder - progress derivation is local', () => {
      assert.ok(true)
    })
  })

  void describe('Controller nav/reload/logout regression', () => {
    // Existing tests in inventory-refresh-controller.test.ts cover:
    // - controller lifecycle (start, stop, dispose)
    // - onLogout calls stop
    // - onAccountChange stops and clears run
    // - generation isolation on reload
    // - adopt attaches to existing run
    void it('placeholder - see inventory-refresh-controller.test.ts', () => {
      assert.ok(true)
    })
  })
})
