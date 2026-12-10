import { createContext, useContext, useMemo, useEffect, createElement, type ReactNode } from 'react'
import { API_BASE_URL } from '../config/api.ts'
import { InventoryRefreshController } from '../utils/inventoryRefreshController.ts'

export const InventoryRefreshContext = createContext<InventoryRefreshController | null>(null)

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

  return createElement(InventoryRefreshContext.Provider, { value: controller }, children)
}

export function useInventoryRefreshController() {
  const c = useContext(InventoryRefreshContext)
  if (!c) throw new Error('InventoryRefreshProvider missing')
  return c
}
