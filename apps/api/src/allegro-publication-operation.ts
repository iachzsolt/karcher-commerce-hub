import { randomUUID } from 'node:crypto'

export const PUBLICATION_FRESH_MS = 15 * 60 * 1000
export const PUBLICATION_LEASE_MS = 120_000
/**
 * Journal states in which a PUBLICATION_OPERATION command is closed. The single
 * source for every publication-journal reader. RESOLVED_REMOTE_STATE_ONLY is
 * written only by the E2.4 recovery (remote state matched, task unavailable):
 * it closes the command but is neither SUCCESS nor ALLEGRO_TASK_SUCCESS evidence.
 * The STOCK_OPERATION journal has its own terminal set and must not use this.
 */
export const PUBLICATION_TERMINAL_STATUSES: readonly string[] = ['SUCCESS', 'FAILED', 'CANCELLED_BEFORE_SEND', 'RESOLVED_REMOTE_STATE_ONLY']
/** SQL literal list of PUBLICATION_TERMINAL_STATUSES (constants only, never user input). */
export const PUBLICATION_TERMINAL_STATUSES_SQL = PUBLICATION_TERMINAL_STATUSES.map(status => `'${status}'`).join(', ')
export type PublicationTarget = { listingId: string; offerId: string; accountId: string }
export type PublicationAction = 'END' | 'ACTIVATE'
export type PublicationSnapshot = PublicationTarget & {
  desiredPublication: string | null
  intentVersion: string
  cachedPublication: string | null
  observedAt: Date | null
  duplicateCount: number
  productActive: boolean
  campaignBlocked: boolean
  /** E2.5: legacy-adoption phase AND a protecting campaign / unended price schedule exists (END only). */
  adoptionProtected?: boolean
  freshManualIntent?: boolean
  legacyPublicationPending?: boolean
  /** Durable publication intent (0029); null for legacy rows. */
  publicationIntentId?: string | null
}
export type PublicationObservation = { status: string; observedAt: Date }
/** `intentId`: the publication intent the command was created for (null for legacy commands). */
export type PublicationCommand = { commandId: string; action: PublicationAction; status: string; intentId?: string | null }
export type PublicationOutcome = 'FIXED' | 'ALREADY_FIXED' | 'PENDING_TIMEOUT' | 'FAILED' | 'SKIPPED_SAFETY' | 'REMOTE_UNAVAILABLE'

/** Read-only diagnostics for an unresolved command; never triggers a resend. */
export type PublicationTaskState =
  | 'TASK_NOT_FOUND'
  | 'TASK_PENDING'
  | 'RATE_LIMITED'
  | 'AUTH_FAILED'
  | 'UPSTREAM_ERROR'
  | 'TIMEOUT'
  | 'REQUEST_FAILED'
  | 'DISPATCH_AMBIGUOUS'
export type PublicationCommandDiagnostic = {
  commandId: string
  intentId: string | null
  action: PublicationAction
  taskState: PublicationTaskState
  upstreamStatus: number | null
  commandAgeMs: number | null
  allegroErrors: Array<{ code: string | null; message: string | null; userMessage: string | null; path: string | null; details: string | null }>
  /** What an operator can do; automatic replay is never performed. */
  action_hint: string
}
export type PublicationResult = {
  outcome: PublicationOutcome
  reason?: string
  commandId?: string
  publicationStatus?: string
  diagnostic?: PublicationCommandDiagnostic
}
export type PublicationAudit = {
  status: string
  action: PublicationAction
  commandId?: string
  /** Bound to the command's own intent, never to a later one. */
  intentId?: string | null
  reason?: string
  publicationStatus?: string
  observedAt?: string
  diagnostic?: PublicationCommandDiagnostic
  /**
   * SUCCESS of a command only: what proves it. ALLEGRO_TASK_SUCCESS = Allegro's
   * task report says this command succeeded for this offer (the only form
   * accepted as ownership evidence); REMOTE_STATE_ONLY = the remote state
   * matches, but the task report did not (yet) confirm the command.
   */
  commandEvidence?: 'ALLEGRO_TASK_SUCCESS' | 'REMOTE_STATE_ONLY'
  taskResult?: 'PENDING' | 'SUCCESS' | 'FAILED'
}
export type PublicationLeaseStore = {
  acquire: (name: string, owner: string) => Promise<boolean>
  renew: (name: string, owner: string) => Promise<boolean>
  release: (name: string, owner: string) => Promise<void>
}
export function publicationLeaseName(target: PublicationTarget) {
  return `allegro-publication:${target.accountId}:${target.listingId}:${target.offerId}`
}

/**
 * Opaque, frozen handle for a held publication lease. The authoritative data
 * (name, owner, target, released flag) lives in a module-private WeakMap; any
 * field visible on the handle is informational and must never be trusted.
 * Resolve it only through resolvePublicationLease.
 */
export type PublicationLease = Readonly<{ readonly __publicationLease: true }>
type PublicationLeaseState = { name: string; owner: string; target: Readonly<PublicationTarget>; released: boolean }
const publicationLeaseStates = new WeakMap<object, PublicationLeaseState>()

/** Authoritative lease data for a live handle; null for unknown objects or released leases. */
export function resolvePublicationLease(handle: unknown):
  Readonly<{ name: string; owner: string; target: Readonly<PublicationTarget> }> | null {
  if (typeof handle !== 'object' || handle === null) return null
  const state = publicationLeaseStates.get(handle)
  if (!state || state.released) return null
  return Object.freeze({ name: state.name, owner: state.owner, target: state.target })
}

export async function withPublicationLease<T>(store: PublicationLeaseStore, target: PublicationTarget,
  action: (assertOwned: () => Promise<void>, lease: PublicationLease) => Promise<T>): Promise<T | null> {
  const name = publicationLeaseName(target)
  const owner = randomUUID()
  if (!await store.acquire(name, owner)) return null
  const state: PublicationLeaseState = {
    name, owner, released: false,
    target: Object.freeze({ accountId: target.accountId, listingId: target.listingId, offerId: target.offerId }),
  }
  const lease: PublicationLease = Object.freeze({ __publicationLease: true as const })
  publicationLeaseStates.set(lease, state)
  try {
    return await action(async () => {
      // Renew only a still-live lease owned by this operation. Every bounded
      // external call is preceded by this assertion; an expired holder stops.
      if (!await store.renew(name, owner)) throw new Error('PUBLICATION_LEASE_LOST')
    }, lease)
  } finally {
    state.released = true
    // Owner-qualified release cannot delete a successor's recovered lease.
    // If DB release fails, expiry is the recovery mechanism.
    await store.release(name, owner).catch(() => {
      console.warn('Publication lease release failed; bounded expiry will recover it.')
    })
  }
}

const inactive = (status: string | null) => status === 'INACTIVE' || status === 'ENDED'
export function publicationMatches(action: PublicationAction, status: string | null) {
  return action === 'END' ? inactive(status) : status === 'ACTIVE'
}
export function publicationObservationIsFresh(observedAt: Date | null, now = new Date()) {
  if (!observedAt) return false
  const age = now.getTime() - observedAt.getTime()
  return age >= 0 && age < PUBLICATION_FRESH_MS
}
export function publicationSafetyReason(target: PublicationTarget, snapshot: PublicationSnapshot | null,
  action: PublicationAction, version: string, strict: boolean) {
  if (!snapshot || snapshot.listingId !== target.listingId || snapshot.offerId !== target.offerId || snapshot.accountId !== target.accountId) return 'MAPPING_OR_SCOPE_CHANGED'
  if (snapshot.desiredPublication !== (action === 'END' ? 'INACTIVE' : 'ACTIVE') || snapshot.intentVersion !== version) return 'DESIRED_INTENT_CHANGED'
  // Adoption-only, applies to the normal AND the remediation path; ordinary listings have adoptionProtected=false.
  if (action === 'END' && snapshot.adoptionProtected) return 'ADOPTION_PROTECTION'
  if (strict && !snapshot.productActive) return 'PRODUCT_INACTIVE'
  if (strict && snapshot.duplicateCount !== 1) return 'DUPLICATE_SKU'
  if (strict && snapshot.campaignBlocked) return 'CAMPAIGN_OWNERSHIP'
  if (strict && snapshot.freshManualIntent) return 'FRESH_MANUAL_INTENT'
  return null
}

export type PublicationAdapter = {
  leases: PublicationLeaseStore
  readLocal: () => Promise<PublicationSnapshot | null>
  readRemote: () => Promise<PublicationObservation>
  persistObservation: (observation: PublicationObservation) => Promise<void>
  latestCommand: () => Promise<PublicationCommand | null>
  /**
   * `lease` is the publication lease the operation runs under. Every event that
   * carries a commandId MUST be written fenced by that lease (atomic with its
   * ownership check); a rejected fenced write throws PUBLICATION_LEASE_LOST.
   * Events without a commandId (PUBLICATION_CHECK) are not fenced.
   */
  audit: (event: PublicationAudit, lease?: PublicationLease) => Promise<void>
  campaignSafe: () => Promise<boolean>
  send: (action: PublicationAction, commandId: string) => Promise<{ accepted: boolean; reason?: string }>
  task: (commandId: string) => Promise<'PENDING' | 'SUCCESS' | 'FAILED'>
  wait: () => Promise<void>
  /** Optional, read-only: diagnostics for a command still unresolved after bounded verification. */
  describeCommand?: (command: PublicationCommand, ambiguousDispatch: boolean) => Promise<PublicationCommandDiagnostic | null>
}

/** Only this executor dispatches a publication command. No quantity/price/badge ports exist. */
export async function executePublicationOperation(target: PublicationTarget, adapter: PublicationAdapter,
  options: {
    action: PublicationAction
    intentVersion: string
    /** The durable publication intent a NEW command is created for. */
    publicationIntentId?: string | null
    remediation?: boolean
    beforeNewDispatch?: () => Promise<string | null>
    attempts?: number
    now?: Date
    /**
     * A lease handle already held by the caller (from withPublicationLease).
     * When present the executor neither acquires nor releases a lease: it
     * only renews this one before every external call. A handle that is not
     * live or does not belong to exactly this target is refused before any
     * external call or ATTEMPTED journal entry. Absent: the executor acquires
     * and releases its own lease (unchanged behavior).
     */
    lease?: PublicationLease
  }): Promise<PublicationResult> {
  const action = options.action
  if (options.remediation && action !== 'END') return { outcome: 'SKIPPED_SAFETY', reason: 'REMEDIATION_END_ONLY' }
  const attempts = Math.min(6, Math.max(1, options.attempts ?? 6))
  let activeCommand: PublicationCommand | null = null
  let dispatchMayHaveStarted = false
  let dispatchAmbiguous = false
  const operation = async (assertOwned: () => Promise<void>, heldLease?: PublicationLease): Promise<PublicationResult> => {
    const audit = (event: PublicationAudit) => adapter.audit(event, heldLease)
    const check = async () => {
      const snapshot = await adapter.readLocal()
      return publicationSafetyReason(target, snapshot, action, options.intentVersion, options.remediation === true) ??
        (snapshot?.legacyPublicationPending && !dispatchMayHaveStarted ? 'LEGACY_PUBLICATION_PENDING' : null)
    }
    const skip = async (reason: string): Promise<PublicationResult> => {
      await audit({ action, status: 'SKIPPED_SAFETY', reason })
      return { outcome: 'SKIPPED_SAFETY', reason }
    }
    const observe = async () => {
      await assertOwned()
      const observation = await adapter.readRemote()
      await assertOwned()
      const reason = await check()
      if (reason) throw new Error(reason)
      await adapter.persistObservation(observation)
      return observation
    }
    const verify = async (command: PublicationCommand | null): Promise<PublicationResult> => {
      let last: PublicationObservation | null = null
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (attempt) await adapter.wait()
        const changed = await check()
        if (changed) return skip(changed)
        last = await observe()
        if (publicationMatches(action, last.status) && (!command || command.action === action)) {
          /*
           * A matching remote state proves the publication goal, not that OUR
           * command caused it (manual Allegro action, sell-out, another
           * system). Ask Allegro's task report (read-only) and journal which
           * evidence exists; only ALLEGRO_TASK_SUCCESS may later prove
           * automatic ownership. While attempts remain, a not-yet-final task
           * is re-checked instead of settling for remote-state-only evidence.
           */
          let taskResult: 'PENDING' | 'SUCCESS' | 'FAILED' | null = null
          if (command) {
            await assertOwned()
            taskResult = await adapter.task(command.commandId).catch(() => 'PENDING' as const)
            if (taskResult === 'PENDING' && attempt < attempts - 1) continue
          }
          await audit({ action, status: 'SUCCESS', commandId: command?.commandId,
            ...(command ? {
              intentId: command.intentId ?? null,
              commandEvidence: taskResult === 'SUCCESS' ? 'ALLEGRO_TASK_SUCCESS' as const : 'REMOTE_STATE_ONLY' as const,
              taskResult: taskResult ?? undefined,
            } : {}),
            publicationStatus: last.status, observedAt: last.observedAt.toISOString() })
          return { outcome: 'FIXED', commandId: command?.commandId, publicationStatus: last.status }
        }
        if (command) {
          await assertOwned()
          const state = await adapter.task(command.commandId)
          if (state === 'FAILED') {
            await audit({ action: command.action, status: 'FAILED', commandId: command.commandId,
              intentId: command.intentId ?? null, reason: 'ALLEGRO_TASK_FAILED' })
            return { outcome: 'FAILED', commandId: command.commandId, reason: 'ALLEGRO_TASK_FAILED' }
          }
          if (state === 'SUCCESS' && command.action !== action) {
            await audit({ action: command.action, status: 'SUCCESS', commandId: command.commandId,
              intentId: command.intentId ?? null, commandEvidence: 'ALLEGRO_TASK_SUCCESS', taskResult: state,
              reason: 'PREVIOUS_OPERATION_COMPLETED' })
            return skip('PREVIOUS_OPERATION_COMPLETED_RECHECK_INTENT')
          }
        }
      }
      // Still unresolved: keep the same command, never resend, expose why.
      const diagnostic = command && adapter.describeCommand
        ? await adapter.describeCommand(command, dispatchAmbiguous).catch(() => null)
        : null
      await audit({ action: command?.action ?? action, status: 'PENDING', commandId: command?.commandId,
        ...(command ? { intentId: command.intentId ?? null } : {}),
        reason: 'BOUNDED_VERIFICATION_TIMEOUT', publicationStatus: last?.status,
        ...(diagnostic ? { diagnostic } : {}) })
      return { outcome: 'PENDING_TIMEOUT', commandId: command?.commandId, publicationStatus: last?.status,
        ...(diagnostic ? { diagnostic } : {}) }
    }

    try {
      await assertOwned()
      const local = await adapter.readLocal()
      const reason = publicationSafetyReason(target, local, action, options.intentVersion, options.remediation === true)
      if (reason || !local) return skip(reason ?? 'LISTING_MISSING')
      const previous = await adapter.latestCommand()
      if (previous && !PUBLICATION_TERMINAL_STATUSES.includes(previous.status)) {
        activeCommand = previous
        dispatchMayHaveStarted = true
        // Even after runtime death/lease expiry, do not create a second command.
        return await verify(previous)
      }
      if (local.legacyPublicationPending) return skip('LEGACY_PUBLICATION_PENDING')
      if (!options.remediation && publicationMatches(action, local.cachedPublication) && publicationObservationIsFresh(local.observedAt, options.now)) {
        await audit({ action, status: 'CACHED_MATCH', publicationStatus: local.cachedPublication!, observedAt: local.observedAt!.toISOString() })
        return { outcome: 'ALREADY_FIXED', publicationStatus: local.cachedPublication! }
      }
      const observation = await observe()
      if (publicationMatches(action, observation.status)) {
        await audit({ action, status: 'AUTHORITATIVE_MATCH', publicationStatus: observation.status, observedAt: observation.observedAt.toISOString() })
        return { outcome: 'ALREADY_FIXED', publicationStatus: observation.status }
      }
      if (observation.status === 'ACTIVATING' && action === 'ACTIVATE') return await verify(null)
      if (action === 'END' && observation.status !== 'ACTIVE') return skip('UNEXPECTED_PUBLICATION_STATE')
      if (action === 'ACTIVATE' && !inactive(observation.status)) return skip('UNEXPECTED_PUBLICATION_STATE')
      if (options.remediation && !await adapter.campaignSafe()) return skip('CAMPAIGN_OWNERSHIP')
      if (options.remediation) {
        const prewrite = await observe()
        if (publicationMatches(action, prewrite.status)) {
          await audit({ action, status: 'AUTHORITATIVE_MATCH', publicationStatus: prewrite.status, observedAt: prewrite.observedAt.toISOString() })
          return { outcome: 'ALREADY_FIXED', publicationStatus: prewrite.status }
        }
        if (prewrite.status !== 'ACTIVE') return skip('UNEXPECTED_PUBLICATION_STATE')
      }
      await assertOwned()
      const changed = await check()
      if (changed) return skip(changed)
      if (options.beforeNewDispatch) {
        const sourceReason = await options.beforeNewDispatch()
        await assertOwned()
        if (sourceReason) return skip(sourceReason)
      }

      const commandId = randomUUID()
      const intentId = options.publicationIntentId ?? null
      activeCommand = { commandId, action, status: 'ATTEMPTED', intentId }
      // Persist before dispatch: a crash or network timeout leaves an unresolved
      // command ID for read-only recovery, never a reason for blind resubmission.
      // The command is bound to the intent it was created for.
      await audit({ action, status: 'ATTEMPTED', commandId, intentId })
      await assertOwned()
      const changedBeforeSend = await check()
      if (changedBeforeSend) {
        await audit({ action, status: 'CANCELLED_BEFORE_SEND', commandId, intentId, reason: changedBeforeSend })
        return skip(changedBeforeSend)
      }
      if (options.beforeNewDispatch) {
        const sourceReasonBeforeSend = await options.beforeNewDispatch()
        await assertOwned()

        if (sourceReasonBeforeSend) {
          await audit({
            action,
            status: 'CANCELLED_BEFORE_SEND',
            commandId,
            intentId,
            reason: sourceReasonBeforeSend,
          })
          return skip(sourceReasonBeforeSend)
        }
      }

      let sent: { accepted: boolean; reason?: string }
      try {
        dispatchMayHaveStarted = true
        sent = await adapter.send(action, commandId)
      }
      catch {
        dispatchAmbiguous = true
        await audit({ action, status: 'PENDING', commandId, intentId, reason: 'DISPATCH_RESULT_UNKNOWN' })
        return await verify(activeCommand)
      }
      if (!sent.accepted) {
        await audit({ action, status: 'FAILED', commandId, intentId, reason: sent.reason })
        return { outcome: 'FAILED', commandId, reason: sent.reason }
      }
      await audit({ action, status: 'PENDING', commandId, intentId, reason: 'COMMAND_ACCEPTED' })
      return await verify(activeCommand)
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'PUBLICATION_CHECK_FAILED'
      // Lease lost (or a fenced journal write rejected): this holder may no longer write ANY
      // journal row and must not make another external call. The command stays exactly as a
      // crash at this point would leave it; the successor's verify(previous) covers it.
      if (reason === 'PUBLICATION_LEASE_LOST') return { outcome: 'SKIPPED_SAFETY', reason, commandId: activeCommand?.commandId }
      const safety = ['PUBLICATION_LEASE_LOST', 'MAPPING_OR_SCOPE_CHANGED', 'DESIRED_INTENT_CHANGED', 'DUPLICATE_SKU', 'CAMPAIGN_OWNERSHIP', 'PRODUCT_INACTIVE', 'FRESH_MANUAL_INTENT', 'LEGACY_PUBLICATION_PENDING'].includes(reason)
      await audit({ action: activeCommand?.action ?? action, status: activeCommand ? dispatchMayHaveStarted ? 'PENDING' : 'CANCELLED_BEFORE_SEND' : safety ? 'SKIPPED_SAFETY' : 'REMOTE_UNAVAILABLE',
        commandId: activeCommand?.commandId, ...(activeCommand ? { intentId: activeCommand.intentId ?? null } : {}), reason }).catch(() => undefined)
      return { outcome: safety ? 'SKIPPED_SAFETY' : 'REMOTE_UNAVAILABLE', reason, commandId: activeCommand?.commandId }
    }
  }
  if (options.lease !== undefined) {
    const held = resolvePublicationLease(options.lease)
    if (!held || held.name !== publicationLeaseName(target)
      || held.target.accountId !== target.accountId
      || held.target.listingId !== target.listingId
      || held.target.offerId !== target.offerId) {
      await adapter.audit({ action, status: 'SKIPPED_SAFETY', reason: 'PUBLICATION_LEASE_INVALID' }).catch(() => undefined)
      return { outcome: 'SKIPPED_SAFETY', reason: 'PUBLICATION_LEASE_INVALID' }
    }
    // Caller-owned lease: renew (never acquire/release); an expired or taken-over holder stops.
    return operation(async () => {
      if (!await adapter.leases.renew(held.name, held.owner)) throw new Error('PUBLICATION_LEASE_LOST')
    }, options.lease)
  }
  const run = await withPublicationLease<PublicationResult>(adapter.leases, target, (assertOwned, lease) => operation(assertOwned, lease))
  if (run) return run
  await adapter.audit({ action, status: 'SKIPPED_SAFETY', reason: 'PUBLICATION_OPERATION_BUSY' }).catch(() => undefined)
  return { outcome: 'SKIPPED_SAFETY', reason: 'PUBLICATION_OPERATION_BUSY' }
}

export type PushStatusHttpStatus = 200 | 202 | 409 | 429 | 502
export type PushStatusResponse = {
  httpStatus: PushStatusHttpStatus
  body: PublicationResult & {
    status: 'ok' | 'pending' | 'error'
    skipped: boolean
    listingId: string
    offerId: string
    desiredPublicationStatus: string | null
    action: PublicationAction
    message: string
  }
}

/**
 * The single mapping from a PublicationResult to the /push-status response
 * (HTTP status and body). Used by the route and by any in-process caller that
 * must behave exactly like the route.
 */
export function mapPublicationResultToPushStatus(result: PublicationResult,
  row: { listingId: string; offerId: string; desiredPublication: string | null }): PushStatusResponse {
  const ok = result.outcome === 'FIXED' || result.outcome === 'ALREADY_FIXED'
  const httpStatus: PushStatusHttpStatus = ok ? 200 : result.outcome === 'PENDING_TIMEOUT' ? 202 : result.outcome === 'SKIPPED_SAFETY' ? 409
    // A refused (not accepted) command due to rate limiting keeps HTTP 429 so the
    // inventory slice applies its existing rate-limit stop and cooldown.
    : result.outcome === 'FAILED' && result.reason === 'RATE_LIMITED' ? 429 : 502
  return {
    httpStatus,
    body: { ...result, status: ok ? 'ok' : result.outcome === 'PENDING_TIMEOUT' ? 'pending' : 'error',
      skipped: result.outcome === 'ALREADY_FIXED' || result.outcome === 'SKIPPED_SAFETY',
      listingId: row.listingId, offerId: row.offerId, desiredPublicationStatus: row.desiredPublication,
      action: row.desiredPublication === 'ACTIVE' ? 'ACTIVATE' : 'END',
      message: result.reason ?? result.outcome },
  }
}
