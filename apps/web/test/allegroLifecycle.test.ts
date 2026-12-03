/*
 * Allegro listing lifecycle tests.
 *
 * Tests the pure lifecycle helper functions:
 * - getListingLifecycleState
 * - isListingArchived
 * - isListingConfirmedMissing
 * - isMutationBlocked
 *
 * Runs under plain node:test; no browser APIs required.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  getListingLifecycleState,
  isListingArchived,
  isListingConfirmedMissing,
  isMutationBlocked,
} from '../src/utils/allegroLifecycle.ts'

function listing(overrides: Partial<{
  archivedAt: string | null
  archiveReason: string | null
  verifiedMissingAt: string | null
  verifiedMissingReason: string | null
}> = {}): Record<string, unknown> {
  return {
    archivedAt: overrides.archivedAt ?? null,
    archiveReason: overrides.archiveReason ?? null,
    verifiedMissingAt: overrides.verifiedMissingAt ?? null,
    verifiedMissingReason: overrides.verifiedMissingReason ?? null,
    ...overrides,
  }
}

describe('getListingLifecycleState', () => {
  it('returns NORMAL for a listing without lifecycle metadata', () => {
    assert.equal(getListingLifecycleState(listing()), 'NORMAL')
  })

  it('returns ARCHIVED when archivedAt is set', () => {
    const result = getListingLifecycleState(
      listing({ archivedAt: '2026-11-01T10:00:00Z' }),
    )
    assert.equal(result, 'ARCHIVED')
  })

  it('returns CONFIRMED_MISSING when verifiedMissingAt is set but archivedAt is null', () => {
    const result = getListingLifecycleState(
      listing({ verifiedMissingAt: '2026-11-01T10:00:00Z' }),
    )
    assert.equal(result, 'CONFIRMED_MISSING')
  })

  it('returns ARCHIVED (not CONFIRMED_MISSING) when both are set', () => {
    const result = getListingLifecycleState(
      listing({
        archivedAt: '2026-11-01T10:00:00Z',
        verifiedMissingAt: '2026-10-31T10:00:00Z',
      }),
    )
    assert.equal(result, 'ARCHIVED')
  })
})

describe('isListingArchived', () => {
  it('returns false for a normal listing', () => {
    assert.equal(isListingArchived(listing()), false)
  })

  it('returns true when archivedAt is set', () => {
    assert.equal(
      isListingArchived(listing({ archivedAt: '2026-11-01T10:00:00Z' })),
      true,
    )
  })

  it('returns false when only verifiedMissingAt is set', () => {
    assert.equal(
      isListingArchived(listing({ verifiedMissingAt: '2026-11-01T10:00:00Z' })),
      false,
    )
  })
})

describe('isListingConfirmedMissing', () => {
  it('returns false for a normal listing', () => {
    assert.equal(isListingConfirmedMissing(listing()), false)
  })

  it('returns true when verifiedMissingAt is set but archivedAt is null', () => {
    assert.equal(
      isListingConfirmedMissing(
        listing({ verifiedMissingAt: '2026-11-01T10:00:00Z' }),
      ),
      true,
    )
  })

  it('returns false when archivedAt is set (even if verifiedMissingAt is set)', () => {
    assert.equal(
      isListingConfirmedMissing(
        listing({
          archivedAt: '2026-11-01T10:00:00Z',
          verifiedMissingAt: '2026-10-31T10:00:00Z',
        }),
      ),
      false,
    )
  })

  it('returns false when only archivedAt is set', () => {
    assert.equal(
      isListingConfirmedMissing(
        listing({ archivedAt: '2026-11-01T10:00:00Z' }),
      ),
      false,
    )
  })
})

describe('isMutationBlocked', () => {
  it('returns false for a normal listing', () => {
    assert.equal(isMutationBlocked(listing()), false)
  })

  it('returns true when archivedAt is set', () => {
    assert.equal(
      isMutationBlocked(listing({ archivedAt: '2026-11-01T10:00:00Z' })),
      true,
    )
  })

  it('returns true when verifiedMissingAt is set', () => {
    assert.equal(
      isMutationBlocked(listing({ verifiedMissingAt: '2026-11-01T10:00:00Z' })),
      true,
    )
  })

  it('returns true when both are set', () => {
    assert.equal(
      isMutationBlocked(
        listing({
          archivedAt: '2026-11-01T10:00:00Z',
          verifiedMissingAt: '2026-10-31T10:00:00Z',
        }),
      ),
      true,
    )
  })
})
