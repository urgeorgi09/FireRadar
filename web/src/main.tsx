// FireRadar, Copyright (C) 2026 Георги Урумов
// SPDX-License-Identifier: AGPL-3.0-only

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { BrowserRouter } from 'react-router-dom'
import axios from 'axios'
import App from './App'
import './index.css'

// ── Axios глобална конфигурация ─────────────────────────────────────────────
// credentials: 'include' — изпраща httpOnly бисквитките при всяка заявка
axios.defaults.withCredentials = true

/** Чете XSRF-TOKEN бисквитката (не е httpOnly). */
function getCsrfToken(): string {
  return document.cookie
    .split(';')
    .map(c => c.trim())
    .find(c => c.startsWith('XSRF-TOKEN='))
    ?.slice('XSRF-TOKEN='.length) ?? ''
}

// ── Request interceptor: добавя X-CSRF-Token при state-changing заявки ───────
axios.interceptors.request.use(req => {
  const method = (req.method ?? '').toUpperCase()
  if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(method)) {
    const csrf = getCsrfToken()
    if (csrf) req.headers['X-CSRF-Token'] = csrf
  }
  return req
})

// ── Response interceptor: 401 → logout ──────────────────────────────────────
// Хваща изтекъл токен и пренасочва към login.
// САМО на admin домейна — публичният домейн няма login страница.
axios.interceptors.response.use(
  res => res,
  err => {
    if (err?.response?.status === 401) {
      sessionStorage.removeItem('fr_role')
      sessionStorage.removeItem('fr_email')
      // Пренасочваме към login само ако сме на admin домейна
      const isAdminHost = window.location.hostname.startsWith('admin.')
      if (isAdminHost && !window.location.pathname.includes('/login')) {
        window.location.href = '/login'
      }
    }
    return Promise.reject(err)
  }
)

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (failureCount, error: any) => {
        if ([401, 403, 404].includes(error?.response?.status)) return false
        return failureCount < 2
      },
      staleTime: 30_000,
    },
  },
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>
)
