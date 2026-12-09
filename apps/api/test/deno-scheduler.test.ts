import assert from 'node:assert/strict'
import { test } from 'node:test'
import { shouldUseFallbackDailyScheduler } from '../src/deno-scheduler.ts'

test('shouldUseFallbackDailyScheduler: exact "false" returns true', () => {
  assert.equal(shouldUseFallbackDailyScheduler('false'), true)
})

test('shouldUseFallbackDailyScheduler: uppercase "FALSE" returns true', () => {
  assert.equal(shouldUseFallbackDailyScheduler('FALSE'), true)
})

test('shouldUseFallbackDailyScheduler: mixed case "False" returns true', () => {
  assert.equal(shouldUseFallbackDailyScheduler('False'), true)
})

test('shouldUseFallbackDailyScheduler: padded " false " returns true', () => {
  assert.equal(shouldUseFallbackDailyScheduler(' false '), true)
})

test('shouldUseFallbackDailyScheduler: trailing whitespace "false " returns true', () => {
  assert.equal(shouldUseFallbackDailyScheduler('false '), true)
})

test('shouldUseFallbackDailyScheduler: leading whitespace " false" returns true', () => {
  assert.equal(shouldUseFallbackDailyScheduler(' false'), true)
})

test('shouldUseFallbackDailyScheduler: "TRUE" returns false', () => {
  assert.equal(shouldUseFallbackDailyScheduler('TRUE'), false)
})

test('shouldUseFallbackDailyScheduler: "true" returns false', () => {
  assert.equal(shouldUseFallbackDailyScheduler('true'), false)
})

test('shouldUseFallbackDailyScheduler: empty string returns false', () => {
  assert.equal(shouldUseFallbackDailyScheduler(''), false)
})

test('shouldUseFallbackDailyScheduler: whitespace-only string returns false', () => {
  assert.equal(shouldUseFallbackDailyScheduler('   '), false)
})

test('shouldUseFallbackDailyScheduler: undefined returns false', () => {
  assert.equal(shouldUseFallbackDailyScheduler(undefined), false)
})

test('shouldUseFallbackDailyScheduler: "disabled" returns false', () => {
  assert.equal(shouldUseFallbackDailyScheduler('disabled'), false)
})

test('shouldUseFallbackDailyScheduler: "off" returns false', () => {
  assert.equal(shouldUseFallbackDailyScheduler('off'), false)
})

test('shouldUseFallbackDailyScheduler: "0" returns false', () => {
  assert.equal(shouldUseFallbackDailyScheduler('0'), false)
})

test('shouldUseFallbackDailyScheduler: null returns false', () => {
  assert.equal(shouldUseFallbackDailyScheduler(null as any), false)
})

test('shouldUseFallbackDailyScheduler: undefined returns false', () => {
  assert.equal(shouldUseFallbackDailyScheduler(undefined), false)
})

test('shouldUseFallbackDailyScheduler: number-like string "1" returns false', () => {
  assert.equal(shouldUseFallbackDailyScheduler('1'), false)
})

test('shouldUseFallbackDailyScheduler: number-like string "0" returns false', () => {
  assert.equal(shouldUseFallbackDailyScheduler('0'), false)
})

test('shouldUseFallbackDailyScheduler: number-like string "42" returns false', () => {
  assert.equal(shouldUseFallbackDailyScheduler('42'), false)
})

test('shouldUseFallbackDailyScheduler: is the sole decision point imported from the actual module', () => {
  assert.equal(typeof shouldUseFallbackDailyScheduler, 'function')
  assert.equal(shouldUseFallbackDailyScheduler('false'), true)
  assert.equal(shouldUseFallbackDailyScheduler('true'), false)
})
