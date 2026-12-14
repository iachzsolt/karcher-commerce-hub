import { PUBLICATION_TERMINAL_STATUSES } from './allegro-publication-operation.js'

export type StockPolicyInput = {
  observedStock: number | null
  desiredStock: number | null
  publicationStatus: string | null
  desiredPublicationStatus: string | null
  stockAutoPaused: boolean
  stockLocked: boolean
  autoStockSync: boolean
  duplicateOfferCount: number
}

/** Quantity equality, sellability and ownership are independent concepts. */
export function observedStockMatches(desired: number | null, observed: number | null) {
  return desired !== null && observed !== null && desired === observed
}

export function compareObservedStock(desired: number | null, observed: number | null, desiredPublication: string | null, publication: string | null) {
  if (desiredPublication === 'INACTIVE' && ['ENDED', 'INACTIVE'].includes(publication ?? '')) return 'SUPPRESSED'
  if (desired === null) return 'NOT_CONFIGURED'
  if (observed === null) return 'UNAVAILABLE'
  return observedStockMatches(desired, observed) ? 'MATCH' : 'MISMATCH'
}

export function resolveAllegroStockPolicy(input: StockPolicyInput) {
  const intentionallyInactive = input.desiredPublicationStatus === 'INACTIVE' &&
    ['ENDED', 'INACTIVE'].includes(input.publicationStatus ?? '')
  const rawMatches = observedStockMatches(input.desiredStock, input.observedStock)
  const comparison = compareObservedStock(input.desiredStock, input.observedStock, input.desiredPublicationStatus, input.publicationStatus)
  return {
    ...input,
    rawMatches,
    comparison,
    sellableStock: input.publicationStatus === 'ACTIVE' ? input.observedStock
      : ['ENDED', 'INACTIVE', 'ACTIVATING'].includes(input.publicationStatus ?? '') ? 0 : null,
    ownership: !input.stockAutoPaused ? 'NONE'
      : intentionallyInactive ? 'AUTO_PAUSED'
      : input.publicationStatus === 'ACTIVATING' ? 'PENDING' : 'UNRESOLVED',
    automationGuards: [
      ...(input.stockLocked ? ['MANUAL_STOCK_LOCK'] : []),
      ...(!input.autoStockSync ? ['AUTO_STOCK_SYNC_DISABLED'] : []),
      ...(input.duplicateOfferCount > 1 ? ['DUPLICATE_SKU'] : []),
    ],
  }
}

/**
 * Latest PUBLICATION_OPERATION journal row plus the ATTEMPTED row of the
 * same command (command identity), exactly as written by
 * recordPublicationAudit/executePublicationOperation: old_value is the
 * action, new_value the status, and metadata carries commandId, intentId,
 * offerId, accountId and (on SUCCESS) commandEvidence. This is the ONLY
 * evidence shape accepted for releasing automatic ownership: the ACTIVATE
 * twin of the END evidence in confirmAutomaticEndOwnership. SYNC rows are
 * not publication evidence and never appear here.
 */
export type PublicationJournalEntry = {
  id: string
  action: string | null
  status: string | null
  occurredAt: Date
  commandId: string | null
  intentId: string | null
  commandEvidence: string | null
  offerId: string | null
  accountId: string | null
  attemptedId: string | null
  attemptedAt: Date | null
  attemptedCommandId: string | null
  attemptedIntentId: string | null
  attemptedOfferId: string | null
  attemptedAccountId: string | null
}

export type StockJournalEntry = {
  id: string
  status: string | null
  occurredAt: Date
}

export type AutoPauseOwnershipEvaluation = {
  input: StockPolicyInput
  /** True only for a fresh targeted remote observation (never cached state). */
  authoritative: boolean
  currentIntentId: string | null
  currentIntentSource: string | null
  /** Lifecycle boundary: evidence must be at/after the current intent. Never updated_at. */
  publicationIntentAt: Date | null
  expectedAccountId: string
  expectedOfferId: string
  expectedEnvironment: string
  actualAccountId: string | null
  actualOfferId: string | null
  actualEnvironment: string | null
  actualMarketplace: string | null
  latestPublication: PublicationJournalEntry | null
  latestStock: StockJournalEntry | null
}

export type AutoPauseOwnershipDecision = {
  clear: boolean
  reason: string
  evidenceEventId?: string
  attemptedEventId?: string
  commandId?: string
  intentId?: string
}

const TERMINAL_PUBLICATION_STATUSES = new Set(PUBLICATION_TERMINAL_STATUSES)
const TERMINAL_STOCK_STATUSES = new Set(['SUCCESS', 'FAILED', 'CANCELLED_BEFORE_SEND'])

/**
 * Single evidence definition for releasing automatic auto-pause ownership.
 * Mirrors, predicate for predicate, the atomic SQL twin in
 * allegro-stock-ownership.ts: the latest publication command must be an
 * ACTIVATE command created for the CURRENT automatic intent, journaled
 * ATTEMPTED before dispatch and reported SUCCESS with
 * commandEvidence=ALLEGRO_TASK_SUCCESS for the same commandId, offer and
 * account, at/after publication_intent_at. Latest publication and latest
 * stock commands must both be terminal first, so a still-unresolved
 * command (PENDING/ATTEMPTED, TASK_NOT_FOUND, timeout - never a terminal
 * failure) always blocks. A terminal STOCK_UPDATE after the ACTIVATE
 * evidence does not invalidate it. Legacy rows (NULL intent) and manual
 * intents never clear here; manual attestation stays a separate path.
 */
export function evaluateAutoPauseOwnership(evaluation: AutoPauseOwnershipEvaluation): AutoPauseOwnershipDecision {
  const { input, authoritative, currentIntentId, currentIntentSource, publicationIntentAt,
    expectedAccountId, expectedOfferId, expectedEnvironment,
    actualAccountId, actualOfferId, actualEnvironment, actualMarketplace,
    latestPublication, latestStock } = evaluation

  if (!input.stockAutoPaused) return { clear: false, reason: 'NOT_AUTOMATION_OWNED' }

  if (latestPublication && !TERMINAL_PUBLICATION_STATUSES.has(latestPublication.status ?? '')) {
    return { clear: false, reason: 'TRANSITION_PENDING' }
  }
  if (latestStock && !TERMINAL_STOCK_STATUSES.has(latestStock.status ?? '')) {
    return { clear: false, reason: 'TRANSITION_PENDING' }
  }

  if (input.stockLocked || !input.autoStockSync || input.duplicateOfferCount !== 1) {
    return { clear: false, reason: 'AUTOMATION_GUARD' }
  }

  if (!authoritative || input.publicationStatus !== 'ACTIVE' || input.desiredPublicationStatus !== 'ACTIVE' ||
      input.desiredStock === null || input.desiredStock <= 0 || input.observedStock !== input.desiredStock) {
    return { clear: false, reason: 'OWNERSHIP_UNRESOLVED' }
  }

  if (currentIntentSource === 'MANUAL') {
    return { clear: false, reason: 'SUPERSEDED_BY_MANUAL_INTENT' }
  }
  if (currentIntentSource !== 'AUTOMATIC' || !currentIntentId || !publicationIntentAt) {
    return { clear: false, reason: 'LEGACY_INTENT_AMBIGUOUS' }
  }

  if (actualAccountId !== expectedAccountId || actualOfferId !== expectedOfferId ||
      actualEnvironment !== expectedEnvironment || actualMarketplace !== 'allegro-hu') {
    return { clear: false, reason: 'OWNERSHIP_SCOPE_MISMATCH' }
  }

  const evidence = latestPublication
  const intentAt = publicationIntentAt.getTime()
  const hasEvidence = evidence !== null &&
    evidence.status === 'SUCCESS' &&
    evidence.action === 'ACTIVATE' &&
    evidence.commandEvidence === 'ALLEGRO_TASK_SUCCESS' &&
    !!evidence.commandId &&
    evidence.intentId === currentIntentId &&
    evidence.offerId === expectedOfferId &&
    evidence.accountId === expectedAccountId &&
    !!evidence.attemptedId &&
    !!evidence.attemptedAt &&
    evidence.attemptedCommandId === evidence.commandId &&
    evidence.attemptedIntentId === currentIntentId &&
    evidence.attemptedOfferId === expectedOfferId &&
    evidence.attemptedAccountId === expectedAccountId &&
    evidence.attemptedAt.getTime() >= intentAt &&
    evidence.occurredAt.getTime() >= intentAt &&
    evidence.occurredAt.getTime() >= evidence.attemptedAt.getTime()

  if (!hasEvidence) {
    return { clear: false, reason: 'NO_COMPLETED_REACTIVATION_EVIDENCE' }
  }

  return {
    clear: true,
    reason: 'CONFIRMED_REACTIVATION_OBSERVED',
    evidenceEventId: evidence.id,
    attemptedEventId: evidence.attemptedId!,
    commandId: evidence.commandId!,
    intentId: currentIntentId,
  }
}
