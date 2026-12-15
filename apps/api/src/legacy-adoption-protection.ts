/*
 * E2.5 hardening: adoption-specific END protection (shared SQL fragments, constants only, never user input).
 *
 * A listing is in the "adoption phase" while its newest adoption/revert event is a LEGACY_OWNERSHIP_ADOPTED event, its
 * CURRENT publication intent is AUTOMATIC and was created at/after that adoption (the adopted intent itself, or any
 * AUTOMATIC intent derived from it by beginAutomaticEndIntent / revertAutomaticEndIntent, which replace the intent id
 * and record no link), and nothing has ended the phase since: no genuine task-confirmed ownership event
 * (OWNERSHIP / AUTOMATIC_END_CONFIRMED) and no PUBLICATION_INTENT (manual save) event after the adoption.
 * Only inside that phase is an automatic END additionally refused while a protecting campaign or an enabled, unended
 * price schedule (covering now OR future, the same predicate as adoption eligibility) exists. Listings that were never
 * adopted, reverted adoptions and ended phases are unaffected. Over-protection is possible by design (fail closed):
 * e.g. a manual intent written by a writer that leaves no journal event keeps the phase open; it only blocks END while a
 * campaign/promo exists.
 */
import { listingHasProtectingCampaignSql } from './campaign-protection.js'

export const ADOPTION_EVENT_TYPE = 'LEGACY_OWNERSHIP_ADOPTED'
export const ADOPTION_REVERT_EVENT_TYPE = 'LEGACY_OWNERSHIP_ADOPTION_REVERTED'
export const ADOPTION_PROTECTION_REASON = 'ADOPTION_PROTECTION'

/** Count of enabled price schedules that have not ended (covering now or still to come). `d` = desired-state alias. */
export const unendedScheduleCountSql = (d: string, now: string) => `(
  select count(*)::int from listing_price_schedules lps where lps.listing_id = ${d}.listing_id and lps.enabled = true
    and (lps.valid_to is null or lps.valid_to >= ${now})
)`

/** Boolean: the row `d` is in the adoption phase (see the module comment). */
export const adoptionPhaseSql = (d: string) => `exists (
  select 1 from allegro_change_events ad
  where ad.listing_id = ${d}.listing_id and ad.event_type = '${ADOPTION_EVENT_TYPE}'
    and ad.id = (select a2.id from allegro_change_events a2 where a2.listing_id = ${d}.listing_id
      and a2.event_type in ('${ADOPTION_EVENT_TYPE}', '${ADOPTION_REVERT_EVENT_TYPE}') order by a2.occurred_at desc, a2.id desc limit 1)
    and ${d}.publication_intent_source = 'AUTOMATIC' and ${d}.publication_intent_id is not null
    and ${d}.publication_intent_at >= ad.occurred_at
    and not exists (select 1 from allegro_change_events o where o.listing_id = ${d}.listing_id and o.occurred_at > ad.occurred_at
      and ((o.event_type = 'OWNERSHIP' and o.metadata_json::jsonb ->> 'reason' = 'AUTOMATIC_END_CONFIRMED') or o.event_type = 'PUBLICATION_INTENT'))
)`

/** Boolean: in the adoption phase AND a protecting campaign or unended schedule exists. */
export const adoptionProtectedSql = (d: string, listingIdExpr: string, now: string) => `(
  ${adoptionPhaseSql(d)}
  and (${listingHasProtectingCampaignSql(listingIdExpr)} or ${unendedScheduleCountSql(d, now)} > 0)
)`
