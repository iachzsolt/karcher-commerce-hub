import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { useInventoryRefreshController } from '../context/InventoryRefreshContext'

export function GlobalInventoryRefreshIndicator() {
  const controller = useInventoryRefreshController()
  const [state, setState] = useState(controller.getState())

  useEffect(() => {
    return controller.subscribe(setState)
  }, [controller])

  const { active, generation } = state

  if (!active) return null

  return (
    <div className="global-inventory-refresh-indicator" data-generation={generation}>
      <span className="indicator-pulse" aria-hidden="true" />
      <span className="indicator-label">
        Készletszinkronizáció fut…
      </span>
      <Link
        to="/allegro/settings"
        className="indicator-link"
      >
        Részletek a Beállítások oldalán →
      </Link>
    </div>
  )
}