import type { loadAutomationHealth } from './allegro-automation-health-store.js'

export type AutomationHealthSnapshot =
  Awaited<ReturnType<typeof loadAutomationHealth>>

export function formatAutomationHealthResponse(
  health: AutomationHealthSnapshot,
) {
  const countIssue = (code: string) =>
    health.listings.filter(listing =>
      listing.issues.some(issue => issue.code === code),
    ).length

  const severityRank = {
    CRITICAL: 0,
    WARNING: 1,
    INFO: 2,
  } as const

  const problemListings = health.listings
    .filter(listing =>
      listing.desiredStateMissing || listing.issues.length > 0,
    )
    .sort((a, b) =>
      (severityRank[a.severity ?? 'INFO'] + (a.severity === null ? 1 : 0)) - (severityRank[b.severity ?? 'INFO'] + (b.severity === null ? 1 : 0))
      || a.sku.localeCompare(b.sku)
      || a.listingId.localeCompare(b.listingId),
    )

  const detailLimit = 200

  return {
    status: 'ok',
    ...health,
    summary: {
      ...health.summary,
      legacyOwnershipListings:
        countIssue('LEGACY_OWNERSHIP'),
      unresolvedPublicationListings:
        countIssue('PUBLICATION_COMMAND_UNRESOLVED'),
      agedPublicationListings:
        countIssue('PUBLICATION_COMMAND_AGED'),
      oldPublicationListings:
        countIssue('PUBLICATION_COMMAND_OLD'),
      unresolvedStockListings:
        countIssue('STOCK_COMMAND_UNRESOLVED'),
      legacySyncPendingListings:
        countIssue('LEGACY_SYNC_PENDING'),
      openAdoptionListings:
        countIssue('ADOPTION_PHASE_OPEN'),
      unknownSourceListings:
        countIssue('SOURCE_STOCK_UNKNOWN'),
      staleImportListings:
        countIssue('IMPORT_STALE'),
      staleRemoteListings:
        countIssue('REMOTE_STATE_STALE'),
      incompleteImportListings:
        countIssue('IMPORT_NOT_COMPLETE'),
      problemListings: problemListings.length,
    },
    detailLimit,
    detailsTruncated: problemListings.length > detailLimit,
    listings: problemListings.slice(0, detailLimit),
  }
}

export type AutomationHealthReadPorts = {
  findActiveAccounts: () => Promise<readonly { id: string }[]>
  loadSnapshot: (
    accountId: string,
  ) => Promise<AutomationHealthSnapshot>
}

export async function resolveAutomationHealth(
  ports: AutomationHealthReadPorts,
) {
  try {
    const accounts = await ports.findActiveAccounts()

    if (accounts.length !== 1) {
      return {
        httpStatus: 409 as const,
        body: {
          status: 'unavailable',
          reason: accounts.length === 0
            ? 'ALLEGRO_ACCOUNT_UNAVAILABLE'
            : 'ALLEGRO_ACCOUNT_AMBIGUOUS',
          message: 'Exactly one active Allegro account is required.',
        },
      }
    }

    const health = await ports.loadSnapshot(accounts[0].id)

    return {
      httpStatus: 200 as const,
      body: formatAutomationHealthResponse(health),
    }
  } catch {
    console.error('Automation health snapshot failed')

    return {
      httpStatus: 503 as const,
      body: {
        status: 'error',
        message: 'Automation health snapshot could not be loaded.',
      },
    }
  }
}
