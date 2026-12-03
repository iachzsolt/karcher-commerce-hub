-- Archive support for platform_listings.
--
-- Additive only. Existing rows keep NULL archived_at (not archived). The
-- migration performs no backfill and no data deletion.
--
-- archived_at: when the listing was soft-archived (NULL = active).
-- archive_reason: standardized reason, e.g. OFFER_NOT_FOUND_CONFIRMED.
--
-- A partial index on archived_at (non-null only) supports fast lookups of
-- archived listings without scanning the whole table.

ALTER TABLE platform_listings
  ADD COLUMN archived_at timestamptz,
  ADD COLUMN archive_reason text;

CREATE INDEX platform_listings_archived_index ON platform_listings (archived_at) WHERE archived_at IS NOT NULL;
