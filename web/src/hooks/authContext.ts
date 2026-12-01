import { createContext, useContext } from 'react'

export interface AuthCtx {
  /**
   * Винаги null — токенът се носи от httpOnly бисквитка.
   * Запазено за обратна съвместимост с компоненти, които проверяват `!!token`.
   */
  token: string | null
  role:  string | null
  email: string | null
  /** _token се игнорира — токенът вече е в бисквитката */
  login:  (token: string, role: string, email: string) => void
  logout: () => void | Promise<void>
}

export const AuthContext = createContext<AuthCtx>(null!)

export const useAuth = () => useContext(AuthContext)
