import { useEffect } from 'react'
import { Routes, Route, Navigate, useLocation } from 'react-router-dom'
import { AuthProvider } from './hooks/useAuth'
import { useAuth } from './hooks/authContext'
import LoginPage      from './pages/LoginPage'
import MapPage        from './pages/MapPage'
import AlertsPage     from './pages/AlertsPage'
import OperationsPage from './pages/OperationsPage'
import AdminPage      from './pages/AdminPage'
import Navbar         from './components/Navbar'
import { ThemeProvider } from './hooks/ThemeProvider'
import { getAdminUrl, isAdminHost } from './utils/hosts'

function Inner() {
  const { role, logout } = useAuth()
  const adminHost = isAdminHost()
  const isMapPage = useLocation().pathname === '/map'
  // isLoggedIn: role е зададена = потребителят е автентикиран чрез httpOnly бисквитка
  const isLoggedIn = Boolean(role)

  useEffect(() => {
    if (adminHost && isLoggedIn && role !== 'admin' && role !== 'dispatcher') logout()
  }, [adminHost, isLoggedIn, role, logout])

  return (
    <div className="app">
      {(!adminHost || isLoggedIn) && <Navbar />}
      {adminHost ? (
        <Routes>
          <Route path="/login" element={
            isLoggedIn
              ? <Navigate to={role === 'admin' ? '/admin' : '/operations'} />
              : <LoginPage />
          } />
          <Route path="/map" element={isLoggedIn ? <MapPage /> : <Navigate to="/login" />} />
          <Route path="/alerts" element={isLoggedIn ? <AlertsPage /> : <Navigate to="/login" />} />
          <Route path="/operations" element={
            (role === 'dispatcher' || role === 'admin') ? <OperationsPage /> : <Navigate to="/login" />
          } />
          <Route path="/admin" element={
            role === 'admin' ? <AdminPage /> : <Navigate to={isLoggedIn ? '/operations' : '/login'} />
          } />
          <Route path="*" element={
            <Navigate to={isLoggedIn ? (role === 'admin' ? '/admin' : '/operations') : '/login'} />
          } />
        </Routes>
      ) : (
        <Routes>
          <Route path="/map" element={<MapPage />} />
          <Route path="/alerts" element={<AlertsPage />} />
          <Route path="/login" element={<Navigate to={getAdminUrl()} />} />
          <Route path="*" element={<Navigate to="/map" />} />
        </Routes>
      )}
      <footer className={`app-footer${isMapPage ? ' app-footer-map' : ''}`}>
        <a
          href="https://github.com/urgeorgi09/FireRadar"
          target="_blank"
          rel="noopener noreferrer"
        >
          Изходен код (AGPL-3.0)
        </a>
      </footer>
    </div>
  )
}

export default function App() {
  return <ThemeProvider><AuthProvider><Inner /></AuthProvider></ThemeProvider>
}
