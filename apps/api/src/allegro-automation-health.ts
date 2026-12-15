/**
 * E2.6: read-only Allegro automation health diagnostics.
 *
 * Diagnostic results are not mutation authorisation.
 * Cached remote state is never represented as a live observation.
 */

import { PUBLICATION_TERMINAL_STATUSES } from './allegro-publication-operation.js'
import { ZERO_STOCK_IMPORT_MAX_AGE_MS } from './allegro-publication-intent.js'
import { LEGACY_ADOPTION_REMOTE_MAX_AGE_MS } from './legacy-ownership-adoption.js'
import { isTerminalStockCommand } from './inventory-mutation-journal.js'

export const HEALTH_COMMAND_WARNING_MS = 15 * 60 * 1000
export const HEALTH_COMMAND_OLD_MS = 72 * 60 * 60 * 1000

export type HealthFreshness =
  | 'FRESH'
  | 'STALE'
  | 'UNKNOWN'

export type HealthSeverity =
  | 'CRITICAL'
  | 'WARNING'
  | 'INFO'

export type HealthIssueCode =
  | 'ZERO_STOCK_ACTIVE_OFFER'
  | 'NORMALIZED_ZERO_STOCK'
  | 'LEGACY_OWNERSHIP'
  | 'AUTO_PAUSE_ACTIVE_MISMATCH'
  | 'SOURCE_STOCK_UNKNOWN'
  | 'IMPORT_NOT_COMPLETE'
  | 'IMPORT_STALE'
  | 'REMOTE_STATE_STALE'
  | 'REMOTE_STATE_UNKNOWN'
  | 'AUTO_STOCK_SYNC_DISABLED'
  | 'STOCK_LOCKED'
  | 'MANUAL_PUBLICATION_INTENT'
  | 'CAMPAIGN_PROTECTED'
  | 'PRICE_SCHEDULE_PROTECTED'
  | 'PUBLICATION_COMMAND_UNRESOLVED'
  | 'PUBLICATION_COMMAND_AGED'
  | 'PUBLICATION_COMMAND_OLD'
  | 'STOCK_COMMAND_UNRESOLVED'
  | 'LEGACY_SYNC_PENDING'
  | 'ADOPTION_PHASE_OPEN'

export type HealthIssue = {
  code: HealthIssueCode
  severity: HealthSeverity
}

export type HealthCommand = {
  status: string | null
  occurredAt: string | null
}

export type AutomationHealthFacts = {
  listingId: string
  offerId: string
  sku: string

  sourceStock: number | null
  normalizedToZero: boolean

  importStatus: string | null
  importRowsImported: number | null
  importFinishedAt: string | null

  remoteStatus: string | null
  remoteStock: number | null
  remoteLastSyncedAt: string | null

  desiredStatus: string | null
  intentSource: string | null
  intentId: string | null
  stockAutoPaused: boolean
  autoStockSync: boolean
  stockLocked: boolean

  campaignProtected: boolean
  priceScheduleProtected: boolean
  adoptionPhase: boolean

  publicationCommand: HealthCommand | null
  stockCommand: HealthCommand | null
  legacySyncPending: boolean
}

export function healthAgeMs(
  timestamp: string | null,
  now: Date,
): number | null {
  if (!timestamp) return null

  const age = now.getTime() - Date.parse(timestamp)

  return Number.isFinite(age) && age >= 0
    ? age
    : null
}

export function healthFreshness(
  timestamp: string | null,
  now: Date,
  maxAgeMs: number,
): HealthFreshness {
  const age = healthAgeMs(timestamp, now)

  if (age === null) return 'UNKNOWN'

  return age <= maxAgeMs ? 'FRESH' : 'STALE'
}

export function evaluateAutomationHealth(
  facts: AutomationHealthFacts,
  now: Date,
) {
  const issues: HealthIssue[] = []

  const add = (
    code: HealthIssueCode,
    severity: HealthSeverity,
  ) => {
    issues.push({ code, severity })
  }

  const importComplete =
    ['SUCCESS', 'NO_CHANGE'].includes(facts.importStatus ?? '') &&
    (facts.importRowsImported ?? 0) > 0 &&
    healthAgeMs(facts.importFinishedAt, now) !== null

  const importFreshness = importComplete
    ? healthFreshness(
        facts.importFinishedAt,
        now,
        ZERO_STOCK_IMPORT_MAX_AGE_MS,
      )
    : 'UNKNOWN'

  const remoteFreshness = healthFreshness(
    facts.remoteLastSyncedAt,
    now,
    LEGACY_ADOPTION_REMOTE_MAX_AGE_MS,
  )

  const cachedActive = facts.remoteStatus === 'ACTIVE'

  const sourceKnown =
    facts.sourceStock !== null &&
    Number.isInteger(facts.sourceStock) &&
    facts.sourceStock >= 0

  const sourceZero = sourceKnown && facts.sourceStock === 0

  const cachedZeroStockExposure =
    cachedActive && sourceZero

  const freshZeroStockExposure =
    cachedZeroStockExposure &&
    importFreshness === 'FRESH' &&
    remoteFreshness === 'FRESH' &&
    !facts.normalizedToZero

  if (!importComplete) {
    add('IMPORT_NOT_COMPLETE', 'WARNING')
  } else if (importFreshness === 'STALE') {
    add('IMPORT_STALE', 'WARNING')
  }

  if (!sourceKnown) {
    add('SOURCE_STOCK_UNKNOWN', 'WARNING')
  }

  if (
    !facts.remoteStatus ||
    facts.remoteStatus === 'UNKNOWN' ||
    remoteFreshness === 'UNKNOWN'
  ) {
    add('REMOTE_STATE_UNKNOWN', 'WARNING')
  } else if (remoteFreshness === 'STALE') {
    add('REMOTE_STATE_STALE', 'WARNING')
  }

  if (cachedZeroStockExposure) {
    add(
      'ZERO_STOCK_ACTIVE_OFFER',
      freshZeroStockExposure ? 'CRITICAL' : 'WARNING',
    )

    if (facts.normalizedToZero) {
      add('NORMALIZED_ZERO_STOCK', 'WARNING')
    }

    if (!facts.autoStockSync) {
      add('AUTO_STOCK_SYNC_DISABLED', 'INFO')
    }

    if (facts.stockLocked) {
      add('STOCK_LOCKED', 'INFO')
    }

    if (facts.intentSource === 'MANUAL') {
      add('MANUAL_PUBLICATION_INTENT', 'INFO')
    }

    if (facts.campaignProtected) {
      add('CAMPAIGN_PROTECTED', 'INFO')
    }

    if (facts.priceScheduleProtected) {
      add('PRICE_SCHEDULE_PROTECTED', 'INFO')
    }
  }

  if (facts.stockAutoPaused && !facts.intentSource) {
    add('LEGACY_OWNERSHIP', 'WARNING')
  }

  if (facts.stockAutoPaused && cachedActive) {
    add('AUTO_PAUSE_ACTIVE_MISMATCH', 'WARNING')
  }

  if (facts.adoptionPhase) {
    add('ADOPTION_PHASE_OPEN', 'INFO')
  }

  if (
    facts.publicationCommand &&
    !PUBLICATION_TERMINAL_STATUSES.includes(
      facts.publicationCommand.status ?? '',
    )
  ) {
    add('PUBLICATION_COMMAND_UNRESOLVED', 'WARNING')

    const age = healthAgeMs(
      facts.publicationCommand.occurredAt,
      now,
    )

    if (age !== null && age >= HEALTH_COMMAND_OLD_MS) {
      add('PUBLICATION_COMMAND_OLD', 'WARNING')
    } else if (
      age !== null &&
      age >= HEALTH_COMMAND_WARNING_MS
    ) {
      add('PUBLICATION_COMMAND_AGED', 'WARNING')
    }
  }

  if (
    facts.stockCommand &&
    !isTerminalStockCommand(facts.stockCommand.status ?? '')
  ) {
    add('STOCK_COMMAND_UNRESOLVED', 'WARNING')
  }

  if (facts.legacySyncPending) {
    add('LEGACY_SYNC_PENDING', 'WARNING')
  }

  const severity: HealthSeverity | null =
    issues.some(issue => issue.severity === 'CRITICAL')
      ? 'CRITICAL'
      : issues.some(issue => issue.severity === 'WARNING')
        ? 'WARNING'
        : issues.length > 0
          ? 'INFO'
          : null

  return {
    listingId: facts.listingId,
    offerId: facts.offerId,
    sku: facts.sku,
    sourceStock: facts.sourceStock,
    normalizedToZero: facts.normalizedToZero,
    cachedRemoteStock: facts.remoteStock,
    cachedRemoteStatus: facts.remoteStatus,
    remoteLastSyncedAt: facts.remoteLastSyncedAt,
    importFinishedAt: facts.importFinishedAt,
    importFreshness,
    remoteFreshness,
    cachedZeroStockExposure,
    freshZeroStockExposure,
    severity,
    issues,
  }
}
