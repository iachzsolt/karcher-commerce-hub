/*
 * E2.4 S3c: database client used ONLY by the publication command recovery route.
 * Recovery's guarded writes are two-statement transactions (drizzle neon-http `batch`) whose
 * correctness depends on READ COMMITTED (fresh snapshot per statement). drizzle's batch passes
 * no per-transaction options to @neondatabase/serverless, so the isolation level is pinned on a
 * dedicated client (header Neon-Batch-Isolation-Level is sent only for batches). The shared
 * createDatabase client in packages/database is deliberately left unchanged.
 */
import { neon } from '@neondatabase/serverless'
import { drizzle } from 'drizzle-orm/neon-http'
import type { createDatabase } from '@karcher-commerce-hub/database'

export function createRecoveryDatabase(databaseUrl: string): ReturnType<typeof createDatabase> {
  return drizzle(neon(databaseUrl, { isolationLevel: 'ReadCommitted' }))
}
