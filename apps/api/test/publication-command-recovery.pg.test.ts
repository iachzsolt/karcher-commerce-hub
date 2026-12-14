/*
 * E2.4 S2: guarded recovery write, rollback and confirm orchestration on PGlite
 * (every migration applied, real SQL). Allegro is fake and GET-only: the fake
 * fetch throws on any non-GET method, so any attempted mutation fails the test.
 *
 * Concurrency: PGlite is a single connection, so interleavings are SIMULATED
 * (a hook runs another operation at a chosen point). True parallel sessions and
 * lock-wait behaviour (FOR UPDATE blocking, EvalPlanQual re-check) are reasoned
 * in the S2 report, not exercised here.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, describe, it } from 'node:test'
import { createTestDatabase, journal, readDesired, seedListing, type SeededListing, type TestDatabase } from './support/postgres.ts'
import { beginAutomaticActivateIntent, recoverStaleAutoPauseForZeroStockBound } from '../src/allegro-publication-intent.ts'
import { reconcileStockOwnership, readStockOwnershipSnapshot } from '../src/allegro-stock-ownership.ts'
import { evaluateAutoPauseOwnership } from '../src/allegro-stock-policy.ts'
import {
  createPublicationLeaseStore, latestPublicationCommand, persistPublicationObservation, readPublicationSnapshot, recordPublicationAudit, recordPublicationCommandAuditFenced,
  savePublicationIntent,
} from '../src/allegro-publication-store.ts'
import {
  PUBLICATION_TERMINAL_STATUSES, executePublicationOperation, mapPublicationResultToPushStatus, publicationLeaseName, withPublicationLease,
  type PublicationAdapter, type PublicationAudit, type PublicationLease, type PublicationResult, type PublicationTarget,
} from '../src/allegro-publication-operation.ts'
import { lookupPublicationTask } from '../src/allegro-publication-task.ts'
import {
  readZeroStockRecoverySnapshot, syncAllegroInventoryRows, type AllegroInventoryActionResult, type AllegroInventoryAdapter, type AllegroInventorySyncRow,
} from '../src/allegro-inventory-sync.ts'
import { createSliceBudget, INVENTORY_REFRESH_SLICE_DEFAULTS } from '../src/inventory-refresh-slice.ts'
import {
  RECOVERY_DISTINCT_TERMINAL_VALUE, RECOVERY_JOURNAL_SOURCE, applyPublicationRecovery, confirmPublicationRecovery, dryRunPublicationRecovery,
  loadScopedRecoveryCommand, parseTaskListBody, revertPublicationRecovery, revertPublicationRecoveryLocked,
  type ConfirmOutcome, type RecoveryPorts, type RecoveryRequest,
} from '../src/publication-command-recovery.ts'

const HOUR = 3_600_000
let t: TestDatabase
before(async () => { t = await createTestDatabase() })
after(async () => { await t.close() })

/* ------------------------------ fakes ------------------------------ */

class FakeAllegro {
  log: string[] = []
  tasks: 'NOT_FOUND' | 'EMPTY' | 'SUCCESS' | 'FAIL' | 'NEW' | 'ERROR_429' = 'NOT_FOUND'
  offerStatus = 'ENDED'
  onTaskCall?: (n: number) => Promise<void>
  taskCalls = 0
  onOfferCall?: () => Promise<void>
  constructor(private readonly offerId: string) {}
  async fetch(url: string, init?: { method?: string }): Promise<Response> {
    const method = init?.method ?? 'GET'
    this.log.push(`${method} ${url}`)
    if (method !== 'GET') throw new Error(`MUTATION_ATTEMPTED ${method} ${url}`)
    if (url.includes('/tasks')) {
      this.taskCalls++
      await this.onTaskCall?.(this.taskCalls)
      if (this.tasks === 'NOT_FOUND') return new Response('{}', { status: 404 })
      if (this.tasks === 'ERROR_429') return new Response('{}', { status: 429 })
      if (this.tasks === 'EMPTY') return new Response(JSON.stringify({ tasks: [] }), { status: 200 })
      return new Response(JSON.stringify({ tasks: [{ offer: { id: this.offerId }, status: this.tasks }] }), { status: 200 })
    }
    await this.onOfferCall?.()
    return new Response(JSON.stringify({ id: this.offerId, publication: { status: this.offerStatus } }), { status: 200 })
  }
}

function portsFor(s: SeededListing, allegro: FakeAllegro, options: { sleepHook?: () => Promise<void>; leases?: RecoveryPorts['leases'] } = {}) {
  let clock = Date.now()
  const sleeps: number[] = []
  const ports: RecoveryPorts = {
    database: t.db, leases: options.leases ?? createPublicationLeaseStore(t.db),
    scope: { accountId: s.accountId, environment: s.environment }, sessionAccountId: s.accountId, actor: 'admin@test',
    now: () => new Date(clock),
    sleep: async ms => { sleeps.push(ms); clock += ms; await options.sleepHook?.() },
    fetchTasks: async commandId => {
      const response = await allegro.fetch(`https://api.test/sale/offer-publication-commands/${commandId}/tasks`)
      clock += 500
      return response.status === 200
        ? { kind: 'HTTP', httpStatus: 200, tasks: parseTaskListBody(await response.json()) }
        : { kind: 'HTTP', httpStatus: response.status }
    },
    fetchOffer: async offerId => {
      const response = await allegro.fetch(`https://api.test/sale/product-offers/${offerId}`)
      clock += 500
      if (response.status !== 200) return { httpStatus: response.status, id: null, status: null, complete: false }
      const body = await response.json() as { id?: string; publication?: { status?: string } }
      return { httpStatus: 200, id: body.id ?? null, status: body.publication?.status ?? null, complete: typeof body.id === 'string' && typeof body.publication?.status === 'string' }
    },
  }
  return { ports, sleeps, advance: (ms: number) => { clock += ms } }
}

async function addJournal(listingId: string, o: { action: string; status: string; at: Date; meta: Record<string, unknown>; eventType?: string; source?: string }) {
  const { rows } = await t.pg.query<{ id: string }>(
    `insert into allegro_change_events (listing_id, event_type, source, old_value, new_value, metadata_json, occurred_at)
     values ($1, $2, $3, $4, $5, $6, $7) returning id::text as id`,
    [listingId, o.eventType ?? 'PUBLICATION_OPERATION', o.source ?? 'COMMERCE_HUB_PUBLICATION', o.action, o.status, JSON.stringify(o.meta), o.at.toISOString()])
  return rows[0].id
}

type Stuck = { s: SeededListing; commandId: string; latestId: string; intentId: string | null }
/** A stuck command: ATTEMPTED (optional, with intent) + PENDING, `ageH` hours old. */
async function seedStuck(o: { action?: 'END' | 'ACTIVATE'; ageH?: number; withAttempted?: boolean; seed?: Parameters<typeof seedListing>[1]; intentId?: string | null } = {}): Promise<Stuck> {
  const s = await seedListing(t.pg, o.seed ?? { desiredPublicationStatus: 'INACTIVE', remotePublicationStatus: 'ENDED', desiredStock: 0, remoteStock: 0 })
  const commandId = randomUUID()
  const action = o.action ?? 'END'
  const intentId = o.intentId ?? null
  const start = Date.now() - (o.ageH ?? 100) * HOUR
  const meta = { commandId, offerId: s.offerId, accountId: s.accountId, ...(o.withAttempted !== false ? { intentId } : {}) }
  if (o.withAttempted !== false) await addJournal(s.listingId, { action, status: 'ATTEMPTED', at: new Date(start), meta })
  const latestId = await addJournal(s.listingId, { action, status: 'PENDING', at: new Date(start + 2_000), meta: { ...meta, reason: 'BOUNDED_VERIFICATION_TIMEOUT' } })
  return { s, commandId, latestId, intentId }
}

const requestOf = async (st: Stuck, over: Partial<RecoveryRequest> = {}): Promise<RecoveryRequest> => {
  const facts = (await loadScopedRecoveryCommand(t.db, { accountId: st.s.accountId, environment: st.s.environment }, st.s.listingId, st.commandId))!
  return { listingId: st.s.listingId, commandId: st.commandId, expectedLatestEventId: facts.latestEventId, expectedDesiredVersion: facts.desiredVersion, expectedVerdict: 'RESOLVED_REMOTE_STATE_ONLY', ...over }
}
const pubRows = async (listingId: string) => (await journal(t.pg, listingId)).filter(e => e.event_type === 'PUBLICATION_OPERATION')
const leaseRows = async () => (await t.pg.query<{ name: string }>(`select name from scheduler_leases where name like 'allegro-publication:%'`)).rows.map(r => r.name)

/** Everything except the PUBLICATION_OPERATION journal: must be byte-identical after a recovery write. */
async function othersSnapshot(listingId: string) {
  const q = async (text: string) => JSON.stringify((await t.pg.query(text, text.includes('$1') ? [listingId] : [])).rows)
  return [
    await q(`select to_jsonb(x) from listing_desired_states x where listing_id = $1`),
    await q(`select to_jsonb(x) from listing_remote_states x where listing_id = $1`),
    await q(`select to_jsonb(x) from platform_listings x where id = $1`),
    await q(`select to_jsonb(x) from listing_price_schedules x where listing_id = $1`),
    await q(`select to_jsonb(x) from listing_campaigns x where listing_id = $1`),
    await q(`select id, event_type, new_value from allegro_change_events where listing_id = $1 and event_type <> 'PUBLICATION_OPERATION' order by id`),
    await q(`select count(*) from products`),
    await q(`select count(*) from inventory_source_items`),
  ].join('|')
}

const applied = (outcome: ConfirmOutcome) => { assert.equal(outcome.kind, 'APPLIED', JSON.stringify(outcome)); return outcome as Extract<ConfirmOutcome, { kind: 'APPLIED' }> }

/* ------------------------------ resolution ------------------------------ */

describe('confirmPublicationRecovery (PGlite, GET-only fake)', () => {
  it('RESOLVED_REMOTE_STATE_ONLY: exactly one new row, nothing else changes, lease released, GET-only', async () => {
    const st = await seedStuck()
    const allegro = new FakeAllegro(st.s.offerId)
    const { ports, sleeps } = portsFor(st.s, allegro)
    const before = await othersSnapshot(st.s.listingId)
    const rowsBefore = (await pubRows(st.s.listingId)).length
    const outcome = applied(await confirmPublicationRecovery(ports, await requestOf(st, { expectedVerdict: 'RESOLVED_REMOTE_STATE_ONLY' })))
    assert.equal(outcome.newValue, RECOVERY_DISTINCT_TERMINAL_VALUE)
    const rows = await pubRows(st.s.listingId)
    assert.equal(rows.length, rowsBefore + 1)
    const last = rows.at(-1)!
    assert.equal(last.new_value, 'RESOLVED_REMOTE_STATE_ONLY')
    assert.equal(last.old_value, 'END')
    assert.equal(last.metadata.commandId, st.commandId)
    assert.equal(last.metadata.commandEvidence, 'REMOTE_STATE_ONLY')
    const recovery = last.metadata.recovery as Record<string, unknown>
    assert.equal(recovery.ownershipReleased, false)
    assert.equal(recovery.mayEnableOwnershipPredicates, false)
    assert.equal(recovery.taskEvidence, 'REMOTE_STATE_ONLY')
    assert.equal(recovery.authorizesPublication, false)
    assert.equal(recovery.previousLatestEventId, st.latestId)
    const [event] = (await t.pg.query<{ source: string }>(`select source from allegro_change_events where id = $1`, [outcome.eventId])).rows
    assert.equal(event.source, RECOVERY_JOURNAL_SOURCE)
    assert.equal(await othersSnapshot(st.s.listingId), before)
    assert.deepEqual(await leaseRows(), [])
    assert.ok(allegro.log.every(line => line.startsWith('GET ')), allegro.log.join('\n'))
    assert.equal(allegro.log.filter(line => line.includes('/tasks')).length, 2)
    assert.ok(sleeps.length >= 2 && sleeps.every(ms => ms <= 15_000) && sleeps.reduce((a, b) => a + b, 0) >= 30_000, `sleeps ${sleeps}`)
    const latest = await latestPublicationCommand(t.db, { listingId: st.s.listingId, offerId: st.s.offerId, accountId: st.s.accountId })
    assert.equal(latest?.status, 'RESOLVED_REMOTE_STATE_ONLY')
    assert.ok(PUBLICATION_TERMINAL_STATUSES.includes(latest!.status))
  })

  it('duplicate confirm is a no-op (command already terminal)', async () => {
    const st = await seedStuck()
    const allegro = new FakeAllegro(st.s.offerId)
    const { ports } = portsFor(st.s, allegro)
    const request = await requestOf(st)
    applied(await confirmPublicationRecovery(ports, request))
    const calls = allegro.log.length
    const again = await confirmPublicationRecovery(ports, request)
    assert.equal(again.kind, 'NOT_APPLIED')
    assert.equal((again as { decision: { reason: string } }).decision.reason, 'COMMAND_ALREADY_TERMINAL')
    assert.equal(allegro.log.length, calls, 'no network on a closed command')
    assert.equal((await pubRows(st.s.listingId)).filter(r => r.new_value === 'RESOLVED_REMOTE_STATE_ONLY').length, 1)
  })

  it('task SUCCESS closes as SUCCESS + ALLEGRO_TASK_SUCCESS; task FAIL closes as FAILED; non-terminal task writes nothing', async () => {
    for (const [task, value, evidence] of [['SUCCESS', 'SUCCESS', 'ALLEGRO_TASK_SUCCESS'], ['FAIL', 'FAILED', 'ALLEGRO_TASK_FAILED']] as const) {
      const st = await seedStuck({ ageH: 5 })
      const allegro = new FakeAllegro(st.s.offerId); allegro.tasks = task
      const { ports } = portsFor(st.s, allegro)
      applied(await confirmPublicationRecovery(ports, await requestOf(st, { expectedVerdict: task === 'SUCCESS' ? 'TASK_CONFIRMED_SUCCESS' : 'TASK_CONFIRMED_FAILED' })))
      const last = (await pubRows(st.s.listingId)).at(-1)!
      assert.equal(last.new_value, value)
      assert.equal(last.metadata.commandEvidence, evidence)
      assert.equal(allegro.log.filter(line => line.includes('/tasks')).length, 1, 'a decisive task needs no corroboration')
    }
    const st = await seedStuck()
    const allegro = new FakeAllegro(st.s.offerId); allegro.tasks = 'NEW'
    const { ports } = portsFor(st.s, allegro)
    const outcome = await confirmPublicationRecovery(ports, await requestOf(st, { expectedVerdict: 'STILL_PROCESSING' }))
    assert.equal(outcome.kind, 'NOT_APPLIED')
    assert.equal((await pubRows(st.s.listingId)).length, 2)
  })

  it('evidence problems write nothing (429, empty list, young command, remote contradicts, expected verdict differs)', async () => {
    const cases: Array<[string, (a: FakeAllegro) => void, number, string, RecoveryRequest['expectedVerdict']]> = [
      ['429', a => { a.tasks = 'ERROR_429' }, 100, 'TASK_RATE_LIMITED', 'AMBIGUOUS'],
      ['empty', a => { a.tasks = 'EMPTY' }, 100, 'TASK_LIST_EMPTY', 'AMBIGUOUS'],
      ['young', () => undefined, 10, 'COMMAND_TOO_YOUNG', 'AMBIGUOUS'],
      ['contradicts', a => { a.offerStatus = 'ACTIVE' }, 100, 'TASK_ABSENT_REMOTE_OPPOSITE_TO_GOAL', 'REMOTE_CONTRADICTS'],
    ]
    for (const [label, setup, ageH, reason, verdict] of cases) {
      const st = await seedStuck({ ageH })
      const allegro = new FakeAllegro(st.s.offerId); setup(allegro)
      const { ports } = portsFor(st.s, allegro)
      const outcome = await confirmPublicationRecovery(ports, await requestOf(st, { expectedVerdict: verdict }))
      assert.equal(outcome.kind, 'NOT_APPLIED', label)
      assert.equal((outcome as { decision: { reason: string } }).decision.reason, reason, label)
      assert.equal((await pubRows(st.s.listingId)).length, 2, label)
    }
    const st = await seedStuck()
    const allegro = new FakeAllegro(st.s.offerId)
    const { ports } = portsFor(st.s, allegro)
    const outcome = await confirmPublicationRecovery(ports, await requestOf(st, { expectedVerdict: 'TASK_CONFIRMED_SUCCESS' }))
    assert.equal(outcome.kind, 'REFUSED')
    assert.equal((outcome as { reason: string }).reason, 'VERDICT_CHANGED')
    assert.equal((await pubRows(st.s.listingId)).length, 2)
  })

  it('stale reviewed versions, superseded command, archived listing: refused before any network call', async () => {
    const mk = async () => { const st = await seedStuck(); const allegro = new FakeAllegro(st.s.offerId); return { st, allegro, ...portsFor(st.s, allegro) } }
    let c = await mk()
    let out = await confirmPublicationRecovery(c.ports, await requestOf(c.st, { expectedDesiredVersion: '{}' }))
    assert.equal((out as { decision: { reason: string } }).decision.reason, 'DESIRED_VERSION_CHANGED')
    assert.equal(c.allegro.log.length, 0)
    c = await mk()
    out = await confirmPublicationRecovery(c.ports, await requestOf(c.st, { expectedLatestEventId: randomUUID() }))
    assert.equal((out as { decision: { reason: string } }).decision.reason, 'LATEST_EVENT_CHANGED')
    assert.equal(c.allegro.log.length, 0)
    c = await mk()
    const request = await requestOf(c.st)
    await addJournal(c.st.s.listingId, { action: 'ACTIVATE', status: 'ATTEMPTED', at: new Date(), meta: { commandId: randomUUID(), offerId: c.st.s.offerId, accountId: c.st.s.accountId } })
    out = await confirmPublicationRecovery(c.ports, request)
    assert.equal((out as { decision: { reason: string } }).decision.reason, 'COMMAND_SUPERSEDED')
    assert.equal(c.allegro.log.length, 0)
    c = await mk()
    const archivedRequest = await requestOf(c.st)
    await t.pg.query(`update platform_listings set archived_at = now() where id = $1`, [c.st.s.listingId])
    out = await confirmPublicationRecovery(c.ports, archivedRequest)
    assert.equal((out as { decision: { reason: string } }).decision.reason, 'LISTING_ARCHIVED')
    assert.equal(c.allegro.log.length, 0)
    assert.equal(await confirmPublicationRecovery(c.ports, { ...archivedRequest, commandId: randomUUID() }).then(o => o.kind), 'REFUSED')
    // another account's session cannot even see the listing
    const other = portsFor(c.st.s, c.allegro)
    other.ports.scope = { accountId: randomUUID(), environment: c.st.s.environment }
    assert.equal((await confirmPublicationRecovery(other.ports, archivedRequest)).kind, 'REFUSED')
  })

  it('intent changed by savePublicationIntent during evidence collection: no write (orchestrator) and CAS rejection (direct apply)', async () => {
    const st = await seedStuck()
    const allegro = new FakeAllegro(st.s.offerId)
    allegro.onOfferCall = async () => { await savePublicationIntent(t.db, st.s.listingId, 'ACTIVE') }
    const { ports } = portsFor(st.s, allegro)
    const outcome = await confirmPublicationRecovery(ports, await requestOf(st))
    // the fresh verdict (UNRESOLVED) differs from the reviewed one: refused, new dry run required, no write
    assert.deepEqual([outcome.kind, (outcome as { reason?: string }).reason], ['REFUSED', 'VERDICT_CHANGED'])
    assert.equal((outcome as { decision: { reason: string } }).decision.reason, 'DESIRED_VERSION_CHANGED')
    assert.equal((await pubRows(st.s.listingId)).length, 2)

    // The statement itself must refuse too (changed between the last read and the write).
    const st2 = await seedStuck()
    const facts = (await loadScopedRecoveryCommand(t.db, { accountId: st2.s.accountId, environment: st2.s.environment }, st2.s.listingId, st2.commandId))!
    const request = await requestOf(st2)
    const allegro2 = new FakeAllegro(st2.s.offerId)
    const { ports: ports2 } = portsFor(st2.s, allegro2)
    const dry = await dryRunPublicationRecovery(ports2, st2.s.listingId, st2.commandId)
    assert.equal(dry.kind === 'DRY_RUN' && dry.decision.verdict, 'RESOLVED_REMOTE_STATE_ONLY')
    assert.equal(dry.kind === 'DRY_RUN' && dry.binding.expectedVerdict, 'RESOLVED_REMOTE_STATE_ONLY')
    await savePublicationIntent(t.db, st2.s.listingId, 'ACTIVE')
    const target = { accountId: st2.s.accountId, listingId: st2.s.listingId, offerId: st2.s.offerId }
    const result = await withPublicationLease(createPublicationLeaseStore(t.db), target, (_a, lease) => applyPublicationRecovery(t.db, lease, {
      scope: ports2.scope, facts, request, decision: (dry as Extract<typeof dry, { kind: "DRY_RUN" }>).decision, evidence: { taskLookups: [], offerRead: null }, actor: 'x', decidedAt: new Date() }))
    assert.deepEqual(result, { applied: false, reason: 'CAS_REJECTED' })
    assert.equal((await pubRows(st2.s.listingId)).length, 2)
  })

  it('dry-run writes nothing locally (no lease, no journal) and is GET-only', async () => {
    const st = await seedStuck()
    const allegro = new FakeAllegro(st.s.offerId)
    const { ports } = portsFor(st.s, allegro)
    const before = await othersSnapshot(st.s.listingId)
    const dry = await dryRunPublicationRecovery(ports, st.s.listingId, st.commandId)
    assert.equal(dry.kind, 'DRY_RUN')
    assert.equal((await pubRows(st.s.listingId)).length, 2)
    assert.equal(await othersSnapshot(st.s.listingId), before)
    assert.deepEqual(await leaseRows(), [])
    assert.ok(allegro.log.every(line => line.startsWith('GET ')))
    assert.equal((await dryRunPublicationRecovery(ports, st.s.listingId, randomUUID())).kind, 'NOT_FOUND')
  })
})

/* ------------------------------ lease ------------------------------ */

describe('lease validation, expiry and loss', () => {
  it('lease held by another owner: LEASE_BUSY, no network, no write', async () => {
    const st = await seedStuck()
    const allegro = new FakeAllegro(st.s.offerId)
    const { ports } = portsFor(st.s, allegro)
    const name = publicationLeaseName({ accountId: st.s.accountId, listingId: st.s.listingId, offerId: st.s.offerId })
    assert.equal(await createPublicationLeaseStore(t.db).acquire(name, randomUUID()), true)
    const outcome = await confirmPublicationRecovery(ports, await requestOf(st))
    assert.deepEqual([outcome.kind, (outcome as { reason?: string }).reason], ['REFUSED', 'LEASE_BUSY'])
    assert.equal(allegro.log.length, 0)
    assert.equal((await pubRows(st.s.listingId)).length, 2)
    await t.pg.query(`delete from scheduler_leases where name = $1`, [name])
  })

  it('lease expiring during the 30s wait (fake clock + sleep) aborts with no write', async () => {
    const st = await seedStuck()
    const allegro = new FakeAllegro(st.s.offerId)
    const { ports } = portsFor(st.s, allegro, { sleepHook: async () => { await t.pg.query(`update scheduler_leases set locked_until = now() - interval '1 second' where name like 'allegro-publication:%'`) } })
    const outcome = await confirmPublicationRecovery(ports, await requestOf(st))
    assert.deepEqual([outcome.kind, (outcome as { reason?: string }).reason], ['REFUSED', 'LEASE_LOST'])
    assert.equal(allegro.log.filter(line => line.includes('/tasks')).length, 1, 'no second lookup after losing the lease')
    assert.equal((await pubRows(st.s.listingId)).length, 2)
  })

  it('lease taken over during the wait (other owner row) aborts with no write', async () => {
    const st = await seedStuck()
    const allegro = new FakeAllegro(st.s.offerId)
    const { ports } = portsFor(st.s, allegro, { sleepHook: async () => { await t.pg.query(`update scheduler_leases set owner_id = gen_random_uuid() where name like 'allegro-publication:%'`) } })
    const outcome = await confirmPublicationRecovery(ports, await requestOf(st))
    assert.equal((outcome as { reason?: string }).reason, 'LEASE_LOST')
    assert.equal((await pubRows(st.s.listingId)).length, 2)
    await t.pg.query(`delete from scheduler_leases where name like 'allegro-publication:%'`)
  })

  it('write statement re-checks the lease AFTER the row lock: an expired lease cannot write; a released handle throws', async () => {
    const st = await seedStuck()
    const allegro = new FakeAllegro(st.s.offerId)
    const { ports } = portsFor(st.s, allegro)
    const dry = await dryRunPublicationRecovery(ports, st.s.listingId, st.commandId)
    assert.equal(dry.kind, 'DRY_RUN')
    if (dry.kind !== 'DRY_RUN') return
    const input = { scope: ports.scope, facts: dry.facts, request: dry.binding, decision: dry.decision, evidence: dry.evidence, actor: 'x', decidedAt: new Date() }
    const target = { accountId: st.s.accountId, listingId: st.s.listingId, offerId: st.s.offerId }
    let kept: PublicationLease | null = null
    const expired = await withPublicationLease(createPublicationLeaseStore(t.db), target, async (_a, lease) => {
      kept = lease
      await t.pg.query(`update scheduler_leases set locked_until = now() - interval '1 second' where name like 'allegro-publication:%'`)
      return applyPublicationRecovery(t.db, lease, input)
    })
    assert.deepEqual(expired, { applied: false, reason: 'CAS_REJECTED' })
    await assert.rejects(applyPublicationRecovery(t.db, kept!, input), /PUBLICATION_LEASE_INVALID/)
    await assert.rejects(applyPublicationRecovery(t.db, Object.freeze({ __publicationLease: true }) as unknown as PublicationLease, input), /PUBLICATION_LEASE_INVALID/)
    const wrongTarget = await withPublicationLease(createPublicationLeaseStore(t.db), { ...target, offerId: '1' }, async (_a, lease) =>
      applyPublicationRecovery(t.db, lease, input).catch(error => (error as Error).message))
    assert.equal(wrongTarget, 'PUBLICATION_LEASE_INVALID')
    assert.equal((await pubRows(st.s.listingId)).length, 2)
  })

  it('simulated concurrent confirm: a second confirm started during the first one'
    + ' is refused (lease busy) and exactly one row results', async () => {
    const st = await seedStuck()
    const allegro = new FakeAllegro(st.s.offerId)
    const secondAllegro = new FakeAllegro(st.s.offerId)
    const second = portsFor(st.s, secondAllegro)
    let secondOutcome: ConfirmOutcome | null = null
    const request = await requestOf(st)
    const { ports } = portsFor(st.s, allegro, { sleepHook: async () => { secondOutcome ??= await confirmPublicationRecovery(second.ports, request) } })
    applied(await confirmPublicationRecovery(ports, request))
    assert.deepEqual([secondOutcome!.kind, (secondOutcome as { reason?: string } | null)?.reason], ['REFUSED', 'LEASE_BUSY'])
    assert.equal(secondAllegro.log.length, 0)
    assert.equal((await pubRows(st.s.listingId)).filter(r => r.new_value === 'RESOLVED_REMOTE_STATE_ONLY').length, 1)
  })

  it('two direct applies under the same lease: the second is a CAS no-op (latest row is no longer the reviewed one)', async () => {
    const st = await seedStuck()
    const { ports } = portsFor(st.s, new FakeAllegro(st.s.offerId))
    const dry = await dryRunPublicationRecovery(ports, st.s.listingId, st.commandId)
    if (dry.kind !== 'DRY_RUN') throw new Error('dry run')
    const input = { scope: ports.scope, facts: dry.facts, request: dry.binding, decision: dry.decision, evidence: dry.evidence, actor: 'x', decidedAt: new Date() }
    const target = { accountId: st.s.accountId, listingId: st.s.listingId, offerId: st.s.offerId }
    const results = await withPublicationLease(createPublicationLeaseStore(t.db), target, async (_a, lease) =>
      [await applyPublicationRecovery(t.db, lease, input), await applyPublicationRecovery(t.db, lease, input)])
    assert.equal(results![0].applied, true)
    assert.deepEqual(results![1], { applied: false, reason: 'CAS_REJECTED' })
  })
})

/* ------------------------------ ownership isolation ------------------------------ */

describe('RESOLVED_REMOTE_STATE_ONLY never confers ownership or E2.2 evidence (real SQL)', () => {
  const COMMAND = randomUUID()
  async function seedOwnership(final: { status: string; evidence: string | null }) {
    const s = await seedListing(t.pg, { desiredPublicationStatus: 'ACTIVE', desiredStock: 5, remoteStock: 5, stockAutoPaused: true, remotePublicationStatus: 'ACTIVE' })
    const row = await readDesired(t.pg, s.listingId)
    const intentId = (await beginAutomaticActivateIntent(t.db, s.listingId, { desiredPublicationStatus: row.desired_publication_status, publicationIntentId: row.publication_intent_id }))!
    const intentAt = new Date((await readDesired(t.pg, s.listingId)).publication_intent_at!)
    const meta = { intentId, commandId: COMMAND, offerId: s.offerId, accountId: s.accountId }
    await addJournal(s.listingId, { action: 'ACTIVATE', status: 'ATTEMPTED', at: new Date(intentAt.getTime() + 1_000), meta: { ...meta, attempt: 1 } })
    await addJournal(s.listingId, { action: 'ACTIVATE', status: final.status, at: new Date(intentAt.getTime() + 2_000), meta: { ...meta, ...(final.evidence ? { commandEvidence: final.evidence } : {}) } })
    return { s, intentId }
  }
  async function reconcile(s: SeededListing) {
    const snapshot = await readStockOwnershipSnapshot(t.db, s.listingId)
    const { rows } = await t.pg.query<{ publication_status: string; stock_available: number | null; last_synced_at: Date }>(
      `select publication_status, stock_available, last_synced_at from listing_remote_states where listing_id = $1`, [s.listingId])
    return reconcileStockOwnership(t.db, snapshot, { publicationStatus: rows[0].publication_status, stockAvailable: rows[0].stock_available, lastSyncedAt: new Date(rows[0].last_synced_at) },
      { accountId: s.accountId, environment: s.environment })
  }

  it('control: SUCCESS + ALLEGRO_TASK_SUCCESS releases ownership; every other shape does not and keeps stock_auto_paused', async () => {
    const control = await seedOwnership({ status: 'SUCCESS', evidence: 'ALLEGRO_TASK_SUCCESS' })
    assert.equal((await reconcile(control.s)).cleared, true)
    assert.equal((await readDesired(t.pg, control.s.listingId)).stock_auto_paused, false)
    for (const shape of [
      { status: 'RESOLVED_REMOTE_STATE_ONLY', evidence: 'REMOTE_STATE_ONLY' },
      { status: 'RESOLVED_REMOTE_STATE_ONLY', evidence: 'ALLEGRO_TASK_SUCCESS' }, // forged evidence kind: still refused (new_value is not SUCCESS)
      { status: 'SUCCESS', evidence: 'REMOTE_STATE_ONLY' },
    ]) {
      const { s } = await seedOwnership(shape)
      const result = await reconcile(s)
      assert.equal(result.cleared, false, JSON.stringify(shape))
      assert.notEqual(result.reason, 'TRANSITION_PENDING', 'RESOLVED is terminal, so the verdict comes from the evidence rules')
      assert.equal((await readDesired(t.pg, s.listingId)).stock_auto_paused, true, JSON.stringify(shape))
      assert.equal((await journal(t.pg, s.listingId)).filter(e => e.event_type === 'OWNERSHIP').length, 0)
    }
  })

  it('pure policy: RESOLVED is terminal (not TRANSITION_PENDING) and is never evidence', () => {
    const base = {
      input: { observedStock: 5, desiredStock: 5, publicationStatus: 'ACTIVE', desiredPublicationStatus: 'ACTIVE', stockAutoPaused: true, stockLocked: false, autoStockSync: true, duplicateOfferCount: 1 },
      authoritative: true, currentIntentId: 'i', currentIntentSource: 'AUTOMATIC', publicationIntentAt: new Date(1000),
      expectedAccountId: 'a', expectedOfferId: 'o', expectedEnvironment: 'PRODUCTION', actualAccountId: 'a', actualOfferId: 'o', actualEnvironment: 'PRODUCTION', actualMarketplace: 'allegro-hu',
      latestStock: null,
    }
    const entry = (status: string, commandEvidence: string) => ({ id: '1', action: 'ACTIVATE', status, occurredAt: new Date(2000), commandId: 'c', intentId: 'i', commandEvidence, offerId: 'o', accountId: 'a',
      attemptedId: '0', attemptedAt: new Date(1500), attemptedCommandId: 'c', attemptedIntentId: 'i', attemptedOfferId: 'o', attemptedAccountId: 'a' })
    for (const evidence of ['REMOTE_STATE_ONLY', 'ALLEGRO_TASK_SUCCESS']) {
      const decision = evaluateAutoPauseOwnership({ ...base, latestPublication: entry('RESOLVED_REMOTE_STATE_ONLY', evidence) } as never)
      assert.equal(decision.clear, false)
      assert.notEqual(decision.reason, 'TRANSITION_PENDING')
    }
    assert.equal(evaluateAutoPauseOwnership({ ...base, latestPublication: entry('SUCCESS', 'ALLEGRO_TASK_SUCCESS') } as never).clear, true)
    assert.equal(evaluateAutoPauseOwnership({ ...base, latestPublication: entry('PENDING', 'ALLEGRO_TASK_SUCCESS') } as never).reason, 'TRANSITION_PENDING')
  })

  async function seedZeroStock(final: { status: string; evidence: string }) {
    const s = await seedListing(t.pg, { desiredStock: 0, desiredPublicationStatus: 'ACTIVE', stockAutoPaused: true, remotePublicationStatus: 'ACTIVE', remoteStock: 10 })
    const row = await readDesired(t.pg, s.listingId)
    const intentId = (await beginAutomaticActivateIntent(t.db, s.listingId, { desiredPublicationStatus: row.desired_publication_status, publicationIntentId: row.publication_intent_id }))!
    const intentAt = new Date((await readDesired(t.pg, s.listingId)).publication_intent_at!)
    const meta = { intentId, commandId: COMMAND, offerId: s.offerId, accountId: s.accountId }
    await addJournal(s.listingId, { action: 'ACTIVATE', status: 'ATTEMPTED', at: new Date(intentAt.getTime() + 1_000), meta })
    await addJournal(s.listingId, { action: 'ACTIVATE', status: final.status, at: new Date(intentAt.getTime() + 2_000), meta: { ...meta, commandEvidence: final.evidence } })
    const { rows } = await t.pg.query<{ sku: string }>(`select pr.sku from platform_listings pl join products pr on pr.id = pl.product_id where pl.id = $1`, [s.listingId])
    const connectionId = randomUUID()
    await t.pg.query(`insert into data_connections (id, name, source_type, purpose, is_active) values ($1, 'Test source', 'GOOGLE_SHEETS', 'INVENTORY', true)`, [connectionId])
    const importRunId = randomUUID()
    await t.pg.query(`insert into inventory_import_runs (id, connection_id, status, rows_read, rows_imported, started_at, finished_at)
      values ($1, $2, 'SUCCESS', 2, 2, now() - interval '3 minutes', now() - interval '2 minutes')`, [importRunId, connectionId])
    return { s, binding: { connectionId, sku: rows[0].sku, importRunId } }
  }
  async function e22(seed: Awaited<ReturnType<typeof seedZeroStock>>) {
    const snapshot = (await readZeroStockRecoverySnapshot(t.db, seed.s.listingId))!
    const target = { accountId: seed.s.accountId, listingId: seed.s.listingId, offerId: seed.s.offerId }
    return withPublicationLease(createPublicationLeaseStore(t.db), target, async (_a, lease) =>
      recoverStaleAutoPauseForZeroStockBound(t.db, seed.s.listingId, snapshot, { accountId: seed.s.accountId, environment: seed.s.environment }, lease, seed.binding))
  }

  it('E2.2 zero-stock recovery: only SUCCESS + ALLEGRO_TASK_SUCCESS is evidence; RESOLVED (even with forged evidence kind) is not', async () => {
    assert.ok(await e22(await seedZeroStock({ status: 'SUCCESS', evidence: 'ALLEGRO_TASK_SUCCESS' })), 'control recovers')
    for (const evidence of ['REMOTE_STATE_ONLY', 'ALLEGRO_TASK_SUCCESS']) {
      const seed = await seedZeroStock({ status: 'RESOLVED_REMOTE_STATE_ONLY', evidence })
      assert.equal(await e22(seed), null)
      const row = await readDesired(t.pg, seed.s.listingId)
      assert.equal(row.stock_auto_paused, true)
      assert.equal(row.desired_publication_status, 'ACTIVE')
    }
  })
})

/* ------------------------------ executor + publication authority ------------------------------ */

type Remote = { status: string; puts: Array<{ commandId: string; action: string }> }
type RunHooks = {
  attempts?: number
  /** Runs right before the Nth command-carrying journal write (1-based); may expire the lease. */
  beforeCommandWrite?: (n: number, event: PublicationAudit) => Promise<void>
  afterCommandWrite?: (n: number, event: PublicationAudit) => Promise<void>
  /** Every external call and journal write, in order. */
  calls?: string[]
  taskMode?: 'AUTO' | 'FAIL' | 'NEVER'
  sendThrows?: boolean
  refuseSend?: boolean
  taskThrows?: boolean
}
async function runPublication(s: SeededListing, remote: Remote, hooks: RunHooks = {}): Promise<PublicationResult> {
  const target: PublicationTarget = { listingId: s.listingId, offerId: s.offerId, accountId: s.accountId }
  const snapshot = (await readPublicationSnapshot(t.db, s.listingId, s.accountId, s.environment))!
  const calls = hooks.calls ?? []
  let commandWrites = 0
  const adapter: PublicationAdapter = {
    leases: createPublicationLeaseStore(t.db),
    readLocal: () => readPublicationSnapshot(t.db, s.listingId, s.accountId, s.environment),
    readRemote: async () => { calls.push('readRemote'); return { status: remote.status, observedAt: new Date() } },
    persistObservation: observation => persistPublicationObservation(t.db, target, observation),
    latestCommand: () => latestPublicationCommand(t.db, target),
    audit: async (event, lease) => {
      if (!event.commandId) return recordPublicationAudit(t.db, target, event)
      commandWrites++
      await hooks.beforeCommandWrite?.(commandWrites, event)
      if (!lease || !await recordPublicationCommandAuditFenced(t.db, target, lease, event)) throw new Error('PUBLICATION_LEASE_LOST')
      calls.push(`audit:${event.status}`)
      await hooks.afterCommandWrite?.(commandWrites, event)
    },
    campaignSafe: async () => true,
    send: async (action, commandId) => {
      calls.push('send')
      if (hooks.sendThrows) throw new Error('socket hang up')
      if (hooks.refuseSend) return { accepted: false, reason: 'Allegro publication command: HTTP 422' }
      remote.puts.push({ commandId, action })
      if (hooks.taskMode !== 'NEVER') remote.status = action === 'END' ? 'ENDED' : 'ACTIVE'
      return { accepted: true }
    },
    task: async commandId => {
      calls.push('task')
      if (hooks.taskThrows) throw new Error('boom')
      return (await lookupPublicationTask(async () => hooks.taskMode === 'NEVER' ? new Response('{}', { status: 404 })
        : hooks.taskMode === 'FAIL' ? new Response(JSON.stringify({ tasks: [{ offer: { id: s.offerId }, status: 'FAIL' }] }), { status: 200 })
        : remote.puts.some(p => p.commandId === commandId)
          ? new Response(JSON.stringify({ tasks: [{ offer: { id: s.offerId }, status: 'SUCCESS' }] }), { status: 200 })
          : new Response('{}', { status: 404 }), s.offerId)).state
    },
    wait: async () => {},
  }
  return executePublicationOperation(target, adapter, { action: snapshot.desiredPublication === 'INACTIVE' ? 'END' : 'ACTIVATE', intentVersion: snapshot.intentVersion,
    publicationIntentId: snapshot.publicationIntentId ?? null, attempts: hooks.attempts ?? 2 })
}
const expireLeases = () => t.pg.query(`update scheduler_leases set locked_until = now() - interval '1 second' where name like 'allegro-publication:%'`)

describe('terminal for the executor; never authorizes a publication by itself', () => {
  it('recovery alone sends nothing; afterwards the executor neither reopens, re-verifies nor resends the closed command', async () => {
    const st = await seedStuck({ seed: { desiredPublicationStatus: 'INACTIVE', remotePublicationStatus: 'ENDED', desiredStock: 0, remoteStock: 0 } })
    const allegro = new FakeAllegro(st.s.offerId)
    const { ports } = portsFor(st.s, allegro)
    applied(await confirmPublicationRecovery(ports, await requestOf(st)))
    const remote: Remote = { status: 'ENDED', puts: [] }
    assert.equal(remote.puts.length, 0, 'recovery dispatches nothing')
    const before = (await pubRows(st.s.listingId)).length
    const result = await runPublication(st.s, remote)
    assert.equal(result.outcome, 'ALREADY_FIXED')
    assert.equal(remote.puts.length, 0)
    assert.equal((await pubRows(st.s.listingId)).length, before, 'no PENDING row appended on top of the closed command')
    // the opposite desired state starts a NEW command (journal-first) and leaves the closed one alone
    await t.pg.query(`update listing_desired_states set desired_publication_status = 'ACTIVE', updated_by = 'TEST' where listing_id = $1`, [st.s.listingId])
    const second = await runPublication(st.s, remote)
    assert.equal(second.outcome, 'FIXED', second.reason)
    assert.equal(remote.puts.length, 1)
    assert.notEqual(remote.puts[0].commandId, st.commandId)
    assert.equal((await pubRows(st.s.listingId)).filter(r => r.metadata.commandId === st.commandId).length, 3)
  })
})

/* ------------------------------ rollback ------------------------------ */

describe('revertPublicationRecovery (compensating row, never a delete)', () => {
  async function resolved() {
    const st = await seedStuck()
    const { ports } = portsFor(st.s, new FakeAllegro(st.s.offerId))
    const outcome = applied(await confirmPublicationRecovery(ports, await requestOf(st)))
    const version = (await readVersion(st.s.listingId))
    return { st, ports, eventId: outcome.eventId, version }
  }
  const readVersion = async (listingId: string) => (await t.pg.query<{ v: string }>(`select to_jsonb(d)::text as v from listing_desired_states d where listing_id = $1`, [listingId])).rows[0].v
  const revert = (x: Awaited<ReturnType<typeof resolved>>, over: Partial<{ recoveryEventId: string; expectedDesiredVersion: string }> = {}) =>
    revertPublicationRecoveryLocked(x.ports, { listingId: x.st.s.listingId, recoveryEventId: x.eventId, expectedDesiredVersion: x.version, ...over })

  it('reverts: PENDING / RECOVERY_REVERTED for the same command; command is unresolved again; nothing deleted; duplicate revert refused', async () => {
    const x = await resolved()
    const rowsBefore = await pubRows(x.st.s.listingId)
    const before = await othersSnapshot(x.st.s.listingId)
    const result = await revert(x)
    assert.equal(result.reverted, true)
    const rows = await pubRows(x.st.s.listingId)
    assert.equal(rows.length, rowsBefore.length + 1)
    const last = rows.at(-1)!
    assert.deepEqual([last.old_value, last.new_value, last.metadata.reason, last.metadata.commandId], ['END', 'PENDING', 'RECOVERY_REVERTED', x.st.commandId])
    assert.equal(await othersSnapshot(x.st.s.listingId), before)
    const latest = await latestPublicationCommand(t.db, { listingId: x.st.s.listingId, offerId: x.st.s.offerId, accountId: x.st.s.accountId })
    assert.equal(latest?.status, 'PENDING')
    const [source] = (await t.pg.query<{ source: string }>(`select source from allegro_change_events where id = $1`, [(result as { eventId: string }).eventId])).rows
    assert.equal(source.source, RECOVERY_JOURNAL_SOURCE)
    assert.deepEqual(await revert(x), { reverted: false, reason: 'CAS_REJECTED' })
    assert.equal((await pubRows(x.st.s.listingId)).length, rows.length)
    // and the command can be recovered again afterwards
    applied(await confirmPublicationRecovery(x.ports, await requestOf(x.st)))
  })

  it('refused: newer command, conflicting terminal, changed intent, changed desired state, wrong version, not a recovery row, busy lease', async () => {
    let x = await resolved()
    await addJournal(x.st.s.listingId, { action: 'ACTIVATE', status: 'ATTEMPTED', at: new Date(Date.now() + 1000), meta: { commandId: randomUUID(), offerId: x.st.s.offerId, accountId: x.st.s.accountId } })
    assert.deepEqual(await revert(x), { reverted: false, reason: 'CAS_REJECTED' })
    x = await resolved()
    await addJournal(x.st.s.listingId, { action: 'END', status: 'SUCCESS', at: new Date(Date.now() + 1000), meta: { commandId: x.st.commandId, offerId: x.st.s.offerId, accountId: x.st.s.accountId, commandEvidence: 'ALLEGRO_TASK_SUCCESS' } })
    assert.deepEqual(await revert(x), { reverted: false, reason: 'CAS_REJECTED' })
    x = await resolved()
    await savePublicationIntent(t.db, x.st.s.listingId, 'ACTIVE')
    assert.deepEqual(await revert(x), { reverted: false, reason: 'CAS_REJECTED' })
    x = await resolved()
    await t.pg.query(`update listing_desired_states set desired_stock = 99, updated_at = now() where listing_id = $1`, [x.st.s.listingId])
    assert.deepEqual(await revert(x), { reverted: false, reason: 'CAS_REJECTED' })
    x = await resolved()
    assert.deepEqual(await revert(x, { expectedDesiredVersion: '{}' }), { reverted: false, reason: 'CAS_REJECTED' })
    assert.deepEqual(await revert(x, { recoveryEventId: x.st.latestId }), { reverted: false, reason: 'CAS_REJECTED' }) // an executor row is not a recovery row
    const name = publicationLeaseName({ accountId: x.st.s.accountId, listingId: x.st.s.listingId, offerId: x.st.s.offerId })
    await createPublicationLeaseStore(t.db).acquire(name, randomUUID())
    assert.deepEqual(await revert(x), { reverted: false, reason: 'LEASE_BUSY' })
    await t.pg.query(`delete from scheduler_leases where name = $1`, [name])
    // direct call with an unregistered lease handle throws
    await assert.rejects(revertPublicationRecovery(t.db, Object.freeze({ __publicationLease: true }) as unknown as PublicationLease,
      { scope: x.ports.scope, listingId: x.st.s.listingId, offerId: x.st.s.offerId, recoveryEventId: x.eventId, expectedDesiredVersion: x.version, actor: 'x', decidedAt: new Date() }), /PUBLICATION_LEASE_INVALID/)
    assert.equal((await revert(x)).reverted, true, 'untouched recovery row can still be reverted')
  })
})

/* ------------------------------ latch regression: 1.673-600.0 ------------------------------ */

describe('1.673-600.0 latch regression (real inventory-sync path, fake Allegro)', () => {
  const OLD_COMMAND = '5794ea32-a9ce-47e9-86be-8d4a0860f15c'
  type Latch = { s: SeededListing; sku: string }

  async function seedLatch(variant: { manualInactive?: boolean; campaign?: boolean; promo?: boolean } = {}): Promise<Latch & { intentId: string | null }> {
    const sku = `SKU-${randomUUID().slice(0, 8)}`
    const s = await seedListing(t.pg, { sku, desiredPublicationStatus: 'ACTIVE', desiredStock: 15, remoteStock: 15, stockAutoPaused: !variant.manualInactive, remotePublicationStatus: 'ENDED', autoStockSync: true })
    let intentId: string | null = null
    if (variant.manualInactive) {
      await savePublicationIntent(t.db, s.listingId, 'INACTIVE')
    } else {
      const row = await readDesired(t.pg, s.listingId)
      intentId = await beginAutomaticActivateIntent(t.db, s.listingId, { desiredPublicationStatus: row.desired_publication_status, publicationIntentId: row.publication_intent_id })
    }
    // pre-journal historical END: PENDING rows only, no ATTEMPTED, no intentId
    const start = Date.now() - 29 * 24 * HOUR
    const meta = { commandId: OLD_COMMAND, offerId: s.offerId, accountId: s.accountId, reason: 'BOUNDED_VERIFICATION_TIMEOUT' }
    await addJournal(s.listingId, { action: 'END', status: 'PENDING', at: new Date(start), meta })
    await addJournal(s.listingId, { action: 'END', status: 'PENDING', at: new Date(Date.now() - 3 * 24 * HOUR), meta })
    // the run that left the latch: SYNC ACTIVATE/PENDING (latest SYNC row)
    await addJournal(s.listingId, { eventType: 'SYNC', source: 'INVENTORY_AUTOMATION', action: 'ACTIVATE', status: 'PENDING', at: new Date(Date.now() - 3 * 24 * HOUR + 1000), meta: { historyGroupId: null } })
    const connectionId = randomUUID()
    await t.pg.query(`insert into data_connections (id, name, source_type, purpose, is_active) values ($1, 'Test source', 'GOOGLE_SHEETS', 'INVENTORY', true)`, [connectionId])
    await t.pg.query(`insert into inventory_source_items (connection_id, sku, stock) values ($1, $2, 62)`, [connectionId, sku])
    if (variant.campaign) await t.pg.query(`insert into listing_campaigns (listing_id, external_campaign_id, campaign_status, application_status) values ($1, 'camp', 'ACTIVE', 'PROCESSED')`, [s.listingId])
    if (variant.promo) await t.pg.query(`insert into listing_price_schedules (id, listing_id, promotional_price_minor, valid_from, valid_to, enabled)
      values (gen_random_uuid(), $1, 99900, now() - interval '1 hour', now() + interval '10 days', true)`, [s.listingId])
    return { s, sku, intentId }
  }

  const latchOf = async (s: SeededListing) => (await readPublicationSnapshot(t.db, s.listingId, s.accountId, s.environment))!.legacyPublicationPending
  const syncRows = async (listingId: string) => (await journal(t.pg, listingId)).filter(e => e.event_type === 'SYNC' && e.new_value !== undefined)

  async function inventoryRow(l: Latch): Promise<AllegroInventorySyncRow> {
    const desired = await readDesired(t.pg, l.s.listingId)
    const { rows } = await t.pg.query<{ publication_status: string; stock_available: number }>('select publication_status, stock_available from listing_remote_states where listing_id = $1', [l.s.listingId])
    return { sku: l.sku, listingId: l.s.listingId, offerId: l.s.offerId, targetStock: 15, remoteStock: rows[0].stock_available, desiredStock: 15,
      stockLocked: desired.stock_locked, stockAutoPaused: desired.stock_auto_paused, autoStockSync: true, publicationStatus: rows[0].publication_status,
      desiredPublicationStatus: desired.desired_publication_status, publicationIntentSource: desired.publication_intent_source, publicationIntentId: desired.publication_intent_id,
      duplicateOfferCount: 1, sourceMissing: false, archivedAt: null, verifiedMissingAt: null, verifiedMissingReason: null }
  }

  async function run(l: Latch, remote: Remote, calls: string[]) {
    const adapter: AllegroInventoryAdapter = {
      pushStock: async id => { calls.push(`pushStock:${id}`); remote.puts.push({ commandId: 'stock', action: 'STOCK' }); return { ok: true, status: 200, details: { status: 'ok' } } },
      pushStatus: async (id): Promise<AllegroInventoryActionResult> => {
        calls.push(`pushStatus:${id}`)
        const result = await runPublication(l.s, remote)
        const mapped = mapPublicationResultToPushStatus(result, { listingId: id, offerId: l.s.offerId, desiredPublication: 'ACTIVE' })
        return { ok: mapped.httpStatus >= 200 && mapped.httpStatus < 300, status: mapped.httpStatus, details: mapped.body }
      },
      reconcileOwnership: async () => ({ cleared: false }),
      refresh: async () => ({ ok: true, details: null }),
    }
    const row = await inventoryRow(l)
    const result = await syncAllegroInventoryRows(t.db, [row], adapter, {
      slice: createSliceBudget(INVENTORY_REFRESH_SLICE_DEFAULTS, 0), sliceWait: async () => {}, now: () => 0, remoteUnverified: new Map(),
      publicationOwnership: { accountId: l.s.accountId, environment: l.s.environment },
    })
    return result.results[0] as Record<string, unknown> & { status: string; action: string }
  }

  async function recoverEnd(l: Latch) {
    const allegro = new FakeAllegro(l.s.offerId) // tasks 404 x2, offer ENDED
    const { ports } = portsFor(l.s, allegro)
    const request = await requestOf({ s: l.s, commandId: OLD_COMMAND, latestId: '', intentId: null })
    const outcome = applied(await confirmPublicationRecovery(ports, request))
    assert.ok(allegro.log.every(line => line.startsWith('GET ')))
    return outcome
  }

  it('recovery resolves the pre-journal END; run 1 sends no mutation and writes SYNC ACTIVATE/FAILED; latch clears; run 2 dispatches ACTIVATE', async () => {
    const l = await seedLatch()
    assert.equal(await latchOf(l.s), true, 'latch is set before recovery (latest SYNC row ACTIVATE/PENDING)')
    const facts = (await loadScopedRecoveryCommand(t.db, { accountId: l.s.accountId, environment: l.s.environment }, l.s.listingId, OLD_COMMAND))!
    assert.equal(facts.intentId, null)
    assert.equal((await pubRows(l.s.listingId)).filter(r => r.new_value === 'ATTEMPTED').length, 0)

    await recoverEnd(l)
    assert.equal((await pubRows(l.s.listingId)).at(-1)!.new_value, 'RESOLVED_REMOTE_STATE_ONLY')
    assert.equal(await latchOf(l.s), true, 'closing the command does not itself clear the latch')

    const remote: Remote = { status: 'ENDED', puts: [] }
    const calls1: string[] = []
    const first = await run(l, remote, calls1)
    assert.equal(remote.puts.length, 0, `run 1 mutated Allegro: ${JSON.stringify(remote.puts)}`)
    assert.deepEqual(calls1, [`pushStatus:${l.s.listingId}`])
    assert.deepEqual([first.action, first.status], ['ACTIVATE', 'FAILED'])
    const afterFirst = await syncRows(l.s.listingId)
    assert.deepEqual([afterFirst.at(-1)!.old_value, afterFirst.at(-1)!.new_value], ['ACTIVATE', 'FAILED'])
    assert.equal(await latchOf(l.s), false, 'the SYNC row written by run 1 supersedes ACTIVATE/PENDING')
    assert.equal((await pubRows(l.s.listingId)).at(-1)!.new_value, 'RESOLVED_REMOTE_STATE_ONLY', 'run 1 added no publication journal row')
    const check = (await journal(t.pg, l.s.listingId)).filter(e => e.event_type === 'PUBLICATION_CHECK')
    assert.ok(check.some(e => e.metadata.reason === 'LEGACY_PUBLICATION_PENDING'))

    const calls2: string[] = []
    const second = await run(l, remote, calls2)
    assert.equal(remote.puts.filter(p => p.action === 'ACTIVATE').length, 1, JSON.stringify([second, remote.puts]))
    assert.equal(remote.puts.length, 1)
    assert.notEqual(remote.puts[0].commandId, OLD_COMMAND)
    assert.equal(second.action, 'ACTIVATE')
    const owner = await readDesired(t.pg, l.s.listingId)
    assert.equal(owner.stock_auto_paused, true, 'ownership is released only by the existing task-confirmed reconciliation, not by recovery or the dispatch')
    assert.equal(owner.publication_intent_id, l.intentId)
  })

  it('manual INACTIVE listing never reaches ACTIVATE, before or after recovery', async () => {
    const l = await seedLatch({ manualInactive: true })
    await recoverEnd(l)
    const remote: Remote = { status: 'ENDED', puts: [] }
    const calls: string[] = []
    const one = await run(l, remote, calls)
    const two = await run(l, remote, calls)
    assert.equal(remote.puts.length, 0)
    assert.equal(calls.filter(c => c.startsWith('pushStatus')).length, 0, JSON.stringify([one, two]))
    const desired = await readDesired(t.pg, l.s.listingId)
    assert.deepEqual([desired.desired_publication_status, desired.publication_intent_source], ['INACTIVE', 'MANUAL'])
  })

  for (const variant of ['campaign', 'promo'] as const) {
    it(`${variant} variant: ${variant} does not gate ACTIVATE (characterization; recovery changes nothing about it)`, async () => {
      const l = await seedLatch({ [variant]: true })
      await recoverEnd(l)
      const remote: Remote = { status: 'ENDED', puts: [] }
      const calls: string[] = []
      const one = await run(l, remote, calls)
      const two = await run(l, remote, calls)
      // FINDING: ACTIVATE is not gated by campaign protection or price schedules (those gate END and E2.2 only);
      // recovery neither adds nor removes any such gate. Run 1 is still the latch skip, run 2 the single ACTIVATE.
      assert.deepEqual([one.action, one.status], ['ACTIVATE', 'FAILED'])
      assert.deepEqual([two.action, two.status], ['ACTIVATE', 'SUCCESS'])
      assert.deepEqual(remote.puts.map(p => p.action), ['ACTIVATE'])
    })
  }
})

/* ------------------------------ S2b: fenced journal writes ------------------------------ */

describe('fenced PUBLICATION_OPERATION writer (PGlite)', () => {
  const ev = (commandId: string | undefined, status = 'PENDING'): PublicationAudit => ({ action: 'END', status, ...(commandId ? { commandId } : {}), reason: 'T' })
  async function withLease<T>(s: SeededListing, fn: (lease: PublicationLease, target: PublicationTarget) => Promise<T>) {
    const target = { accountId: s.accountId, listingId: s.listingId, offerId: s.offerId }
    return withPublicationLease(createPublicationLeaseStore(t.db), target, (_a, lease) => fn(lease, target))
  }

  it('valid lease: one row, correct shape; occurred_at is the write time', async () => {
    const s = await seedListing(t.pg, {})
    const cmd = randomUUID()
    const written = await withLease(s, (lease, target) => recordPublicationCommandAuditFenced(t.db, target, lease, ev(cmd)))
    assert.equal(written, true)
    const rows = await pubRows(s.listingId)
    assert.equal(rows.length, 1)
    assert.deepEqual([rows[0].old_value, rows[0].new_value, rows[0].metadata.commandId, rows[0].metadata.offerId, rows[0].metadata.accountId], ['END', 'PENDING', cmd, s.offerId, s.accountId])
  })

  it('rejected (no row) for: expired lease, other owner, released handle, wrong handle scope, remapped offer, other account, archived listing', async () => {
    const cmd = randomUUID()
    const rowsOf = async (s: SeededListing) => (await pubRows(s.listingId)).length
    let s = await seedListing(t.pg, {})
    assert.equal(await withLease(s, async (lease, target) => { await expireLeases(); return recordPublicationCommandAuditFenced(t.db, target, lease, ev(cmd)) }), false)
    assert.equal(await rowsOf(s), 0)
    s = await seedListing(t.pg, {})
    assert.equal(await withLease(s, async (lease, target) => { await t.pg.query(`update scheduler_leases set owner_id = gen_random_uuid() where name like 'allegro-publication:%'`); return recordPublicationCommandAuditFenced(t.db, target, lease, ev(cmd)) }), false)
    assert.equal(await rowsOf(s), 0)
    await t.pg.query(`delete from scheduler_leases where name like 'allegro-publication:%'`)
    s = await seedListing(t.pg, {})
    let kept: PublicationLease | null = null
    await withLease(s, async lease => { kept = lease })
    assert.equal(await recordPublicationCommandAuditFenced(t.db, { accountId: s.accountId, listingId: s.listingId, offerId: s.offerId }, kept!, ev(cmd)), false)
    for (const wrong of ['listingId', 'offerId', 'accountId'] as const) {
      s = await seedListing(t.pg, {})
      const r = await withLease(s, (lease, target) => recordPublicationCommandAuditFenced(t.db, { ...target, [wrong]: wrong === 'offerId' ? '1' : randomUUID() }, lease, ev(cmd)))
      assert.equal(r, false, wrong)
      assert.equal(await rowsOf(s), 0, wrong)
    }
    s = await seedListing(t.pg, {})
    assert.equal(await withLease(s, async (lease, target) => { await t.pg.query(`update platform_listings set external_listing_id = '999' where id = $1`, [s.listingId]); return recordPublicationCommandAuditFenced(t.db, target, lease, ev(cmd)) }), false)
    s = await seedListing(t.pg, {})
    assert.equal(await withLease(s, async (lease, target) => { await t.pg.query(`update platform_listings set archived_at = now() where id = $1`, [s.listingId]); return recordPublicationCommandAuditFenced(t.db, target, lease, ev(cmd)) }), false)
    assert.equal(await rowsOf(s), 0)
  })

  it('missing commandId throws; the unfenced writer rejects command events but still writes PUBLICATION_CHECK rows', async () => {
    const s = await seedListing(t.pg, {})
    const target = { accountId: s.accountId, listingId: s.listingId, offerId: s.offerId }
    await assert.rejects(withLease(s, (lease, tg) => recordPublicationCommandAuditFenced(t.db, tg, lease, ev(undefined))), /REQUIRES_COMMAND/)
    await assert.rejects(recordPublicationAudit(t.db, target, ev(randomUUID())), /MUST_BE_FENCED/)
    await recordPublicationAudit(t.db, target, { action: 'END', status: 'SKIPPED_SAFETY', reason: 'X' })
    assert.equal((await journal(t.pg, s.listingId)).filter(e => e.event_type === 'PUBLICATION_CHECK').length, 1)
    assert.equal((await pubRows(s.listingId)).length, 0)
  })

  it('simulated M1 interleaving: A loses its lease, B recovers, A\'s late PENDING and late terminal rows are rejected; the recovery row stays latest', async () => {
    const st = await seedStuck()
    const target = { accountId: st.s.accountId, listingId: st.s.listingId, offerId: st.s.offerId }
    const { ports } = portsFor(st.s, new FakeAllegro(st.s.offerId))
    const request = await requestOf(st)
    let late: boolean[] = []
    let b: ConfirmOutcome | null = null
    await withPublicationLease(createPublicationLeaseStore(t.db), target, async (_a, leaseA) => {
      await expireLeases()                                   // A stalls past its TTL
      b = await confirmPublicationRecovery(ports, request)   // B takes over and recovers
      late = [
        await recordPublicationCommandAuditFenced(t.db, target, leaseA, { action: 'END', status: 'PENDING', commandId: st.commandId, reason: 'BOUNDED_VERIFICATION_TIMEOUT' }),
        await recordPublicationCommandAuditFenced(t.db, target, leaseA, { action: 'END', status: 'SUCCESS', commandId: st.commandId, commandEvidence: 'ALLEGRO_TASK_SUCCESS' }),
      ]
    })
    assert.equal((b as ConfirmOutcome | null)?.kind, 'APPLIED')
    assert.deepEqual(late, [false, false])
    const rows = await pubRows(st.s.listingId)
    assert.equal(rows.at(-1)!.new_value, 'RESOLVED_REMOTE_STATE_ONLY')
    assert.equal(rows.length, 3)
  })
})

describe('executor: lease loss at EVERY command write point (real fenced store)', () => {
  type Scenario = { name: string; seed: () => Promise<SeededListing>; hooks: (s: SeededListing) => RunHooks }
  const fresh = (): Promise<SeededListing> => seedListing(t.pg, { desiredPublicationStatus: 'ACTIVE', remotePublicationStatus: 'ENDED', desiredStock: 5, remoteStock: 5 })
  const scenarios: Scenario[] = [
    { name: 'normal ATTEMPTED/PENDING/SUCCESS', seed: fresh, hooks: () => ({}) },
    { name: 'task never completes (bounded timeout PENDING)', seed: fresh, hooks: () => ({ taskMode: 'NEVER' }) },
    { name: 'dispatch result unknown', seed: fresh, hooks: () => ({ sendThrows: true, taskMode: 'NEVER' }) },
    { name: 'task FAILED', seed: fresh, hooks: () => ({ taskMode: 'FAIL' }) },
    { name: 'send refused (FAILED row)', seed: fresh, hooks: () => ({ refuseSend: true }) },
    { name: 'desired changed after ATTEMPTED (CANCELLED_BEFORE_SEND)', seed: fresh, hooks: s => ({ afterCommandWrite: async (n, event) => {
      if (n === 1 && event.status === 'ATTEMPTED') await t.pg.query(`update listing_desired_states set desired_stock = desired_stock + 1 where listing_id = $1`, [s.listingId])
    } }) },
  ]

  for (const scenario of scenarios) {
    it(`${scenario.name}: losing the lease before write k writes nothing from k on, makes no further external call, never sends after a rejected ATTEMPTED`, async () => {
      // baseline: how many command writes does an undisturbed run make?
      const base = await scenario.seed()
      const baseCalls: string[] = []
      await runPublication(base, { status: 'ENDED', puts: [] }, { ...scenario.hooks(base), calls: baseCalls })
      const total = baseCalls.filter(c => c.startsWith('audit:')).length
      assert.ok(total >= 2, `${scenario.name}: ${baseCalls.join(',')}`)
      for (let k = 1; k <= total; k++) {
        const s = await scenario.seed()
        const hooks = scenario.hooks(s)
        const calls: string[] = []
        let callsAtLoss = -1
        const remote: Remote = { status: 'ENDED', puts: [] }
        const result = await runPublication(s, remote, { ...hooks, calls, beforeCommandWrite: async n => { if (n === k) { callsAtLoss = calls.length; await expireLeases() } } })
        const label = `${scenario.name} k=${k}`
        assert.equal(result.outcome, 'SKIPPED_SAFETY', label)
        assert.equal(result.reason, 'PUBLICATION_LEASE_LOST', label)
        assert.ok(result.commandId, `${label}: command id preserved`)
        assert.equal((await pubRows(s.listingId)).length, k - 1, `${label}: exactly the writes before the loss exist`)
        assert.equal(calls.length, callsAtLoss, `${label}: no external call and no journal write after the loss (${calls.slice(callsAtLoss).join(',')})`)
        if (k === 1) assert.equal(calls.includes('send'), false, `${label}: ATTEMPTED rejected => send never ran`)
      }
    })
  }

  it('ATTEMPTED write failing (non-lease error) also prevents send', async () => {
    const s = await fresh()
    const calls: string[] = []
    const result = await runPublication(s, { status: 'ENDED', puts: [] }, { calls, beforeCommandWrite: async n => { if (n === 1) throw new Error('db down') } })
    assert.equal(calls.includes('send'), false)
    assert.notEqual(result.outcome, 'FIXED')
    assert.equal((await pubRows(s.listingId)).filter(r => r.new_value === 'ATTEMPTED').length, 0)
  })

  it('non-lease error after dispatch keeps today\'s behaviour: the catch writes PENDING through the fenced writer; if that is rejected it stops silently', async () => {
    let s = await fresh()
    let result = await runPublication(s, { status: 'ENDED', puts: [] }, { taskMode: 'NEVER', taskThrows: true })
    assert.equal(result.outcome, 'REMOTE_UNAVAILABLE')
    assert.equal((await pubRows(s.listingId)).at(-1)!.new_value, 'PENDING')
    s = await fresh()
    const calls: string[] = []
    // the verify loop's task error is thrown after PENDING(accepted); expire the lease right before the catch's own write (write #3)
    result = await runPublication(s, { status: 'ENDED', puts: [] }, { taskMode: 'NEVER', taskThrows: true, calls, beforeCommandWrite: async n => { if (n === 3) await expireLeases() } })
    assert.equal(result.reason, 'boom')
    assert.equal((await pubRows(s.listingId)).length, 2, 'rejected catch write is silent: only ATTEMPTED + PENDING(accepted)')
  })

  it('crash recovery: after a lease loss the next run verifies the same command and never dispatches a second one', async () => {
    const s = await fresh()
    const remote: Remote = { status: 'ENDED', puts: [] }
    const first = await runPublication(s, remote, { beforeCommandWrite: async n => { if (n === 3) await expireLeases() } })
    assert.equal(first.reason, 'PUBLICATION_LEASE_LOST')
    assert.equal(remote.puts.length, 1)
    await t.pg.query(`delete from scheduler_leases where name like 'allegro-publication:%'`)
    const calls: string[] = []
    const second = await runPublication(s, remote, { calls })
    assert.equal(calls.includes('send'), false)
    assert.equal(remote.puts.length, 1, 'no duplicate dispatch')
    assert.equal(second.commandId, first.commandId)
    assert.equal(second.outcome, 'FIXED')
  })
})

describe('S3 acceptance: lease loss during the earlier-command re-check (verify(previous))', () => {
  const cases: Array<{ name: string; action: 'END' | 'ACTIVATE'; seed: Parameters<typeof seedListing>[1]; remote: string; puts: boolean }> = [
    { name: 'remote already matches the goal: task re-check then SUCCESS write', action: 'ACTIVATE',
      seed: { desiredPublicationStatus: 'ACTIVE', remotePublicationStatus: 'ACTIVE', desiredStock: 5, remoteStock: 5 }, remote: 'ACTIVE', puts: true },
    { name: 'earlier opposite command reported SUCCESS: PREVIOUS_OPERATION_COMPLETED write', action: 'END',
      seed: { desiredPublicationStatus: 'ACTIVE', remotePublicationStatus: 'ENDED', desiredStock: 5, remoteStock: 5 }, remote: 'ENDED', puts: true },
    { name: 'task FAILED for the earlier command: FAILED write', action: 'END',
      seed: { desiredPublicationStatus: 'ACTIVE', remotePublicationStatus: 'ENDED', desiredStock: 5, remoteStock: 5 }, remote: 'ENDED', puts: false },
  ]
  for (const c of cases) {
    it(`${c.name}: lease lost before that write => nothing written, no further call, commandId kept`, async () => {
      const st = await seedStuck({ action: c.action, ageH: 100, seed: c.seed })
      const rowsBefore = (await pubRows(st.s.listingId)).length
      const remote: Remote = { status: c.remote, puts: c.puts ? [{ commandId: st.commandId, action: c.action }] : [] }
      const calls: string[] = []
      let callsAtLoss = -1
      const result = await runPublication(st.s, remote, {
        calls, taskMode: c.puts ? 'AUTO' : 'FAIL', attempts: 1,
        beforeCommandWrite: async () => { callsAtLoss = calls.length; await expireLeases() },
      })
      assert.ok(callsAtLoss >= 0, `the previous-command write point was reached (${calls.join(',')})`)
      assert.equal(result.outcome, 'SKIPPED_SAFETY')
      assert.equal(result.reason, 'PUBLICATION_LEASE_LOST')
      assert.equal(result.commandId, st.commandId, 'commandId preserved')
      assert.equal(calls.length, callsAtLoss, `no call or write after the loss (${calls.slice(callsAtLoss).join(',')})`)
      assert.equal(calls.includes('send'), false)
      assert.equal((await pubRows(st.s.listingId)).length, rowsBefore, 'no further journal rows')
    })
  }
})

describe('S2b: M2 mandatory verdict, L2 remap, L1 metadata', () => {
  const mk = async () => { const st = await seedStuck(); const allegro = new FakeAllegro(st.s.offerId); return { st, allegro, ...portsFor(st.s, allegro) } }

  it('M2: missing or malformed expectedVerdict is refused (VALIDATION) with no network call and no write', async () => {
    const c = await mk()
    const request = await requestOf(c.st)
    for (const bad of [undefined, '', 'RESOLVED', 'resolved_remote_state_only', 5, null]) {
      const out = await confirmPublicationRecovery(c.ports, { ...request, expectedVerdict: bad as never })
      assert.deepEqual([out.kind, (out as { reason?: string }).reason], ['REFUSED', 'VALIDATION'], String(bad))
    }
    const { expectedVerdict: _omit, ...without } = request
    assert.equal((await confirmPublicationRecovery(c.ports, without as never) as { reason?: string }).reason, 'VALIDATION')
    assert.equal(c.allegro.log.length, 0)
    assert.equal((await pubRows(c.st.s.listingId)).length, 2)
  })

  it('M2: mismatching verdict is refused (VERDICT_CHANGED, new dry run required); RESOLVED_REMOTE_STATE_ONLY turning into TASK_CONFIRMED_SUCCESS is refused', async () => {
    const c = await mk()
    const request = await requestOf(c.st)          // dry run said RESOLVED_REMOTE_STATE_ONLY
    c.allegro.tasks = 'SUCCESS'                      // ...but Allegro now reports a task SUCCESS
    const out = await confirmPublicationRecovery(c.ports, request)
    assert.deepEqual([out.kind, (out as { reason?: string }).reason, (out as { requiresNewDryRun?: boolean }).requiresNewDryRun], ['REFUSED', 'VERDICT_CHANGED', true])
    assert.equal((out as { decision: { verdict: string } }).decision.verdict, 'TASK_CONFIRMED_SUCCESS')
    assert.equal((await pubRows(c.st.s.listingId)).length, 2, 'no SUCCESS/ALLEGRO_TASK_SUCCESS row was written')
    // the other direction: reviewed SUCCESS, fresh evidence only supports remote-state-only
    const d = await mk()
    const out2 = await confirmPublicationRecovery(d.ports, await requestOf(d.st, { expectedVerdict: 'TASK_CONFIRMED_SUCCESS' }))
    assert.equal((out2 as { reason?: string }).reason, 'VERDICT_CHANGED')
    assert.equal((await pubRows(d.st.s.listingId)).length, 2)
  })

  it('L2: offer remapped during the confirm gives a structured refusal (no throw, no event, no further call)', async () => {
    const c = await mk()
    let offerCalls = 0
    c.allegro.onOfferCall = async () => { offerCalls++; await t.pg.query(`update platform_listings set external_listing_id = '777' where id = $1`, [c.st.s.listingId]) }
    const out = await confirmPublicationRecovery(c.ports, await requestOf(c.st))
    assert.deepEqual([out.kind, (out as { reason?: string }).reason, (out as { requiresNewDryRun?: boolean }).requiresNewDryRun], ['REFUSED', 'MAPPING_OR_SCOPE_CHANGED', true])
    assert.equal(offerCalls, 1)
    assert.equal((await pubRows(c.st.s.listingId)).length, 2)
    await t.pg.query(`update platform_listings set external_listing_id = $2 where id = $1`, [c.st.s.listingId, c.st.s.offerId])
  })

  it('L1: metadata states accurately that recovery never releases ownership; only a task SUCCESS may enable the existing predicates', async () => {
    const a = await mk()
    applied(await confirmPublicationRecovery(a.ports, await requestOf(a.st)))
    const r1 = (await pubRows(a.st.s.listingId)).at(-1)!.metadata.recovery as Record<string, unknown>
    assert.deepEqual([r1.taskEvidence, r1.mayEnableOwnershipPredicates, r1.ownershipReleased, r1.authorizesPublication], ['REMOTE_STATE_ONLY', false, false, false])
    assert.equal('confersOwnership' in r1, false)
    const b = await mk(); b.allegro.tasks = 'SUCCESS'
    applied(await confirmPublicationRecovery(b.ports, await requestOf(b.st, { expectedVerdict: 'TASK_CONFIRMED_SUCCESS' })))
    const r2 = (await pubRows(b.st.s.listingId)).at(-1)!.metadata.recovery as Record<string, unknown>
    assert.deepEqual([r2.taskEvidence, r2.mayEnableOwnershipPredicates, r2.ownershipReleased, r2.authorizesPublication], ['ALLEGRO_TASK_SUCCESS', true, false, false])
    assert.equal((await readDesired(t.pg, b.st.s.listingId)).stock_auto_paused, false, 'recovery itself never touched ownership state')
  })
})

/* ------------------------------ static guarantees ------------------------------ */

describe('S3b: guarded writes are ONE two-statement transaction (database.batch)', () => {
  const spy = () => {
    const log = { batches: [] as number[], standalone: 0 }
    const proxy = new Proxy(t.db as unknown as Record<string, unknown>, {
      get(target, prop) {
        if (prop === 'batch') return async (queries: unknown[]) => { log.batches.push(queries.length); return (target.batch as (q: unknown[]) => Promise<unknown>)(queries) }
        const value = target[prop as string]
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
      },
    }) as unknown as typeof t.db
    return { proxy, log }
  }
  it('apply and revert each issue exactly one batch of two statements (lock, then guarded insert)', async () => {
    const st = await seedStuck()
    const { ports } = portsFor(st.s, new FakeAllegro(st.s.offerId))
    const { proxy, log } = spy()
    const outcome = applied(await confirmPublicationRecovery({ ...ports, database: proxy }, await requestOf(st)))
    assert.deepEqual(log.batches, [2])
    const version = (await t.pg.query<{ v: string }>(`select to_jsonb(d)::text as v from listing_desired_states d where listing_id = $1`, [st.s.listingId])).rows[0].v
    const reverted = await revertPublicationRecoveryLocked({ ...ports, database: proxy }, { listingId: st.s.listingId, recoveryEventId: outcome.eventId, expectedDesiredVersion: version })
    assert.equal(reverted.reverted, true)
    assert.deepEqual(log.batches, [2, 2])
  })
  it('the batch is atomic and ordered (PGlite equivalent): a failing second statement rolls the first back', async () => {
    const st = await seedStuck()
    const before = (await pubRows(st.s.listingId)).length
    const database = t.db as unknown as { batch: (q: unknown[]) => Promise<unknown>; execute: (q: unknown) => unknown }
    const { sql } = await import('drizzle-orm')
    await assert.rejects(database.batch([
      database.execute(sql`insert into allegro_change_events (listing_id, event_type, source, old_value, new_value, metadata_json, occurred_at)
        values (${st.s.listingId}::uuid, 'PUBLICATION_OPERATION', 'X', 'END', 'PENDING', '{}', clock_timestamp())`),
      database.execute(sql`select 1 / 0`),
    ]))
    assert.equal((await pubRows(st.s.listingId)).length, before, 'first statement rolled back')
  })
  it('executor command rows carry the fenced marker; recovery rows are identified by their source', async () => {
    const s = await seedListing(t.pg, { desiredPublicationStatus: 'ACTIVE', remotePublicationStatus: 'ENDED', desiredStock: 5, remoteStock: 5 })
    await runPublication(s, { status: 'ENDED', puts: [] })
    const rows = await pubRows(s.listingId)
    assert.ok(rows.length >= 2)
    for (const row of rows) assert.equal(row.metadata.fenced, true, String(row.new_value))
  })
  it('a lease that is not held makes statement 2 insert nothing (no lease row: nothing locked, nothing written)', async () => {
    const st = await seedStuck()
    const target = { accountId: st.s.accountId, listingId: st.s.listingId, offerId: st.s.offerId }
    const facts = (await loadScopedRecoveryCommand(t.db, { accountId: st.s.accountId, environment: st.s.environment }, st.s.listingId, st.commandId))!
    const rows = (await pubRows(st.s.listingId)).length
    let result: unknown
    await withPublicationLease(createPublicationLeaseStore(t.db), target, async (_assert, lease) => {
      await t.pg.query(`delete from scheduler_leases where name like 'allegro-publication:%'`)
      const { decidePublicationRecovery } = await import('../src/publication-command-recovery.ts')
      const now = new Date()
      const decision = decidePublicationRecovery({ now, facts, reviewed: { accountId: st.s.accountId, listingId: st.s.listingId, offerId: st.s.offerId, commandId: st.commandId, intentId: null, expectedLatestEventId: facts.latestEventId, expectedDesiredVersion: facts.desiredVersion },
        sessionAccountId: st.s.accountId,
        taskObservations: [{ at: new Date(now.getTime() - 60_000), commandId: st.commandId, result: { kind: 'HTTP', httpStatus: 404 } }, { at: new Date(now.getTime() - 20_000), commandId: st.commandId, result: { kind: 'HTTP', httpStatus: 404 } }],
        offer: { at: new Date(now.getTime() - 5_000), httpStatus: 200, id: st.s.offerId, status: 'ENDED', complete: true }, lease: 'NOT_REQUIRED' })
      result = await applyPublicationRecovery(t.db, lease, { scope: { accountId: st.s.accountId, environment: st.s.environment }, facts, request: { expectedLatestEventId: facts.latestEventId, expectedDesiredVersion: facts.desiredVersion }, decision, evidence: { taskLookups: [], offerRead: null }, actor: 'x', decidedAt: now })
    })
    assert.deepEqual(result, { applied: false, reason: 'CAS_REJECTED' })
    assert.equal((await pubRows(st.s.listingId)).length, rows)
  })
})

describe('static guarantees', () => {
  it('the recovery module has no mutating HTTP method, no delete, no import of schedulers or routes', () => {
    const source = readFileSync(new URL('../src/publication-command-recovery.ts', import.meta.url), 'utf8')
    for (const forbidden of [/method:\s*'(PUT|POST|PATCH|DELETE)'/, /\bdelete\s+from\b/i, /\bdrop\b/i, /from '\.\/allegro-auth/, /from '\.\/index/]) {
      assert.equal(forbidden.test(source), false, String(forbidden))
    }
    assert.equal(/update\s+listing_desired_states/i.test(source), false, 'never writes desired state')
    assert.equal(/update\s+listing_remote_states/i.test(source), false)
  })

  it('the shared terminal list closes the command only for the publication journal; STOCK terminal sets are unchanged', () => {
    assert.deepEqual([...PUBLICATION_TERMINAL_STATUSES], ['SUCCESS', 'FAILED', 'CANCELLED_BEFORE_SEND', 'RESOLVED_REMOTE_STATE_ONLY'])
    for (const file of ['../src/allegro-stock-ownership.ts', '../src/inventory-mutation-journal.ts']) {
      assert.equal(readFileSync(new URL(file, import.meta.url), 'utf8').includes('RESOLVED_REMOTE_STATE_ONLY'), false, file)
    }
  })
})
