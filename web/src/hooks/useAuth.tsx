/**
 * Auth провайдър — сесията се носи от httpOnly бисквитки (access_token,
 * refresh_token). Клиентът не съхранява JWT никъде в localStorage.
 *
 * Персистиране на роля/имейл:
 *   Браузърът не може да прочете httpOnly бисквитките, затова role и email
 *   се запазват в sessionStorage само като UI state (не за security решения).
 *   При всяко зареждане на страницата правим GET /api/auth/me,
 *   което верифицира бисквитката на сървъра и връща актуалните данни.
 *
 * CSRF:
 *   При всяка state-changing заявка четем XSRF-TOKEN бисквитката (readable)
 *   и я изпращаме в X-CSRF-Token header.
 */
import { useState, useEffect, useCallback, type ReactNode } from 'react'
import axios from 'axios'
import { AuthContext } from './authContext'

/** Чете XSRF-TOKEN бисквитката (не е httpOnly — умишлено). */
function getCsrfToken(): string {
  return document.cookie
    .split(';')
    .map(c => c.trim())
    .find(c => c.startsWith('XSRF-TOKEN='))
    ?.slice('XSRF-TOKEN='.length) ?? ''
}

export function AuthProvider({ children }: { children: ReactNode }) {
  // Нямаме JWT в паметта — само role и email за UI.
  // Истинската автентикация е в httpOnly бисквитката на браузъра.
  const [role,  setRole]  = useState<string | null>(() => sessionStorage.getItem('fr_role'))
  const [email, setEmail] = useState<string | null>(() => sessionStorage.getItem('fr_email'))
  // token е винаги null — запазваме го само за съвместимост на AuthCtx интерфейса.
  // Компонентите трябва да спрат да го ползват за Authorization header.
  const token = null

  const login = useCallback((_token: string, r: string, e: string) => {
    // _token се игнорира — токенът вече е в httpOnly бисквитката
    sessionStorage.setItem('fr_role',  r)
    sessionStorage.setItem('fr_email', e)
    setRole(r); setEmail(e)
  }, [])

  const logout = useCallback(async () => {
    sessionStorage.removeItem('fr_role')
    sessionStorage.removeItem('fr_email')
    setRole(null); setEmail(null)
    try {
      await axios.post('/api/auth/logout', {}, {
        withCredentials: true,
        headers: { 'X-CSRF-Token': getCsrfToken() },
      })
    } catch {
      // Ако logout заявката гърми (напр. мрежова грешка), UI е вече изчистен
    }
  }, [])

  // При зареждане: проверяваме дали бисквитката е валидна само ако:
  //   а) вече имаме role в sessionStorage (потребителят е бил влязъл), ИЛИ
  //   б) сме на admin домейна (където влизането е задължително за всяка страница)
  // На публичния домейн без sessionStorage role НЕ викаме /auth/me —
  // публичните посетители нямат акаунт и 401 не трябва да ги засяга.
  useEffect(() => {
    const isAdminHost = window.location.hostname.startsWith('admin.')
    const hasStoredRole = Boolean(sessionStorage.getItem('fr_role'))
    if (!isAdminHost && !hasStoredRole) return

    axios.get('/api/auth/me', { withCredentials: true })
      .then(res => {
        sessionStorage.setItem('fr_role',  res.data.role)
        sessionStorage.setItem('fr_email', res.data.email)
        setRole(res.data.role)
        setEmail(res.data.email)
      })
      .catch(() => {
        // Бисквитката е изтекла или невалидна — изчистваме UI state
        sessionStorage.removeItem('fr_role')
        sessionStorage.removeItem('fr_email')
        setRole(null); setEmail(null)
      })
  }, [])

  // Обновяваме access_token + XSRF-TOKEN преди изтичане (на всеки 10 мин)
  useEffect(() => {
    if (!role) return  // не сме влезли

    const refresh = async () => {
      try {
        const res = await axios.post('/api/auth/refresh', {}, {
          withCredentials: true,
          headers: { 'X-CSRF-Token': getCsrfToken() },
        })
        // Сървърът вече е задал нови бисквитки; само обновяваме UI state
        setRole(res.data.role)
        setEmail(res.data.email)
        sessionStorage.setItem('fr_role',  res.data.role)
        sessionStorage.setItem('fr_email', res.data.email)
      } catch {
        void logout()
      }
    }

    const id = setInterval(refresh, 10 * 60 * 1000)
    return () => clearInterval(id)
  }, [role, logout])

  return (
    <AuthContext.Provider value={{ token, role, email, login, logout }}>
      {children}
    </AuthContext.Provider>
  )
}
