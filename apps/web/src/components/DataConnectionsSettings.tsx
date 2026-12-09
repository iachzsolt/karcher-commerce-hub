import DataConnectionSchedulePanel from './DataConnectionSchedulePanel'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import { API_BASE_URL } from '../config/api'
import { createManualInventoryRefreshAction, fetchResumableInventoryRun, isTerminalInventoryRun, type ManualInventoryRun } from '../utils/manualInventoryRefresh'
import { createInventoryRefreshLoop } from '../utils/manualInventoryRefreshLoop'

type DataConnection = {
  id: string
  name: string
  sourceType: string
  purpose: string
  isActive: boolean
  status: string
  lastSuccessfulAt: string | null
  lastError: string | null
  createdAt: string
  updatedAt: string
}

type InventoryConnectionConfig = {
  id: string
  connectionId: string
  spreadsheetId: string
  spreadsheetUrl: string | null
  sheetName: string
  headerRow: number
  skuSourceField: string
  stockSourceField: string
}

type ConnectionRow = {
  connection: DataConnection
  config: InventoryConnectionConfig | null
}

type InventoryItem = {
  sku: string
  stock: number
  sourceStockValue: string | null
  normalizedToZero: boolean
  observedAt: string
}

type InventoryItemsResponse = {
  run: {
    id: string
    status: string
    startedAt: string
    finishedAt: string | null
  } | null
  data: InventoryItem[]
}

type ConnectionMetric = {
  itemCount: number
  normalizedCount: number
}

type InspectResponse = {
  spreadsheetId: string
  title: string | null
  sheets: Array<{
    id: number | null
    title: string
    index: number | null
    hidden: boolean
  }>
  headers: string[] | null
}

type TestResponse = {
  ok: boolean
  valid: boolean
  rowsRead: number
  rowsImported: number
  rowsNormalizedToZero: number
  duplicateSkuCount: number
  blankSkuCount: number
}

type ImportResponse = {
  status: string
  rowsRead: number
  rowsImported: number
  rowsNormalizedToZero: number
  changedItemCount: number
  removedItemCount?: number
}

type CreateResponse = {
  connection: DataConnection
  config: InventoryConnectionConfig
}

type BusyAction = {
  connectionId: string
  action: 'test' | 'import' | 'activate'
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
    return 'Még nem történt import'
  }

  const date =
    new Date(value)

  if (
    Number.isNaN(
      date.getTime(),
    )
  ) {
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

function getStatusLabel(
  status: string,
) {
  switch (status) {
    case 'ACTIVE':
      return 'Kapcsolódva'

    case 'READY':
      return 'Kapcsolódva'

    case 'READY_WITH_WARNINGS':
      return 'Figyelmeztetés'

    case 'ERROR':
      return 'Hiba'

    case 'NOT_CONFIGURED':
      return 'Nincs tesztelve'

    default:
      return status
  }
}

function getStatusClass(
  status: string,
) {
  return status
    .toLowerCase()
    .replaceAll('_', '-')
}

function getPurposeLabel(
  purpose: string,
) {
  switch (purpose) {
    case 'INVENTORY':
      return 'Készletforrás'

    case 'PRICING':
      return 'Árforrás'

    case 'CATALOG':
      return 'Katalógusforrás'

    default:
      return 'Adatforrás'
  }
}

function getSourceLabel(
  sourceType: string,
) {
  switch (sourceType) {
    case 'GOOGLE_SHEETS':
      return 'Google Sheets'

    case 'CSV_UPLOAD':
      return 'CSV feltöltés'

    default:
      return sourceType
  }
}

type PurposeGroup =
  | 'INVENTORY'
  | 'PRICING'
  | 'CATALOG'
  | 'OTHER'

function getPurposeGroup(
  purpose: string,
): PurposeGroup {
  switch (purpose) {
    case 'INVENTORY':
    case 'PRICING':
    case 'CATALOG':
      return purpose

    default:
      return 'OTHER'
  }
}

const PURPOSE_SECTIONS: Array<{
  group: PurposeGroup
  title: string
  description: string
  emptyLabel: string
  canCreate: boolean
}> = [
  {
    group: 'INVENTORY',
    title: 'Készlet',
    description:
      'Készletadatok forrásai és szinkronizációja.',
    emptyLabel: 'Nincs készletforrás kapcsolat.',
    canCreate: true,
  },
  {
    group: 'PRICING',
    title: 'Árazás',
    description:
      'Ár- és promóciós adatok forrásai.',
    emptyLabel: 'Nincs árforrás kapcsolat.',
    canCreate: false,
  },
  {
    group: 'CATALOG',
    title: 'Katalógus',
    description:
      'Termék- és katalógusadatok forrásai.',
    emptyLabel: 'Nincs katalógusforrás kapcsolat.',
    canCreate: false,
  },
  {
    group: 'OTHER',
    title: 'Egyéb',
    description:
      'Nem besorolt adatkapcsolatok.',
    emptyLabel: '',
    canCreate: false,
  },
]

function getConnectionHealth(
  connection: DataConnection,
): 'active' | 'partial' | 'error' {
  if (connection.status === 'ERROR') {
    return 'error'
  }

  if (
    connection.isActive &&
    (connection.status === 'READY' ||
      connection.status === 'ACTIVE')
  ) {
    return 'active'
  }

  return 'partial'
}

type PricingStatusResponse = {
  pricingConnectionIds?: string[]
  totalRows?: number
  currentRows?: number
  latestObservedAt?: string | null
  dataStatusCounts?: {
    hasCompetitor?: number
    noCompetitor?: number
    partialMarketData?: number
  }
  coverage?: {
    candidateProducts?: number
    withCurrentPricing?: number
    missingCurrentPricing?: number
    percent?: number
  } | null
  pricingStatus?: 'HAS_DATA' | 'NO_DATA'
  message?: string
}

function DataConnectionsSettings() {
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

  /*
   * Stop driving slices when the page unmounts. The run itself is
   * untouched: its cursor is durable on the server, so reopening the
   * settings page and observing the run is always safe.
   */
  useEffect(() => () => {
    fullRefreshLoop.current?.stop()
    fullRefreshLoop.current = null
  }, [])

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
        if (isTerminalInventoryRun(run)) setFullRefreshActive(false)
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
        return
      }
      // The run is RUNNING: drive it with bounded advance slices.
      beginFullRefreshLoop()
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : 'A teljes készletfrissítés eredménye nem ismert.'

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
  const [
    connections,
    setConnections,
  ] = useState<ConnectionRow[]>([])

  const [
    metrics,
    setMetrics,
  ] = useState<
    Record<
      string,
      ConnectionMetric
    >
  >({})

  const [
    loading,
    setLoading,
  ] = useState(true)

  const [
    busy,
    setBusy,
  ] = useState<BusyAction | null>(
    null,
  )

  const [
    message,
    setMessage,
  ] = useState<string | null>(
    null,
  )

  const [
    error,
    setError,
  ] = useState<string | null>(
    null,
  )

  /*
   * Reload recovery. When the page opens with no locally tracked run,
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

  const [
    showCreate,
    setShowCreate,
  ] = useState(false)

  const [
    connectionName,
    setConnectionName,
  ] = useState('')

  const [
    spreadsheet,
    setSpreadsheet,
  ] = useState('')

  const [
    sheetName,
    setSheetName,
  ] = useState('')

  const [
    headerRow,
    setHeaderRow,
  ] = useState(1)

  const [
    skuSourceField,
    setSkuSourceField,
  ] = useState('')

  const [
    stockSourceField,
    setStockSourceField,
  ] = useState('')

  const [
    inspectResult,
    setInspectResult,
  ] = useState<InspectResponse | null>(
    null,
  )

  const [
    headers,
    setHeaders,
  ] = useState<string[]>([])

  const [
    wizardBusy,
    setWizardBusy,
  ] = useState(false)

  const [
    wizardError,
    setWizardError,
  ] = useState<string | null>(
    null,
  )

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

        setConnections(
          result.data,
        )

        /*
         * Adoption runs after the connection list is known. It observes an
         * existing resumable run and never starts one.
         */
        void adoptFullRefresh(result.data)

        const metricEntries =
          await Promise.all(
            result.data.map(
              async ({
                connection,
              }) => {
                try {
                  const itemResponse =
                    await fetch(
                      `${API_BASE_URL}/data-connections/${connection.id}/items`,
                    )

                  const itemResult =
                    await readJson<InventoryItemsResponse>(
                      itemResponse,
                    )

                  return [
                    connection.id,
                    {
                      itemCount:
                        itemResult
                          .data
                          .length,
                      normalizedCount:
                        itemResult
                          .data
                          .filter(
                            (item) =>
                              item
                                .normalizedToZero,
                          )
                          .length,
                    },
                  ] as const
                } catch {
                  return [
                    connection.id,
                    {
                      itemCount: 0,
                      normalizedCount: 0,
                    },
                  ] as const
                }
              },
            ),
          )

        setMetrics(
          Object.fromEntries(
            metricEntries,
          ),
        )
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

  const [
    pricingStatus,
    setPricingStatus,
  ] = useState<PricingStatusResponse | null>(
    null,
  )

  const [
    pricingStatusLoading,
    setPricingStatusLoading,
  ] = useState(true)

  const [
    pricingStatusError,
    setPricingStatusError,
  ] = useState<string | null>(null)

  function formatIndexBps(
    value: number | null,
  ) {
    if (value === null) {
      return '–'
    }

    return `${String(
      Math.round(value) / 100,
    ).replace('.', ',')}%`
  }

  function pricingDataStatusLabel(
    status: string | null,
  ) {
    switch (status) {
      case 'HAS_COMPETITOR':
        return 'Van versenytársi adat'
      case 'NO_COMPETITOR':
        return 'Nincs versenytársi adat'
      case 'PARTIAL_MARKET_DATA':
        return 'Részleges piaci adat'
      default:
        return 'Ismeretlen adatállapot'
    }
  }

  type PricingItem = {
    productId: string | null
    sku: string | null
    productName: string | null
    priceIndexBps: number | null
    medianIndexBps: number | null
    averageIndexBps: number | null
    dataStatus: string | null
    observedAt: string | null
    catalogMatched: boolean | null
    inclusionMode: string | null
    arukeresoFeedState:
      | 'IN_FEED'
      | 'NOT_IN_FEED'
      | 'UNKNOWN'
  }

  const PRICING_ITEMS_PAGE_SIZE = 20

  const [
    itemSearch,
    setItemSearch,
  ] = useState('')
  const [
    appliedItemSearch,
    setAppliedItemSearch,
  ] = useState('')
  const [itemPage, setItemPage] = useState(0)
  const [pricingItems, setPricingItems] =
    useState<PricingItem[]>([])
  const [pricingItemsTotal, setPricingItemsTotal] =
    useState(0)
  const [
    pricingItemsLoading,
    setPricingItemsLoading,
  ] = useState(true)
  const [
    pricingItemsError,
    setPricingItemsError,
  ] = useState<string | null>(null)

  const loadPricingItems = useCallback(
    async (page: number, query: string) => {
    setPricingItemsLoading(true)
    setPricingItemsError(null)

    try {
      const params = new URLSearchParams({
        limit: String(PRICING_ITEMS_PAGE_SIZE),
        offset: String(
          page * PRICING_ITEMS_PAGE_SIZE,
        ),
      })

      if (query.trim() !== '') {
        params.set('search', query.trim())
      }

      const response = await fetch(
        `${API_BASE_URL}/arukereso/pricing/items?${params.toString()}`,
      )
      const result = (await response.json()) as {
        items?: PricingItem[]
        total?: number
        message?: string
      }

      if (
        !response.ok ||
        !Array.isArray(result.items) ||
        typeof result.total !== 'number'
      ) {
        throw new Error(
          result.message ??
            'A Pricing Cockpit termékek nem tölthetők be.',
        )
      }

      setPricingItems(result.items)
      setPricingItemsTotal(result.total)
    } catch (loadError) {
      setPricingItemsError(
        loadError instanceof Error
          ? loadError.message
          : 'A Pricing Cockpit termékek nem tölthetők be.',
      )
      setPricingItems([])
      setPricingItemsTotal(0)
    } finally {
      setPricingItemsLoading(false)
    }
    },
    [],
  )

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      void loadPricingItems(0, '')
    }, 0)

    return () => window.clearTimeout(timeoutId)
  }, [loadPricingItems])

  function applyItemSearch() {
    const query = itemSearch.trim()
    setAppliedItemSearch(query)
    setItemPage(0)
    void loadPricingItems(0, query)
  }

  function changeItemPage(nextPage: number) {
    setItemPage(nextPage)
    void loadPricingItems(
      nextPage,
      appliedItemSearch,
    )
  }

  function renderPricingItems() {
    const pageCount = Math.max(
      1,
      Math.ceil(
        pricingItemsTotal /
          PRICING_ITEMS_PAGE_SIZE,
      ),
    )

    return (
      <div className="pricekit-panel">
        <div className="pricekit-panel-heading">
          <span className="allegro-settings-eyebrow">
            PRICING COCKPIT TERMÉKEK
          </span>
        </div>

        <div className="pricekit-items-search">
          <input
            type="search"
            value={itemSearch}
            placeholder="SKU vagy terméknév keresése…"
            onChange={(event) =>
              setItemSearch(event.target.value)
            }
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                applyItemSearch()
              }
            }}
          />
          <button
            type="button"
            className="hub-primary-button"
            disabled={pricingItemsLoading}
            onClick={applyItemSearch}
          >
            Keresés
          </button>
        </div>

        {pricingItemsError ? (
          <p className="hub-muted-line">
            {pricingItemsError}
          </p>
        ) : pricingItemsLoading &&
          pricingItems.length === 0 ? (
          <p className="hub-muted-line">
            Termékek betöltése…
          </p>
        ) : pricingItems.length === 0 ? (
          <p className="hub-muted-line">
            Nincs ilyen SKU a Pricing Cockpit
            aktuális adatai között.
          </p>
        ) : (
          <>
            <div className="campaign-offers-table-wrapper">
              <table className="campaign-offers-table pricekit-items-table">
                <thead>
                  <tr>
                    <th>SKU</th>
                    <th>Termék</th>
                    <th>Piaci index</th>
                    <th>Mediánindex</th>
                    <th>Átlagindex</th>
                    <th>Piaci adatállapot</th>
                    <th>Katalógus</th>
                    <th>Árukereső</th>
                  </tr>
                </thead>
                <tbody>
                  {pricingItems.map((item) => (
                    <tr key={item.productId ?? item.sku ?? ''}>
                      <td>
                        <strong>
                          {item.sku ?? '–'}
                        </strong>
                      </td>
                      <td>
                        {item.productName ?? '–'}
                      </td>
                      <td>
                        {formatIndexBps(
                          item.priceIndexBps,
                        )}
                      </td>
                      <td>
                        {formatIndexBps(
                          item.medianIndexBps,
                        )}
                      </td>
                      <td>
                        {formatIndexBps(
                          item.averageIndexBps,
                        )}
                      </td>
                      <td>
                        {pricingDataStatusLabel(
                          item.dataStatus,
                        )}
                      </td>
                      <td>
                        {item.catalogMatched ===
                        null ? (
                          '–'
                        ) : (
                          <span
                            className={`arukereso-feed-badge ${
                              item.catalogMatched
                                ? 'is-included'
                                : 'is-excluded'
                            }`}
                          >
                            {item.catalogMatched
                              ? 'Egyező'
                              : 'Nincs egyezés'}
                          </span>
                        )}
                      </td>
                      <td>
                        {item.arukeresoFeedState ===
                        'UNKNOWN' ? (
                          '–'
                        ) : (
                          <span
                            className={`arukereso-feed-badge ${
                              item.arukeresoFeedState ===
                              'IN_FEED'
                                ? 'is-included'
                                : 'is-excluded'
                            }`}
                          >
                            {item.arukeresoFeedState ===
                            'IN_FEED'
                              ? 'Feedben'
                              : 'Nincs feedben'}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="pricekit-pager">
              <span>
                {pricingItemsTotal === 0
                  ? '0 találat'
                  : `${itemPage * PRICING_ITEMS_PAGE_SIZE + 1}–${Math.min(
                      (itemPage + 1) *
                        PRICING_ITEMS_PAGE_SIZE,
                      pricingItemsTotal,
                    )} / ${pricingItemsTotal}`}
              </span>
              <div>
                <button
                  type="button"
                  className="secondary-button"
                  disabled={
                    pricingItemsLoading ||
                    itemPage === 0
                  }
                  onClick={() =>
                    changeItemPage(itemPage - 1)
                  }
                >
                  Előző
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  disabled={
                    pricingItemsLoading ||
                    itemPage + 1 >= pageCount
                  }
                  onClick={() =>
                    changeItemPage(itemPage + 1)
                  }
                >
                  Következő
                </button>
              </div>
            </div>

            <small className="pricekit-note">
              Az Árukereső oszlop a feed-tagságot
              mutatja; az ajánlat aktivitásáról
              (eredeti DeliveryTime / NO) az élő
              feed-szabályok döntenek.
            </small>
          </>
        )}
      </div>
    )
  }

  async function loadPricingStatus() {
    setPricingStatusLoading(true)
    setPricingStatusError(null)

    try {
      const response = await fetch(
        `${API_BASE_URL}/arukereso/pricing/status`,
      )
      const result =
        (await response.json()) as PricingStatusResponse

      if (
        !response.ok ||
        typeof result.totalRows !== 'number' ||
        typeof result.currentRows !== 'number'
      ) {
        throw new Error(
          result.message ??
            'A pricing diagnosztika nem tölthető be.',
        )
      }

      setPricingStatus(result)
    } catch (loadError) {
      setPricingStatusError(
        loadError instanceof Error
          ? loadError.message
          : 'A pricing diagnosztika nem tölthető be.',
      )
      setPricingStatus(null)
    } finally {
      setPricingStatusLoading(false)
    }
  }

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      void loadConnections()
    }, 0)

    return () => window.clearTimeout(timeoutId)
  }, [])

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      void loadPricingStatus()
    }, 0)

    return () => window.clearTimeout(timeoutId)
  }, [])

  const handleTest =
    async (
      connectionId: string,
    ) => {
      setBusy({
        connectionId,
        action: 'test',
      })

      setMessage(null)
      setError(null)

      try {
        const response =
          await fetch(
            `${API_BASE_URL}/data-connections/${connectionId}/test`,
            {
              method: 'POST',
            },
          )

        const result =
          await readJson<TestResponse>(
            response,
          )

        setMessage(
          [
            'Kapcsolat rendben.',
            `${result.rowsImported} cikkszám`,
            `${result.rowsNormalizedToZero} érték 0-ra normalizálva.`,
          ].join(' '),
        )

        await loadConnections()
      } catch (testError) {
        setError(
          testError instanceof Error
            ? testError.message
            : 'A kapcsolat tesztelése sikertelen.',
        )
      } finally {
        setBusy(null)
      }
    }

  const handleActivate =
    async (
      connectionId: string,
    ) => {
      setBusy({
        connectionId,
        action: 'activate',
      })

      setMessage(null)
      setError(null)

      try {
        const response =
          await fetch(
            `${API_BASE_URL}/data-connections/${connectionId}/activate`,
            {
              method: 'POST',
            },
          )

        await readJson<{
          connection: DataConnection
        }>(response)

        setMessage(
          'Az adatkapcsolat mostantól az aktív készletforrás.',
        )

        await loadConnections()
      } catch (activateError) {
        setError(
          activateError instanceof Error
            ? activateError.message
            : 'Az aktív készletforrás nem állítható be.',
        )
      } finally {
        setBusy(null)
      }
    }

  const handleImport =
    async (
      connectionId: string,
    ) => {
      setBusy({
        connectionId,
        action: 'import',
      })

      setMessage(null)
      setError(null)

      try {
        const response =
          await fetch(
            `${API_BASE_URL}/data-connections/${connectionId}/import`,
            {
              method: 'POST',
            },
          )

        const result =
          await readJson<ImportResponse>(
            response,
          )

        if (
          result.status ===
          'NO_CHANGE'
        ) {
          setMessage(
            `A készlet beolvasva: ${result.rowsImported} cikkszám, nincs változás.`,
          )
        } else {
          const removed =
            result.removedItemCount ??
            0

          setMessage(
            [
              `A készlet sikeresen beolvasva: ${result.rowsImported} cikkszám.`,
              `${result.changedItemCount} változás.`,
              removed > 0
                ? `${removed} eltűnt cikkszám eltávolítva.`
                : '',
            ]
              .filter(Boolean)
              .join(' '),
          )
        }

        await loadConnections()
      } catch (importError) {
        setError(
          importError instanceof Error
            ? importError.message
            : 'Az import sikertelen.',
        )
      } finally {
        setBusy(null)
      }
    }

  const inspectSpreadsheet =
    async () => {
      setWizardBusy(true)
      setWizardError(null)
      setHeaders([])
      setSkuSourceField('')
      setStockSourceField('')

      try {
        const response =
          await fetch(
            `${API_BASE_URL}/data-connections/google-sheets/inspect`,
            {
              method: 'POST',
              headers: {
                'Content-Type':
                  'application/json',
              },
              body: JSON.stringify({
                spreadsheet,
              }),
            },
          )

        const result =
          await readJson<InspectResponse>(
            response,
          )

        setInspectResult(result)

        const firstVisibleSheet =
          result.sheets.find(
            (sheet) =>
              !sheet.hidden,
          ) ??
          result.sheets[0]

        if (firstVisibleSheet) {
          setSheetName(
            firstVisibleSheet.title,
          )
        }

        if (
          !connectionName.trim() &&
          result.title
        ) {
          setConnectionName(
            result.title,
          )
        }
      } catch (inspectError) {
        setWizardError(
          inspectError instanceof Error
            ? inspectError.message
            : 'A Spreadsheet nem olvasható.',
        )
      } finally {
        setWizardBusy(false)
      }
    }

  const loadHeaders =
    async () => {
      if (!sheetName) {
        return
      }

      setWizardBusy(true)
      setWizardError(null)

      try {
        const response =
          await fetch(
            `${API_BASE_URL}/data-connections/google-sheets/inspect`,
            {
              method: 'POST',
              headers: {
                'Content-Type':
                  'application/json',
              },
              body: JSON.stringify({
                spreadsheet,
                sheetName,
                headerRow,
              }),
            },
          )

        const result =
          await readJson<InspectResponse>(
            response,
          )

        const loadedHeaders =
          result.headers ?? []

        setHeaders(
          loadedHeaders,
        )

        const normalized =
          loadedHeaders.map(
            (header) =>
              header
                .trim()
                .toLocaleLowerCase(
                  'hu-HU',
                ),
          )

        const skuGuess =
          normalized.findIndex(
            (header) =>
              header.includes(
                'cikkszám',
              ) ||
              header === 'sku',
          )

        const stockGuess =
          normalized.findIndex(
            (header) =>
              header.includes(
                'készlet',
              ) ||
              header.includes(
                'stock',
              ),
          )

        if (skuGuess >= 0) {
          setSkuSourceField(
            loadedHeaders[
              skuGuess
            ],
          )
        }

        if (stockGuess >= 0) {
          setStockSourceField(
            loadedHeaders[
              stockGuess
            ],
          )
        }
      } catch (headerError) {
        setWizardError(
          headerError instanceof Error
            ? headerError.message
            : 'A fejléc nem olvasható.',
        )
      } finally {
        setWizardBusy(false)
      }
    }

  const resetWizard =
    () => {
      setConnectionName('')
      setSpreadsheet('')
      setSheetName('')
      setHeaderRow(1)
      setSkuSourceField('')
      setStockSourceField('')
      setInspectResult(null)
      setHeaders([])
      setWizardError(null)
    }

  const closeWizard =
    () => {
      setShowCreate(false)
      resetWizard()
    }

  const createConnection =
    async () => {
      setWizardBusy(true)
      setWizardError(null)
      setMessage(null)

      try {
        const response =
          await fetch(
            `${API_BASE_URL}/data-connections`,
            {
              method: 'POST',
              headers: {
                'Content-Type':
                  'application/json',
              },
              body: JSON.stringify({
                name:
                  connectionName,
                spreadsheet,
                sheetName,
                headerRow,
                skuSourceField,
                stockSourceField,
              }),
            },
          )

        const created =
          await readJson<CreateResponse>(
            response,
          )

        const testResponse =
          await fetch(
            `${API_BASE_URL}/data-connections/${created.connection.id}/test`,
            {
              method: 'POST',
            },
          )

        if (testResponse.ok) {
          setMessage(
            'Az adatkapcsolat létrejött és a kapcsolat tesztje sikeres.',
          )
        } else {
          const testBody =
            (await testResponse
              .json()
              .catch(() => null)) as
              | {
                  error?: string
                }
              | null

          setMessage(
            [
              'Az adatkapcsolat elmentve,',
              'de a teszt hibát jelzett:',
              testBody?.error ??
                'ismeretlen hiba.',
            ].join(' '),
          )
        }

        closeWizard()

        await loadConnections()
      } catch (createError) {
        setWizardError(
          createError instanceof Error
            ? createError.message
            : 'Az adatkapcsolat nem hozható létre.',
        )
      } finally {
        setWizardBusy(false)
      }
    }

  const renderPriceKitOverview = (
    rows: ConnectionRow[],
  ) => {
    const coverage =
      pricingStatus?.coverage ?? null
    const counts =
      pricingStatus?.dataStatusCounts ?? null

    return (
      <div className="pricekit-panel">
        <div className="pricekit-panel-heading">
          <span className="allegro-settings-eyebrow">
            PRICING COCKPIT ÁTTEKINTÉS
          </span>
        </div>

        {rows.map(({ connection }) => {
          const health =
            getConnectionHealth(connection)

          return (
            <div
              className="pricekit-source"
              key={connection.id}
            >
              <div className="pricekit-source-top">
                <div>
                  <span className="pricekit-block-label">
                    Pricing Cockpit kapcsolat
                  </span>
                  <strong>
                    {connection.name}
                  </strong>
                  <small>
                    {getSourceLabel(
                      connection.sourceType,
                    )}
                  </small>
                </div>

                <span
                  className={
                    health === 'active'
                      ? 'platform-status platform-status-active'
                      : health === 'error'
                        ? 'connection-status status-error'
                        : 'platform-status platform-status-disconnected'
                  }
                >
                  <span
                    className={
                      health === 'error'
                        ? undefined
                        : 'platform-status-dot'
                    }
                  />
                  {health === 'active'
                    ? 'Aktív'
                    : health === 'error'
                      ? 'Hiba'
                      : 'Inaktív'}
                </span>
              </div>

              <div className="connection-metrics-grid">
                <div>
                  <span>
                    Kapcsolat állapota
                  </span>

                  <strong>
                    {getStatusLabel(
                      connection.status,
                    )}
                  </strong>
                </div>

                <div>
                  <span>
                    Utolsó frissítés
                  </span>

                  <strong className="connection-date-value">
                    {connection.lastSuccessfulAt
                      ? formatDate(
                          connection.lastSuccessfulAt,
                        )
                      : 'Nincs adat'}
                  </strong>
                </div>
              </div>
            </div>
          )
        })}

        <div className="pricekit-source">
          <div className="pricekit-source-top">
            <div>
              <span className="pricekit-block-label">
                Pricing Cockpit adatállapot
              </span>

              {pricingStatusLoading ? (
                <strong>
                  Betöltés…
                </strong>
              ) : pricingStatus ? (
                <strong className="pricekit-neutral">
                  {pricingStatus.pricingStatus ===
                  'HAS_DATA'
                    ? 'Van adat'
                    : 'Nincs adat'}
                </strong>
              ) : (
                <strong className="pricekit-neutral">
                  Nincs adat
                </strong>
              )}
            </div>
          </div>

          {pricingStatusError ? (
            <p className="hub-muted-line">
              A pricing diagnosztika nem
              érhető el.
            </p>
          ) : pricingStatus ? (
            <div className="connection-metrics-grid">
              <div>
                <span>
                  Legutóbbi pricing adat
                </span>

                <strong className="connection-date-value">
                  {pricingStatus.latestObservedAt
                    ? formatDate(
                        pricingStatus.latestObservedAt,
                      )
                    : 'Nincs adat'}
                </strong>
              </div>

              <div>
                <span>
                  Összes pricing sor
                </span>

                <strong>
                  {pricingStatus.totalRows}
                </strong>
              </div>

              <div>
                <span>
                  Aktuális pricing adatok
                </span>

                <strong>
                  {pricingStatus.currentRows}
                </strong>
              </div>

              {counts && (
                <div>
                  <span>
                    Piaci adatállapot
                  </span>

                  <strong>
                    {counts.hasCompetitor} van ·{' '}
                    {counts.noCompetitor} nincs ·{' '}
                    {counts.partialMarketData}{' '}
                    részleges
                  </strong>
                </div>
              )}
            </div>
          ) : null}

          {coverage && (
            <div className="pricekit-coverage">
              <span>
                Lefedettség a katalógushoz
                képest
              </span>

              <strong>
                {coverage.withCurrentPricing} /{' '}
                {coverage.candidateProducts}{' '}
                termék ·{' '}
                {String(
                  coverage.percent ?? 0,
                ).replace('.', ',')}
                %
              </strong>

              <small>
                A Pricing Cockpit jelenleg a
                katalógus kiválasztott
                termékkörét fedi le.
              </small>
            </div>
          )}

        </div>

        <div className="pricekit-fields">
          <span>
            Észlelt ármezők
          </span>

          <div>
            {[
              'Piaci index',
              'Mediánindex',
              'Átlagindex',
              'Piaci adatállapot',
            ].map((field) => (
              <span
                className="pricekit-chip"
                key={field}
              >
                {field}
              </span>
            ))}
          </div>

          <small>
            A Pricing Cockpit piaci
            árpozíció-indexeket szállít;
            abszolút aktuális- vagy akciós
            ármező nem része a jelenlegi
            adatfolyamnak.
          </small>
        </div>
      </div>
    )
  }

  return (
    <section className="hub-section data-connections-section">
      <div className="hub-section-heading">
        <div>
          <h3>Adatkapcsolatok</h3>

          <p>
            Külső adatforrások
            csatlakoztatása és kezelése.
          </p>
        </div>
      </div>

      {message && (
        <div className="connection-message connection-message-success">
          {message}
        </div>
      )}

      {error && (
        <div className="connection-message connection-message-error">
          {error}
        </div>
      )}

      {showCreate && (
        <div className="connection-wizard">
          <div className="connection-wizard-heading">
            <div>
              <p className="section-label">
                ÚJ ADATKAPCSOLAT
              </p>

              <h4>
                Google Sheets készletforrás
              </h4>

              <p>
                A Commerce Hub mindig
                cikkszám + készlet
                adatpárt olvas be.
              </p>
            </div>

            <span className="connection-source-badge">
              Google Sheets
            </span>
          </div>

          {wizardError && (
            <div className="connection-message connection-message-error">
              {wizardError}
            </div>
          )}

          <div className="connection-wizard-step">
            <div className="wizard-step-number">
              1
            </div>

            <div className="wizard-step-content">
              <h5>Spreadsheet</h5>

              <div className="wizard-grid wizard-grid-source">
                <label>
                  <span>
                    Kapcsolat neve
                  </span>

                  <input
                    type="text"
                    value={
                      connectionName
                    }
                    onChange={(
                      event,
                    ) =>
                      setConnectionName(
                        event
                          .target
                          .value,
                      )
                    }
                    placeholder="Pl. HU készletforrás"
                  />
                </label>

                <label className="wizard-wide-field">
                  <span>
                    Google Spreadsheet link
                  </span>

                  <input
                    type="text"
                    value={
                      spreadsheet
                    }
                    onChange={(
                      event,
                    ) => {
                      setSpreadsheet(
                        event
                          .target
                          .value,
                      )

                      setInspectResult(
                        null,
                      )

                      setHeaders([])
                    }}
                    placeholder="https://docs.google.com/spreadsheets/d/..."
                  />
                </label>
              </div>

              <button
                className="hub-secondary-button"
                type="button"
                disabled={
                  wizardBusy ||
                  !spreadsheet.trim()
                }
                onClick={() =>
                  void inspectSpreadsheet()
                }
              >
                {wizardBusy
                  ? 'Ellenőrzés…'
                  : 'Spreadsheet ellenőrzése'}
              </button>

              {inspectResult && (
                <div className="wizard-success-line">
                  <span className="wizard-success-dot" />

                  <span>
                    {inspectResult.title ??
                      'Spreadsheet'}{' '}
                    elérhető
                  </span>
                </div>
              )}
            </div>
          </div>

          {inspectResult && (
            <div className="connection-wizard-step">
              <div className="wizard-step-number">
                2
              </div>

              <div className="wizard-step-content">
                <h5>
                  Munkalap és fejléc
                </h5>

                <div className="wizard-grid">
                  <label>
                    <span>
                      Munkalap
                    </span>

                    <select
                      value={
                        sheetName
                      }
                      onChange={(
                        event,
                      ) => {
                        setSheetName(
                          event
                            .target
                            .value,
                        )

                        setHeaders(
                          [],
                        )

                        setSkuSourceField(
                          '',
                        )

                        setStockSourceField(
                          '',
                        )
                      }}
                    >
                      {inspectResult.sheets.map(
                        (sheet) => (
                          <option
                            key={
                              sheet.id ??
                              sheet.title
                            }
                            value={
                              sheet.title
                            }
                          >
                            {sheet.title}
                            {sheet.hidden
                              ? ' (rejtett)'
                              : ''}
                          </option>
                        ),
                      )}
                    </select>
                  </label>

                  <label>
                    <span>
                      Fejléc sora
                    </span>

                    <input
                      type="number"
                      min={1}
                      value={
                        headerRow
                      }
                      onChange={(
                        event,
                      ) =>
                        setHeaderRow(
                          Math.max(
                            1,
                            Number(
                              event
                                .target
                                .value,
                            ) || 1,
                          ),
                        )
                      }
                    />
                  </label>
                </div>

                <button
                  className="hub-secondary-button"
                  type="button"
                  disabled={
                    wizardBusy ||
                    !sheetName
                  }
                  onClick={() =>
                    void loadHeaders()
                  }
                >
                  Fejléc beolvasása
                </button>
              </div>
            </div>
          )}

          {headers.length > 0 && (
            <div className="connection-wizard-step">
              <div className="wizard-step-number">
                3
              </div>

              <div className="wizard-step-content">
                <h5>
                  Mezők összekötése
                </h5>

                <p>
                  Válaszd ki, melyik
                  forrásoszlop tartalmazza
                  a Commerce Hub két
                  készletmezőjét.
                </p>

                <div className="mapping-grid">
                  <div className="mapping-row">
                    <div className="mapping-target">
                      <span>
                        Commerce Hub
                      </span>

                      <strong>
                        Cikkszám
                      </strong>
                    </div>

                    <span className="mapping-arrow">
                      ←
                    </span>

                    <select
                      value={
                        skuSourceField
                      }
                      onChange={(
                        event,
                      ) =>
                        setSkuSourceField(
                          event
                            .target
                            .value,
                        )
                      }
                    >
                      <option value="">
                        Válassz oszlopot
                      </option>

                      {headers.map(
                        (header) => (
                          <option
                            key={
                              header
                            }
                            value={
                              header
                            }
                          >
                            {header}
                          </option>
                        ),
                      )}
                    </select>
                  </div>

                  <div className="mapping-row">
                    <div className="mapping-target">
                      <span>
                        Commerce Hub
                      </span>

                      <strong>
                        Készlet
                      </strong>
                    </div>

                    <span className="mapping-arrow">
                      ←
                    </span>

                    <select
                      value={
                        stockSourceField
                      }
                      onChange={(
                        event,
                      ) =>
                        setStockSourceField(
                          event
                            .target
                            .value,
                        )
                      }
                    >
                      <option value="">
                        Válassz oszlopot
                      </option>

                      {headers.map(
                        (header) => (
                          <option
                            key={
                              header
                            }
                            value={
                              header
                            }
                          >
                            {header}
                          </option>
                        ),
                      )}
                    </select>
                  </div>
                </div>

                <div className="normalization-note">
                  <strong>
                    Készletszabály:
                  </strong>{' '}
                  negatív, üres vagy
                  nem numerikus érték
                  automatikusan 0.
                </div>
              </div>
            </div>
          )}

          <div className="connection-wizard-footer">
            <button
              className="hub-secondary-button"
              type="button"
              onClick={
                closeWizard
              }
            >
              Mégse
            </button>

            <button
              className="hub-primary-button"
              type="button"
              disabled={
                wizardBusy ||
                !connectionName.trim() ||
                !spreadsheet.trim() ||
                !sheetName ||
                !skuSourceField ||
                !stockSourceField
              }
              onClick={() =>
                void createConnection()
              }
            >
              {wizardBusy
                ? 'Mentés…'
                : 'Adatkapcsolat mentése'}
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <div className="hub-empty-state">
          <strong>
            Adatkapcsolatok betöltése…
          </strong>
        </div>
      ) : connections.length === 0 ? (
        <div className="hub-empty-state">
          <strong>
            Még nincs adatkapcsolat
          </strong>

          <p>
            Elsőként egy Google Sheets
            készletforrást köthetsz be.
          </p>
        </div>
      ) : (
        <>
          {PURPOSE_SECTIONS.filter(
            (section) =>
              section.group !== 'OTHER' ||
              connections.some(
                (row) =>
                  getPurposeGroup(
                    row.connection.purpose,
                  ) === 'OTHER',
              ),
          ).map((section) => {
            const rows = connections.filter(
              (row) =>
                getPurposeGroup(
                  row.connection.purpose,
                ) === section.group,
            )

            return (
              <div
                className="data-connection-purpose"
                key={section.group}
              >
                <div className="data-connection-purpose-heading">
                  <div>
                    <h4>
                      {section.title}
                    </h4>
                    <p>
                      {section.description}
                    </p>
                  </div>

                  {section.canCreate && (
                    <button
                      className="hub-primary-button"
                      type="button"
                      onClick={() =>
                        setShowCreate(
                          (current) =>
                            !current,
                        )
                      }
                    >
                      {showCreate
                        ? 'Bezárás'
                        : '+ Készletforrás hozzáadása'}
                    </button>
                  )}
                </div>

                {section.group ===
                  'PRICING' &&
                  rows.length > 0 &&
                  renderPriceKitOverview(rows)}

                {section.group === 'PRICING' &&
                  renderPricingItems()}

                {rows.length === 0 ? (
                  <p className="hub-muted-line">
                    {section.emptyLabel}
                  </p>
                ) : (
                  <div className="data-connection-list">
                    {rows.map(
                      ({
                        connection,
                        config,
                      }) => {
                        const metric =
                          metrics[
                            connection.id
                          ] ?? {
                            itemCount: 0,
                            normalizedCount: 0,
                          }

                        const testing =
                          busy?.connectionId ===
                            connection.id &&
                          busy.action ===
                            'test'

                        const importing =
                          busy?.connectionId ===
                            connection.id &&
                          busy.action ===
                            'import'

                        return (
                          <article
                            className={`data-connection-card${connection.isActive ? ' data-connection-card-active' : ''}`}
                            key={
                              connection.id
                            }
                          >
                            <div className="data-connection-card-top">
                              <div className="data-connection-identity">
                                <div className="connection-source-mark connection-source-mark-google-sheets">
                                  GS
                                </div>

                                <div>
                                  <div className="connection-card-title-line">
                                    <h4>
                                      {
                                        connection.name
                                      }
                                    </h4>

                                    <span
                                      className={`connection-status status-${getStatusClass(
                                        connection.status,
                                      )}`}
                                    >
                                      <span />

                                      {getStatusLabel(
                                        connection.status,
                                      )}
                                    </span>

                                    {connection.isActive && (
                                      <span className="active-source-badge">
                                        {`Aktív ${getPurposeLabel(
                                          connection.purpose,
                                        ).toLowerCase()}`}
                                      </span>
                                    )}
                                  </div>

                                  <p>
                                    {getSourceLabel(
                                      connection.sourceType,
                                    )}{' '}
                                    ·{' '}
                                    {getPurposeLabel(
                                      connection.purpose,
                                    )}
                                  </p>
                                </div>
                              </div>

                              {config
                                ?.spreadsheetUrl && (
                                <a
                                  className="connection-source-link"
                                  href={
                                    config.spreadsheetUrl
                                  }
                                  target="_blank"
                                  rel="noreferrer"
                                >
                                  Forrás megnyitása ↗
                                </a>
                              )}
                            </div>

                            <div className="connection-visual-flow">
                              <div className="connection-flow-node">
                                <span className="connection-flow-node-icon connection-flow-node-icon-google-sheets">
                                  GS
                                </span>

                                <div>
                                  <strong>
                                    Google Sheets
                                  </strong>

                                  <small>
                                    {config
                                      ?.sheetName ??
                                      'Nincs munkalap'}
                                  </small>
                                </div>
                              </div>

                              <div className="connection-flow-line">
                                <span />
                                <b>›</b>
                              </div>

                              <div className="connection-flow-node connection-flow-node-hub">
                                <span className="connection-flow-node-icon">
                                  CH
                                </span>

                                <div>
                                  <strong>
                                    Commerce Hub
                                  </strong>

                                  <small>
                                    SKU + készlet
                                  </small>
                                </div>
                              </div>
                            </div>

                            <div className="connection-metrics-grid">
                              <div>
                                <span>
                                  Importált tételek
                                </span>

                                <strong>
                                  {
                                    metric.itemCount
                                  }
                                </strong>
                              </div>

                              <div>
                                <span>
                                  0-ra normalizálva
                                </span>

                                <strong>
                                  {
                                    metric.normalizedCount
                                  }
                                </strong>
                              </div>

                              <div>
                                <span>
                                  Utolsó sikeres beolvasás
                                </span>

                                <strong className="connection-date-value">
                                  {formatDate(
                                    connection
                                      .lastSuccessfulAt,
                                  )}
                                </strong>
                              </div>
                            </div>

                            {config && (
                              <div className="connection-config-grid">
                                <div>
                                  <span>
                                    Munkalap
                                  </span>

                                  <strong>
                                    {
                                      config.sheetName
                                    }
                                  </strong>
                                </div>

                                <div>
                                  <span>
                                    Cikkszám
                                  </span>

                                  <strong>
                                    {
                                      config.skuSourceField
                                    }
                                  </strong>
                                </div>

                                <div>
                                  <span>
                                    Készlet
                                  </span>

                                  <strong>
                                    {
                                      config.stockSourceField
                                    }
                                  </strong>
                                </div>
                              </div>
                            )}

                            {connection.lastError && (
                              <div className="connection-inline-error">
                                {
                                  connection.lastError
                                }
                              </div>
                            )}

                            <DataConnectionSchedulePanel
                              connectionId={
                                connection.id
                              }
                              isActive={
                                connection.isActive
                              }
                            />

                            <div className="connection-card-actions">
                              {connection.isActive && connection.purpose === 'INVENTORY' && (
                                <button className="hub-primary-button" type="button"
                                  disabled={busy !== null || fullRefreshLocked}
                                  onClick={() => void handleFullRefresh(connection.id)}>
                                  {fullRefreshBusy ? 'Teljes készletfrissítés…' : 'Teljes készletfrissítés – Allegro készlet frissítésével (átmeneti)'}
                                </button>
                              )}
                              {!connection.isActive && (
                                <button
                                  className="hub-secondary-button"
                                  type="button"
                                  disabled={
                                    busy !== null ||
                                    (
                                      connection.status !== 'READY' &&
                                      connection.status !== 'ACTIVE'
                                    )
                                  }
                                  onClick={() =>
                                    void handleActivate(
                                      connection.id,
                                    )
                                  }
                                >
                                  {busy?.connectionId ===
                                    connection.id &&
                                  busy.action ===
                                    'activate'
                                    ? 'Beállítás…'
                                    : 'Aktív készletforrásként'}
                                </button>
                              )}

                              <button
                                className="hub-secondary-button"
                                type="button"
                                disabled={
                                  busy !== null
                                }
                                onClick={() =>
                                  void handleTest(
                                    connection.id,
                                  )
                                }
                              >
                                {testing
                                  ? 'Tesztelés…'
                                  : 'Kapcsolat tesztelése'}
                              </button>

                              <button
                                className="hub-primary-button"
                                type="button"
                                disabled={
                                  busy !== null || fullRefreshLocked
                                }
                                onClick={() =>
                                  void handleImport(
                                    connection.id,
                                  )
                                }
                              >
                                {importing
                                  ? 'Beolvasás…'
                                  : 'Készletadatok beolvasása'}
                              </button>
                            </div>
                            {fullRefreshRun && (
                              <div role="status">
                                Teljes készletfrissítés: {fullRefreshRun.runId} — {fullRefreshRun.status}
                                {fullRefreshActive && <span> · A frissítés automatikusan folytatódik.</span>}
                                {fullRefreshRun.finishedAt && <span> · Befejezve: {fullRefreshRun.finishedAt} · Forrásváltozás: {fullRefreshRun.changedItemCount ?? 0}. Az Allegro eredménye és a függő műveletek az Előzményekben láthatók.</span>}
                                {fullRefreshRun.error && <p>{fullRefreshRun.error}</p>}
                                {fullRefreshActive && <button type="button" disabled={fullRefreshBusy} onClick={() => void observeFullRefresh()}>Futás állapotának ellenőrzése (csak olvasás)</button>}
                              </div>
                            )}
                          </article>
                        )
                      },
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </>
      )}
    </section>
  )
}

export default DataConnectionsSettings
