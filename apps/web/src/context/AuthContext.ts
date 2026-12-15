import { createContext, useContext } from 'react'

export type CommerceHubUser = {
  email: string
  role: 'VIEWER' | 'ADMIN'
}

export const AuthContext =
  createContext<CommerceHubUser | null>(null)

export function useCommerceHubUser() {
  return useContext(AuthContext)
}
