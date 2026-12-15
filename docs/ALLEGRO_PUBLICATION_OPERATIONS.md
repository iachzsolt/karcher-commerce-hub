# Guarded Allegro publication operations

## Scope and rollout

All explicit publication commands in this repository are dispatched by
`executeAllegroPublicationTarget` through `executePublicationOperation`.
The existing `POST /auth/allegro/push-status/:listingId` route delegates to it;
row sync, bulk sync and inventory automation already use that route. A future
approved one-time runner can call the same function with an exact target and
`{ confirm: true, expectedIntentVersion }` remediation options. No new public
remediation endpoint or automatic END job has been added.

**Local implementation is not a production rollout.** Old deployed writers do
not honor these leases. A production remediation must wait for approval and a
guarded-writer rollout (or an explicitly controlled quiescent environment).
Never assume a newly created local-script lease protects against old production
writers. The ten-offer audit manifest remains the fixed remediation scope;
matching and 404 offers must not be added.

## Durable lease and command journal (no migration)

Existing `scheduler_leases` holds:

`allegro-publication:<accountId>:<listingId>:<offerId>`

- Atomic INSERT / conditional conflict UPDATE, only when the old lease expired.
- Unique owner UUID and **120-second TTL**, using the database clock.
- Ownership assertion/renewal before each bounded remote call and before send.
- Renewal cannot reclaim an expired lease; that holder must stop.
- Owner-qualified deletion in `finally`, including failure/timeout paths.
- Expiry recovers a killed runtime or failed release; another listing is independent.

Lease release after timeout must not authorize another publication command.
Append-only `allegro_change_events` records command IDs before dispatch:
ATTEMPTED, PENDING, SUCCESS, FAILED, or CANCELLED_BEFORE_SEND. Any nonterminal or
unknown command state is recovered by GET/polling the existing command, never
blindly resubmitted. Ambiguous network/server responses retain the command ID.
Recorded legacy inventory publication PENDING/in-progress results also block a
new dispatch; they are not treated as evidence that no operation is running.
An indefinitely unverifiable command needs operator investigation, not automatic
redispatch; the database lease itself is still recoverable and is not a permanent
lock. Existing pre-rollout commands have no retrospective journal.

## Execution and safety

Local account/environment/marketplace scope, exact listing/offer mapping and the
complete desired-state intent snapshot are rechecked. Remediation is END-only
and also rejects inactive products, duplicate SKUs, fresh UI changes and any
unresolved local campaign ownership. Remote badges must be absent or terminal.
After that badge read, remediation performs another authoritative offer GET
before dispatch; an already-ended offer is an ALREADY_FIXED no-op.

Normal explicit actions retain the existing campaign/business decision flow;
strict remediation adds campaign exclusions without editing any campaign state.
All existing Allegro environment/write-safety guards remain in place.

Fresh (<15 minutes) matching publication observations may short-circuit only
without unresolved journal work. Stale matching snapshots require authoritative
GET, so cached ENDED/INACTIVE can no longer conceal a live ACTIVE offer from an
explicit END. Existing ACTIVATING state does not cause duplicate ACTIVATE.

Exactly one publication PUT is submitted. Verification uses at most six
authoritative observations with five-second waits; each remote request has a
ten-second timeout (network/DB time is additional). Task status alone is not
successful publication verification. Outcomes: FIXED, ALREADY_FIXED,
PENDING_TIMEOUT, FAILED, SKIPPED_SAFETY, REMOTE_UNAVAILABLE.

## Local persistence and audit

The publication-only persister updates only remote `publication_status` and
`updated_at` from an actual offer GET. It does not change stock, price, locks,
auto-pause, desired intent, schedules, or campaigns. Full-observation
`last_synced_at` is intentionally not advanced: stock/price were not persisted.
The listing response exposes `publicationObservedAt` separately for freshness.

Detected cached-inactive → authoritative-ACTIVE transitions with desired INACTIVE
produce an atomic EXTERNAL_REACTIVATION audit event. This identifies a divergence,
not the actor that caused it. Publication intent saves now record old/new intent
atomically with their existing explicit-user takeover behavior. The pre-existing
manual intent action still clears auto-pause; remediation never invokes it.

Audit kinds distinguish intent saved, write attempted, authoritative already-match,
fresh cached-match, pending, success, failure, safety skips, and external
reactivation. Command events include account, offer and command IDs. They use the
existing change-event retention policy; no permanent campaign/history rewrite.

## Background freshness

The offers page also selects apparently compliant inactive listings with publication
observations at least 15 minutes old. It retains the existing five-candidate/minute
limit, per-listing cooldown and foreground-operation exclusions. New compliant
inactive reads use `publicationOnly: true` on `/reconcile-listings`, take the same
publication lease, and persist publication only. No END is sent from freshness.
There is no full-catalog scan on every page load. A row refresh remains available
for these stale apparently compliant rows.

## Verification boundary

Tests use fake remote adapters and lease stores; SQL tests inspect the production
guards and allowed columns. SQL planning can be checked with EXPLAIN (never
EXPLAIN ANALYZE). No live END is necessary to validate the code. Production
revalidation before approval consists only of SELECT and direct Allegro GETs;
it must not acquire a production lease, call sync/reconciliation routes, or
persist observations.

## Durable publication intent and auto-pause ownership (migration 0029)

`listing_desired_states` stores who decided the current publication intent:
`publication_intent_source` (`AUTOMATIC` | `MANUAL` | `NULL`),
`publication_intent_id` and `publication_intent_at`. A CHECK constraint allows
only those values and requires all three to be set together or all NULL.
`updated_by` is not ownership evidence: the inventory desired-stock writer
overwrites it on every run.

Writers:

| Writer | Intent |
|---|---|
| Inventory END (`beginAutomaticEndIntent`) | `AUTOMATIC`, CAS; a pending automatic END keeps its id |
| Inventory reactivation (`beginAutomaticActivateIntent`) | `AUTOMATIC`, CAS |
| Revert of a never-effective automatic END | new `AUTOMATIC` (ACTIVE), CAS, refused while a command is unresolved |
| Ownership confirmation / ownership release | keeps the intent (advances `publication_intent_at`) |
| Repeated pending automatic END / activation | keeps id and time: a read, not a write |
| `savePublicationIntent` (UI) | always a new `MANUAL`, also for the same status |
| ACCEPT (publication changed), DISCARD (publication changed), stock-edit takeover | new `MANUAL` |
| Stock-only, price-only, lock and automation toggles, stock-/price-only DISCARD | untouched (they do not write the status column) |
| Any other writer that writes `desired_publication_status` or `stock_auto_paused` (even with the same value) without a new intent | trigger clears the intent to `NULL` (fail closed) |

The guard trigger is `BEFORE UPDATE OF desired_publication_status,
stock_auto_paused`: it fires whenever an UPDATE lists one of these columns, also
for an unchanged value, so a same-value manual decision by an unaware writer
(for example the previous application version after a rollback) can never leave
an automatic intent in place.

Ownership classes: `CONFIRMED_AUTOMATIC` (auto-paused, AUTOMATIC intent),
`LEGACY_AUTO_PAUSED` (auto-paused, no intent: previous behavior, no new
privileges), `PENDING_AUTOMATIC` (desired INACTIVE by an AUTOMATIC intent, not
yet proven), `MANUAL`, `UNRESOLVED` (desired INACTIVE without intent; treated
like manual and never claimed).

`stock_auto_paused` becomes `true` only in `confirmAutomaticEndOwnership`, one
atomic statement that requires:

- the same AUTOMATIC intent, desired INACTIVE, not yet auto-paused;
- the listing in the session account, environment and `allegro-hu`;
- a persisted ENDED/INACTIVE observation no older than 15 minutes (the same
  window as the publication operation's cached match);
- a journal END command created for exactly this intent (`ATTEMPTED` with this
  `intentId`, after the intent was recorded) and a `SUCCESS` of the same command
  for this listing, offer and account whose `commandEvidence` is
  `ALLEGRO_TASK_SUCCESS`, i.e. Allegro's own task report says this command
  succeeded for this offer.

A matching remote state proves the publication goal, not that our command
caused it (manual END in Allegro, sell-out, another system). The publication
operation therefore journals `SUCCESS` with `commandEvidence =
REMOTE_STATE_ONLY` when the task report does not confirm the command; a lagging
task report is re-checked read-only within the bounded window first. Such a
`SUCCESS` closes the command (no resend) but never confers ownership: the
listing stays `PENDING_AUTOMATIC` and is reported `OWNERSHIP_UNRESOLVED` until
an operator decides. HTTP 202/PENDING, `ALREADY_FIXED` without a command, an
ENDED observation alone, a stale observation or evidence of another intent
never confirm ownership. A pending automatic intent is read back on later runs
and confirmed only from that evidence.

Publication journal: every command audit carries the command's own `intentId`.
Unresolved commands are never resent and never replaced by a new command id.
Task lookups distinguish `TASK_NOT_FOUND`, `TASK_PENDING`, `RATE_LIMITED`,
`AUTH_FAILED`, `UPSTREAM_ERROR`, `TIMEOUT`, `REQUEST_FAILED` and
`DISPATCH_AMBIGUOUS`; after bounded verification the result and the PENDING
audit carry a diagnostic (command id, intent id, command age, upstream status,
sanitized Allegro errors, operator hint). Automatic replay is excluded: Allegro
documents PUT idempotency only as a general guideline, not as the contract of
`offer-publication-commands`.

### Deployment order

1. Pause automation (scheduler switches off) and wait until no inventory slice
   holds its lease.
2. Apply `0029_publication_intent.sql` manually to Neon in ONE transaction with
   a lock timeout. The file has no statement breakpoints and is not
   idempotent; one transaction makes it all-or-nothing:

   ```sql
   BEGIN;
   SET LOCAL lock_timeout = '5s';
   SET LOCAL statement_timeout = '60s';
   -- contents of packages/database/drizzle/0029_publication_intent.sql
   COMMIT;
   ```

   Locks: `ADD COLUMN` (nullable, no default) is metadata-only; each
   `ADD CONSTRAINT ... CHECK` validates the table under ACCESS EXCLUSIVE (all
   values NULL, one fast scan); `CREATE TRIGGER` takes SHARE ROW EXCLUSIVE.
   Expected duration: well under a second. If the lock timeout fires, nothing
   is applied; retry later.
3. Verify read-only: the three columns, both constraints and the trigger exist,
   and every row has a NULL intent.
4. Deploy the API. The new code selects the new columns, so it must not run
   before the migration. The previous code keeps working with the migration
   applied.
5. Re-enable automation and watch `OWNERSHIP_UNRESOLVED`, `PENDING`,
   `PUBLICATION_COMMAND_UNRESOLVED` and the diagnostic `taskState` values.

### Rollback runbook (keeps all intent data)

Schema compatibility is not behavioral safety. With the migration in place the
previous application version runs, but:

- it does not know `PENDING_AUTOMATIC`: a desired INACTIVE row that is not
  auto-paused looks manual to it, so it neither retries an automatic END that
  has not taken effect (an ACTIVE offer at zero target stays ACTIVE) nor
  reactivates the offer when stock returns;
- its publication writers set no intent, so the guard trigger clears the intent
  of every row they write (fail closed: after a re-deploy those rows are
  `UNRESOLVED` or `LEGACY_AUTO_PAUSED`, never automatic);
- its 202 path sets `stock_auto_paused` without evidence (its old behavior).

Steps:

1. Pause automation.
2. Record the intents before any old-version write can clear them (read-only
   export; an additive copy table only with explicit approval):

   ```sql
   SELECT d.listing_id, pl.external_listing_id, d.desired_publication_status,
          d.stock_auto_paused, d.publication_intent_source, d.publication_intent_id,
          d.publication_intent_at, r.publication_status, r.updated_at
   FROM listing_desired_states d
   JOIN platform_listings pl ON pl.id = d.listing_id
   LEFT JOIN listing_remote_states r ON r.listing_id = d.listing_id
   WHERE d.publication_intent_id IS NOT NULL
   ORDER BY d.publication_intent_at;
   ```

3. Resolve pending automatic ENDs that the old version would treat as manual
   (`publication_intent_source = 'AUTOMATIC'`, `desired_publication_status =
   'INACTIVE'`, `stock_auto_paused = false`): for each offer still ACTIVE,
   check its latest `PUBLICATION_OPERATION` journal entry and the offer in
   Allegro, then decide manually (END or ACTIVE). Never resend a command id.
4. Redeploy the previous API build. Do not drop the columns, constraints or
   trigger, and do not update or delete intent rows.
5. Re-enable automation only after step 3.
6. A later re-deploy of the new version needs no data step: rows touched by the
   old version are `UNRESOLVED`/`LEGACY_AUTO_PAUSED`, and old `SUCCESS` entries
   carry no `commandEvidence`, so they never confer ownership.

Removing the schema is not part of a rollback: it would destroy the recorded
intents.

### PostgreSQL behavioral tests (PGlite)

`apps/api/test/support/postgres.ts` creates an in-process PostgreSQL
(`@electric-sql/pglite`, development dependency only, never imported by
runtime code) and applies every repository migration in journal order.
`test/*.pg.test.ts` run real SQL: constraints, the trigger, CAS statements and
the publication journal. Limitations: one connection, so concurrency is tested
as serialized interleavings rather than parallel sessions (row-lock waits and
READ COMMITTED re-evaluation of concurrent UPDATEs are not exercised); PGlite's
PostgreSQL major version can differ from Neon's; queries go through drizzle's
PGlite driver instead of the Neon HTTP driver.

### Stuck publication command recovery (E2.4): operational rules

`POST /auth/allegro/publication-command-recovery` (admin only, dry run by default) closes a stuck
publication command with a distinct terminal journal row (`RESOLVED_REMOTE_STATE_ONLY`, or
`SUCCESS`/`FAILED` when Allegro's task report proves it). Its guarded write is a two-statement
transaction (`database.batch`, READ COMMITTED): statement 1 locks the lease row and then the
desired-state row, statement 2 re-validates lease, scope, desired version and the latest journal row
on a fresh snapshot and inserts. That makes it safe against every writer that takes the lease. It
cannot protect against a writer that bypasses the lease, hence these rules:

1. No pre-S2b build (any build before the fenced journal writer) may be running while confirm is
   enabled. Drain old instances and in-flight publication operations first.
2. Confirm stays unavailable until that is verified (see the checks below). Dry run is read-only
   and always safe.
3. Roll back only with the compat build (`rollback-compat.patch`: the new terminal state is
   recognized, nothing else changes), never plain b1ce4a8.
4. No manual SQL that inserts `PUBLICATION_OPERATION` rows or touches `scheduler_leases` for
   `allegro-publication:*` leases.
5. Every future writer of command-carrying `PUBLICATION_OPERATION` rows must use
   `recordPublicationCommandAuditFenced` (or a lease-guarded statement); `recordPublicationAudit`
   throws for command events.

Read-only verification before enabling confirm (and again after each deploy):

```sql
-- 1. no live publication lease (a live row means an executor or recovery is running right now)
select name, owner_id, locked_until from scheduler_leases
where name like 'allegro-publication:%' and locked_until > now();

-- 2. no command row written by unfenced code since the fenced build was deployed
--    (:deployed_at = time the fenced build went live). Recovery/revert rows have their own source.
select id, listing_id, new_value, occurred_at from allegro_change_events
where event_type = 'PUBLICATION_OPERATION' and source = 'COMMERCE_HUB_PUBLICATION'
  and metadata_json::jsonb ->> 'commandId' is not null
  and coalesce(metadata_json::jsonb ->> 'fenced', 'false') <> 'true'
  and occurred_at > :deployed_at;
```

Both must return no rows. The `fenced: true` marker is written by every executor command row since
S3B. Deno Deploy's documentation does not state how long an old deployment keeps serving after a new
one is promoted, so absence of unfenced rows over a period longer than the longest publication
operation (plus the 120 s lease) is the practical evidence; an unprovable drain blocks enabling
confirm. There is no existing environment-free kill switch for the route; propose a default-off
confirm flag before S4 (not added without approval).

#### Confirm switch and S4 preflight (E2.4)

Confirm is off unless `COMMERCE_HUB_PUBLICATION_RECOVERY_CONFIRM_ENABLED` is exactly `true`
(default `false`; see docs/DEPLOYMENT.md). Recovery's two-statement transactions use a dedicated
READ COMMITTED client (`apps/api/src/recovery-database.ts`); the shared `createDatabase` client is
unchanged. Preflight, in order:

1. Deploy with the flag off (or unset). Note the deploy time (Deno Deploy dashboard; the API has no
   build/commit marker: `/` only returns `version: 0.1.0`).
2. Pause everything that can write `PUBLICATION_OPERATION` rows (executor paths): the data-connection
   inventory automation (`COMMERCE_HUB_DATA_CONNECTION_SCHEDULES_ENABLED`, already off) and any manual
   inventory refresh run, because stale zero-stock recovery and publication intents dispatch END/ACTIVATE
   through the executor; and no manual `/push-status` use. Price schedules
   (`COMMERCE_HUB_PRICE_SCHEDULES_ENABLED`), campaign automation (`COMMERCE_HUB_CAMPAIGN_AUTOMATION_ENABLED`)
   and catalog sync do not write the publication journal themselves; keep them as they are, but the
   whole scheduler layer (`COMMERCE_HUB_SCHEDULERS_ENABLED`, `COMMERCE_HUB_DENO_CRON_ENABLED`) is the
   simplest single pause. No manual operations during the window.
3. Run the two read-only checks of the previous section at deploy+5, +15 and +30 minutes: no live
   `allegro-publication:*` lease, and no command row from source `COMMERCE_HUB_PUBLICATION` without
   `fenced: true` since the deploy time.
4. Observation window: at least 30 minutes after deploy. Basis: lease 120 s (`PUBLICATION_LEASE_MS`), executor
   verify loop up to ~42 s, 10 s per Allegro call, so one old operation ends within ~3-4 minutes; the window
   is ~8x that and covers two 15-minute cron cycles, so a surviving old scheduled instance would have had
   at least one chance to write.
5. Only then set the flag to `true` for the pilot (one item per confirm), and set it back to `false`.
6. Rollback: the compat build (`rollback-compat.patch`), never plain b1ce4a8; set the flag to `false` first.

Absence of unfenced rows is evidence, not proof, that old instances have ended: an old isolate that
simply made no write during the window would look identical.

## Legacy ownership adoption (E2.5)

Problem: a row with `stock_auto_paused = true` and a NULL publication intent (paused by pre-0029 automation or an
intent-unaware writer) whose offer is ACTIVE with stock target 0 cannot be handled by any automation path
(`beginAutomaticEndIntent` needs `stock_auto_paused = false`; E2.2 needs an AUTOMATIC intent with ACTIVATE evidence).

Tool: `POST /auth/allegro/legacy-ownership-adoption` (admin only, dry run by default, `legacy-ownership-adoption*.ts`).
- Dry run: up to 5 explicit listings, GET only, writes nothing, returns the verdict, every failing predicate and the
  binding (`expectedDesiredVersion`, `expectedImportRunId`) that confirm must echo.
- Confirm: exactly 1 listing, only with `COMMERCE_HUB_LEGACY_ADOPTION_CONFIRM_ENABLED=true`, and only with
  `operatorAttestation: true` plus a reason (<= 500 characters). The attestation means: the administrator reviewed the
  listing and authorises its prospective return to automatic inventory management. It does not claim historical ownership,
  does not prove the absence of manual intervention and is not a force; every predicate stays mandatory.
- Write: one two-statement READ COMMITTED transaction under the publication lease (lease row, then desired row, then a
  fresh-snapshot re-check of all predicates): `stock_auto_paused` true -> false, NULL intent -> a new AUTOMATIC intent, and
  one `LEGACY_OWNERSHIP_ADOPTED` event (previous/new state, operator from the server auth context, attestation, offer,
  account, environment, inventory connection, import run, source stock, remote observations, journal evidence,
  protection checks, row versions). Nothing is dispatched; prices and locks are untouched.
- Predicates include: legacy NULL intent, desired ACTIVE with stock 0, `updated_by = COMMERCE_HUB_INVENTORY`, no stock
  lock, live GET ACTIVE (<= 120 s), persisted remote ACTIVE (<= 15 min), latest import equal to the reviewed run
  (E2.2 freshness), no positive source stock, exactly one active INVENTORY connection (`MULTIPLE_INVENTORY_CONNECTIONS`
  otherwise), no unresolved publication/stock/legacy-sync command, no manual-intent journal evidence, no unknown journal
  source, no protecting campaign, no enabled unended price schedule (covering now or future), no duplicates.
- Historical audit limitation: the accept, discard and ownership-takeover writers set a MANUAL intent without a journal
  event, so the journal cannot prove that no manual decision ever existed. The attestation and `updated_by` are the only
  mitigation.
- The END that follows needs a separate approval (a normal inventory run). In the adoption phase (newest adoption event,
  current intent AUTOMATIC and created after it, no task-confirmed ownership or manual-intent event since) the automatic END
  is refused while a protecting campaign or an unended price schedule exists: in `beginAutomaticEndIntent` and, as
  `ADOPTION_PROTECTION`, in the executor safety check (before the ATTEMPTED row and again right before the send; a refusal
  writes PUBLICATION_CHECK/SKIPPED_SAFETY or CANCELLED_BEFORE_SEND, never a pending command). Other listings are unchanged.
  Residual window: no lock spans the HTTP call, so a protection committed after the last check and before Allegro accepts
  the command cannot be stopped; and `beginAutomaticEndIntent` evaluates its guard on the statement snapshot, so a
  protection committed while it waits for the row lock is only caught by the executor check.
- Rollback: `revertLegacyAdoption` (module function, no endpoint): lease, exact row version of the adoption, no later
  publication/stock/ownership/intent event, unchanged mapping; writes a compensating update and
  `LEGACY_OWNERSHIP_ADOPTION_REVERTED`; no force, no deletes. Any later desired-row write blocks it (fail closed).

## E2.6 backlog

- Journal events for the accept, discard and ownership-takeover MANUAL-intent writers.
- A general promo/campaign policy for the automatic END path of every listing.
- Review of ACTIVATE gating (campaign/promo) for automatic reactivation.
