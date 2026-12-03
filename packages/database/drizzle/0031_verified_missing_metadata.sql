-- Verified missing metadata for platform_listings.
-- Additive only. Existing rows keep NULL verified_missing_at.
--
-- verified_missing_at: when the listing was confirmed remotely missing
--   (HTTP 404 + OfferNotFoundException) but not yet archived.
-- verified_missing_reason: standardized reason, e.g. OFFER_NOT_FOUND_CONFIRMED.
--
-- A listing with verified_missing_at IS NOT NULL AND archived_at IS NULL
-- is blocked from stock, price, and publication mutations until archived
-- or revalidated.

ALTER TABLE platform_listings
  ADD COLUMN verified_missing_at timestamptz,
  ADD COLUMN verified_missing_reason text;
