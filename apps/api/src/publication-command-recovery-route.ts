/*
 * E2.4 S3: request validation and orchestration for
 * POST /auth/allegro/publication-command-recovery (admin only, dry-run by default).
 *
 * This module never imports the publication executor, push-status or any Allegro
 * write client: it only drives dryRunPublicationRecovery / confirmPublicationRecovery
 * with ports injected by the route in allegro-auth.ts. It performs no desired-state,
 * ownership, pause, campaign, price or lock writes; the only local write is the one
 * guarded recovery journal event written by confirmPublicationRecovery.
 */
import {
  confirmPublicationRecovery, dryRunPublicationRecovery, proposeRecoveryJournalEntry, RECOVERY_VERDICTS,
  type RecoveryAction, type RecoveryPorts, type RecoveryVerdict,
} from './publication-command-recovery.js'

/**
 * Confirm switch, read at request time. Enabled ONLY by the exact value 'true' (no trimming,
 * no case folding): missing, 'false', 'TRUE', '1', ' true', 'yes' all mean disabled.
 */
export const RECOVERY_CONFIRM_FLAG = 'COMMERCE_HUB_PUBLICATION_RECOVERY_CONFIRM_ENABLED'
export function isRecoveryConfirmEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env[RECOVERY_CONFIRM_FLAG] === 'true'
}

export const RECOVERY_ROUTE_MAX_DRY_RUN_ITEMS = 5
/**
 * Confirm is limited to ONE item per request: it needs >= 30 s between the task lookups
 * plus reads (~35-40 s per item); five sequential items (~3 min) exceed what can be
 * proven safe on the Deno Deploy -> Cloudflare Pages hops. See S3-REPORT section 5.
 */
export const RECOVERY_ROUTE_MAX_CONFIRM_ITEMS = 1

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ITEM_KEYS = new Set(['listingId', 'commandId', 'expectedLatestEventId', 'expectedDesiredVersion', 'expectedVerdict'])
const TOP_KEYS = new Set(['items', 'confirm'])
const MAX_VERSION_LENGTH = 20_000

export type RecoveryRouteItem = {
  listingId: string
  commandId: string
  expectedLatestEventId?: string
  expectedDesiredVersion?: string
  expectedVerdict?: RecoveryVerdict
}
export type RecoveryRouteRequest = { items: RecoveryRouteItem[]; confirm: boolean }

export function parseRecoveryRouteBody(body: unknown): { ok: true; request: RecoveryRouteRequest } | { ok: false; message: string } {
  const fail = (message: string) => ({ ok: false as const, message })
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return fail('Request body must be a JSON object')
  const record = body as Record<string, unknown>
  const unknownTop = Object.keys(record).filter(key => !TOP_KEYS.has(key))
  if (unknownTop.length) return fail(`Unknown field(s): ${unknownTop.slice(0, 5).join(', ')} (evidence and observations are collected by the server and are never accepted from the client)`)
  if (record.confirm !== undefined && typeof record.confirm !== 'boolean') return fail('confirm must be boolean')
  const confirm = record.confirm === true
  if (!Array.isArray(record.items) || record.items.length < 1 || record.items.length > RECOVERY_ROUTE_MAX_DRY_RUN_ITEMS) {
    return fail(`items must contain 1-${RECOVERY_ROUTE_MAX_DRY_RUN_ITEMS} entries`)
  }
  if (confirm && record.items.length > RECOVERY_ROUTE_MAX_CONFIRM_ITEMS) return fail(`confirm accepts exactly ${RECOVERY_ROUTE_MAX_CONFIRM_ITEMS} item per request`)
  const items: RecoveryRouteItem[] = []
  for (const [index, raw] of record.items.entries()) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail(`items[${index}] must be an object`)
    const item = raw as Record<string, unknown>
    const unknown = Object.keys(item).filter(key => !ITEM_KEYS.has(key))
    if (unknown.length) return fail(`items[${index}]: unknown field(s): ${unknown.slice(0, 5).join(', ')} (observations and evidence are never accepted from the client)`)
    if (typeof item.listingId !== 'string' || !UUID.test(item.listingId)) return fail(`items[${index}].listingId must be a UUID`)
    if (typeof item.commandId !== 'string' || !UUID.test(item.commandId)) return fail(`items[${index}].commandId must be a UUID`)
    if (item.expectedLatestEventId !== undefined && (typeof item.expectedLatestEventId !== 'string' || !UUID.test(item.expectedLatestEventId))) return fail(`items[${index}].expectedLatestEventId must be a UUID`)
    if (item.expectedDesiredVersion !== undefined && (typeof item.expectedDesiredVersion !== 'string' || !item.expectedDesiredVersion || item.expectedDesiredVersion.length > MAX_VERSION_LENGTH)) return fail(`items[${index}].expectedDesiredVersion must be a non-empty string`)
    if (item.expectedVerdict !== undefined && !RECOVERY_VERDICTS.includes(item.expectedVerdict as RecoveryVerdict)) return fail(`items[${index}].expectedVerdict is not a known verdict`)
    if (confirm && (item.expectedLatestEventId === undefined || item.expectedDesiredVersion === undefined || item.expectedVerdict === undefined)) {
      return fail(`items[${index}]: confirm requires expectedLatestEventId, expectedDesiredVersion and expectedVerdict from the dry run`)
    }
    items.push({
      listingId: item.listingId.toLowerCase(), commandId: item.commandId.toLowerCase(),
      ...(item.expectedLatestEventId !== undefined ? { expectedLatestEventId: item.expectedLatestEventId as string } : {}),
      ...(item.expectedDesiredVersion !== undefined ? { expectedDesiredVersion: item.expectedDesiredVersion as string } : {}),
      ...(item.expectedVerdict !== undefined ? { expectedVerdict: item.expectedVerdict as RecoveryVerdict } : {}),
    })
  }
  if (new Set(items.map(item => item.listingId)).size !== items.length) return fail('Duplicate listingId in items')
  if (new Set(items.map(item => item.commandId)).size !== items.length) return fail('Duplicate commandId in items')
  return { ok: true, request: { items, confirm } }
}

export type RecoveryRouteResponse = { status: number; body: Record<string, unknown> }

/** Per-item structured outcomes. Unexpected exceptions become an opaque ERROR (no internals leaked). */
export async function runRecoveryRoute(ports: RecoveryPorts, request: RecoveryRouteRequest): Promise<RecoveryRouteResponse> {
  if (!request.confirm) {
    // Dry runs are read-only (GET only); different commands are independent, so they run concurrently
    // (each still waits >= 30 s between its own two task lookups).
    const results = await Promise.all(request.items.map(async item => {
      try {
        const outcome = await dryRunPublicationRecovery(ports, item.listingId, item.commandId)
        if (outcome.kind === 'NOT_FOUND') return { listingId: item.listingId, commandId: item.commandId, outcome: 'NOT_FOUND' }
        const wouldWrite = proposeRecoveryJournalEntry(outcome.decision, outcome.facts.action as RecoveryAction, 'DISTINCT_TERMINAL')
        return {
          listingId: item.listingId, commandId: item.commandId, outcome: 'DRY_RUN',
          verdict: outcome.decision.verdict, reason: outcome.decision.reason, detail: outcome.decision.detail,
          commandAgeMs: outcome.decision.commandAgeMs,
          evidence: outcome.evidence,
          wouldWrite: wouldWrite ? { eventType: 'PUBLICATION_OPERATION', action: wouldWrite.action, newValue: wouldWrite.newValue, commandEvidence: wouldWrite.commandEvidence, reason: wouldWrite.reason } : null,
          mayEnableOwnershipPredicates: outcome.decision.mayEnableOwnershipPredicates,
          binding: outcome.binding,
        }
      } catch {
        return { listingId: item.listingId, commandId: item.commandId, outcome: 'ERROR', message: 'Dry run failed; nothing was written' }
      }
    }))
    return { status: 200, body: { status: 'ok', confirm: false, results } }
  }
  const results: Array<Record<string, unknown>> = []
  for (const item of request.items) {
    try {
      const outcome = await confirmPublicationRecovery(ports, {
        listingId: item.listingId, commandId: item.commandId,
        expectedLatestEventId: item.expectedLatestEventId as string,
        expectedDesiredVersion: item.expectedDesiredVersion as string,
        expectedVerdict: item.expectedVerdict as RecoveryVerdict,
      })
      const base = { listingId: item.listingId, commandId: item.commandId }
      if (outcome.kind === 'APPLIED') results.push({ ...base, outcome: 'APPLIED', eventId: outcome.eventId, newValue: outcome.newValue, verdict: outcome.decision.verdict, reason: outcome.decision.reason })
      else if (outcome.kind === 'NOT_APPLIED') results.push({ ...base, outcome: 'NOT_APPLIED', verdict: outcome.decision.verdict, reason: outcome.decision.reason, detail: outcome.decision.detail, requiresNewDryRun: true })
      else results.push({ ...base, outcome: 'REFUSED', refusal: outcome.reason, requiresNewDryRun: outcome.requiresNewDryRun === true,
        ...(outcome.decision ? { verdict: outcome.decision.verdict, reason: outcome.decision.reason, detail: outcome.decision.detail } : {}) })
    } catch {
      results.push({ listingId: item.listingId, commandId: item.commandId, outcome: 'ERROR', message: 'Confirm failed; reconcile with a new dry run before retrying', requiresNewDryRun: true })
    }
  }
  return { status: 200, body: { status: 'ok', confirm: true, results } }
}
