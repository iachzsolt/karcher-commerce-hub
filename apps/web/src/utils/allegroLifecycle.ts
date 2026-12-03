/*
 * Allegro listing lifecycle helpers.
 *
 * Derives local lifecycle state from listing metadata fields.
 * These functions are pure and browser-agnostic, suitable for unit testing.
 */

export type ListingLifecycleState = 'ARCHIVED' | 'CONFIRMED_MISSING' | 'NORMAL'

export interface HasLifecycleMetadata {
  archivedAt: string | null
  archiveReason: string | null
  verifiedMissingAt: string | null
  verifiedMissingReason: string | null
}

/**
 * Derives the local lifecycle state of a listing.
 *
 * - ARCHIVED: the listing has been soft-archived (archivedAt is set)
 * - CONFIRMED_MISSING: the offer was verified as remotely missing
 *   (verifiedMissingAt is set) but the listing has not been archived
 * - NORMAL: neither archived nor confirmed missing
 */
export function getListingLifecycleState(
  listing: HasLifecycleMetadata,
): ListingLifecycleState {
  if (listing.archivedAt !== null) {
    return 'ARCHIVED'
  }
  if (listing.verifiedMissingAt !== null) {
    return 'CONFIRMED_MISSING'
  }
  return 'NORMAL'
}

export function isListingArchived(listing: HasLifecycleMetadata) {
  return listing.archivedAt !== null
}

export function isListingConfirmedMissing(listing: HasLifecycleMetadata) {
  return listing.verifiedMissingAt !== null && listing.archivedAt === null
}

export function isMutationBlocked(listing: HasLifecycleMetadata) {
  return listing.archivedAt !== null || listing.verifiedMissingAt !== null
}
