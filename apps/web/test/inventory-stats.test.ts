import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  classifyImportStatus,
  deriveAllegroSyncStatistics,
  deriveImportStatistics,
  extractAllegroCounters,
  formatCounter,
  formatUnavailable,
  isActualImport,
  type AllegroPlatformCounters,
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
          'latestImportError',
          'lastSnapshotAppliedAt',
          'lastSuccessfulAt',
          'latestImportStatus',
          'latestRun',
          'rowsImported',
          'snapshotValid',
        ].sort(),
      )
    })
  })
})
