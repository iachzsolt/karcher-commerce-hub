-- Partial composite index for publication/stock journal lookups.
--
-- Additive only. No data is changed. Supports the bounded latest-command
-- reads in allegro-stock-ownership.ts (listing_id + event_type ordered by
-- occurred_at desc, id desc) and the atomic evidence checks in
-- allegro-publication-intent.ts / allegro-stock-ownership.ts, without
-- indexing unrelated event types.

CREATE INDEX allegro_change_events_listing_journal_index
  ON allegro_change_events (listing_id, event_type, occurred_at DESC, id DESC)
  WHERE event_type IN ('PUBLICATION_OPERATION', 'STOCK_OPERATION');
