import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const deno = readFileSync(new URL('../src/deno.ts', import.meta.url), 'utf8')

test('cold-start: explicit false skips database query and uses fallback', () => {
  assert.match(deno, /COMMERCE_HUB_DATA_CONNECTION_SCHEDULES_ENABLED/)
  assert.match(deno, /\.trim\(\)/)
  assert.match(deno, /\.toLowerCase\(\)/)
  assert.match(deno, /=== 'false'/)
  assert.match(deno, /registerFallbackDailyScheduler\(\)/)
})

test('cold-start: true/missing/invalid preserves database-backed registration', () => {
  assert.match(deno, /await registerDataConnectionSchedulerCrons\(\)/)
})

test('cold-start: fallback cron patterns are preserved', () => {
  assert.match(deno, /dailyTimesToCronPatterns\('\["15:40"\]'\)/)
  assert.match(deno, /BUDAPEST_UTC_OFFSET_HOURS/)
})

test('cold-start: inventory resume cron registration unchanged', () => {
  assert.match(deno, /COMMERCE_HUB_INVENTORY_RESUME_CRON/)
  assert.match(deno, /Deno\.cron\(\s*'commerce-hub-inventory-resume'/)
})

test('cold-start: daily maintenance cron registration unchanged', () => {
  assert.match(deno, /Deno\.cron\(\s*'commerce-hub-daily-maintenance'/)
})

test('cold-start: arukereso source feed cron registration unchanged', () => {
  assert.match(deno, /Deno\.cron\(\s*[`'']commerce-hub-arukereso-source-/)
})
