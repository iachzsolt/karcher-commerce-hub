/*
 * Static guards for the E2.3 campaign reconciliation route. The route lives in
 * allegro-auth.ts (module state makes DI route tests impractical), so these
 * checks pin its safety shape and ensure the reconciler is reachable ONLY from
 * that admin route (never from schedulers).
 */
import { strict as assert } from 'node:assert'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

const srcDir = new URL('../src/', import.meta.url)
const read = (name: string) => readFileSync(new URL(name, srcDir), 'utf8').replace(/\r\n/g, '\n')

function routeSource() {
  const source = read('allegro-auth.ts')
  const start = source.indexOf("allegroAuth.post('/campaign-reconciliation'")
  assert.ok(start >= 0, 'route exists')
  const end = source.indexOf('\n/*\n * Soft-archive', start)
  assert.ok(end > start)
  return source.slice(start, end)
}

test('route enforces ADMIN, environment configuration and matching session environment', () => {
  const route = routeSource()
  assert.match(route, /getCommerceHubUser\(context\)/)
  assert.match(route, /user\?\.role !== 'ADMIN'[\s\S]{0,120}403/)
  assert.ok(route.indexOf("'ADMIN'") < route.indexOf('assertAllegroEnvironmentConfiguration()'))
  assert.match(route, /assertAllegroEnvironmentConfiguration\(\)/)
  assert.match(route, /currentSession\.environment !== getAllegroEnvironment\(\)[\s\S]{0,80}409/)
  assert.match(route, /!process\.env\.DATABASE_URL \|\| !apiUrl[\s\S]{0,60}503/)
  assert.match(route, /accountId: session\.platformAccountId/)
  assert.match(route, /environment: session\.environment/)
  assert.match(route, /body\.confirm !== undefined && typeof body\.confirm !== 'boolean'/)
  assert.match(route, /ValidationError[\s\S]{0,80}400/)
})

test('write safety is asserted only on the confirm branch and before reconcile', () => {
  const route = routeSource()
  assert.equal(route.match(/assertAllegroWriteSafety\(\)/g)?.length, 1)
  assert.match(route, /if \(confirm\) assertAllegroWriteSafety\(\)/)
  assert.ok(route.indexOf('assertAllegroWriteSafety()') < route.indexOf('reconcileCampaignMemberships('))
})

test('badge adapter is a read-only bounded GET and never throws on non-2xx', () => {
  const route = routeSource()
  assert.match(route, /\/sale\/badges\?marketplace\.id=allegro-hu&offer\.id=/)
  assert.match(route, /method: 'GET'/)
  assert.match(route, /AbortSignal\.timeout\(10000\)/)
  assert.match(route, /application\/vnd\.allegro\.public\.v1\+json/)
  assert.match(route, /httpStatus: response\.status/)
  assert.equal(/method: '(POST|PUT|PATCH|DELETE)'/.test(route), false)
  assert.equal(/response\.ok/.test(route), false)
})

const sources = () => readdirSync(srcDir)
  .filter(name => name.endsWith('.ts') && !name.endsWith('.bak'))
  .map(name => ({ name, text: read(name) }))

test('reconciler functions are imported by no src file other than allegro-auth.ts', () => {
  const importers = sources().filter(({ name, text }) =>
    name !== 'campaign-reconciliation-recovery.ts' &&
    /campaign-reconciliation-recovery/.test(text)).map(s => s.name)
  assert.deepEqual(importers, ['allegro-auth.ts'])
  for (const { name, text } of sources()) {
    if (name === 'campaign-reconciliation-recovery.ts' || name === 'allegro-auth.ts') continue
    assert.equal(/reconcileCampaignMemberships|applyCampaignReconciliation/.test(text), false, name)
  }
})

test('schedulers (index.ts minute jobs, deno.ts, node.ts) never reference the reconciler', () => {
  const index = read('index.ts')
  const start = index.indexOf('async function runMinuteSchedulerJobs()')
  assert.ok(start >= 0)
  const region = index.slice(start, index.indexOf('\nasync function ', start + 10) > 0 ? index.indexOf('\nasync function ', start + 10) : undefined)
  for (const text of [region, index, read('deno.ts'), read('node.ts')]) {
    assert.equal(/campaign-reconciliation-recovery|reconcileCampaignMemberships|applyCampaignReconciliation|collectOfferBadgeEvidence/.test(text), false)
  }
})

test('the reconciler module is not imported by the protection module or the E2.2 recovery code', () => {
  assert.equal(/campaign-reconciliation-recovery/.test(read('campaign-protection.ts')), false)
  assert.equal(/campaign-reconciliation-recovery/.test(read('allegro-publication-intent.ts')), false)
})
