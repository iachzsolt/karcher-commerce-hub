/*
 * E2.5: request validation and orchestration for POST /auth/allegro/legacy-ownership-adoption
 * (admin only, dry-run by default). This module never imports the publication executor,
 * push-status or any Allegro write client: Allegro is reached only through the injected
 * read-only fetchOffer port. The only local write is the one guarded adoption written by
 * confirmLegacyAdoption. Evidence is collected by the server; the client supplies only the
 * explicit listing ids and, for confirm, the reviewed version and import run from the dry run.
 */
import {
  confirmLegacyAdoption, dryRunLegacyAdoption, normalizeAttestationReason, LEGACY_ADOPTION_AUDIT_LIMITATION, LEGACY_ADOPTION_ATTESTATION_STATEMENT, type LegacyAdoptionPorts,
} from './legacy-ownership-adoption.js'

/** Confirm switch, read per request. Enabled ONLY by the exact value 'true' (no trimming, no case folding). */
export const LEGACY_ADOPTION_CONFIRM_FLAG = 'COMMERCE_HUB_LEGACY_ADOPTION_CONFIRM_ENABLED'
export function isLegacyAdoptionConfirmEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env[LEGACY_ADOPTION_CONFIRM_FLAG] === 'true'
}

export const LEGACY_ADOPTION_MAX_DRY_RUN_ITEMS = 5
export const LEGACY_ADOPTION_MAX_CONFIRM_ITEMS = 1

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ITEM_KEYS = new Set(['listingId', 'expectedDesiredVersion', 'expectedImportRunId'])
const TOP_KEYS = new Set(['items', 'confirm', 'operatorAttestation', 'operatorAttestationReason'])
const MAX_VERSION_LENGTH = 20_000

export type LegacyAdoptionRouteItem = { listingId: string; expectedDesiredVersion?: string; expectedImportRunId?: string }
export type LegacyAdoptionRouteRequest = { items: LegacyAdoptionRouteItem[]; confirm: boolean; attestationReason?: string }

export function parseLegacyAdoptionBody(body: unknown): { ok: true; request: LegacyAdoptionRouteRequest } | { ok: false; message: string } {
  const fail = (message: string) => ({ ok: false as const, message })
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return fail('Request body must be a JSON object')
  const record = body as Record<string, unknown>
  const unknownTop = Object.keys(record).filter(key => !TOP_KEYS.has(key))
  if (unknownTop.length) return fail(`Unknown field(s): ${unknownTop.slice(0, 5).join(', ')} (evidence is collected by the server and never accepted from the client; there is no force or override)`)
  if (record.confirm !== undefined && typeof record.confirm !== 'boolean') return fail('confirm must be boolean')
  const confirm = record.confirm === true
  if (record.operatorAttestation !== undefined && typeof record.operatorAttestation !== 'boolean') return fail('operatorAttestation must be boolean')
  if (record.operatorAttestationReason !== undefined && typeof record.operatorAttestationReason !== 'string') return fail('operatorAttestationReason must be a string')
  let attestationReason: string | undefined
  if (confirm) {
    // Refused before the session, lease or evidence: confirm needs an explicit, reasoned operator attestation.
    if (record.operatorAttestation !== true) return fail('confirm requires operatorAttestation: true (the administrator reviewed the listing and authorises its prospective return to automatic inventory management)')
    const reason = normalizeAttestationReason(record.operatorAttestationReason)
    if (!reason) return fail('confirm requires operatorAttestationReason: a non-empty text of at most 500 characters')
    attestationReason = reason
  }
  if (!Array.isArray(record.items) || record.items.length < 1 || record.items.length > LEGACY_ADOPTION_MAX_DRY_RUN_ITEMS) {
    return fail(`items must contain 1-${LEGACY_ADOPTION_MAX_DRY_RUN_ITEMS} entries`)
  }
  if (confirm && record.items.length !== LEGACY_ADOPTION_MAX_CONFIRM_ITEMS) return fail(`confirm accepts exactly ${LEGACY_ADOPTION_MAX_CONFIRM_ITEMS} item per request`)
  const items: LegacyAdoptionRouteItem[] = []
  for (const [index, raw] of record.items.entries()) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail(`items[${index}] must be an object`)
    const item = raw as Record<string, unknown>
    const unknown = Object.keys(item).filter(key => !ITEM_KEYS.has(key))
    if (unknown.length) return fail(`items[${index}]: unknown field(s): ${unknown.slice(0, 5).join(', ')}`)
    if (typeof item.listingId !== 'string' || !UUID.test(item.listingId)) return fail(`items[${index}].listingId must be a UUID`)
    if (item.expectedDesiredVersion !== undefined && (typeof item.expectedDesiredVersion !== 'string' || !item.expectedDesiredVersion || item.expectedDesiredVersion.length > MAX_VERSION_LENGTH)) return fail(`items[${index}].expectedDesiredVersion must be a non-empty string`)
    if (item.expectedImportRunId !== undefined && (typeof item.expectedImportRunId !== 'string' || !UUID.test(item.expectedImportRunId))) return fail(`items[${index}].expectedImportRunId must be a UUID`)
    if (confirm && (item.expectedDesiredVersion === undefined || item.expectedImportRunId === undefined)) {
      return fail(`items[${index}]: confirm requires expectedDesiredVersion and expectedImportRunId from the dry run`)
    }
    items.push({
      listingId: item.listingId.toLowerCase(),
      ...(item.expectedDesiredVersion !== undefined ? { expectedDesiredVersion: item.expectedDesiredVersion as string } : {}),
      ...(item.expectedImportRunId !== undefined ? { expectedImportRunId: (item.expectedImportRunId as string).toLowerCase() } : {}),
    })
  }
  if (new Set(items.map(item => item.listingId)).size !== items.length) return fail('Duplicate listingId in items')
  return { ok: true, request: { items, confirm, ...(attestationReason ? { attestationReason } : {}) } }
}

export type LegacyAdoptionRouteResponse = { status: number; body: Record<string, unknown> }

export async function runLegacyAdoptionRoute(ports: LegacyAdoptionPorts, request: LegacyAdoptionRouteRequest): Promise<LegacyAdoptionRouteResponse> {
  if (!request.confirm) {
    const results = await Promise.all(request.items.map(async item => {
      try {
        const outcome = await dryRunLegacyAdoption(ports, item.listingId)
        if (outcome.kind === 'NOT_FOUND') return { listingId: item.listingId, outcome: 'NOT_FOUND' }
        const f = outcome.facts
        return {
          listingId: item.listingId, outcome: 'DRY_RUN', verdict: outcome.decision.verdict, reasons: outcome.decision.reasons,
          offerId: f.offerId, sku: f.sku, binding: outcome.binding,
          wouldWrite: outcome.decision.verdict === 'ADOPTABLE'
            ? { eventType: 'LEGACY_OWNERSHIP_ADOPTED', stockAutoPaused: { from: true, to: false }, publicationIntent: { from: null, to: 'AUTOMATIC' }, allegroWrites: 0 } : null,
          evidence: {
            desired: { status: f.desiredStatus, stock: f.desiredStock, stockAutoPaused: f.stockAutoPaused, stockLocked: f.stockLocked, priceLocked: f.priceLocked, updatedBy: f.updatedBy },
            remote: { persistedStatus: f.remoteStatus, persistedStock: f.remoteStock, persistedAgeMs: f.remoteAgeMs, liveStatus: outcome.live?.status ?? null, liveHttpStatus: outcome.live?.httpStatus ?? null },
            source: { connectionId: f.connectionId, importRunId: f.importRunId, importStatus: f.importStatus, importAgeMs: f.importAgeMs, itemCount: f.sourceItemCount, maxStock: f.sourceMaxStock },
            journal: { manualIntentEvents: f.manualEvidenceCount, unknownSourceEvents: f.unknownSourceCount, unresolvedPublicationCommand: f.unresolvedPublicationCommand,
              unresolvedStockCommand: f.unresolvedStockCommand, unresolvedLegacySync: f.unresolvedLegacySync },
            protections: { campaignProtected: f.campaignProtected, unendedPriceSchedules: f.unendedScheduleCount },
          },
        }
      } catch {
        return { listingId: item.listingId, outcome: 'ERROR', message: 'Dry run failed; nothing was written' }
      }
    }))
    return { status: 200, body: { status: 'ok', confirm: false, auditLimitation: LEGACY_ADOPTION_AUDIT_LIMITATION, confirmRequires: { operatorAttestation: true, operatorAttestationReason: 'text, max 500 characters', meaning: LEGACY_ADOPTION_ATTESTATION_STATEMENT }, results } }
  }
  const results: Array<Record<string, unknown>> = []
  for (const item of request.items) {
    try {
      const outcome = await confirmLegacyAdoption(ports, {
        listingId: item.listingId, expectedDesiredVersion: item.expectedDesiredVersion as string, expectedImportRunId: item.expectedImportRunId as string,
        attestationReason: request.attestationReason as string,
      })
      if (outcome.kind === 'APPLIED') results.push({ listingId: item.listingId, outcome: 'APPLIED', eventId: outcome.eventId, intentId: outcome.intentId })
      else results.push({ listingId: item.listingId, outcome: 'REFUSED', refusal: outcome.reason, ...(outcome.reasons ? { reasons: outcome.reasons } : {}), requiresNewDryRun: outcome.requiresNewDryRun === true })
    } catch {
      results.push({ listingId: item.listingId, outcome: 'ERROR', message: 'Confirm failed; reconcile with a new dry run before retrying', requiresNewDryRun: true })
    }
  }
  return { status: 200, body: { status: 'ok', confirm: true, results } }
}
