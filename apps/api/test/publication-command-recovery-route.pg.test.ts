/*
 * E2.4 S3: POST /auth/allegro/publication-command-recovery.
 * - Static guards on the route and the modules it uses (no executor, no non-GET).
 * - In-process Hono calls that return BEFORE any session/DB/Allegro work (auth, validation).
 * - Orchestration (runRecoveryRoute) on PGlite with the REAL read adapters over a fake,
 *   GET-only HTTP client that logs every call and throws on anything but GET.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { after, before, describe, it } from 'node:test'
import { Hono } from 'hono'
import { createTestDatabase, journal, seedListing, type SeededListing, type TestDatabase } from './support/postgres.ts'
import { createPublicationLeaseStore } from '../src/allegro-publication-store.ts'
import { createRecoveryReadAdapters, type RecoveryHttpClient } from '../src/publication-command-recovery-adapters.ts'
import { parseRecoveryRouteBody, runRecoveryRoute, RECOVERY_ROUTE_MAX_CONFIRM_ITEMS } from '../src/publication-command-recovery-route.ts'
import type { RecoveryPorts } from '../src/publication-command-recovery.ts'

const HOUR = 3_600_000
let t: TestDatabase
before(async () => { t = await createTestDatabase() })
after(async () => { await t.close() })

const read = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')

/* ------------------------------ static guards ------------------------------ */
describe('static guards', () => {
  const source = read('allegro-auth.ts')
  const start = source.indexOf("allegroAuth.post('/publication-command-recovery'")
  const route = source.slice(start, source.indexOf('\n// Admin-only, explicit-target campaign membership reconciliation', start))
  it('route: ADMIN first, environment configuration, matching session, write safety only on confirm', () => {
    assert.ok(start >= 0)
    assert.match(route, /user\?\.role !== 'ADMIN'[\s\S]{0,120}403/)
    assert.ok(route.indexOf("'ADMIN'") < route.indexOf('assertAllegroEnvironmentConfiguration()'))
    assert.match(route, /currentSession\.environment !== getAllegroEnvironment\(\)[\s\S]{0,80}409/)
    assert.equal(route.match(/assertAllegroWriteSafety\(\)/g)?.length, 1)
    assert.match(route, /if \(confirm\) assertAllegroWriteSafety\(\)/)
    assert.match(route, /accountId: session\.platformAccountId, environment: session\.environment/)
    assert.match(route, /actor: user\.email/)
    assert.match(route, /createPublicationLeaseStore\(database\)/)
  })
  it('route never reaches the executor, push-status, session writes or a non-GET Allegro call', () => {
    for (const forbidden of [/executeAllegroPublicationTarget/, /executePublicationOperation/, /push-status/i, /method:\s*'(PUT|POST|PATCH|DELETE)'/, /savePublicationIntent/, /recordPublicationAudit/]) {
      assert.doesNotMatch(route, forbidden)
    }
  })
  it('recovery modules import no executor, scheduler or Allegro write client; adapters are GET only', () => {
    for (const name of ['publication-command-recovery-route.ts', 'publication-command-recovery-adapters.ts']) {
      const text = read(name)
      const imports = text.split('\n').filter(line => /^\s*(import|\} from)\b/.test(line) || /^import /.test(line)).join('\n')
      assert.doesNotMatch(imports, /allegro-auth|allegro-publication-operation|allegro-inventory-sync|scheduler/)
      assert.doesNotMatch(text, /method:\s*'(PUT|POST|PATCH|DELETE)'/)
    }
    assert.equal(read('publication-command-recovery-adapters.ts').match(/method: 'GET'/g)?.length, 2)
  })
  it('the test-only audit shim is not imported by anything under src and is outside the build', () => {
    for (const name of readdirSync(new URL('../src/', import.meta.url))) {
      if (name.endsWith('.ts')) assert.doesNotMatch(read(name), /support\/publication-audit/, name)
    }
    const tsconfig = JSON.parse(readFileSync(new URL('../tsconfig.json', import.meta.url), 'utf8')) as { include: string[]; compilerOptions: { rootDir: string } }
    assert.deepEqual(tsconfig.include, ['src'])
    assert.equal(tsconfig.compilerOptions.rootDir, 'src')
  })
})

/* ------------------------------ in-process auth and validation ------------------------------ */
describe('route auth and validation (returns before session, DB or Allegro work)', () => {
  const uuid = () => randomUUID()
  async function call(user: { role: string; email: string } | null, body: unknown) {
    const { allegroAuth } = await import('../src/allegro-auth.ts')
    const app = new Hono()
    app.use('*', async (context, next) => { if (user) context.set('commerceHubUser' as never, user as never); await next() })
    app.route('/', allegroAuth)
    const response = await app.request('/publication-command-recovery', { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) })
    return { status: response.status, json: await response.json() as { message?: string } }
  }
  const admin = { role: 'ADMIN', email: 'admin@test' }
  const good = () => ({ listingId: uuid(), commandId: uuid() })
  it('unauthenticated and non-admin are 403', async () => {
    assert.equal((await call(null, { items: [good()] })).status, 403)
    assert.equal((await call({ role: 'VIEWER', email: 'v@test' }, { items: [good()] })).status, 403)
    assert.equal((await call({ role: 'OPERATOR', email: 'o@test' }, { items: [good()] })).status, 403)
  })
  it('invalid, oversized, duplicate and unknown-key bodies are 400', async () => {
    const bad: unknown[] = [
      'not json', null, [], {}, { items: [] }, { items: 'x' },
      { items: Array.from({ length: 6 }, good) },
      { items: [{ listingId: 'nope', commandId: uuid() }] },
      { items: [{ listingId: uuid(), commandId: 'nope' }] },
      { items: [good()], confirm: 'yes' },
      { items: [good()], observations: [] },
      { items: [{ ...good(), observations: [{ httpStatus: 404 }] }] },
      { items: [{ ...good(), taskObservations: [] }] },
      { items: [{ ...good(), expectedVerdict: 'DROP' }] },
      { items: [good(), { commandId: uuid() }] },
    ]
    for (const body of bad) assert.equal((await call(admin, body)).status, 400, JSON.stringify(body)?.slice(0, 80))
    const a = good()
    assert.equal((await call(admin, { items: [a, { listingId: a.listingId, commandId: uuid() }] })).status, 400, 'duplicate listingId')
    assert.equal((await call(admin, { items: [a, { listingId: uuid(), commandId: a.commandId }] })).status, 400, 'duplicate commandId')
  })
  it('confirm needs all three binding fields and exactly one item', async () => {
    const a = good()
    assert.equal((await call(admin, { confirm: true, items: [a] })).status, 400)
    assert.equal((await call(admin, { confirm: true, items: [{ ...a, expectedLatestEventId: uuid(), expectedDesiredVersion: '{}' }] })).status, 400)
    assert.equal((await call(admin, { confirm: true, items: [{ ...a, expectedLatestEventId: uuid(), expectedVerdict: 'RESOLVED_REMOTE_STATE_ONLY' }] })).status, 400)
    const full = { ...a, expectedLatestEventId: uuid(), expectedDesiredVersion: '{}', expectedVerdict: 'RESOLVED_REMOTE_STATE_ONLY' }
    assert.equal((await call(admin, { confirm: true, items: [full, { ...full, listingId: uuid(), commandId: uuid() }] })).status, 400)
    assert.equal(RECOVERY_ROUTE_MAX_CONFIRM_ITEMS, 1)
    const parsed = parseRecoveryRouteBody({ confirm: true, items: [full] })
    assert.equal(parsed.ok, true)
  })
  it('dry-run allows up to 5 items and defaults confirm to false', () => {
    const parsed = parseRecoveryRouteBody({ items: Array.from({ length: 5 }, good) })
    assert.ok(parsed.ok && parsed.request.confirm === false && parsed.request.items.length === 5)
  })
})

/* ------------------------------ orchestration on PGlite ------------------------------ */
type Behaviour = {
  tasks: () => Response | Promise<Response>
  offer: () => Response | Promise<Response>
}
const ok = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })

function harness(s: SeededListing, behaviour: Partial<Behaviour> = {}, options: { sleepHook?: () => Promise<void> } = {}) {
  let clock = Date.now()
  const log: string[] = []
  const inits: Array<{ headers: Record<string, string>; hasSignal: boolean }> = []
  const http: RecoveryHttpClient = async (url, init) => {
    log.push(`${init.method} ${url}`)
    if (init.method !== 'GET') throw new Error(`MUTATION_ATTEMPTED ${init.method} ${url}`)
    inits.push({ headers: init.headers, hasSignal: init.signal instanceof AbortSignal })
    clock += 500
    if (url.includes('/tasks')) return behaviour.tasks ? behaviour.tasks() : ok({}, 404)
    return behaviour.offer ? behaviour.offer() : ok({ id: s.offerId, publication: { status: 'ENDED' } })
  }
  const readers = createRecoveryReadAdapters({ apiUrl: 'https://api.test', accessToken: 'TOKEN', http })
  const ports: RecoveryPorts = {
    database: t.db, leases: createPublicationLeaseStore(t.db),
    scope: { accountId: s.accountId, environment: s.environment }, sessionAccountId: s.accountId, actor: 'admin@test',
    now: () => new Date(clock), sleep: async ms => { clock += ms; await options.sleepHook?.() },
    fetchTasks: readers.fetchTasks, fetchOffer: readers.fetchOffer,
  }
  return { ports, log, inits }
}

async function addJournal(listingId: string, o: { action: string; status: string; at: Date; meta: Record<string, unknown> }) {
  const { rows } = await t.pg.query<{ id: string }>(
    `insert into allegro_change_events (listing_id, event_type, source, old_value, new_value, metadata_json, occurred_at)
     values ($1, 'PUBLICATION_OPERATION', 'COMMERCE_HUB_PUBLICATION', $2, $3, $4, $5) returning id::text as id`,
    [listingId, o.action, o.status, JSON.stringify(o.meta), o.at.toISOString()])
  return rows[0].id
}
async function seedStuck(ageH = 100) {
  const s = await seedListing(t.pg, { desiredPublicationStatus: 'INACTIVE', remotePublicationStatus: 'ENDED', desiredStock: 0, remoteStock: 0 })
  const commandId = randomUUID()
  const start = Date.now() - ageH * HOUR
  const meta = { commandId, offerId: s.offerId, accountId: s.accountId, intentId: null }
  await addJournal(s.listingId, { action: 'END', status: 'ATTEMPTED', at: new Date(start), meta })
  await addJournal(s.listingId, { action: 'END', status: 'PENDING', at: new Date(start + 2000), meta: { ...meta, reason: 'BOUNDED_VERIFICATION_TIMEOUT' } })
  return { s, commandId }
}
const pubRows = async (listingId: string) => (await journal(t.pg, listingId)).filter(e => e.event_type === 'PUBLICATION_OPERATION')
const countAll = async () => Number((await t.pg.query<{ c: string }>(`select count(*)::text as c from allegro_change_events`)).rows[0].c)
const leaseCount = async () => Number((await t.pg.query<{ c: string }>(`select count(*)::text as c from scheduler_leases`)).rows[0].c)
const snapshotOthers = async (listingId: string) => JSON.stringify([
  (await t.pg.query(`select to_jsonb(x) from listing_desired_states x where listing_id = $1`, [listingId])).rows,
  (await t.pg.query(`select to_jsonb(x) from listing_remote_states x where listing_id = $1`, [listingId])).rows,
  (await t.pg.query(`select to_jsonb(x) from platform_listings x where id = $1`, [listingId])).rows,
  (await t.pg.query(`select to_jsonb(x) from listing_price_schedules x where listing_id = $1`, [listingId])).rows,
  (await t.pg.query(`select to_jsonb(x) from listing_campaigns x where listing_id = $1`, [listingId])).rows,
  (await t.pg.query(`select id, event_type, new_value from allegro_change_events where listing_id = $1 and event_type <> 'PUBLICATION_OPERATION' order by id`, [listingId])).rows,
])
type Item = Record<string, any>
const dry = async (h: ReturnType<typeof harness>, st: { s: SeededListing; commandId: string }) =>
  (await runRecoveryRoute(h.ports, { confirm: false, items: [{ listingId: st.s.listingId, commandId: st.commandId }] })).body.results as Item[]

describe('dry run (default)', () => {
  it('returns verdict, evidence, wouldWrite preview and the binding; writes no events and no lease; GET only', async () => {
    const st = await seedStuck()
    const h = harness(st.s)
    const eventsBefore = await countAll(); const leasesBefore = await leaseCount(); const others = await snapshotOthers(st.s.listingId)
    const [item] = await dry(h, st)
    assert.equal(item.outcome, 'DRY_RUN')
    assert.equal(item.verdict, 'RESOLVED_REMOTE_STATE_ONLY')
    assert.equal(item.wouldWrite.newValue, 'RESOLVED_REMOTE_STATE_ONLY')
    assert.equal(item.mayEnableOwnershipPredicates, false)
    assert.equal(item.evidence.taskLookups.length, 2)
    assert.ok(item.binding.expectedLatestEventId && item.binding.expectedDesiredVersion && item.binding.expectedVerdict === 'RESOLVED_REMOTE_STATE_ONLY')
    assert.equal(await countAll(), eventsBefore, 'no events')
    assert.equal(await leaseCount(), leasesBefore, 'no lease row written')
    assert.equal(await snapshotOthers(st.s.listingId), others)
    assert.equal(h.log.length, 3)
    assert.ok(h.log.every(line => line.startsWith('GET https://api.test/sale/')))
    assert.match(h.log[0], new RegExp(`/sale/offer-publication-commands/${st.commandId}/tasks$`))
    assert.match(h.log[2], new RegExp(`/sale/product-offers/${st.s.offerId}$`))
    assert.ok(h.inits.every(i => i.hasSignal && i.headers.Authorization === 'Bearer TOKEN' && i.headers.Accept.includes('allegro')))
  })
  it('a command outside the session scope is NOT_FOUND and nothing is fetched', async () => {
    const st = await seedStuck()
    const other = await seedListing(t.pg, { desiredPublicationStatus: 'INACTIVE', remotePublicationStatus: 'ENDED', desiredStock: 0, remoteStock: 0 })
    const h = harness(other)
    const [item] = await dry(h, st)
    assert.equal(item.outcome, 'NOT_FOUND')
    assert.equal(h.log.length, 0)
  })
})

describe('adapter mapping: explicit 404 versus every ambiguity (fail closed)', () => {
  const cases: Array<{ name: string; b: (s: SeededListing) => Partial<Behaviour>; verdict: string; reason: string; extra?: (item: Item) => void }> = [
    { name: 'explicit 404 x2 + ENDED offer', b: () => ({}), verdict: 'RESOLVED_REMOTE_STATE_ONLY', reason: 'TASK_ABSENT_REMOTE_MATCHES_GOAL' },
    { name: '200 with an empty task list is not absence', b: () => ({ tasks: () => ok({ tasks: [] }) }), verdict: 'AMBIGUOUS', reason: 'TASK_LIST_EMPTY' },
    { name: '429 with Retry-After', b: () => ({ tasks: () => ok({}, 429, { 'retry-after': '30' }) }), verdict: 'AMBIGUOUS', reason: 'TASK_RATE_LIMITED',
      extra: item => assert.equal(item.evidence.taskLookups[0].retryAfter, '30') },
    { name: '401', b: () => ({ tasks: () => ok({}, 401) }), verdict: 'AMBIGUOUS', reason: 'TASK_AUTH_401' },
    { name: '403', b: () => ({ tasks: () => ok({}, 403) }), verdict: 'AMBIGUOUS', reason: 'TASK_AUTH_403' },
    { name: '503', b: () => ({ tasks: () => ok({}, 503) }), verdict: 'AMBIGUOUS', reason: 'TASK_UPSTREAM_ERROR' },
    { name: 'timeout', b: () => ({ tasks: () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }) } }), verdict: 'AMBIGUOUS', reason: 'TASK_TIMEOUT' },
    { name: 'network error', b: () => ({ tasks: () => { throw new TypeError('fetch failed') } }), verdict: 'AMBIGUOUS', reason: 'TASK_NETWORK_ERROR' },
    { name: 'invalid JSON on 200', b: () => ({ tasks: () => ok('<html>', 200) }), verdict: 'AMBIGUOUS', reason: 'MALFORMED_TASK_RESPONSE' },
    { name: 'tasks for another offer', b: () => ({ tasks: () => ok({ tasks: [{ offer: { id: '999' }, status: 'SUCCESS' }] }) }), verdict: 'AMBIGUOUS', reason: 'TASK_OFFER_MISMATCH' },
    { name: 'unknown task status', b: s => ({ tasks: () => ok({ tasks: [{ offer: { id: s.offerId }, status: 'WEIRD' }] }) }), verdict: 'AMBIGUOUS', reason: 'UNKNOWN_TASK_STATUS' },
    { name: 'task SUCCESS (single decisive 200)', b: s => ({ tasks: () => ok({ tasks: [{ offer: { id: s.offerId }, status: 'SUCCESS' }] }) }), verdict: 'TASK_CONFIRMED_SUCCESS', reason: 'TASK_REPORTED_SUCCESS' },
    { name: 'offer 404', b: () => ({ offer: () => ok({}, 404) }), verdict: 'AMBIGUOUS', reason: 'OFFER_NOT_FOUND' },
    { name: 'offer 429', b: () => ({ offer: () => ok({}, 429, { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' }) }), verdict: 'AMBIGUOUS', reason: 'OFFER_RATE_LIMITED' },
    { name: 'offer 200 incomplete document', b: () => ({ offer: () => ok({ id: '1' }) }), verdict: 'AMBIGUOUS', reason: 'OFFER_PARTIAL' },
    { name: 'offer invalid JSON', b: () => ({ offer: () => ok('{{', 200) }), verdict: 'AMBIGUOUS', reason: 'OFFER_PARTIAL' },
    { name: 'offer timeout', b: () => ({ offer: () => { throw Object.assign(new Error('t'), { name: 'AbortError' }) } }), verdict: 'AMBIGUOUS', reason: 'OFFER_TIMEOUT' },
    { name: 'offer unknown status', b: s => ({ offer: () => ok({ id: s.offerId, publication: { status: 'SOMETHING' } }) }), verdict: 'AMBIGUOUS', reason: 'OFFER_STATUS_UNKNOWN' },
    { name: 'remote opposite to the goal', b: s => ({ offer: () => ok({ id: s.offerId, publication: { status: 'ACTIVE' } }) }), verdict: 'REMOTE_CONTRADICTS', reason: 'TASK_ABSENT_REMOTE_OPPOSITE_TO_GOAL' },
  ]
  for (const c of cases) {
    it(c.name, async () => {
      const st = await seedStuck()
      const h = harness(st.s, c.b(st.s))
      const eventsBefore = await countAll()
      const [item] = await dry(h, st)
      assert.equal(item.verdict, c.verdict)
      assert.equal(item.reason, c.reason)
      c.extra?.(item)
      assert.equal(await countAll(), eventsBefore)
      assert.ok(h.log.every(line => line.startsWith('GET ')))
    })
  }
  it('invalid ids are rejected before any HTTP call', async () => {
    const readers = createRecoveryReadAdapters({ apiUrl: 'https://api.test', accessToken: 'x', http: async () => { throw new Error('must not be called') } })
    await assert.rejects(readers.fetchTasks('../etc'), /INVALID_COMMAND_ID/)
    await assert.rejects(readers.fetchOffer('12/../3'), /INVALID_OFFER_ID/)
  })
})

describe('confirm', () => {
  const bindingOf = (item: Item, over: Item = {}) => ({ confirm: true as const, items: [{ listingId: item.listingId, commandId: item.commandId, ...item.binding, ...over }] })
  it('a successful confirm writes exactly one guarded event, changes nothing else, sends nothing', async () => {
    const st = await seedStuck()
    const [reviewed] = await dry(harness(st.s), st)
    const others = await snapshotOthers(st.s.listingId)
    const rowsBefore = (await pubRows(st.s.listingId)).length
    const h = harness(st.s)
    const response = await runRecoveryRoute(h.ports, bindingOf(reviewed))
    const [item] = response.body.results as Item[]
    assert.equal(item.outcome, 'APPLIED', JSON.stringify(item))
    assert.equal(item.newValue, 'RESOLVED_REMOTE_STATE_ONLY')
    const rows = await pubRows(st.s.listingId)
    assert.equal(rows.length, rowsBefore + 1)
    assert.equal(rows.at(-1)!.new_value, 'RESOLVED_REMOTE_STATE_ONLY')
    assert.equal(await snapshotOthers(st.s.listingId), others, 'no desired/ownership/pause/campaign/price change')
    assert.ok(h.log.every(line => line.startsWith('GET ')))
    assert.equal(h.log.filter(line => line.includes('/tasks')).length, 2)
    assert.equal(h.log.some(line => /publication-commands\/[^/]+$/.test(line)), false, 'no command (re)submission URL')
    // a second confirm is a no-op refusal: the command is terminal now
    const again = (await runRecoveryRoute(harness(st.s).ports, bindingOf(reviewed))).body.results as Item[]
    assert.notEqual(again[0].outcome, 'APPLIED')
    assert.equal((await pubRows(st.s.listingId)).length, rowsBefore + 1)
  })
  it('changed verdict: refused, requiresNewDryRun, no write', async () => {
    const st = await seedStuck()
    const [reviewed] = await dry(harness(st.s), st)
    const rows = (await pubRows(st.s.listingId)).length
    const h = harness(st.s, { offer: () => ok({ id: st.s.offerId, publication: { status: 'ACTIVE' } }) })
    const [item] = (await runRecoveryRoute(h.ports, bindingOf(reviewed))).body.results as Item[]
    assert.equal(item.outcome, 'REFUSED'); assert.equal(item.refusal, 'VERDICT_CHANGED'); assert.equal(item.requiresNewDryRun, true)
    assert.equal((await pubRows(st.s.listingId)).length, rows)
  })
  it('wrong expectedVerdict from the client is refused', async () => {
    const st = await seedStuck()
    const [reviewed] = await dry(harness(st.s), st)
    const [item] = (await runRecoveryRoute(harness(st.s).ports, bindingOf(reviewed, { expectedVerdict: 'TASK_CONFIRMED_SUCCESS' }))).body.results as Item[]
    assert.equal(item.refusal, 'VERDICT_CHANGED'); assert.equal(item.requiresNewDryRun, true)
  })
  it('changed desired version (manual intent change): needs a new dry run, no network call, no write', async () => {
    const st = await seedStuck()
    const [reviewed] = await dry(harness(st.s), st)
    await t.pg.query(`update listing_desired_states set desired_stock = desired_stock + 1 where listing_id = $1`, [st.s.listingId])
    const rows = (await pubRows(st.s.listingId)).length
    const h = harness(st.s)
    const [item] = (await runRecoveryRoute(h.ports, bindingOf(reviewed))).body.results as Item[]
    assert.equal(item.outcome, 'NOT_APPLIED'); assert.equal(item.reason, 'DESIRED_VERSION_CHANGED'); assert.equal(item.requiresNewDryRun, true)
    assert.equal(h.log.length, 0)
    assert.equal((await pubRows(st.s.listingId)).length, rows)
  })
  it('superseded by a newer command: refused without network or write', async () => {
    const st = await seedStuck()
    const [reviewed] = await dry(harness(st.s), st)
    await addJournal(st.s.listingId, { action: 'ACTIVATE', status: 'ATTEMPTED', at: new Date(), meta: { commandId: randomUUID(), offerId: st.s.offerId, accountId: st.s.accountId } })
    const rows = (await pubRows(st.s.listingId)).length
    const h = harness(st.s)
    const [item] = (await runRecoveryRoute(h.ports, bindingOf(reviewed))).body.results as Item[]
    assert.equal(item.outcome, 'NOT_APPLIED'); assert.equal(h.log.length, 0)
    assert.equal((await pubRows(st.s.listingId)).length, rows)
  })
  it('offer mapping changed mid-confirm: structured refusal, requiresNewDryRun, no write', async () => {
    const st = await seedStuck()
    const [reviewed] = await dry(harness(st.s), st)
    const rows = (await pubRows(st.s.listingId)).length
    let once = false
    const h = harness(st.s, {}, { sleepHook: async () => { if (!once) { once = true; await t.pg.query(`update platform_listings set external_listing_id = external_listing_id || '9' where id = $1`, [st.s.listingId]) } } })
    const [item] = (await runRecoveryRoute(h.ports, bindingOf(reviewed))).body.results as Item[]
    assert.equal(item.outcome, 'REFUSED'); assert.equal(item.refusal, 'MAPPING_OR_SCOPE_CHANGED'); assert.equal(item.requiresNewDryRun, true)
    assert.equal((await pubRows(st.s.listingId)).length, rows)
  })
  it('lease lost during evidence collection: LEASE_LOST, no write', async () => {
    const st = await seedStuck()
    const [reviewed] = await dry(harness(st.s), st)
    const rows = (await pubRows(st.s.listingId)).length
    const h = harness(st.s, {}, { sleepHook: async () => { await t.pg.query(`update scheduler_leases set locked_until = now() - interval '1 second' where name like 'allegro-publication:%'`) } })
    const [item] = (await runRecoveryRoute(h.ports, bindingOf(reviewed))).body.results as Item[]
    assert.equal(item.refusal, 'LEASE_LOST')
    assert.equal((await pubRows(st.s.listingId)).length, rows)
  })
  it('lease held by another executor: LEASE_BUSY, no network call', async () => {
    const st = await seedStuck()
    const [reviewed] = await dry(harness(st.s), st)
    const leases = createPublicationLeaseStore(t.db)
    const target = { accountId: st.s.accountId, listingId: st.s.listingId, offerId: st.s.offerId }
    const { withPublicationLease } = await import('../src/allegro-publication-operation.ts')
    let result: Item | undefined
    await withPublicationLease(leases, target, async () => {
      const h = harness(st.s)
      result = ((await runRecoveryRoute(h.ports, bindingOf(reviewed))).body.results as Item[])[0]
      assert.equal(h.log.length, 0)
    })
    assert.equal(result?.refusal, 'LEASE_BUSY')
  })
  it('an unexpected exception becomes an opaque ERROR item with requiresNewDryRun', async () => {
    const st = await seedStuck()
    const [reviewed] = await dry(harness(st.s), st)
    const h = harness(st.s)
    const broken = { ...h.ports, database: { execute: async () => { throw new Error('secret internal detail') } } as unknown as RecoveryPorts['database'] }
    const [item] = (await runRecoveryRoute(broken, bindingOf(reviewed))).body.results as Item[]
    assert.equal(item.outcome, 'ERROR'); assert.equal(item.requiresNewDryRun, true)
    assert.doesNotMatch(JSON.stringify(item), /secret internal detail/)
  })
})

describe('concurrent confirms (PGlite, sequential interleaving)', () => {
  it('two confirms for the same command produce exactly one event', async () => {
    const st = await seedStuck()
    const [reviewed] = await dry(harness(st.s), st)
    const req = { confirm: true as const, items: [{ listingId: st.s.listingId, commandId: st.commandId, ...reviewed.binding }] }
    const rows = (await pubRows(st.s.listingId)).length
    const outcomes = await Promise.all([runRecoveryRoute(harness(st.s).ports, req), runRecoveryRoute(harness(st.s).ports, req)])
    const kinds = outcomes.map(o => (o.body.results as Item[])[0].outcome)
    assert.equal(kinds.filter(k => k === 'APPLIED').length, 1, kinds.join(','))
    assert.equal((await pubRows(st.s.listingId)).length, rows + 1)
  })
})

/* ------------------------------ S3c: confirm switch and recovery-only isolation ------------------------------ */
import { isRecoveryConfirmEnabled, RECOVERY_CONFIRM_FLAG } from '../src/publication-command-recovery-route.ts'

describe('confirm switch COMMERCE_HUB_PUBLICATION_RECOVERY_CONFIRM_ENABLED', () => {
  it('is enabled only by the exact value "true"', () => {
    assert.equal(RECOVERY_CONFIRM_FLAG, 'COMMERCE_HUB_PUBLICATION_RECOVERY_CONFIRM_ENABLED')
    assert.equal(isRecoveryConfirmEnabled({}), false)
    for (const value of [undefined, '', 'false', 'FALSE', 'TRUE', 'True', '1', ' true', 'true ', 'yes', 'on', 'enabled']) {
      assert.equal(isRecoveryConfirmEnabled({ [RECOVERY_CONFIRM_FLAG]: value }), false, JSON.stringify(value))
    }
    assert.equal(isRecoveryConfirmEnabled({ [RECOVERY_CONFIRM_FLAG]: 'true' }), true)
  })
  const body = () => ({ confirm: true, items: [{ listingId: randomUUID(), commandId: randomUUID(), expectedLatestEventId: randomUUID(), expectedDesiredVersion: '{}', expectedVerdict: 'RESOLVED_REMOTE_STATE_ONLY' }] })
  async function post(payload: unknown) {
    const { allegroAuth } = await import('../src/allegro-auth.ts')
    const app = new Hono()
    app.use('*', async (context, next) => { context.set('commerceHubUser' as never, { role: 'ADMIN', email: 'admin@test' } as never); await next() })
    app.route('/', allegroAuth)
    const response = await app.request('/publication-command-recovery', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
    return { status: response.status, json: await response.json().catch(() => null) as { status?: string; reason?: string } | null }
  }
  it('confirm is refused (403 RECOVERY_CONFIRM_DISABLED) unless the flag is exactly true; body validation still comes first', async () => {
    const saved = process.env[RECOVERY_CONFIRM_FLAG]
    try {
      for (const value of [undefined, 'false', 'TRUE', '1', ' true', 'yes']) {
        if (value === undefined) delete process.env[RECOVERY_CONFIRM_FLAG]; else process.env[RECOVERY_CONFIRM_FLAG] = value
        const result = await post(body())
        assert.equal(result.status, 403, JSON.stringify(value))
        assert.deepEqual([result.json?.status, result.json?.reason], ['refused', 'RECOVERY_CONFIRM_DISABLED'])
        assert.equal((await post({ confirm: true, items: [] })).status, 400, 'validation precedes the switch')
      }
      process.env[RECOVERY_CONFIRM_FLAG] = 'true'
      // enabled: proceeds to the existing guards (no Allegro environment in the isolated harness -> not a 403 refusal)
      const enabled = await post(body())
      assert.notEqual(enabled.json?.reason, 'RECOVERY_CONFIRM_DISABLED')
      // dry run is unaffected by the switch
      delete process.env[RECOVERY_CONFIRM_FLAG]
      const dryRun = await post({ items: [{ listingId: randomUUID(), commandId: randomUUID() }] })
      assert.notEqual(dryRun.json?.reason, 'RECOVERY_CONFIRM_DISABLED')
    } finally { if (saved === undefined) delete process.env[RECOVERY_CONFIRM_FLAG]; else process.env[RECOVERY_CONFIRM_FLAG] = saved }
  })
  it('the switch is checked after the admin and body checks and before session, DB and any write', () => {
    const source = read('allegro-auth.ts')
    const start = source.indexOf("allegroAuth.post('/publication-command-recovery'")
    const route = source.slice(start, source.indexOf('\n// Admin-only, explicit-target campaign membership reconciliation', start))
    const order = ["'ADMIN'", 'parseRecoveryRouteBody', 'isRecoveryConfirmEnabled()', 'assertAllegroEnvironmentConfiguration()', 'restoreAllegroSession()', 'assertAllegroWriteSafety()', 'createRecoveryDatabase(']
    const positions = order.map(token => route.indexOf(token))
    assert.ok(positions.every(p => p >= 0), positions.join(','))
    assert.deepEqual([...positions].sort((a, b) => a - b), positions)
  })
})

describe('READ COMMITTED is scoped to recovery and fenced inventory persistence; the shared client is unchanged', () => {
  it('dedicated clients are restricted to recovery and fenced inventory persistence', () => {
    const route = read('allegro-auth.ts')
    const start = route.indexOf("allegroAuth.post('/publication-command-recovery'")
    const recoveryRoute = route.slice(start, route.indexOf('\n// Admin-only, explicit-target campaign membership reconciliation', start))
    assert.match(recoveryRoute, /createRecoveryDatabase\(/)
    assert.doesNotMatch(recoveryRoute, /createDatabase\(/)
    assert.match(read('recovery-database.ts'), /isolationLevel: 'ReadCommitted'/)
    const client = readFileSync(new URL('../../../packages/database/src/client.ts', import.meta.url), 'utf8')
    assert.doesNotMatch(client, /isolationLevel/)
    assert.match(client, /neon\(databaseUrl\)/)
    for (const name of readdirSync(new URL('../src/', import.meta.url))) {
      if (name.endsWith('.ts') && name !== 'allegro-auth.ts' && name !== 'recovery-database.ts' && name !== 'data-connections.ts') assert.doesNotMatch(read(name), /recovery-database/, name)
    }
    // Inventory refresh persistence uses a separate READ COMMITTED client.
    const connections = read('data-connections.ts')
    assert.match(connections, /const inventoryPersistenceDb = databaseUrl\s*\?\s*createRecoveryDatabase\(databaseUrl\)/)
    assert.equal(
      [...connections.matchAll(/\bcreateRecoveryDatabase\(/g)].length,
      1,
    )
    assert.match(connections, /return inventoryPersistenceDb/)
    assert.equal(
      [...connections.matchAll(/\binventoryPersistenceDb\b/g)].length,
      3,
    )
    assert.equal(
      [...connections.matchAll(/persistInventoryRefreshState\(\s*requireInventoryPersistenceDatabase\(\)/g)].length,
      3,
    )
    // Three persistence calls plus the accessor declaration.
    assert.equal(
      [...connections.matchAll(/\brequireInventoryPersistenceDatabase\(/g)].length,
      4,
    )

    // the 8 existing batch call sites build their client with the shared createDatabase
    for (const name of ['arukereso.ts', 'index.ts']) assert.match(read(name), /createDatabase\(databaseUrl\)/)
  })
})
