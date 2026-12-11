import {
  useCallback,
  useEffect,
  useState,
} from 'react'
import { useInventoryRefreshController } from '../context/InventoryRefreshContext'
import { API_BASE_URL } from '../config/api'
import {
  fetchResumableInventoryRun,
  isTerminalInventoryRun,
} from '../utils/manualInventoryRefresh'
import {
  deriveAllegroSyncStatistics,
  formatCounter,
  formatPercent,
  formatUnavailable,
  hungarianRunStatusLabel,
  resolveInventoryProgress,
  type AllegroSyncStatistics,
  type InventoryRunLike,
} from '../utils/inventoryStats'
import {
  getSourceLabel,
  getStatusLabel,
} from './DataConnectionsSettings'

type DataConnection = {
  id: string
  name: string
  sourceType: string
  purpose: string
  isActive: boolean
  status: string
  lastSuccessfulAt: string | null
}

type ConnectionRow = {
  connection: DataConnection
  config: unknown | null
}

async function readJson<T>(
  response: Response,
): Promise<T> {
  const data =
    (await response
      .json()
      .catch(() => null)) as
    | ({
        error?: string
      } & Partial<T>)
    | null

  if (!response.ok) {
    throw new Error(
      data?.error ??
        `HTTP ${response.status}`,
    )
  }

  return data as T
}

function formatDate(
  value: string | null,
) {
  if (!value) {
    return null
  }

  const date =
    new Date(value)

  if (Number.isNaN(date.getTime())) {
    return value
  }

  return new Intl.DateTimeFormat(
    'hu-HU',
    {
      dateStyle: 'medium',
      timeStyle: 'short',
    },
  ).format(date)
}

function ManualInventoryRefreshPanel() {
  const controller = useInventoryRefreshController()

  const [
    connections,
    setConnections,
  ] = useState<ConnectionRow[]>([])

  const [selectedConnectionId, setSelectedConnectionId] = useState<string>('')

  const [
    allegroStats,
    setAllegroStats,
  ] = useState<AllegroSyncStatistics | null>(null)

  const [allegroStatsLoading, setAllegroStatsLoading] = useState(false)

  const [loading, setLoading] = useState(true)

  const [error, setError] = useState<string | null>(null)

  const [controllerState, setControllerState] = useState(controller.getState())

  useEffect(() => {
    return controller.subscribe(setControllerState)
  }, [controller])

  const { active, run: controllerRun, busy, error: controllerError } = controllerState
  const fullRefreshRun = controllerRun
  const fullRefreshBusy = busy
  const fullRefreshActive = active !== null
  const fullRefreshLocked = fullRefreshBusy || fullRefreshActive

  const loadAllegroStats = useCallback(
    async () => {
      if (!selectedConnectionId) {
        setAllegroStats(null)
        return
      }

      setAllegroStatsLoading(true)

      try {
        const connection =
          connections.find(
            ({ connection }) => connection.id === selectedConnectionId,
          )

        const response =
          await fetch(`${API_BASE_URL}/allegro/inventory-refresh-runs`)

        const result =
          (await response
            .json()
            .catch(() => null)) as
          | {
              status: string
              runs: InventoryRunLike[]
            }
          | null

        if (result === null || result.status !== 'ok') {
          setAllegroStats(null)
          return
        }

        const runs = result.runs
          .filter(
            (run) => run.connectionId === selectedConnectionId,
          )
          .sort(
            (left, right) =>
              new Date(right.startedAt ?? 0).getTime() -
              new Date(left.startedAt ?? 0).getTime(),
          )

        const latestAttempted = runs[0] ?? null
        const latestCompleted =
          runs.find((run) => run.status === 'COMPLETED') ?? null

        setAllegroStats(
          deriveAllegroSyncStatistics(
            connection?.connection.lastSuccessfulAt ?? null,
            latestAttempted,
            latestCompleted,
          ),
        )
      } catch {
        setAllegroStats(null)
      } finally {
        setAllegroStatsLoading(false)
      }
    },
    [selectedConnectionId, connections],
  )

  async function handleFullRefresh(connectionId: string) {
    if (active || fullRefreshBusy) return
    setError(null)
    try {
      await controller.start(connectionId)
    } catch (e) {
      const message =
        e instanceof Error
          ? e.message
          : 'A készletszinkronizáció eredménye nem ismert.'

      if (controller.getState().active === null) {
        setError(message)
      } else {
        setError(`${message} A futás állapotát ellenőrizzük; ne indíts új futást.`)
      }
    }
  }

  async function observeFullRefresh() {
    setError(null)
    try {
      const run = await controller.observe()
      if (!run) {
        return
      }
      if (isTerminalInventoryRun(run)) {
        void loadAllegroStats()
        return
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Az állapot nem ellenőrizhető.')
    }
  }

  async function adoptFullRefresh(rows: ConnectionRow[]) {
    if (active || fullRefreshBusy) return

    for (const { connection } of rows) {
      const resumable = await fetchResumableInventoryRun(API_BASE_URL, connection.id)
      if (!resumable) continue
      if (controller.getState().active) return

      setError(null)

      try {
        await controller.adopt(connection.id, resumable.runId)
      } catch (adoptError) {
        setError(adoptError instanceof Error ? adoptError.message : 'A futás állapota nem ellenőrizhető.')
      }

      return
    }
  }

  const loadConnections =
    async () => {
      setLoading(true)
      setError(null)

      try {
        const response =
          await fetch(
            `${API_BASE_URL}/data-connections`,
          )

        const result =
          await readJson<{
            data: ConnectionRow[]
          }>(response)

        const inventory =
          result.data.filter(
            ({ connection }) =>
              connection.purpose === 'INVENTORY',
          )

        setConnections(inventory)

        if (inventory.length > 0 && !selectedConnectionId) {
          setSelectedConnectionId(inventory[0].connection.id)
        }

        void adoptFullRefresh(inventory)
      } catch (loadError) {
        setError(
          loadError instanceof Error
            ? loadError.message
            : 'Az adatkapcsolatok nem tölthetők be.',
        )
      } finally {
        setLoading(false)
      }
    }

  useEffect(() => {
    void loadConnections()
  }, [])

  useEffect(() => {
    void loadAllegroStats()
  }, [loadAllegroStats])

  const displayProgress = resolveInventoryProgress(
    fullRefreshRun,
    allegroStats,
  )
  const isRunningAttempt =
    fullRefreshActive || allegroStats?.status === 'RUNNING'
  const countersToShow = isRunningAttempt
    ? allegroStats?.attemptCounters ?? null
    : allegroStats?.counters ?? allegroStats?.attemptCounters ?? null
  const reconciliationTimeouts =
    allegroStats?.reconciliationTimeouts ?? null

  if (loading) {
    return (
      <div className="hub-empty-state">
        <strong>
          Készletszinkronizáció betöltése…
        </strong>
      </div>
    )
  }

  return (
    <section className="hub-section manual-inventory-refresh-panel">
      <div className="hub-section-heading">
        <div>
          <h3>Allegro készletszinkronizáció</h3>

          <p>
            A szinkronizáció a legutóbb sikeresen importált központi
            készletadatokat használja, a Google Sheets újraolvasása
            nélkül.
          </p>
        </div>
      </div>

      {(error || controllerError) && (
        <div className="connection-message connection-message-error">
          {error || controllerError}
          {controllerError && active && selectedConnectionId && (
            <button
              type="button"
              className="hub-secondary-button"
              onClick={() => {
                setError(null)
                void observeFullRefresh()
              }}
            >
              Állapot újraellenőrzése
            </button>
          )}
        </div>
      )}

      <div className="wizard-grid wizard-grid-source manual-inventory-refresh-connection-select">
        <label htmlFor="manual-inventory-refresh-connection">
          <span>Adatkapcsolat</span>
          <select
            id="manual-inventory-refresh-connection"
            value={selectedConnectionId}
            onChange={event =>
              setSelectedConnectionId(event.target.value)
            }
            disabled={loading}
          >
            {connections.length === 0 ? (
              <option value="" disabled>
                Nincs elérhető INVENTORY célú adatkapcsolat
              </option>
            ) : (
              connections.map((conn) => (
                <option key={conn.connection.id} value={conn.connection.id}>
                  {conn.connection.name} · {getSourceLabel(conn.connection.sourceType)} · {conn.connection.isActive ? 'Aktív' : 'Inaktív'} · {getStatusLabel(conn.connection.status)}
                </option>
              ))
            )}
          </select>
        </label>
      </div>

      <div className="manual-inventory-refresh-actions">
        <button
          type="button"
          className="hub-primary-button"
          disabled={
            !selectedConnectionId ||
            fullRefreshLocked
          }
          onClick={() => {
            void handleFullRefresh(selectedConnectionId)
          }}
        >
            {fullRefreshBusy
              ? 'Indítás…'
              : fullRefreshActive
                ? 'Készletszinkronizáció folyamatban…'
                : 'Készletszinkronizáció indítása'}
        </button>
      </div>

      {fullRefreshRun && (
        <div role="status" className="manual-inventory-refresh-status">
          <div className="manual-inventory-refresh-status-main">
            <strong>
              {hungarianRunStatusLabel(fullRefreshRun.status)}
            </strong>
            {fullRefreshActive && (
              <span className="manual-inventory-refresh-status-hint">
                A készletszinkronizáció automatikusan folytatódik.
              </span>
            )}
            {fullRefreshRun.finishedAt && (
              <span className="manual-inventory-refresh-status-time">
                Befejezve: {formatDate(fullRefreshRun.finishedAt)}. Az
                Allegro eredménye és a függő műveletek az Előzményekben
                láthatók.
              </span>
            )}
          </div>
          {fullRefreshRun.error && <p className="manual-inventory-refresh-status-error">{fullRefreshRun.error}</p>}
          {fullRefreshActive && (
            <button
              type="button"
              className="hub-secondary-button"
              disabled={fullRefreshBusy}
              onClick={() => void observeFullRefresh()}
            >
              Készletszinkronizáció folytatása
            </button>
          )}
          <details className="manual-inventory-refresh-technical">
            <summary>Technikai részletek</summary>
            <p>Futás azonosító: {fullRefreshRun.runId}</p>
          </details>
        </div>
      )}

      {displayProgress.available && (
        <div className="manual-inventory-refresh-progress">
          {displayProgress.totalListings !== null &&
          displayProgress.totalListings > 0 ? (
            <>
              <div className="manual-inventory-refresh-progress-top">
                <strong>
                  Haladás:{' '}
                  {formatCounter(displayProgress.handledListings)} /{' '}
                  {formatCounter(displayProgress.totalListings)} ajánlat
                </strong>
                <span>{formatPercent(displayProgress.percent)}</span>
              </div>
              <div
                className="manual-inventory-refresh-progress-bar"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(displayProgress.percent ?? 0)}
                aria-label="Készletszinkronizáció haladása"
              >
                <span
                  style={{
                    width: `${displayProgress.percent ?? 0}%`,
                  }}
                />
              </div>
              <p>
                Batch-ek:{' '}
                {formatCounter(displayProgress.completedBatches)} /{' '}
                {formatCounter(displayProgress.totalBatches)}
                {' '}· Hátralévő ajánlatok:{' '}
                {formatCounter(displayProgress.remainingListings)}
                {displayProgress.pendingListings !== null &&
                  displayProgress.pendingListings > 0 &&
                  ` · Függőben az aktuális batch-ben: ${displayProgress.pendingListings}`}
              </p>
            </>
          ) : (
            <p>Nincs feldolgozandó ajánlat ebben a futásban.</p>
          )}
        </div>
      )}

      {selectedConnectionId && (
        <section className="manual-inventory-refresh-statistics">
          <div className="hub-section-heading">
            <div>
              <h4>Készletszinkronizáció — statisztika</h4>
              {allegroStatsLoading && <span> · Betöltés…</span>}
              {isRunningAttempt && countersToShow !== null && (
                <p>
                  A számlálók az aktuális futás lezárt batch-eit
                  tükrözik.
                </p>
              )}
              {!isRunningAttempt && countersToShow !== null && allegroStats?.counters && (
                <p>
                  A számlálók az utoljára befejeződött futás összesített
                  eredményeit mutatják.
                </p>
              )}
            </div>
          </div>

          <div className="connection-metrics-grid">
            <div>
              <span>
                Rendelkezésre álló pillanatkép
              </span>

              <strong className="connection-date-value">
                {allegroStats?.availableSnapshotAt
                  ? formatDate(allegroStats.availableSnapshotAt)
                  : '—'}
              </strong>
            </div>

            <div>
              <span>
                Utolsó sikeres Allegro szinkron
              </span>

              <strong className="connection-date-value">
                {allegroStats?.lastCompletedAt
                  ? formatDate(allegroStats.lastCompletedAt)
                  : '—'}
              </strong>
            </div>

            <div>
              <span>
                Legutóbbi kísérlet
              </span>

              <strong>
                {hungarianRunStatusLabel(allegroStats?.status ?? null)}
              </strong>

              {allegroStats?.lastAttemptedAt && (
                <small>
                  {formatDate(allegroStats.lastAttemptedAt)}
                </small>
              )}

              {allegroStats !== null && allegroStats.error !== null && (
                <p>{allegroStats.error}</p>
              )}
            </div>
          </div>

          {countersToShow !== null && (
            <div className="connection-metrics-grid">
              <div>
                <span>
                  Feldolgozási kísérletek
                </span>

                <strong>
                  {formatCounter(countersToShow.processed)}
                </strong>
              </div>

              <div>
                <span>
                  Frissítve
                </span>

                <strong>
                  {formatCounter(countersToShow.updated)}
                </strong>
              </div>

              <div>
                <span>
                  Visszakapcsolva
                </span>

                <strong>
                  {formatCounter(countersToShow.reactivated)}
                </strong>
              </div>

              <div>
                <span>
                  Lekapcsolva
                </span>

                <strong>
                  {formatCounter(countersToShow.deactivated)}
                </strong>
              </div>

              <div>
                <span>
                  Változatlan
                </span>

                <strong>
                  {formatCounter(countersToShow.unchanged)}
                </strong>
              </div>

              <div>
                <span>
                  Kihagyva
                </span>

                <strong>
                  {formatCounter(countersToShow.skipped)}
                </strong>
              </div>

              {isRunningAttempt && (
                <>
                  <div>
                    <span>
                      Jelenlegi batch függőben
                    </span>

                    <strong>
                      {formatCounter(countersToShow.pending)}
                    </strong>
                  </div>

                  <div>
                    <span>
                      Sikertelen (eddigi)
                    </span>

                    <strong>
                      {formatCounter(countersToShow.failed)}
                    </strong>
                  </div>
                </>
              )}

              {!isRunningAttempt && (
                <>
                  <div>
                    <span>
                      Sikertelen
                    </span>

                    <strong>
                      {formatCounter(countersToShow.failed)}
                    </strong>
                  </div>
                </>
              )}
            </div>
          )}

          {reconciliationTimeouts !== null &&
            reconciliationTimeouts.count > 0 && (
              <div className="manual-inventory-refresh-timeouts">
                <strong>
                  Egyeztetési időtúllépés (RECONCILIATION_TIMEOUT):{' '}
                  {reconciliationTimeouts.count} ajánlat
                </strong>
                <p>
                  Az Allegro-válasz egyeztetése időtúllépés miatt nem
                  zárult le; ezek nem sikeresek.
                </p>
                <details className="manual-inventory-refresh-technical">
                  <summary>Érintett ajánlatok</summary>
                  <ul>
                    {reconciliationTimeouts.listings.map(
                      (item, index) => (
                        <li
                          key={
                            item.listingId ??
                            item.sku ??
                            `timeout-${index}`
                          }
                        >
                          {item.sku ?? '—'}
                          {item.listingId && ` · ${item.listingId}`}
                        </li>
                      ),
                    )}
                  </ul>
                </details>
              </div>
            )}

          {allegroStats?.lastSnapshotIdentity && (
            <details className="manual-inventory-refresh-technical">
              <summary>Technikai részletek</summary>
              <p>
                Pillanatképet alkalmazó futás:{' '}
                {allegroStats.lastSnapshotIdentity}
              </p>
            </details>
          )}
        </section>
      )}
    </section>
  )
}

export default ManualInventoryRefreshPanel