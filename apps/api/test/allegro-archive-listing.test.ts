/*
 * Soft-archive endpoint for confirmed-missing Allegro listings.
 *
 * Tests the POST /auth/allegro/archive-listing/:listingId route:
 * - Confirmed missing (HTTP 404 with OfferNotFoundException) → archived
 * - Generic HTTP 404 without OfferNotFoundException → rejected
 * - Offer still exists (HTTP 200) → rejected
 * - Auth errors (401/403), rate limit (429), upstream errors (5xx),
 *   network failures → rejected
 * - Idempotent: repeated archive of the same listing succeeds
 * - Authorization: no session, wrong account → rejected
 *
 * The network is fully isolated: `globalThis.fetch` answers only
 * invented `*.test` hosts; anything else throws. No production endpoint
 * can be reached.
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, beforeEach, describe, it } from 'node:test'

// Must be set before the application modules (and dotenv) load.
process.env.ALLEGRO_ENV = 'PRODUCTION'
process.env.ALLEGRO_API_URL = 'https://api.allegro.test'
process.env.ALLEGRO_AUTH_URL = 'https://allegro.test/auth/oauth/authorize'
process.env.ALLEGRO_TOKEN_URL = 'https://allegro.test/auth/oauth/token'
process.env.ALLEGRO_USER_AGENT = 'commerce-hub-test'
process.env.ALLEGRO_TOKEN_ENCRYPTION_KEY = randomBytes(32).toString('base64')
process.env.DATABASE_URL = 'postgresql://test:test@ep-test.neon.test/testdb'

const { allegroAuth, restoreAllegroSession } = await import('../src/allegro-auth.ts')
const { encryptSecret } = await import('../src/token-crypto.ts')

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111'
const LISTING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OFFER_ID = '12345678901'

/* ------------------------------------------------------------------ *
 * Network isolation: fake Allegro + fake Neon HTTP
 * ------------------------------------------------------------------ */

type DetailBehavior = { status: number; body?: string; retryAfter?: string } | 'TIMEOUT' | 'NETWORK'

const state = {
  detail: new Map<string, DetailBehavior>(),
  queries: [] as Array<{ query: string; params: unknown[] }>,
  allegroRequests: [] as Array<{ url: string; authorization: string | null }>,
  updates: 0,
  inserted: [] as Array<Record<string, unknown>>,
  archivedAt: null as string | null,
  archiveReason: null as string | null,
}

const ACCESS_TOKEN = 'test-access-token-never-in-responses'

function sqlResponse(values: unknown[][]) {
  return {
    fields: (values[0] ?? []).map((_, index) => ({ name: `c${index}`, dataTypeID: 25 })),
    rows: values,
    command: 'SELECT',
    rowCount: values.length,
  }
}

const realFetch = globalThis.fetch

before(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)

    if (url.hostname.endsWith('.neon.test') && url.pathname === '/sql') {
      const body = JSON.parse(String(init?.body)) as { query: string; params: unknown[] }
      state.queries.push(body)

      // Fake: return the listing row if querying platform_listings by id.
      if (/from "platform_listings"/.test(body.query) && /where/.test(body.query)) {
        // Return a listing row matching LISTING_ID and OFFER_ID.
        const isListingId = body.params.some(p => typeof p === 'string' && p === LISTING_ID)
        if (isListingId) {
          return new Response(JSON.stringify(sqlResponse([[
            LISTING_ID, OFFER_ID, ACCOUNT_ID, 'allegro-hu',
            state.archivedAt, state.archiveReason, // archivedAt, archiveReason
          ]])), { status: 200 })
        }
      }

      // Fake: restoreAllegroSession queries platform_account_credentials joined
      // with platform_accounts and platforms.
      if (/from "platform_account_credentials"/.test(body.query)) {
        return new Response(JSON.stringify(sqlResponse([[
          ACCOUNT_ID, 'Karcher_Hungaria', '12345', 'allegro-hu',
          encryptSecret(ACCESS_TOKEN), encryptSecret('refresh-token'),
          new Date(Date.now() + 3_600_000).toISOString(),
        ]])), { status: 200 })
      }

      if (/from "platforms"/.test(body.query)) {
        return new Response(JSON.stringify(sqlResponse([['22222222-2222-4222-8222-222222222222']])), { status: 200 })
      }

      // Fake: returning empty for everything else (updates, inserts, etc.)
      if (/update "platform_listings"/.test(body.query)) {
        state.updates += 1
        state.archivedAt = new Date().toISOString()
        state.archiveReason = 'OFFER_NOT_FOUND_CONFIRMED'
        return new Response(JSON.stringify(sqlResponse([[
          LISTING_ID, OFFER_ID, ACCOUNT_ID, 'allegro-hu',
          state.archivedAt, state.archiveReason,
        ]])), { status: 200 })
      }

      // Fake: schedulerLeases operations for withPublicationLease.
      // Return the ownerId (2nd param) from the insert params so acquire() succeeds.
      if (/insert into "scheduler_leases"/.test(body.query)) {
        const ownerId = body.params?.[1] ?? 'test-owner'
        return new Response(JSON.stringify(sqlResponse([[ownerId]])), { status: 200 })
      }
      // Renew: return the ownerId from params so it matches.
      if (/update "scheduler_leases"/.test(body.query)) {
        const ownerId = body.params?.find((p: unknown) => typeof p === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p)) ?? 'test-owner'
        return new Response(JSON.stringify(sqlResponse([[ownerId]])), { status: 200 })
      }
      if (/delete from "scheduler_leases"/.test(body.query)) {
        return new Response(JSON.stringify(sqlResponse([])), { status: 200 })
      }

      if (/insert into/.test(body.query)) {
        state.inserted.push({ query: body.query, params: body.params })
        return new Response(JSON.stringify(sqlResponse([])), { status: 200 })
      }

      return new Response(JSON.stringify(sqlResponse([])), { status: 200 })
    }

    if (url.hostname === 'api.allegro.test') {
      const headers = new Headers(init?.headers)
      state.allegroRequests.push({ url: url.href, authorization: headers.get('Authorization') })

      const detailMatch = /^\/sale\/product-offers\/(.+)$/.exec(url.pathname)
      if (detailMatch) {
        const behavior = state.detail.get(decodeURIComponent(detailMatch[1]))
        if (!behavior) {
          return new Response(JSON.stringify({ errors: [{ code: 'OfferNotFoundException', message: 'Offer does not exist.' }] }), { status: 404 })
        }
        if (behavior === 'TIMEOUT') throw new DOMException('The operation was aborted', 'TimeoutError')
        if (behavior === 'NETWORK') throw new TypeError('fetch failed')
        const responseHeaders = behavior.retryAfter ? { 'Retry-After': behavior.retryAfter } : undefined
        return new Response(behavior.body ?? '{}', { status: behavior.status, headers: responseHeaders })
      }
    }

    throw new Error(`Network isolation: unexpected request to ${url.href}`)
  }) as typeof fetch
})

after(() => {
  globalThis.fetch = realFetch
})

beforeEach(() => {
  state.detail = new Map()
  state.queries = []
  state.allegroRequests = []
  state.updates = 0
  state.inserted = []
  state.archivedAt = null
  state.archiveReason = null
})

async function restoreSession() {
  assert.equal(await restoreAllegroSession(), true)
}

/* ------------------------------------------------------------------ *
 * Archive endpoint: authorization
 * ------------------------------------------------------------------ */

void describe('archive-listing: authorization', () => {
  void it('rejects with 401 when no session is connected', async () => {
    // No session: restoreAllegroSession was not called.
    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 401)
    assert.equal(body.status, 'error')
    assert.equal(state.allegroRequests.length, 0, 'no Allegro call made')
  })

  void it('rejects when listing is outside account scope', async () => {
    await restoreSession()
    // The fake DB only returns a row for LISTING_ID. Use a different ID.
    const response = await allegroAuth.request('/archive-listing/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 404)
    assert.equal(body.status, 'error')
    assert.equal(body.message, 'Listing not found or outside account scope')
    assert.equal(state.updates, 0)
  })
})

/* ------------------------------------------------------------------ *
 * Archive endpoint: confirmed missing (OfferNotFoundException)
 * ------------------------------------------------------------------ */

void describe('archive-listing: confirmed missing offer', () => {
  void it('archives when upstream returns HTTP 404 with OfferNotFoundException', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, { status: 404, body: JSON.stringify({ errors: [{ code: 'OfferNotFoundException', message: 'Offer does not exist.' }] }) })

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 200)
    assert.equal(body.status, 'ok')
    assert.equal(body.message, 'Listing archived')
    assert.equal(state.updates, 1, 'one UPDATE to platform_listings')
    assert.equal(state.allegroRequests.length, 1)
    assert.equal(state.allegroRequests[0].authorization, `Bearer ${ACCESS_TOKEN}`)
  })

  void it('does not send any Allegro stock/price/publication commands', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, { status: 404, body: JSON.stringify({ errors: [{ code: 'OfferNotFoundException', message: 'Offer does not exist.' }] }) })

    await allegroAuth.request(`/archive-listing/${LISTING_ID}`, { method: 'POST' })

    const writeQueries = state.queries.filter(q =>
      /insert into "allegro_change_events"/.test(q.query) ||
      /update "listing_desired_states"/.test(q.query) ||
      /update "listing_remote_states"/.test(q.query),
    )
    assert.equal(writeQueries.length, 0, 'no mutation commands journaled or dispatched')
  })
})

/* ------------------------------------------------------------------ *
 * Archive endpoint: offer still exists (HTTP 200)
 * ------------------------------------------------------------------ */

void describe('archive-listing: offer still exists', () => {
  void it('rejects when upstream returns HTTP 200 (offer is live)', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, { status: 200, body: JSON.stringify({ id: OFFER_ID, publication: { status: 'ACTIVE' } }) })

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 409)
    assert.equal(body.status, 'error')
    assert.equal(body.message, 'Offer still exists on Allegro; cannot archive')
    assert.equal(state.updates, 0, 'no UPDATE to platform_listings')
  })
})

/* ------------------------------------------------------------------ *
 * Archive endpoint: generic HTTP 404 without OfferNotFoundException
 * ------------------------------------------------------------------ */

void describe('archive-listing: generic HTTP 404', () => {
  void it('rejects when HTTP 404 has no OfferNotFoundException in body', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, { status: 404, body: JSON.stringify({ errors: [{ code: 'SomeOtherError', message: 'Something else' }] }) })

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 400)
    assert.equal(body.status, 'error')
    assert.equal(body.message, 'Generic HTTP 404 without OfferNotFoundException; cannot confirm offer is missing')
    assert.equal(state.updates, 0)
  })

  void it('rejects when HTTP 404 has empty errors array', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, { status: 404, body: JSON.stringify({ errors: [] }) })

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 400)
    assert.equal(body.status, 'error')
    assert.equal(state.updates, 0)
  })

  void it('rejects when HTTP 404 has invalid JSON body', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, { status: 404, body: 'not json' })

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 400)
    assert.equal(body.status, 'error')
    assert.equal(state.updates, 0)
  })
})

/* ------------------------------------------------------------------ *
 * Archive endpoint: temporary API failures
 * ------------------------------------------------------------------ */

void describe('archive-listing: temporary API failures', () => {
  for (const [status, label] of [
    [401, 'auth error'],
    [403, 'forbidden'],
    [429, 'rate limited'],
    [500, 'upstream error'],
    [502, 'bad gateway'],
    [503, 'service unavailable'],
  ] as const) {
    void it(`rejects on upstream ${label} (HTTP ${status})`, async () => {
      await restoreSession()
      state.detail.set(OFFER_ID, { status, body: JSON.stringify({ errors: [{ code: 'SOME_ERROR', message: 'Failure' }] }) })

      const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, { method: 'POST' })
      const body = await response.json() as Record<string, unknown>

      assert.equal(response.status, status === 429 ? 429 : status === 500 || status === 502 || status === 503 ? 502 : 401)
      assert.equal(body.status, 'error')
      assert.equal(state.updates, 0)
    })
  }

  void it('forwards Retry-After on 429', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, { status: 429, retryAfter: '30', body: '{}' })

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, { method: 'POST' })
    assert.equal(response.status, 429)
    assert.equal(response.headers.get('Retry-After'), '30')
  })

  void it('rejects on timeout', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, 'TIMEOUT')

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 502)
    assert.equal(body.status, 'error')
    assert.equal(state.updates, 0)
  })

  void it('rejects on network failure', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, 'NETWORK')

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 502)
    assert.equal(body.status, 'error')
    assert.equal(state.updates, 0)
  })
})

/* ------------------------------------------------------------------ *
 * Archive endpoint: idempotency
 * ------------------------------------------------------------------ */

void describe('archive-listing: idempotency', () => {
  void it('succeeds on repeated archive of already-archived listing', async () => {
    await restoreSession()

    // First archive: verify upstream (404 + OfferNotFoundException), then archive.
    state.detail.set(OFFER_ID, { status: 404, body: JSON.stringify({ errors: [{ code: 'OfferNotFoundException', message: 'Offer does not exist.' }] }) })

    const first = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, { method: 'POST' })
    assert.equal(first.status, 200)
    assert.equal(state.updates, 1, 'first archive issues one UPDATE')

    // Second call: fake DB now persists archivedAt, so the endpoint takes the
    // idempotent early-return path without issuing another UPDATE.
    const second = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, { method: 'POST' })
    const secondBody = await second.json() as Record<string, unknown>
    assert.equal(second.status, 200)
    assert.equal(secondBody.message, 'Listing already archived')
    assert.equal(state.updates, 1, 'idempotent re-archive issues no additional UPDATE')
  })
})

/* ------------------------------------------------------------------ *
 * Archive endpoint: no Allegro commands dispatched
 * ------------------------------------------------------------------ */

void describe('archive-listing: no remote mutations', () => {
  void it('does not call any Allegro mutation endpoints', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, { status: 404, body: JSON.stringify({ errors: [{ code: 'OfferNotFoundException', message: 'Offer does not exist.' }] }) })

    await allegroAuth.request(`/archive-listing/${LISTING_ID}`, { method: 'POST' })

    // Only the detail GET should be called; no POST/PUT/DELETE to Allegro.
    const detailRequests = state.allegroRequests.filter(r => r.url.includes('/sale/product-offers/'))
    assert.equal(detailRequests.length, 1, 'exactly one detail GET for verification')
  })
})
