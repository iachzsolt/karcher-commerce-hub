/*
 * executePublicationOperation with a caller-held lease (options.lease), and
 * the shared PublicationResult -> /push-status response mapping.
 *
 * The executor must never acquire or release a provided lease, must refuse a
 * handle that is not live or not for exactly this target BEFORE any external
 * call or ATTEMPTED entry, and must renew before every external call exactly
 * like the normal path.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  PUBLICATION_LEASE_MS,
  executePublicationOperation,
  mapPublicationResultToPushStatus,
  publicationLeaseName,
  withPublicationLease,
  type PublicationAdapter,
  type PublicationAudit,
  type PublicationCommand,
  type PublicationLease,
  type PublicationLeaseStore,
  type PublicationOutcome,
  type PublicationResult,
  type PublicationSnapshot,
} from '../src/allegro-publication-operation.ts'

const target = { listingId: '11111111-1111-4111-8111-111111111111', offerId: '18673481333', accountId: '22222222-2222-4222-8222-222222222222' }
const now = new Date('2026-10-14T12:00:00Z')

function memoryLease(log: string[]) {
  let clock = now.getTime()
  const entries = new Map<string, { owner: string; expires: number }>()
  const store: PublicationLeaseStore = {
    acquire: async (name, owner) => {
      log.push('acquire')
      if ((entries.get(name)?.expires ?? 0) > clock) return false
      entries.set(name, { owner, expires: clock + PUBLICATION_LEASE_MS })
      return true
    },
    renew: async (name, owner) => {
      log.push('renew')
      const entry = entries.get(name)
      if (!entry || entry.owner !== owner || entry.expires <= clock) return false
      entry.expires = clock + PUBLICATION_LEASE_MS
      return true
    },
    release: async (name, owner) => {
      log.push('release')
      if (entries.get(name)?.owner === owner) entries.delete(name)
    },
  }
  return { store, entries, takeOver: (name: string) => { entries.set(name, { owner: 'someone-else', expires: clock + PUBLICATION_LEASE_MS }) } }
}

function fixture(statuses = ['ACTIVE', 'ENDED']) {
  const log: string[] = []
  const lease = memoryLease(log)
  const snapshot: PublicationSnapshot = { ...target, desiredPublication: 'INACTIVE', intentVersion: 'v1',
    cachedPublication: 'ENDED', observedAt: new Date('2026-10-01Z'), duplicateCount: 1, productActive: true, campaignBlocked: false }
  const audits: PublicationAudit[] = []
  const sent: string[] = []
  let reads = 0
  let previous: PublicationCommand | null = null
  const adapter: PublicationAdapter = {
    leases: lease.store, readLocal: async () => snapshot,
    readRemote: async () => { log.push('readRemote'); return { status: statuses[Math.min(reads++, statuses.length - 1)], observedAt: now } },
    persistObservation: async () => undefined,
    latestCommand: async () => previous,
    audit: async event => {
      audits.push(event)
      if (event.commandId) previous = { commandId: event.commandId, action: event.action, status: event.status }
    },
    campaignSafe: async () => true,
    send: async (action, commandId) => { log.push('send'); sent.push(`${action}:${commandId}`); return { accepted: true } },
    task: async () => { log.push('task'); return ['ENDED', 'INACTIVE'].includes(statuses[Math.min(Math.max(reads - 1, 0), statuses.length - 1)]) && sent.length ? 'SUCCESS' : 'PENDING' },
    wait: async () => undefined,
  }
  return { log, lease, adapter, audits, sent }
}

const normalise = (audits: PublicationAudit[]) => audits.map(({ commandId, ...rest }) => ({ ...rest, hasCommand: Boolean(commandId) }))

async function withLease<T>(f: ReturnType<typeof fixture>, run: (lease: PublicationLease) => Promise<T>, leaseTarget = target) {
  const result = await withPublicationLease(f.lease.store, leaseTarget, async (_assertOwned, lease) => run(lease))
  assert.ok(result !== null, 'lease acquired')
  return result
}

const options = { action: 'END' as const, intentVersion: 'v1', now }

test('provided lease: executor does not acquire or release and behaves like the normal path', async () => {
  const normal = fixture()
  const normalResult = await executePublicationOperation(target, normal.adapter, options)
  assert.equal(normalResult.outcome, 'FIXED')

  const provided = fixture()
  const result = await withLease(provided, lease => executePublicationOperation(target, provided.adapter, { ...options, lease }))
  assert.equal(result.outcome, 'FIXED')
  assert.equal(provided.sent.length, 1)

  // Outer withPublicationLease does exactly one acquire and one release; the executor adds none.
  assert.equal(provided.log.filter(entry => entry === 'acquire').length, 1)
  assert.equal(provided.log.filter(entry => entry === 'release').length, 1)
  assert.equal(provided.log.at(-1), 'release', 'release only after the executor returned')
  // Same external calls and renewals, in the same order, as the executor's own lease.
  const strip = (log: string[]) => log.filter(entry => entry !== 'acquire' && entry !== 'release')
  assert.deepEqual(strip(provided.log), strip(normal.log))
  assert.deepEqual(normalise(provided.audits), normalise(normal.audits))
})

test('provided lease: renewal precedes every external call', async () => {
  const f = fixture()
  await withLease(f, lease => executePublicationOperation(target, f.adapter, { ...options, lease }))
  const external = new Set(['readRemote', 'send', 'task'])
  let renewedSinceLastExternal = false
  let externalCalls = 0
  for (const entry of f.log) {
    if (entry === 'renew') renewedSinceLastExternal = true
    if (external.has(entry)) {
      externalCalls += 1
      assert.ok(renewedSinceLastExternal, `renew must precede ${entry}`)
      renewedSinceLastExternal = false
    }
  }
  assert.ok(externalCalls >= 3, 'readRemote, send and task were exercised')
})

test('without options.lease: unchanged acquire/release and BUSY while another holder has the lease', async () => {
  const f = fixture()
  const result = await executePublicationOperation(target, f.adapter, options)
  assert.equal(result.outcome, 'FIXED')
  assert.equal(f.log[0], 'acquire')
  assert.equal(f.log.at(-1), 'release')

  const busy = fixture()
  assert.equal(await busy.lease.store.acquire(publicationLeaseName(target), 'other-owner'), true)
  const busyResult = await executePublicationOperation(target, busy.adapter, options)
  assert.deepEqual(busyResult, { outcome: 'SKIPPED_SAFETY', reason: 'PUBLICATION_OPERATION_BUSY' })
  assert.equal(busy.sent.length, 0)
  assert.equal(busy.audits.at(-1)?.reason, 'PUBLICATION_OPERATION_BUSY')
})

function assertRefusedBeforeAnyCall(f: ReturnType<typeof fixture>, result: PublicationResult) {
  assert.deepEqual(result, { outcome: 'SKIPPED_SAFETY', reason: 'PUBLICATION_LEASE_INVALID' })
  assert.equal(f.sent.length, 0, 'no send')
  assert.equal(f.log.filter(entry => entry === 'readRemote' || entry === 'task' || entry === 'send').length, 0, 'no external call')
  assert.equal(f.log.filter(entry => entry === 'acquire' || entry === 'release').length, 0, 'executor neither acquires nor releases')
  assert.equal(f.audits.filter(event => event.status === 'ATTEMPTED').length, 0, 'no ATTEMPTED entry')
}

test('forged, unregistered and non-object handles are refused before any external call', async () => {
  for (const forged of [
    { __publicationLease: true },
    Object.freeze({ __publicationLease: true as const }),
    {},
    null,
    'lease',
    42,
  ]) {
    const f = fixture()
    const result = await executePublicationOperation(target, f.adapter, { ...options, lease: forged as unknown as PublicationLease })
    assertRefusedBeforeAnyCall(f, result)
  }
})

test('released handle is refused', async () => {
  const f = fixture()
  const captured = await withLease(f, async lease => lease)
  f.log.length = 0
  const result = await executePublicationOperation(target, f.adapter, { ...options, lease: captured })
  assertRefusedBeforeAnyCall(f, result)
})

test('a lease for another listing, offer or account is refused', async () => {
  for (const other of [
    { ...target, listingId: '33333333-3333-4333-8333-333333333333' },
    { ...target, offerId: '999' },
    { ...target, accountId: '44444444-4444-4444-8444-444444444444' },
  ]) {
    const f = fixture()
    await withLease(f, async lease => {
      f.log.length = 0
      const result = await executePublicationOperation(target, f.adapter, { ...options, lease })
      assertRefusedBeforeAnyCall(f, result)
    }, other)
  }
})

test('takeover before the first external call: PUBLICATION_LEASE_LOST, no send', async () => {
  const f = fixture()
  const result = await withLease(f, async lease => {
    f.lease.takeOver(publicationLeaseName(target))
    return executePublicationOperation(target, f.adapter, { ...options, lease })
  })
  assert.equal(result.outcome, 'SKIPPED_SAFETY')
  assert.equal(result.reason, 'PUBLICATION_LEASE_LOST')
  assert.equal(result.commandId, undefined)
  assert.equal(f.sent.length, 0)
  assert.equal(f.audits.filter(event => event.status === 'ATTEMPTED').length, 0)
})

test('takeover mid-operation (after the dispatch): lease lost, no further send, ATTEMPTED command stays unresolved', async () => {
  const f = fixture()
  const baseSend = f.adapter.send
  f.adapter.send = async (action, commandId) => {
    const sent = await baseSend(action, commandId)
    f.lease.takeOver(publicationLeaseName(target))
    return sent
  }
  const result = await withLease(f, lease => executePublicationOperation(target, f.adapter, { ...options, lease }))
  assert.equal(result.reason, 'PUBLICATION_LEASE_LOST')
  assert.equal(f.sent.length, 1, 'exactly the one send; nothing after the takeover')
  assert.ok(result.commandId, 'the journalled command is reported for read-only recovery')
  assert.equal(f.log.filter(entry => entry === 'task').length, 0, 'no further external call after the takeover')
})

test('remediation guard still precedes the lease handling', async () => {
  const f = fixture()
  const result = await executePublicationOperation(target, f.adapter, { ...options, action: 'ACTIVATE', remediation: true,
    lease: { __publicationLease: true } as unknown as PublicationLease })
  assert.deepEqual(result, { outcome: 'SKIPPED_SAFETY', reason: 'REMEDIATION_END_ONLY' })
})

test('mapPublicationResultToPushStatus: every outcome maps exactly like the /push-status route', () => {
  const row = { listingId: 'L1', offerId: 'O1', desiredPublication: 'INACTIVE' }
  const cases: Array<[PublicationResult, number, string, boolean]> = [
    [{ outcome: 'FIXED', commandId: 'c', publicationStatus: 'ENDED' }, 200, 'ok', false],
    [{ outcome: 'ALREADY_FIXED', publicationStatus: 'ENDED' }, 200, 'ok', true],
    [{ outcome: 'PENDING_TIMEOUT', commandId: 'c' }, 202, 'pending', false],
    [{ outcome: 'SKIPPED_SAFETY', reason: 'DESIRED_INTENT_CHANGED' }, 409, 'error', true],
    [{ outcome: 'FAILED', reason: 'RATE_LIMITED' }, 429, 'error', false],
    [{ outcome: 'FAILED', reason: 'ALLEGRO_TASK_FAILED', commandId: 'c' }, 502, 'error', false],
    [{ outcome: 'FAILED' }, 502, 'error', false],
    [{ outcome: 'REMOTE_UNAVAILABLE', reason: 'HTTP 503' }, 502, 'error', false],
    [{ outcome: 'REMOTE_UNAVAILABLE' }, 502, 'error', false],
  ]
  const seen = new Set<PublicationOutcome>()
  for (const [result, httpStatus, status, skipped] of cases) {
    seen.add(result.outcome)
    const mapped = mapPublicationResultToPushStatus(result, row)
    assert.equal(mapped.httpStatus, httpStatus, JSON.stringify(result))
    assert.deepEqual(mapped.body, {
      ...result, status, skipped, listingId: 'L1', offerId: 'O1', desiredPublicationStatus: 'INACTIVE',
      action: 'END', message: result.reason ?? result.outcome,
    })
  }
  assert.equal(seen.size, 6, 'all six outcomes covered')
  const activate = mapPublicationResultToPushStatus({ outcome: 'FIXED' }, { ...row, desiredPublication: 'ACTIVE' })
  assert.equal(activate.body.action, 'ACTIVATE')
  assert.equal(activate.body.desiredPublicationStatus, 'ACTIVE')
})

test('source guard refuses publication before ATTEMPTED', async () => {
  const f = fixture()
  let checks = 0

  const result = await executePublicationOperation(
    target,
    f.adapter,
    {
      ...options,
      beforeNewDispatch: async () => {
        checks += 1
        return 'INVENTORY_SOURCE_IMPORT_STALE'
      },
    },
  )

  assert.equal(checks, 1)
  assert.equal(result.outcome, 'SKIPPED_SAFETY')
  assert.equal(result.reason, 'INVENTORY_SOURCE_IMPORT_STALE')
  assert.equal(f.sent.length, 0)
  assert.equal(
    f.audits.filter(event => event.status === 'ATTEMPTED').length,
    0,
  )
})

test('source guard cancels publication when snapshot changes before send', async () => {
  const f = fixture()
  let checks = 0

  const result = await executePublicationOperation(
    target,
    f.adapter,
    {
      ...options,
      beforeNewDispatch: async () => {
        checks += 1
        return checks === 1
          ? null
          : 'INVENTORY_SOURCE_SNAPSHOT_CHANGED'
      },
    },
  )

  assert.equal(checks, 2)
  assert.equal(result.outcome, 'SKIPPED_SAFETY')
  assert.equal(result.reason, 'INVENTORY_SOURCE_SNAPSHOT_CHANGED')
  assert.equal(f.sent.length, 0)
  assert.equal(
    f.audits.filter(event => event.status === 'ATTEMPTED').length,
    1,
  )
  assert.equal(
    f.audits.filter(event =>
      event.status === 'CANCELLED_BEFORE_SEND'
    ).length,
    1,
  )
})
