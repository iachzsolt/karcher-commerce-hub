/*
 * TEST-ONLY unfenced journal writer. Since E2.4 S2b the production recordPublicationAudit
 * rejects command-carrying events (they must use recordPublicationCommandAuditFenced).
 * Existing tests seed and drive journals through this shim with the old unfenced semantics;
 * tests that exercise the fence use the production fenced writer directly.
 */
import { sql } from 'drizzle-orm'
import { allegroChangeEvents } from '@karcher-commerce-hub/database'
import type { PublicationAudit, PublicationTarget } from '../../src/allegro-publication-operation.js'
import type { Database } from './postgres.ts'

export async function recordPublicationAudit(database: Database, target: PublicationTarget, event: PublicationAudit) {
  await database.insert(allegroChangeEvents).values({
    listingId: target.listingId, eventType: event.commandId ? 'PUBLICATION_OPERATION' : 'PUBLICATION_CHECK',
    source: 'COMMERCE_HUB_PUBLICATION', oldValue: event.action, newValue: event.status,
    metadataJson: JSON.stringify({ ...event, offerId: target.offerId, accountId: target.accountId }), occurredAt: sql`now()`,
  })
}
