import { createContext, useContext, useMemo, useEffect, type ReactNode } from 'react'
import { API_BASE_URL } from '../config/api'
import { InventoryRefreshController } from '../utils/inventoryRefreshController'

const Ctx = createContext<InventoryRefreshController | null>(null)

function createAuthenticatedRequest(): (input: string, init?: RequestInit) => Promise<Response> {
  return (input, init) => fetch(input, init)
}

export function InventoryRefreshProvider({ children }: { children: ReactNode }) {
  const controller = useMemo(
    () => new InventoryRefreshController({
      baseUrl: API_BASE_URL,
      request: createAuthenticatedRequest(),
    }),
    []
  )

  useEffect(() => {
    const handleAuthRequired = () => {
      controller.onLogout()
    }
    window.addEventListener('commerce-hub:auth-required', handleAuthRequired)
    return () => {
      window.removeEventListener('commerce-hub:auth-required', handleAuthRequired)
    }
  }, [controller])

  return <Ctx.Provider value={controller}>{children}</Ctx.Provider>
}

export function useInventoryRefreshController() {
  const c = useContext(Ctx)
  if (!c) throw new Error('InventoryRefreshProvider missing')
  return c
}
