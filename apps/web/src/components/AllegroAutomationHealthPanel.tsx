import { useEffect, useRef, useState } from 'react'
import { API_BASE_URL } from '../config/api'
import './AllegroAutomationHealthPanel.css'

type HealthIssue = {
  code: string
  severity: string
}

type HealthListing = {
  listingId: string
  offerId: string
  sku: string
  sourceStock: number | null
  cachedRemoteStock: number | null
  cachedRemoteStatus: string | null
  remoteLastSyncedAt: string | null
  importFinishedAt: string | null
  importFreshness: string
  remoteFreshness: string
  desiredStateMissing: boolean
  normalizedToZero: boolean
  severity: string | null
  issues: HealthIssue[]
}

type HealthSnapshot = {
  status: 'ok'
  evaluatedAt: string
  remoteObservationMode: 'CACHED'
  inventoryConnectionCount: number | null
  importRunId: string | null
  detailLimit: number
  detailsTruncated: boolean
  summary: {
    evaluatedListings: number
    criticalListings: number
    warningListings: number
    cachedZeroStockExposure: number
    freshZeroStockExposure: number
    missingDesiredStateListings: number
    legacyOwnershipListings: number
    unresolvedPublicationListings: number
    agedPublicationListings: number
    oldPublicationListings: number
    unresolvedStockListings: number
    legacySyncPendingListings: number
    openAdoptionListings: number
    unknownSourceListings: number
    staleImportListings: number
    staleRemoteListings: number
    incompleteImportListings: number
    problemListings: number
  }
  listings: HealthListing[]
}

const issueLabels: Record<string, string> = {
  ZERO_STOCK_ACTIVE_OFFER: 'Nulla forráskészlet, aktív ajánlat',
  NORMALIZED_ZERO_STOCK: 'Nullára normalizált készlet',
  LEGACY_OWNERSHIP: 'Hiányzó korábbi automatizációs tulajdonjog',
  AUTO_PAUSE_ACTIVE_MISMATCH: 'Automatikusan szüneteltetett, de aktív ajánlat',
  SOURCE_STOCK_UNKNOWN: 'Nem igazolható forráskészlet',
  IMPORT_NOT_COMPLETE: 'Hiányos vagy sikertelen készletimport',
  IMPORT_STALE: 'Elavult készletimport',
  REMOTE_STATE_STALE: 'Elavult Allegro-adat',
  REMOTE_STATE_UNKNOWN: 'Ismeretlen Allegro-állapot',
  AUTO_STOCK_SYNC_DISABLED: 'Készletszinkron kikapcsolva',
  STOCK_LOCKED: 'Készlet zárolva',
  MANUAL_PUBLICATION_INTENT: 'Manuális publikációs szándék',
  CAMPAIGN_PROTECTED: 'Kampányvédelem',
  PRICE_SCHEDULE_PROTECTED: 'Ütemezett ár vagy promóció',
  PUBLICATION_COMMAND_UNRESOLVED: 'Nyitott publikációs művelet',
  PUBLICATION_COMMAND_AGED: 'Régebbi publikációs naplóbejegyzés',
  PUBLICATION_COMMAND_OLD: 'Legalább 72 órás publikációs naplóbejegyzés',
  STOCK_COMMAND_UNRESOLVED: 'Nyitott készletművelet',
  LEGACY_SYNC_PENDING: 'Függő korábbi szinkronművelet',
  ADOPTION_PHASE_OPEN: 'Tulajdonjog-átvétel utáni nyitott állapot',
}

function formatDate(value: string | null) {
  if (!value) return 'Ismeretlen'

  const date = new Date(value)

  if (!Number.isFinite(date.getTime())) return 'Ismeretlen'

  return new Intl.DateTimeFormat('hu-HU', {
    dateStyle: 'short',
    timeStyle: 'short',
    timeZone: 'Europe/Budapest',
  }).format(date)
}

function freshnessLabel(value: string) {
  switch (value) {
    case 'FRESH': return 'Friss'
    case 'STALE': return 'Elavult'
    default: return 'Ismeretlen'
  }
}

function severityLabel(value: string | null) {
  switch (value) {
    case 'CRITICAL': return 'Kritikus'
    case 'WARNING': return 'Figyelmeztetés'
    case 'INFO': return 'Információ'
    default: return 'Ismeretlen'
  }
}

function remoteStatusLabel(value: string | null) {
  switch (value) {
    case 'ACTIVE': return 'Aktív'
    case 'ENDED': return 'Lezárt'
    case 'INACTIVE': return 'Inaktív'
    case 'ACTIVATING': return 'Aktiválás alatt'
    default: return value ?? 'Ismeretlen'
  }
}

function HealthMetric({
  label,
  value,
  detail,
  tone = 'neutral',
}: {
  label: string
  value: number
  detail: string
  tone?: 'neutral' | 'critical' | 'warning'
}) {
  return (
    <div
      className="automation-health-metric"
      data-tone={value > 0 ? tone : 'neutral'}
    >
      <p className="automation-health-metric-label">
        {label}
      </p>
      <strong className="automation-health-metric-value">
        {value.toLocaleString('hu-HU')}
      </strong>
      <p className="automation-health-metric-detail">
        {detail}
      </p>
    </div>
  )
}

export default function AllegroAutomationHealthPanel() {
  const [snapshot, setSnapshot] = useState<HealthSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [forbidden, setForbidden] = useState(false)
  const [search, setSearch] = useState('')
  const [severity, setSeverity] = useState('ALL')

  const requestRef = useRef<AbortController | null>(null)

  useEffect(() => {
    return () => requestRef.current?.abort()
  }, [])

  async function loadHealth() {
    requestRef.current?.abort()

    const controller = new AbortController()
    requestRef.current = controller

    setLoading(true)
    setError(null)
    setSnapshot(null)

    try {
      const response = await fetch(
        `${API_BASE_URL}/auth/allegro/automation-health`,
        {
          method: 'GET',
          cache: 'no-store',
          signal: controller.signal,
        },
      )

      if (controller.signal.aborted) return

      if (response.status === 403) {
        setForbidden(true)
        return
      }

      if (response.status === 409) {
        throw new Error(
          'Nem azonosítható egyértelmű aktív Allegro-fiók.',
        )
      }

      if (!response.ok) {
        throw new Error(
          'A monitoring adatai jelenleg nem érhetők el.',
        )
      }

      const body = await response.json() as HealthSnapshot

      if (controller.signal.aborted) return

      if (
        body.status !== 'ok' ||
        body.remoteObservationMode !== 'CACHED' ||
        !body.summary ||
        !Array.isArray(body.listings)
      ) {
        throw new Error('Érvénytelen monitoring válasz.')
      }

      setSnapshot(body)
    } catch (loadError) {
      if (!controller.signal.aborted) {
        setError(
          loadError instanceof Error
            ? loadError.message
            : 'A monitoring betöltése sikertelen.',
        )
      }
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false)
      }
    }
  }

  if (forbidden) return null

  const summary = snapshot?.summary
  const query = search.trim().toLowerCase()

  const visibleListings = snapshot?.listings.filter(listing =>
    (severity === 'ALL' || listing.severity === severity) &&
    (
      !query ||
      listing.sku.toLowerCase().includes(query) ||
      listing.offerId.toLowerCase().includes(query)
    ),
  ) ?? []

  return (
    <section className="allegro-overview-section automation-health-panel">
      <div className="allegro-overview-section-heading">
        <div>
          <h3>Automatizáció állapota</h3>
          <p>
            Készletszinkron, publikációs műveletek és
            lehetséges készletkockázatok.
          </p>
        </div>

        <button
          type="button"
          className="automation-health-refresh"
          disabled={loading}
          onClick={() => void loadHealth()}
        >
          {loading
            ? 'Betöltés...'
            : snapshot
              ? 'Frissítés'
              : 'Ellenőrzés'}
        </button>
      </div>

      <p className="automation-health-description">
        A monitoring adatbázisban tárolt állapotokat vizsgál.
        Nem végez élő Allegro-lekérdezést vagy módosítást.
        Az értékesítési időszak szűrője nem vonatkozik rá.
      </p>

      {loading && (
        <p role="status">Diagnosztikai adatok betöltése...</p>
      )}

      {error && (
        <div
          role="alert"
          className="allegro-overview-message allegro-overview-message-error"
        >
          {error}
        </div>
      )}

      {!snapshot && !loading && !error && (
        <p>
          Az aktuális diagnosztikai eredményekhez kattints
          az Ellenőrzés gombra.
        </p>
      )}

      {snapshot && summary && (
        <>
          <div className="allegro-overview-metrics">
            <HealthMetric
              label="Kritikus ajánlatok"
              tone="critical"
              value={summary.criticalListings}
              detail="Friss tárolt bizonyíték alapján"
            />
            <HealthMetric
              label="Nulla készlet / aktív"
              tone={summary.freshZeroStockExposure > 0 ? 'critical' : 'warning'}
              value={summary.cachedZeroStockExposure}
              detail={`${summary.freshZeroStockExposure} friss bizonyítékkal`}
            />
            <HealthMetric
              label="Nyitott publikációs műveletek"
              tone="warning"
              value={summary.unresolvedPublicationListings}
              detail={`${summary.oldPublicationListings} régi naplóbejegyzéssel`}
            />
            <HealthMetric
              label="Hiányzó automatizációs tulajdonjog"
              tone="warning"
              value={summary.legacyOwnershipListings}
              detail="Hiányzó automatizációs tulajdonjog"
            />
          </div>

          <h4 className="automation-health-subheading">
            Adatminőség és szinkronizáció
          </h4>
          <div className="automation-health-summary">
            <div>
              Vizsgált ajánlatok: <strong>{summary.evaluatedListings}</strong>
            </div>
            <div>
              Figyelmeztetéssel érintett ajánlatok: {summary.warningListings}
            </div>
            <div>
              Aktív készletforrások: {snapshot.inventoryConnectionCount ?? 'Ismeretlen'}
            </div>
            <div>
              Elavult importtal érintett ajánlatok: {summary.staleImportListings}
            </div>
            <div>
              Hiányos importtal érintett ajánlatok: {summary.incompleteImportListings}
            </div>
            <div>
              Ismeretlen forráskészlet: {summary.unknownSourceListings}
            </div>
            <div>
              Elavult Allegro-adatok: {summary.staleRemoteListings}
            </div>
            <div>
              Nyitott készletműveletek: {summary.unresolvedStockListings}
            </div>
            <div>
              Függő korábbi szinkronműveletek: {summary.legacySyncPendingListings}
            </div>
            <div>
              Hiányzó kívánt állapot: {summary.missingDesiredStateListings}
            </div>
            <div>
              Nyitott tulajdonjog-átvételi állapot: {summary.openAdoptionListings}
            </div>
            <div>
              Ellenőrzés időpontja: {formatDate(snapshot.evaluatedAt)}
            </div>
          </div>

          {summary.evaluatedListings === 0 && (
            <p role="status">
              Nincs vizsgálható ajánlat. Ebből nem
              állapítható meg az automatizáció állapota.
            </p>
          )}

          {summary.problemListings === 0 &&
            summary.evaluatedListings > 0 && (
              <p>
                A vizsgált tárolt adatokban nem található
                a jelenlegi szabályok szerinti probléma.
              </p>
          )}

          {summary.problemListings > 0 && (
            <details className="automation-health-details">
              <summary>
                Problémás ajánlatok ({summary.problemListings})
              </summary>

              {snapshot.detailsTruncated && (
                <p>
                  A teljes portfólió összesítése látható,
                  de a részletlista csak az első
                  {' '}{snapshot.detailLimit} ajánlatot tartalmazza.
                  A szűrés erre a részlistára vonatkozik.
                </p>
              )}

              <div className="automation-health-filters">
                <input
                  aria-label="Keresés cikkszám vagy ajánlatazonosító alapján"
                  placeholder="Cikkszám vagy ajánlatazonosító"
                  value={search}
                  onChange={event => setSearch(event.target.value)}
                />

                <select
                  aria-label="Súlyosság szűrése"
                  value={severity}
                  onChange={event => setSeverity(event.target.value)}
                >
                  <option value="ALL">Minden súlyosság</option>
                  <option value="CRITICAL">Kritikus</option>
                  <option value="WARNING">Figyelmeztetés</option>
                  <option value="INFO">Információ</option>
                </select>
              </div>

              <p style={{ fontSize: 12 }}>
                Megjelenített ajánlatok: {visibleListings.length}
              </p>

              <div className="automation-health-table-scroll">
                <table className="automation-health-table">
                  <thead>
                    <tr>
                      {[
                        'Cikkszám',
                        'Forráskészlet',
                        'Allegro',
                        'Súlyosság',
                        'Diagnosztika',
                      ].map(label => (
                        <th key={label} style={{ padding: 10 }}>
                          {label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {visibleListings.map(listing => (
                      <tr
                        key={listing.listingId}
                        style={{
                          borderTop: '1px solid rgba(128, 128, 128, 0.2)',
                          verticalAlign: 'top',
                        }}
                      >
                        <td style={{ padding: 10 }}>
                          <strong>{listing.sku}</strong>
                          <div style={{ fontSize: 11, opacity: 0.75 }}>
                            {listing.offerId}
                          </div>
                        </td>
                        <td style={{ padding: 10 }}>
                          {listing.sourceStock ?? 'Ismeretlen'}
                          <div className="automation-health-freshness" data-freshness={listing.importFreshness}>{freshnessLabel(listing.importFreshness)}</div>
                          <small>{formatDate(listing.importFinishedAt)}</small>
                        </td>
                        <td style={{ padding: 10 }}>
                          {remoteStatusLabel(listing.cachedRemoteStatus)}
                          {' / '}
                          {listing.cachedRemoteStock ?? 'Ismeretlen'}
                          <div className="automation-health-freshness" data-freshness={listing.remoteFreshness}>{freshnessLabel(listing.remoteFreshness)}</div>
                          <small>{formatDate(listing.remoteLastSyncedAt)}</small>
                        </td>
                        <td style={{ padding: 10 }}>
                          <strong className="automation-health-severity" data-severity={listing.severity ?? 'UNKNOWN'}>{severityLabel(listing.severity)}</strong>
                        </td>
                        <td style={{ padding: 10 }}>
                          {listing.desiredStateMissing && (
                            <div>Hiányzó kívánt állapot</div>
                          )}
                          {listing.issues.map((issue, index) => (
                            <div
                              key={`${issue.code}-${index}`}
                              style={{ marginBottom: 4 }}
                            >
                              {issueLabels[issue.code] ?? issue.code}
                            </div>
                          ))}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>

                {visibleListings.length === 0 && (
                  <p>Nincs a szűrésnek megfelelő ajánlat.</p>
                )}
              </div>
            </details>
          )}
        </>
      )}
    </section>
  )
}
