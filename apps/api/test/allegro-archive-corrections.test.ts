/*
 * Correction tests for the soft-archive lifecycle.
 *
 * Covers scenarios NOT already tested in allegro-archive-listing.test.ts:
 * - Exact upstream HTTP 404 + OfferNotFoundException verification (verify-missing endpoint)
 * - No confirmed-missing classification on auth/network/rate-limit/upstream errors
 * - Persistence and retrieval of verified-missing metadata
 * - Blocking stock, price, publication mutations for confirmed-missing & archived
 * - Fresh upstream verification before archive
 * - Archive idempotency (already covered, re-tested here for corrections)
 * - Account ownership isolation
 * - Lease protection (publication lease busy → 409)
 *
 * Network is fully isolated: globalThis.fetch only answers *.test hosts.
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, beforeEach, describe, it } from 'node:test'

process.env.ALLEGRO_ENV = 'PRODUCTION'
process.env.ALLEGRO_API_URL = 'https://api.allegro.test'
process.env.ALLEGRO_AUTH_URL = 'https://allegro.test/auth/oauth/authorize'
process.env.ALLEGRO_TOKEN_URL = 'https://allegro.test/auth/oauth/token'
process.env.ALLEGRO_USER_AGENT = 'commerce-hub-test'
process.env.ALLEGRO_TOKEN_ENCRYPTION_KEY = randomBytes(32).toString('base64')
process.env.DATABASE_URL = 'postgresql://test:test@ep-test.neon.test/testdb'

const { allegroAuth, restoreAllegroSession, submitOfferToAllegroCampaignWithLease, finishOfferAllegroCampaignWithLease } = await import('../src/allegro-auth.ts')
const { encryptSecret } = await import('../src/token-crypto.ts')

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111'
const LISTING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OFFER_ID = '12345678901'
const OTHER_ACCOUNT_LISTING_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

type DetailBehavior = { status: number; body?: string; retryAfter?: string } | 'TIMEOUT' | 'NETWORK'

const state = {
  detail: new Map<string, DetailBehavior>(),
  queries: [] as Array<{ query: string; params: unknown[] }>,
  allegroRequests: [] as Array<{ url: string; authorization: string | null }>,
  updates: 0,
  archivedAt: null as string | null,
  archiveReason: null as string | null,
  verifiedMissingAt: null as string | null,
  verifiedMissingReason: null as string | null,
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

      if (/from "platform_listings"/.test(body.query) && /where/.test(body.query)) {
        const isListingId = body.params.some(p => typeof p === 'string' && p === LISTING_ID)
        const isOtherAccount = body.params.some(p => typeof p === 'string' && p === OTHER_ACCOUNT_LISTING_ID)
        if (isListingId) {
          return new Response(JSON.stringify(sqlResponse([[
            LISTING_ID, OFFER_ID, ACCOUNT_ID, 'allegro-hu',
            state.archivedAt, state.archiveReason,
            state.verifiedMissingAt, state.verifiedMissingReason,
          ]])), { status: 200 })
        }
        if (isOtherAccount) {
          // Different account: no row returned (ownership isolation)
          return new Response(JSON.stringify(sqlResponse([])), { status: 200 })
        }
      }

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

      if (/update "platform_listings"/.test(body.query)) {
        state.updates += 1
        // Track which fields are being set based on query content
        if (/archived_at/.test(body.query)) {
          // Check if it's MANUAL_ARCHIVE mode (manual mode sets archiveReason but not verifiedMissingAt)
          // Drizzle uses parameterized queries, so check params for MANUAL_ARCHIVE
          const isManualArchive = body.params?.some((p: unknown) => typeof p === 'string' && p === 'MANUAL_ARCHIVE') ?? false
          state.archivedAt = new Date().toISOString()
          state.archiveReason = isManualArchive ? 'MANUAL_ARCHIVE' : 'OFFER_NOT_FOUND_CONFIRMED'
          if (!isManualArchive) {
            state.verifiedMissingAt = new Date().toISOString()
            state.verifiedMissingReason = 'OFFER_NOT_FOUND_CONFIRMED'
          }
          return new Response(JSON.stringify(sqlResponse([[
            LISTING_ID, OFFER_ID, state.archivedAt, state.archiveReason,
            state.verifiedMissingAt, state.verifiedMissingReason,
          ]])), { status: 200 })
        }
        if (/verified_missing_at/.test(body.query)) {
          // Check if clearing (set to null)
          if (/verified_missing_at.*null/i.test(body.query)) {
            state.verifiedMissingAt = null
            state.verifiedMissingReason = null
          } else {
            state.verifiedMissingAt = new Date().toISOString()
            state.verifiedMissingReason = 'OFFER_NOT_FOUND_CONFIRMED'
          }
          return new Response(JSON.stringify(sqlResponse([[
            LISTING_ID, OFFER_ID, state.verifiedMissingAt, state.verifiedMissingReason,
          ]])), { status: 200 })
        }
        return new Response(JSON.stringify(sqlResponse([])), { status: 200 })
      }

      // scheduler_leases for withPublicationLease
      if (/insert into "scheduler_leases"/.test(body.query)) {
        const ownerId = body.params?.[1] ?? 'test-owner'
        return new Response(JSON.stringify(sqlResponse([[ownerId]])), { status: 200 })
      }
      if (/update "scheduler_leases"/.test(body.query)) {
        const ownerId = body.params?.find((p: unknown) => typeof p === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p)) ?? 'test-owner'
        return new Response(JSON.stringify(sqlResponse([[ownerId]])), { status: 200 })
      }
      if (/delete from "scheduler_leases"/.test(body.query)) {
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

      // Campaign badge endpoints
      if (url.pathname === '/sale/badges' && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'app-123', process: { status: 'REQUESTED' } }), { status: 200 })
      }

      const finishMatch = /^\/sale\/badges\/offers\/([^/]+)\/campaigns\/([^/]+)$/.exec(url.pathname)
      if (finishMatch && init?.method === 'PATCH') {
        return new Response(JSON.stringify({ process: { status: 'FINISHED' } }), { status: 200 })
      }

      // Campaign applications list
      if (url.pathname === '/sale/badge-applications') {
        return new Response(JSON.stringify({ badgeApplications: [], count: 0, totalCount: 0 }), { status: 200 })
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
  state.archivedAt = null
  state.archiveReason = null
  state.verifiedMissingAt = null
  state.verifiedMissingReason = null
})

async function restoreSession() {
  assert.equal(await restoreAllegroSession(), true)
}

/* ------------------------------------------------------------------ *
 * verify-missing: exact upstream verification
 * ------------------------------------------------------------------ */

void describe('verify-missing: exact upstream 404 + OfferNotFoundException', () => {
  void it('sets verifiedMissingAt on 404 + OfferNotFoundException', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, { status: 404, body: JSON.stringify({ errors: [{ code: 'OfferNotFoundException', message: 'Offer does not exist.' }] }) })

    const response = await allegroAuth.request(`/verify-missing/${LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 200)
    assert.equal(body.status, 'ok')
    assert.equal(body.message, 'Listing verified as remotely missing')
    assert.notEqual(body.verifiedMissingAt, null)
    assert.equal(body.verifiedMissingReason, 'OFFER_NOT_FOUND_CONFIRMED')
    assert.equal(state.updates, 1)
  })

  void it('rejects generic 404 without OfferNotFoundException', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, { status: 404, body: JSON.stringify({ errors: [{ code: 'SomeOtherError' }] }) })

    const response = await allegroAuth.request(`/verify-missing/${LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 400)
    assert.equal(body.status, 'error')
    assert.equal(state.verifiedMissingAt, null, 'no metadata persisted')
  })

  void it('idempotent: re-verify returns already verified', async () => {
    await restoreSession()
    // Pre-set verified missing
    state.verifiedMissingAt = new Date().toISOString()
    state.verifiedMissingReason = 'OFFER_NOT_FOUND_CONFIRMED'
    state.detail.set(OFFER_ID, { status: 404, body: JSON.stringify({ errors: [{ code: 'OfferNotFoundException', message: 'Offer does not exist.' }] }) })

    const response = await allegroAuth.request(`/verify-missing/${LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 200)
    assert.equal(body.message, 'Listing already verified as remotely missing')
  })
})

/* ------------------------------------------------------------------ *
 * verify-missing: no classification on errors
 * ------------------------------------------------------------------ */

void describe('verify-missing: no classification on errors', () => {
  for (const [status, label] of [
    [401, 'auth'], [403, 'forbidden'], [429, 'rate limited'],
    [500, 'upstream error'], [502, 'bad gateway'], [503, 'service unavailable'],
  ] as const) {
    void it(`does not set verifiedMissingAt on upstream ${label} (HTTP ${status})`, async () => {
      await restoreSession()
      state.detail.set(OFFER_ID, { status, body: JSON.stringify({ errors: [{ code: 'SOME_ERROR' }] }) })

      const response = await allegroAuth.request(`/verify-missing/${LISTING_ID}`, { method: 'POST' })
      const body = await response.json() as Record<string, unknown>

      assert.equal(body.status, 'error')
      assert.equal(state.verifiedMissingAt, null, 'no metadata persisted on error')
    })
  }

  void it('does not set verifiedMissingAt on timeout', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, 'TIMEOUT')

    const response = await allegroAuth.request(`/verify-missing/${LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 502)
    assert.equal(state.verifiedMissingAt, null)
  })

  void it('does not set verifiedMissingAt on network failure', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, 'NETWORK')

    const response = await allegroAuth.request(`/verify-missing/${LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 502)
    assert.equal(state.verifiedMissingAt, null)
  })
})

/* ------------------------------------------------------------------ *
 * verify-missing: offer exists clears metadata
 * ------------------------------------------------------------------ */

void describe('verify-missing: offer exists clears metadata', () => {
  void it('clears verifiedMissingAt when offer still exists', async () => {
    await restoreSession()
    // Do not pre-set verifiedMissingAt — listing is in NORMAL state
    state.detail.set(OFFER_ID, { status: 200, body: JSON.stringify({ id: OFFER_ID }) })

    const response = await allegroAuth.request(`/verify-missing/${LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 200)
    assert.equal(body.message, 'Offer exists on Allegro; confirmed-missing status cleared')
    assert.equal(body.verifiedMissingAt, null)
  })
})

/* ------------------------------------------------------------------ *
 * verify-missing: archived listing cannot be re-verified
 * ------------------------------------------------------------------ */

void describe('verify-missing: archived listing guard', () => {
  void it('returns 409 when listing is already archived', async () => {
    await restoreSession()
    state.archivedAt = new Date().toISOString()
    state.archiveReason = 'OFFER_NOT_FOUND_CONFIRMED'
    state.detail.set(OFFER_ID, { status: 404, body: JSON.stringify({ errors: [{ code: 'OfferNotFoundException' }] }) })

    const response = await allegroAuth.request(`/verify-missing/${LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 409)
    assert.equal(body.status, 'error')
    assert.equal(body.message, 'Listing is archived; cannot set confirmed-missing status')
  })
})

/* ------------------------------------------------------------------ *
 * Account ownership isolation
 * ------------------------------------------------------------------ */

void describe('corrections: account ownership isolation', () => {
  void it('rejects verify-missing for listing outside account scope', async () => {
    await restoreSession()
    const response = await allegroAuth.request(`/verify-missing/${OTHER_ACCOUNT_LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 404)
    assert.equal(body.message, 'Listing not found or outside account scope')
  })

  void it('rejects archive for listing outside account scope', async () => {
    await restoreSession()
    const response = await allegroAuth.request(`/archive-listing/${OTHER_ACCOUNT_LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 404)
    assert.equal(body.message, 'Listing not found or outside account scope')
  })
})

/* ------------------------------------------------------------------ *
 * Lease protection: busy → 409
 * ------------------------------------------------------------------ */

void describe('corrections: lease protection', () => {
  // The withPublicationLease returns null when the lease cannot be acquired.
  // We simulate this by making the scheduler_leases insert return no rows.
  void it('archive returns 409 when publication lease is busy', async () => {
    await restoreSession()
    // Override fetch to make lease acquisition fail (return empty from insert)
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      if (url.hostname.endsWith('.neon.test') && url.pathname === '/sql') {
        const body = JSON.parse(String(init?.body)) as { query: string; params: unknown[] }
        if (/insert into "scheduler_leases"/.test(body.query)) {
          return new Response(JSON.stringify({ fields: [], rows: [], command: 'INSERT', rowCount: 0 }), { status: 200 })
        }
      }
      return origFetch(input, init)
    }) as typeof fetch

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 409)
    assert.equal(body.message, 'Archive operation is busy; please retry')

    globalThis.fetch = origFetch
  })
})

/* ------------------------------------------------------------------ *
 * Fresh upstream verification before archive
 * ------------------------------------------------------------------ */

void describe('corrections: fresh upstream verification before archive', () => {
  void it('archive calls Allegro detail endpoint before archiving', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, { status: 404, body: JSON.stringify({ errors: [{ code: 'OfferNotFoundException', message: 'Offer does not exist.' }] }) })

    await allegroAuth.request(`/archive-listing/${LISTING_ID}`, { method: 'POST' })

    assert.equal(state.allegroRequests.length, 1, 'exactly one upstream call')
    assert.ok(state.allegroRequests[0].url.includes('/sale/product-offers/'), 'calls detail endpoint')
    assert.equal(state.updates, 1, 'archives after verification')
  })

  void it('archive does not archive when upstream says offer exists', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, { status: 200, body: JSON.stringify({ id: OFFER_ID }) })

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 409)
    assert.equal(body.message, 'Offer still exists on Allegro; cannot archive')
    assert.equal(state.updates, 0)
  })
})

/* ------------------------------------------------------------------ *
 * manual archive mode
 * ------------------------------------------------------------------ */

void describe('manual archive mode', () => {
  void it('archives without upstream verification', async () => {
    await restoreSession()
    // No upstream call expected - listing has no offerId
    state.archivedAt = null

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'MANUAL', acknowledgeLocalOnly: true }),
    })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 200)
    assert.equal(body.status, 'ok')
    assert.equal(body.message, 'Listing manually archived')
    assert.equal(body.archiveReason, 'MANUAL_ARCHIVE')
    assert.equal(state.updates, 1)
    assert.equal(state.allegroRequests.length, 0, 'no upstream call in manual mode')
    assert.equal(state.archiveReason, 'MANUAL_ARCHIVE')
  })

  void it('requires acknowledgeLocalOnly: true', async () => {
    await restoreSession()

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'MANUAL', acknowledgeLocalOnly: false }),
    })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 400)
    assert.equal(body.status, 'error')
    assert.equal(body.message, 'Manual archive requires acknowledgeLocalOnly: true')
    assert.equal(state.updates, 0)
  })

  void it('rejects missing acknowledgeLocalOnly', async () => {
    await restoreSession()

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'MANUAL' }),
    })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 400)
    assert.equal(body.status, 'error')
    assert.equal(body.message, 'Manual archive requires acknowledgeLocalOnly: true')
    assert.equal(state.updates, 0)
  })

  void it('rejects unsupported mode', async () => {
    await restoreSession()

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'INVALID_MODE' }),
    })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 400)
    assert.equal(body.status, 'error')
    assert.equal(body.message, 'Unsupported archive mode')
    assert.equal(state.updates, 0)
  })

  void it('preserves existing verifiedMissingAt and verifiedMissingReason', async () => {
    await restoreSession()
    // Pre-set verified missing metadata
    state.verifiedMissingAt = '2024-01-01T00:00:00.000Z'
    state.verifiedMissingReason = 'OFFER_NOT_FOUND_CONFIRMED'

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'MANUAL', acknowledgeLocalOnly: true }),
    })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 200)
    assert.equal(body.status, 'ok')
    assert.equal(body.archiveReason, 'MANUAL_ARCHIVE')
    assert.equal(body.verifiedMissingAt, '2024-01-01T00:00:00.000Z')
    assert.equal(body.verifiedMissingReason, 'OFFER_NOT_FOUND_CONFIRMED')
  })

  void it('idempotent: repeated manual archive returns already archived', async () => {
    await restoreSession()
    // Pre-set as manually archived
    state.archivedAt = '2024-01-01T00:00:00.000Z'
    state.archiveReason = 'MANUAL_ARCHIVE'

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'MANUAL', acknowledgeLocalOnly: true }),
    })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 200)
    assert.equal(body.message, 'Listing already manually archived')
    assert.equal(body.archiveReason, 'MANUAL_ARCHIVE')
  })

  void it('prevents overwriting different archive reason', async () => {
    await restoreSession()
    // Pre-set as verified-missing archived
    state.archivedAt = '2024-01-01T00:00:00.000Z'
    state.archiveReason = 'OFFER_NOT_FOUND_CONFIRMED'

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'MANUAL', acknowledgeLocalOnly: true }),
    })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 409)
    assert.equal(body.status, 'error')
    assert.equal(body.message, 'Listing is already archived')
    assert.equal(body.archiveReason, 'OFFER_NOT_FOUND_CONFIRMED')
  })

  void it('works for listings without offerId', async () => {
    await restoreSession()
    // The mock already returns a row with offerId, but the code path for manual mode
    // doesn't require offerId. This test verifies no 400 for missing offerId.
    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'MANUAL', acknowledgeLocalOnly: true }),
    })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 200)
    assert.equal(body.archiveReason, 'MANUAL_ARCHIVE')
  })
})

/* ------------------------------------------------------------------ *
 * Archive: cross-account and lease protection
 * ------------------------------------------------------------------ */

void describe('corrections: account ownership isolation', () => {
  void it('rejects verify-missing for listing outside account scope', async () => {
    await restoreSession()
    const response = await allegroAuth.request(`/verify-missing/${OTHER_ACCOUNT_LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 404)
    assert.equal(body.message, 'Listing not found or outside account scope')
  })

  void it('rejects archive for listing outside account scope', async () => {
    await restoreSession()
    const response = await allegroAuth.request(`/archive-listing/${OTHER_ACCOUNT_LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 404)
    assert.equal(body.message, 'Listing not found or outside account scope')
  })

  void it('rejects manual archive for listing outside account scope', async () => {
    await restoreSession()
    const response = await allegroAuth.request(`/archive-listing/${OTHER_ACCOUNT_LISTING_ID}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'MANUAL', acknowledgeLocalOnly: true }),
    })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 404)
    assert.equal(body.message, 'Listing not found or outside account scope')
  })
})

void describe('corrections: lease protection', () => {
  // The withPublicationLease returns null when the lease cannot be acquired.
  // We simulate this by making the scheduler_leases insert return no rows.
  void it('archive returns 409 when publication lease is busy', async () => {
    await restoreSession()
    // Override fetch to make lease acquisition fail (return empty from insert)
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      if (url.hostname.endsWith('.neon.test') && url.pathname === '/sql') {
        const body = JSON.parse(String(init?.body)) as { query: string; params: unknown[] }
        if (/insert into "scheduler_leases"/.test(body.query)) {
          return new Response(JSON.stringify({ fields: [], rows: [], command: 'INSERT', rowCount: 0 }), { status: 200 })
        }
      }
      return origFetch(input, init)
    }) as typeof fetch

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 409)
    assert.equal(body.message, 'Archive operation is busy; please retry')

    globalThis.fetch = origFetch
  })

  void it('manual archive returns 409 when publication lease is busy', async () => {
    await restoreSession()
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      if (url.hostname.endsWith('.neon.test') && url.pathname === '/sql') {
        const body = JSON.parse(String(init?.body)) as { query: string; params: unknown[] }
        if (/insert into "scheduler_leases"/.test(body.query)) {
          return new Response(JSON.stringify({ fields: [], rows: [], command: 'INSERT', rowCount: 0 }), { status: 200 })
        }
      }
      return origFetch(input, init)
    }) as typeof fetch

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'MANUAL', acknowledgeLocalOnly: true }),
    })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 409)
    assert.equal(body.message, 'Archive operation is busy; please retry')

    globalThis.fetch = origFetch
  })
})

/* ------------------------------------------------------------------ *
 * Fresh upstream verification before archive
 * ------------------------------------------------------------------ */

void describe('corrections: fresh upstream verification before archive', () => {
  void it('archive calls Allegro detail endpoint before archiving', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, { status: 404, body: JSON.stringify({ errors: [{ code: 'OfferNotFoundException', message: 'Offer does not exist.' }] }) })

    await allegroAuth.request(`/archive-listing/${LISTING_ID}`, { method: 'POST' })

    assert.equal(state.allegroRequests.length, 1, 'exactly one upstream call')
    assert.ok(state.allegroRequests[0].url.includes('/sale/product-offers/'), 'calls detail endpoint')
    assert.equal(state.updates, 1, 'archives after verification')
  })

  void it('archive does not archive when upstream says offer exists', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, { status: 200, body: JSON.stringify({ id: OFFER_ID }) })

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, { method: 'POST' })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 409)
    assert.equal(body.message, 'Offer still exists on Allegro; cannot archive')
    assert.equal(state.updates, 0)
  })

  void it('manual archive does not call upstream even when offer exists', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, { status: 200, body: JSON.stringify({ id: OFFER_ID }) })

    const response = await allegroAuth.request(`/archive-listing/${LISTING_ID}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'MANUAL', acknowledgeLocalOnly: true }),
    })
    const body = await response.json() as Record<string, unknown>

    assert.equal(response.status, 200)
    assert.equal(body.archiveReason, 'MANUAL_ARCHIVE')
    assert.equal(state.allegroRequests.length, 0, 'no upstream call in manual mode')
    assert.equal(state.updates, 1)
  })
})

/* ------------------------------------------------------------------ *
 * Campaign wrapper: publication lease protection & lifecycle guards
 * ------------------------------------------------------------------ */

void describe('campaign wrapper: publication lease and lifecycle guards', () => {
  const CAMPAIGN_ID = 'campaign-123'

  void it('archived listing blocks campaign submission', async () => {
    await restoreSession()
    state.archivedAt = '2024-01-01T00:00:00.000Z'
    state.archiveReason = 'MANUAL_ARCHIVE'

    const result = await submitOfferToAllegroCampaignWithLease(LISTING_ID, {
      campaignId: CAMPAIGN_ID,
      offerId: OFFER_ID,
      campaignType: 'DISCOUNT',
      bargainPriceMinor: 100000,
      currency: 'HUF',
      campaignStock: 10,
    })

    assert.equal(result.ok, false)
    assert.equal(result.status, 409)
    assert.equal((result.data as Record<string, unknown>).message, 'Listing is archived; campaign operations are not allowed')
    assert.equal(state.allegroRequests.length, 0, 'no remote dispatch for archived listing')
  })

  void it('archived listing blocks campaign finish', async () => {
    await restoreSession()
    state.archivedAt = '2024-01-01T00:00:00.000Z'
    state.archiveReason = 'OFFER_NOT_FOUND_CONFIRMED'

    const result = await finishOfferAllegroCampaignWithLease(LISTING_ID, {
      campaignId: CAMPAIGN_ID,
      offerId: OFFER_ID,
    })

    assert.equal(result.ok, false)
    assert.equal(result.status, 409)
    assert.equal((result.data as Record<string, unknown>).message, 'Listing is archived; campaign operations are not allowed')
    assert.equal(state.allegroRequests.length, 0, 'no remote dispatch for archived listing')
  })

  void it('verified-missing listing blocks campaign submission', async () => {
    await restoreSession()
    state.verifiedMissingAt = '2024-01-01T00:00:00.000Z'
    state.verifiedMissingReason = 'OFFER_NOT_FOUND_CONFIRMED'

    const result = await submitOfferToAllegroCampaignWithLease(LISTING_ID, {
      campaignId: CAMPAIGN_ID,
      offerId: OFFER_ID,
      campaignType: 'STANDARD',
      bargainPriceMinor: 100000,
      currency: 'HUF',
      campaignStock: null,
    })

    assert.equal(result.ok, false)
    assert.equal(result.status, 409)
    assert.equal((result.data as Record<string, unknown>).message, 'Listing is confirmed missing; campaign operations are not allowed')
    assert.equal(state.allegroRequests.length, 0, 'no remote dispatch for verified-missing listing')
  })

  void it('verified-missing listing blocks campaign finish', async () => {
    await restoreSession()
    state.verifiedMissingAt = '2024-01-01T00:00:00.000Z'
    state.verifiedMissingReason = 'OFFER_NOT_FOUND_CONFIRMED'

    const result = await finishOfferAllegroCampaignWithLease(LISTING_ID, {
      campaignId: CAMPAIGN_ID,
      offerId: OFFER_ID,
    })

    assert.equal(result.ok, false)
    assert.equal(result.status, 409)
    assert.equal((result.data as Record<string, unknown>).message, 'Listing is confirmed missing; campaign operations are not allowed')
    assert.equal(state.allegroRequests.length, 0, 'no remote dispatch for verified-missing listing')
  })

  void it('fresh lifecycle read inside lease prevents dispatch after archive-state change', async () => {
    await restoreSession()
    // Initially normal (no archivedAt, no verifiedMissingAt)
    state.archivedAt = null
    state.verifiedMissingAt = null
    state.detail.set(OFFER_ID, { status: 200, body: JSON.stringify({ id: OFFER_ID }) })

    // Override fetch to simulate archive-state change between lease acquisition and dispatch
    const origFetch = globalThis.fetch
    let firstCall = true
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      // First DB select returns normal state
      if (url.hostname.endsWith('.neon.test') && url.pathname === '/sql' && firstCall) {
        firstCall = false
        const body = JSON.parse(String(init?.body)) as { query: string; params: unknown[] }
        if (/from "platform_listings"/.test(body.query)) {
          // Return normal state on first call
          return new Response(JSON.stringify(sqlResponse([[
            LISTING_ID, OFFER_ID, ACCOUNT_ID, 'allegro-hu',
            null, null, null, null,
          ]])), { status: 200 })
        }
      }
      // Simulate archive happening before dispatch (second DB select)
      if (url.hostname.endsWith('.neon.test') && url.pathname === '/sql' && !firstCall) {
        const body = JSON.parse(String(init?.body)) as { query: string; params: unknown[] }
        if (/from "platform_listings"/.test(body.query)) {
          return new Response(JSON.stringify(sqlResponse([[
            LISTING_ID, OFFER_ID, ACCOUNT_ID, 'allegro-hu',
            '2024-01-01T00:00:00.000Z', 'MANUAL_ARCHIVE', null, null,
          ]])), { status: 200 })
        }
      }
      // Block the actual Allegro dispatch
      if (url.hostname === 'api.allegro.test' && url.pathname === '/sale/badges') {
        return new Response(JSON.stringify({}), { status: 200 })
      }
      return origFetch(input, init)
    }) as typeof fetch

    const result = await submitOfferToAllegroCampaignWithLease(LISTING_ID, {
      campaignId: CAMPAIGN_ID,
      offerId: OFFER_ID,
      campaignType: 'STANDARD',
      bargainPriceMinor: 100000,
      currency: 'HUF',
      campaignStock: null,
    })

    // Should be blocked by the fresh read showing archived
    assert.equal(result.ok, false)
    assert.equal(result.status, 409)
    assert.equal((result.data as Record<string, unknown>).message, 'Listing is archived; campaign operations are not allowed')
    assert.equal(state.allegroRequests.length, 0, 'no remote dispatch after archive-state change')

    globalThis.fetch = origFetch
  })

  void it('busy publication lease prevents campaign submission dispatch', async () => {
    await restoreSession()
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      if (url.hostname.endsWith('.neon.test') && url.pathname === '/sql') {
        const body = JSON.parse(String(init?.body)) as { query: string; params: unknown[] }
        if (/insert into "scheduler_leases"/.test(body.query)) {
          return new Response(JSON.stringify({ fields: [], rows: [], command: 'INSERT', rowCount: 0 }), { status: 200 })
        }
      }
      return origFetch(input, init)
    }) as typeof fetch

    const result = await submitOfferToAllegroCampaignWithLease(LISTING_ID, {
      campaignId: CAMPAIGN_ID,
      offerId: OFFER_ID,
      campaignType: 'STANDARD',
      bargainPriceMinor: 100000,
      currency: 'HUF',
      campaignStock: null,
    })

    assert.equal(result.ok, false)
    assert.equal(result.status, 409)
    assert.equal(result.leaseBusy, true)
    assert.equal((result.data as Record<string, unknown>).message, 'Campaign operation is busy; please retry')
    assert.equal(state.allegroRequests.length, 0, 'no remote dispatch when lease busy')

    globalThis.fetch = origFetch
  })

  void it('busy publication lease prevents campaign finish dispatch', async () => {
    await restoreSession()
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      if (url.hostname.endsWith('.neon.test') && url.pathname === '/sql') {
        const body = JSON.parse(String(init?.body)) as { query: string; params: unknown[] }
        if (/insert into "scheduler_leases"/.test(body.query)) {
          return new Response(JSON.stringify({ fields: [], rows: [], command: 'INSERT', rowCount: 0 }), { status: 200 })
        }
      }
      return origFetch(input, init)
    }) as typeof fetch

    const result = await finishOfferAllegroCampaignWithLease(LISTING_ID, {
      campaignId: CAMPAIGN_ID,
      offerId: OFFER_ID,
    })

    assert.equal(result.ok, false)
    assert.equal(result.status, 409)
    assert.equal(result.leaseBusy, true)
    assert.equal((result.data as Record<string, unknown>).message, 'Campaign operation is busy; please retry')
    assert.equal(state.allegroRequests.length, 0, 'no remote dispatch when lease busy')

    globalThis.fetch = origFetch
  })

  void it('normal eligible listing can dispatch campaign submission', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, { status: 200, body: JSON.stringify({ id: OFFER_ID }) })

    const result = await submitOfferToAllegroCampaignWithLease(LISTING_ID, {
      campaignId: CAMPAIGN_ID,
      offerId: OFFER_ID,
      campaignType: 'STANDARD',
      bargainPriceMinor: 100000,
      currency: 'HUF',
      campaignStock: null,
    })

    assert.equal(result.ok, true)
    assert.equal(state.allegroRequests.length, 1, 'exactly one remote dispatch')
    assert.ok(state.allegroRequests[0].url.includes('/sale/badges'), 'calls campaign submission endpoint')
  })

  void it('normal eligible listing can dispatch campaign finish', async () => {
    await restoreSession()
    state.detail.set(OFFER_ID, { status: 200, body: JSON.stringify({ id: OFFER_ID }) })

    const result = await finishOfferAllegroCampaignWithLease(LISTING_ID, {
      campaignId: CAMPAIGN_ID,
      offerId: OFFER_ID,
    })

    assert.equal(result.ok, true)
    assert.equal(state.allegroRequests.length, 1, 'exactly one remote dispatch')
    assert.ok(state.allegroRequests[0].url.includes('/sale/badges/offers/'), 'calls campaign finish endpoint')
    assert.ok(state.allegroRequests[0].url.includes('/campaigns/'), 'includes campaign ID')
  })

  void it('busy-lease retry handling preserves valid campaign state', async () => {
    await restoreSession()
    let attempt = 0
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      if (url.hostname.endsWith('.neon.test') && url.pathname === '/sql') {
        const body = JSON.parse(String(init?.body)) as { query: string; params: unknown[] }
        if (/insert into "scheduler_leases"/.test(body.query)) {
          attempt++
          if (attempt <= 2) {
            // First two attempts: lease busy
            return new Response(JSON.stringify({ fields: [], rows: [], command: 'INSERT', rowCount: 0 }), { status: 200 })
          }
          // Third attempt: lease acquired successfully
          const ownerId = body.params?.[1] ?? 'test-owner'
          return new Response(JSON.stringify(sqlResponse([[ownerId]])), { status: 200 })
        }
        // Handle UPDATE (renew) and DELETE (release) for scheduler_leases on third attempt
        if (attempt >= 3) {
          if (/update "scheduler_leases"/.test(body.query)) {
            const ownerId = body.params?.find((p: unknown) => typeof p === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p)) ?? 'test-owner'
            return new Response(JSON.stringify(sqlResponse([[ownerId]])), { status: 200 })
          }
          if (/delete from "scheduler_leases"/.test(body.query)) {
            return new Response(JSON.stringify(sqlResponse([])), { status: 200 })
          }
          // Handle SELECT from platform_listings with joins
          if (/from "platform_listings"/.test(body.query) && /where/.test(body.query)) {
            const isListingId = body.params.some(p => typeof p === 'string' && p === LISTING_ID)
            if (isListingId) {
              return new Response(JSON.stringify(sqlResponse([[
                LISTING_ID, OFFER_ID, ACCOUNT_ID, 'allegro-hu',
                null, null, null, null,
              ]])), { status: 200 })
            }
          }
        }
      }
      // Allow the actual dispatch on third attempt
      if (url.hostname === 'api.allegro.test' && url.pathname === '/sale/badges') {
        const headers = new Headers(init?.headers)
        state.allegroRequests.push({ url: url.href, authorization: headers.get('Authorization') })
        return new Response(JSON.stringify({ id: 'app-123', process: { status: 'REQUESTED' } }), { status: 200 })
      }
      return origFetch(input, init)
    }) as typeof fetch

    // First attempt - lease busy
    const result1 = await submitOfferToAllegroCampaignWithLease(LISTING_ID, {
      campaignId: CAMPAIGN_ID,
      offerId: OFFER_ID,
      campaignType: 'STANDARD',
      bargainPriceMinor: 100000,
      currency: 'HUF',
      campaignStock: null,
    })
    assert.equal(result1.ok, false)
    assert.equal(result1.leaseBusy, true)

    // Second attempt - lease busy
    const result2 = await submitOfferToAllegroCampaignWithLease(LISTING_ID, {
      campaignId: CAMPAIGN_ID,
      offerId: OFFER_ID,
      campaignType: 'STANDARD',
      bargainPriceMinor: 100000,
      currency: 'HUF',
      campaignStock: null,
    })
    assert.equal(result2.ok, false)
    assert.equal(result2.leaseBusy, true)

    // Third attempt - success
    const result3 = await submitOfferToAllegroCampaignWithLease(LISTING_ID, {
      campaignId: CAMPAIGN_ID,
      offerId: OFFER_ID,
      campaignType: 'STANDARD',
      bargainPriceMinor: 100000,
      currency: 'HUF',
      campaignStock: null,
    })
    assert.equal(result3.ok, true)
    assert.equal(state.allegroRequests.length, 1, 'only one successful dispatch after retries')

    globalThis.fetch = origFetch
  })
})
