import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import { API_BASE_URL } from '../config/api'
import {
  createManualInventoryRefreshAction,
  fetchResumableInventoryRun,
  isTerminalInventoryRun,
  type ManualInventoryRun,
} from '../utils/manualInventoryRefresh'
import { createInventoryRefreshLoop } from '../utils/manualInventoryRefreshLoop'
import {
  deriveAllegroSyncStatistics,
  formatCounter,
  formatPercent,
  hungarianRunStatusLabel,
  resolveInventoryProgress,
  type AllegroSyncStatistics,
  type InventoryRunLike,
} from '../utils/inventoryStats'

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
  const fullRefresh = useRef(createManualInventoryRefreshAction(API_BASE_URL))
  const fullRefreshLoop = useRef<ReturnType<typeof createInventoryRefreshLoop> | null>(null)
  const [fullRefreshRun, setFullRefreshRun] = useState<ManualInventoryRun | null>(null)
  const [fullRefreshBusy, setFullRefreshBusy] = useState(false)
  const [fullRefreshActive, setFullRefreshActive] = useState(false)
  const fullRefreshLocked = fullRefreshBusy || fullRefreshActive
  /*
   * Reload recovery is attempted once per mount. It must never fight a
   * run the user started in this tab, so a single attempt is enough.
   */
  const fullRefreshAdoptAttempted = useRef(false)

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

  /*
   * Stop driving slices when the panel unmounts. The run itself is
   * untouched: its cursor is durable on the server, so reopening the
   * settings page and observing the run is always safe.
   */
  useEffect(() => () => {
    fullRefreshLoop.current?.stop()
    fullRefreshLoop.current = null
  }, [])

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

  function stopFullRefreshLoop() {
    fullRefreshLoop.current?.stop()
    fullRefreshLoop.current = null
  }

  function beginFullRefreshLoop() {
    stopFullRefreshLoop()
    fullRefreshLoop.current = createInventoryRefreshLoop({
      client: {
        get active() {
          return fullRefresh.current.active
        },
        observe: () => fullRefresh.current.observe(),
        advance: () => fullRefresh.current.advance(),
      },
      onRun: run => {
        setFullRefreshRun(run)
        // A confirmed observation clears any stale uncertainty banner.
        setError(null)
        if (isTerminalInventoryRun(run)) {
          setFullRefreshActive(false)
          void loadAllegroStats()
        }
      },
      onError: message => setError(message),
    })
    fullRefreshLoop.current.start()
  }

  async function handleFullRefresh(connectionId: string) {
    if (fullRefresh.current.active || fullRefreshBusy) return
    setFullRefreshBusy(true)
    setFullRefreshActive(true)
    setError(null)
    try {
      const run = await fullRefresh.current.start(connectionId, runId => setFullRefreshRun({ runId, status: 'RUNNING' }))
      if (!run) return
      setFullRefreshRun(run)
      if (isTerminalInventoryRun(run)) {
        setFullRefreshActive(false)
        void loadAllegroStats()
        return
      }
      // The run is RUNNING: drive it with bounded advance slices.
      beginFullRefreshLoop()
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : 'A készletszinkronizáció eredménye nem ismert.'

      if (fullRefresh.current.active === null) {
        // Definitive rejection: no run was created, so a new start is safe.
        setFullRefreshActive(false)
        setError(message)
      } else {
        /*
         * Uncertain start (5xx, gateway timeout, transport failure). The run
         * id is kept and the targeted GET decides whether the run exists; the
         * start POST is never resent.
         */
        beginFullRefreshLoop()
        setError(`${message} A futás állapotát ellenőrizzük; ne indíts új futást.`)
      }
    } finally {
      setFullRefreshBusy(false)
    }
  }

  async function observeFullRefresh() {
    setFullRefreshBusy(true)
    try {
      const run = await fullRefresh.current.observe()
      if (!run) {
        setFullRefreshActive(false)
        return
      }
      setFullRefreshRun(run)
      if (isTerminalInventoryRun(run)) {
        setFullRefreshActive(false)
        stopFullRefreshLoop()
        void loadAllegroStats()
        return
      }
      // Still RUNNING: resume driving if the loop had stopped earlier.
      beginFullRefreshLoop()
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Az állapot nem ellenőrizhető.')
      if (fullRefresh.current.active === null) {
        setFullRefreshActive(false)
      }
    } finally {
      setFullRefreshBusy(false)
    }
  }

  /*
   * Reload recovery. When the panel opens with no locally tracked run,
   * adopt the newest backend-proven resumable sliced run so progress is
   * visible and (if the tab stays open) driven faster.
   *
   * Observation only: this path never POSTs a start. The backend
   * scheduler keeps the run moving even when this page is gone, so a
   * failed lookup simply means "nothing to adopt".
   */
  async function adoptFullRefresh(rows: ConnectionRow[]) {
    if (fullRefreshAdoptAttempted.current) return
    fullRefreshAdoptAttempted.current = true

    if (fullRefresh.current.active || fullRefreshBusy) return

    for (const { connection } of rows) {
      const resumable = await fetchResumableInventoryRun(API_BASE_URL, connection.id)
      if (!resumable) continue
      if (fullRefresh.current.active) return

      setFullRefreshBusy(true)
      setError(null)

      try {
        const run = await fullRefresh.current.adopt(resumable.connectionId, resumable.runId)
        if (!run) return
        setFullRefreshRun(run)
        if (isTerminalInventoryRun(run)) {
          setFullRefreshActive(false)
          return
        }
        setFullRefreshActive(true)
        beginFullRefreshLoop()
      } catch (adoptError) {
        setError(adoptError instanceof Error ? adoptError.message : 'A futás állapota nem ellenőrizhető.')
        if (fullRefresh.current.active === null) setFullRefreshActive(false)
      } finally {
        setFullRefreshBusy(false)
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

        /*
         * Adoption runs after the connection list is known. It observes an
         * existing resumable run and never starts one.
         */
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
  const countersToShow =
    allegroStats?.attemptCounters ?? allegroStats?.counters ?? null
  const reconciliationTimeouts =
    allegroStats?.reconciliationTimeouts ?? null
  const isRunningAttempt =
    fullRefreshActive || allegroStats?.status === 'RUNNING'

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

      {error && (
        <div className="connection-message connection-message-error">
          {error}
        </div>
      )}

      <div className="manual-inventory-refresh-connection-select">
        <label htmlFor="manual-inventory-refresh-connection">
          Adatkapcsolat
        </label>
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
                {conn.connection.name} ({conn.connection.sourceType}){' '}
                {conn.connection.isActive ? '· Aktív' : '· Inaktív'}{' '}
                {conn.connection.status !== 'READY' && `· ${conn.connection.status}`}
              </option>
            ))
          )}
        </select>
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
          <strong>
            {hungarianRunStatusLabel(fullRefreshRun.status)}
          </strong>
          {fullRefreshActive && <span> · A készletszinkronizáció automatikusan folytatódik.</span>}
          {fullRefreshRun.finishedAt && (
            <span>
              {' '}· Befejezve: {formatDate(fullRefreshRun.finishedAt)}. Az
              Allegro eredménye és a függő műveletek az Előzményekben
              láthatók.
            </span>
          )}
          {fullRefreshRun.error && <p>{fullRefreshRun.error}</p>}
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
                  Feldolgozva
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

              <div>
                <span>
                  Függőben
                </span>

                <strong>
                  {formatCounter(countersToShow.pending)}
                </strong>
              </div>

              <div>
                <span>
                  Sikertelen
                </span>

                <strong>
                  {formatCounter(countersToShow.failed)}
                </strong>
              </div>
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
