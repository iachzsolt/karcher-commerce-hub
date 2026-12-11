import React from 'react'
import { Link } from 'react-router-dom'
import { useInventoryRefreshController } from '../context/InventoryRefreshContext'
import { deriveLiveProgress, formatCounter, formatPercent, type InventoryLiveProgress } from '../utils/inventoryStats'

function getProgress(run: { automationDetailsJson?: string | null } | null): InventoryLiveProgress {
  if (!run?.automationDetailsJson) return { available: false, final: false, phase: null, totalListings: null, completedListings: null, currentBatchHandled: null, handledListings: null, remainingListings: null, completedBatches: null, totalBatches: null, percent: null, pendingListings: null }
  return deriveLiveProgress(run.automationDetailsJson)
}

export function GlobalInventoryRefreshIndicator() {
  const controller = useInventoryRefreshController()
  const [state, setState] = React.useState(controller.getState())

  React.useEffect(() => {
    return controller.subscribe(setState)
  }, [controller])

  const { active, run, generation } = state

  if (!active) return null

  const progress = getProgress(run ?? null)
  const showProgress = progress.available && progress.totalListings !== null && progress.totalListings > 0

  return (
    <div className="global-inventory-refresh-indicator" data-generation={generation}>
      <span className="indicator-pulse" aria-hidden="true" />
      <span className="indicator-label">
        Készletszinkronizáció fut…
      </span>
      {showProgress && (
        <>
          <span className="indicator-progress-text">
            {formatCounter(progress.handledListings)} / {formatCounter(progress.totalListings)} · {formatPercent(progress.percent)}
          </span>
          <div className="indicator-progress-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress.percent ?? 0)} aria-label="Készletszinkronizáció haladása">
            <span style={{ width: `${progress.percent ?? 0}%` }} />
          </div>
        </>
      )}
      {!showProgress && <span className="indicator-loading">Előkészítés…</span>}
      <Link
        to="/allegro/settings"
        className="indicator-link"
      >
        Részletek a Beállítások oldalán →
      </Link>
    </div>
  )
}