import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import axios from 'axios'
import { useAuth } from '../hooks/authContext'
import { Icon } from '../components/Icon'
import type { IconName } from '../components/iconPaths'
import { AUDIT_ACTION_LABEL, ROLE_LABEL, label } from '@fireradar/shared'

const ROLE_BG: Record<string, string> = ROLE_LABEL

export default function AdminPage() {
  const { role } = useAuth()
  const qc = useQueryClient()
  const [activeTab, setActiveTab] = useState<'users' | 'audit' | 'stats' | 'sensors' | 'verify'>('users')
  const [simMsg, setSimMsg]       = useState('')
  const [rejectTarget, setRejectTarget] = useState<{ type: 'volunteer' | 'operator'; userId: number; email: string } | null>(null)
  const [rejectReason, setRejectReason] = useState('')
  const tabs: { id: 'users' | 'audit' | 'stats' | 'sensors' | 'verify'; label: string; icon: IconName }[] = [
    { id: 'users',  label: 'Потребители',       icon: 'users' },
    { id: 'verify', label: 'Верификация',        icon: 'check' },
    { id: 'audit',  label: 'Журнал',             icon: 'file-list' },
    { id: 'stats',  label: 'Статистика',         icon: 'chart' },
    { id: 'sensors',label: 'Сензори',            icon: 'radio' },
  ]

  const { data: users,  isLoading: usersLoading  } = useQuery({ queryKey: ['admin-users'],  queryFn: () => axios.get('/api/admin/users').then(r => r.data), enabled: role === 'admin' })
  const { data: audit,  isLoading: auditLoading  } = useQuery({ queryKey: ['admin-audit'],  queryFn: () => axios.get('/api/admin/audit?limit=30').then(r => r.data), enabled: role === 'admin' && activeTab === 'audit' })
  const { data: stats,  isLoading: statsLoading  } = useQuery({ queryKey: ['admin-stats'],  queryFn: () => axios.get('/api/admin/stats').then(r => r.data), enabled: role === 'admin' && activeTab === 'stats', refetchInterval: 30000 })
  const { data: towers } = useQuery({ queryKey: ['towers'],       queryFn: () => axios.get('/api/towers').then(r => r.data), enabled: role === 'admin' })
  const { data: pending, isLoading: pendingLoading } = useQuery({
    queryKey: ['admin-pending-verifications'],
    queryFn: () => axios.get('/api/admin/pending-verifications').then(r => r.data),
    enabled: role === 'admin' && activeTab === 'verify',
    refetchInterval: 30000,
  })

  const changeRole = useMutation({
    mutationFn: ({ id, role: r }: { id: number; role: string }) =>
      axios.patch(`/api/admin/users/${id}/role`, { role: r }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-users'] }),
  })

  const toggleUser = useMutation({
    mutationFn: ({ id, active }: { id: number; active: boolean }) =>
      axios.patch(`/api/admin/users/${id}/status`, { active }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-users'] }),
  })

  const verifyVolunteer = useMutation({
    mutationFn: ({ userId, is_verified }: { userId: number; is_verified: boolean }) =>
      axios.patch(`/api/admin/verify/volunteers/${userId}`, { is_verified }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-pending-verifications'] }),
  })

  const verifyOperator = useMutation({
    mutationFn: ({ userId, is_verified }: { userId: number; is_verified: boolean }) =>
      axios.patch(`/api/admin/verify/drone-operators/${userId}`, { is_verified }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-pending-verifications'] }),
  })

  const simulateSensor = useMutation({
    mutationFn: (tower_id: number) =>
      axios.post(`/api/sensors/simulate/${tower_id}`, {}),
    onSuccess: (res) => {
      setSimMsg(`Сигнал изпратен от "${res.data.alert?.tower_id ? 'кула' : ''}" — увереност ${Math.round(res.data.alert?.confidence * 100)}%`)
      qc.invalidateQueries({ queryKey: ['tower-alerts'] })
      setTimeout(() => setSimMsg(''), 4000)
    },
  })

  if (role !== 'admin') return (
    <div style={{ padding: '2rem', color: 'var(--muted)' }}>
      Само администратори имат достъп до тази страница.
    </div>
  )

  return (
    <>
    <div className="alerts-page" style={{ maxWidth: 960 }}>
      <h2 className="icon-heading"><Icon name="settings" /> Администраторски панел</h2>

      {/* Табове */}
      <div className="mode-tabs" style={{ marginBottom: '1.5rem', marginTop: '1rem', justifyContent: 'flex-start' }}>
        {tabs.map(t => (
          <button key={t.id} className={activeTab === t.id ? 'active' : ''} onClick={() => setActiveTab(t.id)}>
            <Icon name={t.icon} size={16} /> {t.label}
          </button>
        ))}
      </div>

      {/* Потребители */}
      {activeTab === 'users' && (
        <div>
          <h3 style={{ marginBottom: '0.75rem' }}>Потребители</h3>
          {usersLoading && <p style={{ color: 'var(--muted)' }}>Зареждане…</p>}
          {(users ?? []).map((u: any) => (
            <div key={u.id} className={`card alert-card ${u.active ? '' : 'status-dismissed'}`} style={{ marginBottom: '0.5rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                <div>
                  <strong>{u.email}</strong>
                  <span className="nav-role" style={{ marginLeft: '0.5rem' }}>{ROLE_BG[u.role] ?? u.role}</span>
                  {!u.active && <span style={{ marginLeft: '0.5rem', fontSize: '0.75rem', color: 'var(--extreme)' }}>ДЕАКТИВИРАН</span>}
                </div>
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <select
                    value={u.role}
                    onChange={e => changeRole.mutate({ id: u.id, role: e.target.value })}
                    className="date-input"
                    style={{ fontSize: '0.8rem' }}
                  >
                    <option value="citizen">Гражданин</option>
                    <option value="dispatcher">Диспечер</option>
                    <option value="admin">Администратор</option>
                  </select>
                  <button
                    className={`btn-sm ${u.active ? 'btn-dismiss' : 'btn-confirm'}`}
                    onClick={() => toggleUser.mutate({ id: u.id, active: !u.active })}
                  >
                    <Icon name={u.active ? 'lock' : 'unlock'} size={15} />
                    {u.active ? 'Деактивирай' : 'Активирай'}
                  </button>
                </div>
              </div>
              <p className="meta">{new Date(u.created_at).toLocaleString('bg-BG')}</p>
            </div>
          ))}
        </div>
      )}

      {/* Журнал */}
      {activeTab === 'audit' && (
        <div>
          <h3 style={{ marginBottom: '0.75rem' }}>Последни 30 действия</h3>
          {auditLoading && <p style={{ color: 'var(--muted)' }}>Зареждане…</p>}
          {!auditLoading && !(audit?.length) && <p style={{ color: 'var(--muted)' }}>Няма записи</p>}
          {(audit ?? []).map((a: any) => (
            <div key={a.id} className="card" style={{ marginBottom: '0.4rem', padding: '0.6rem 1rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span><strong>{a.actor_email}</strong> · <span style={{ color: 'var(--primary)' }}>{label(AUDIT_ACTION_LABEL, a.action)}</span>{a.target_id ? ` #${a.target_id}` : ''}</span>
                <span style={{ fontSize: '0.75rem', color: 'var(--muted)' }}>{new Date(a.created_at).toLocaleString('bg-BG')}</span>
              </div>
              {a.details && <p style={{ fontSize: '0.75rem', color: 'var(--muted)', marginTop: 2 }}>{JSON.stringify(a.details)}</p>}
            </div>
          ))}
        </div>
      )}

      {/* Верификация */}
      {activeTab === 'verify' && (
        <div>
          <h3 style={{ marginBottom: '0.75rem' }}>Верификация (ЗЗБ и ГВА)</h3>
          {pendingLoading && <p style={{ color: 'var(--muted)' }}>Зареждане…</p>}

          {!pendingLoading && !pending?.volunteers?.length && !pending?.operators?.length && (
            <p style={{ color: 'var(--muted)' }}>Няма чакащи верификации</p>
          )}

          {(pending?.volunteers ?? []).length > 0 && (
            <>
              <p style={{ fontSize: '0.78rem', color: 'var(--muted)', marginBottom: '0.5rem', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Доброволци (ЗЗБ)</p>
              {(pending.volunteers as any[]).map((v: any) => (
                <div key={v.user_id} className="card" style={{ marginBottom: '0.5rem', padding: '0.75rem 1rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                    <div>
                      <strong>{v.email}</strong>
                      {v.formation_name && <span style={{ marginLeft: '0.5rem', fontSize: '0.8rem', color: 'var(--muted)' }}>{v.formation_name}</span>}
                      {v.zzb_certificate_no && <span style={{ marginLeft: '0.5rem', fontSize: '0.78rem', color: 'var(--primary)' }}>ЗЗБ: {v.zzb_certificate_no}</span>}
                    </div>
                    <div style={{ display: 'flex', gap: '0.4rem' }}>
                      <button className="btn-sm btn-confirm" onClick={() => verifyVolunteer.mutate({ userId: v.user_id, is_verified: true })}>
                        <Icon name="check" size={14} /> Одобри
                      </button>
                      <button className="btn-sm btn-dismiss" onClick={() => { setRejectTarget({ type: 'volunteer', userId: v.user_id, email: v.email }); setRejectReason('') }}>
                        <Icon name="x" size={14} /> Откажи
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </>
          )}

          {(pending?.operators ?? []).length > 0 && (
            <>
              <p style={{ fontSize: '0.78rem', color: 'var(--muted)', marginBottom: '0.5rem', marginTop: '0.75rem', textTransform: 'uppercase', letterSpacing: '0.05em' }}>БЛА оператори (ГВА)</p>
              {(pending.operators as any[]).map((op: any) => (
                <div key={op.user_id} className="card" style={{ marginBottom: '0.5rem', padding: '0.75rem 1rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                    <div>
                      <strong>{op.email}</strong>
                      {op.gva_operator_id && <span style={{ marginLeft: '0.5rem', fontSize: '0.78rem', color: 'var(--primary)' }}>ГВА: {op.gva_operator_id}</span>}
                      {op.pilot_license_cat && <span style={{ marginLeft: '0.5rem', fontSize: '0.78rem', color: 'var(--muted)' }}>Кат. {op.pilot_license_cat}</span>}
                    </div>
                    <div style={{ display: 'flex', gap: '0.4rem' }}>
                      <button className="btn-sm btn-confirm" onClick={() => verifyOperator.mutate({ userId: op.user_id, is_verified: true })}>
                        <Icon name="check" size={14} /> Одобри
                      </button>
                      <button className="btn-sm btn-dismiss" onClick={() => { setRejectTarget({ type: 'operator', userId: op.user_id, email: op.email }); setRejectReason('') }}>
                        <Icon name="x" size={14} /> Откажи
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </>
          )}
        </div>
      )}

      {/* Статистика */}
      {activeTab === 'stats' && (
        <div>
          <h3 style={{ marginBottom: '0.75rem' }}>Системна статистика</h3>
          {statsLoading && <p style={{ color: 'var(--muted)' }}>Зареждане…</p>}
          {!statsLoading && !stats && <p style={{ color: 'var(--muted)' }}>Няма данни</p>}
          {stats && (<>
          <div className="ops-stats" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
            {[
              ['Потребители', stats.total_users],
              ['Граждани', stats.citizens],
              ['Диспечери', stats.dispatchers],
              ['Клетки', stats.total_cells],
              ['Прогнози', stats.total_forecasts],
              ['Сигнали', stats.total_alerts],
              ['Потвърдени', stats.confirmed_alerts],
              ['Сигнали от кули', stats.tower_alerts],
              ['Активни дронове', stats.active_drones],
              ['Push абонати', stats.push_subscribers === 0 ? 'няма абонати' : (stats.push_subscribers ?? '—')],
              ['Чакащи доброволци', stats.pending_volunteers],
              ['Чакащи оператори', stats.pending_operators],
            ].map(([lbl, val]) => (
              <div key={lbl as string} className="stat-box">
                <span>{val ?? '—'}</span>
                <label>{lbl}</label>
              </div>
            ))}
          </div>
          {stats.last_forecast_at && (
            <p style={{ marginTop: '1rem', fontSize: '0.82rem', color: 'var(--muted)' }}>
              Последна прогноза: {new Date(stats.last_forecast_at).toLocaleString('bg-BG')}
            </p>
          )}
          </>)}
        </div>
      )}

      {/* Сензори */}
      {activeTab === 'sensors' && (
        <div>
          <h3 style={{ marginBottom: '0.5rem' }}>Симулатор на сензорни сигнали</h3>
          <p style={{ fontSize: '0.85rem', color: 'var(--muted)', marginBottom: '1rem', lineHeight: 1.5 }}>
            При реална работа кулите изпращат сигнали към <code>POST /sensors/tower-alert</code> с <code>X-API-Key</code> header.
            Тук можеш да симулираш такъв сигнал от избрана кула — демонстрира оперативна съвместимост.
          </p>
          {simMsg && <p className="icon-heading" style={{ color: 'var(--low)', marginBottom: '0.75rem' }}><Icon name="check" size={16} /> {simMsg}</p>}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            {(towers ?? []).map((t: any) => (
              <div key={t.id} className="card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.6rem 1rem' }}>
                <div>
                  <strong className="icon-heading"><Icon name="tower" size={17} /> {t.name}</strong>
                  <span style={{ fontSize: '0.78rem', color: 'var(--muted)', marginLeft: '0.5rem' }}>
                    {Number(t.lat).toFixed(3)}, {Number(t.lon).toFixed(3)} · {t.radius_km} км
                  </span>
                </div>
                <button
                  className="btn-sm btn-recon"
                  onClick={() => simulateSensor.mutate(t.id)}
                  disabled={simulateSensor.isPending}
                >
                  <Icon name="radio" size={15} /> Симулирай сигнал
                </button>
              </div>
            ))}
          </div>
          <div className="card" style={{ marginTop: '1rem', fontSize: '0.82rem', color: 'var(--muted)' }}>
            <strong>Реален API endpoint:</strong>
            <pre style={{ marginTop: '0.5rem', background: 'var(--bg)', padding: '0.75rem', borderRadius: 6, overflowX: 'auto' }}>{`POST /sensors/tower-alert
Headers: X-API-Key: fr_<48-символен ключ>
Body: {
  "lat": 42.65,
  "lon": 23.28,
  "confidence": 0.87,
  "smoke_density": 0.6,
  "temperature": 85.5
}`}</pre>
          </div>
        </div>
      )}
    </div>

    {/* Reject модал */}
    {rejectTarget && (
      <div className="ops-modal-overlay" role="dialog" aria-modal="true" aria-label="Откажи верификация">
        <div className="ops-modal">
          <div className="ops-modal-header">
            <strong>Откажи верификация</strong>
            <button className="btn-sm btn-dismiss" onClick={() => setRejectTarget(null)}><Icon name="x" size={14} /></button>
          </div>
          <p style={{ fontSize: '0.85rem', marginBottom: '0.5rem' }}>
            {rejectTarget.email}
          </p>
          <label style={{ fontSize: '0.82rem', color: 'var(--muted)', display: 'block', marginBottom: '0.5rem' }}>
            Причина (незадължителна)
            <textarea
              className="ops-modal-input"
              style={{ minHeight: '64px', resize: 'vertical', marginTop: '0.3rem' }}
              value={rejectReason}
              onChange={e => setRejectReason(e.target.value)}
              placeholder="напр. Невалиден сертификат…"
              maxLength={500}
            />
          </label>
          <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end' }}>
            <button className="btn-sm btn-dismiss" onClick={() => setRejectTarget(null)}>Отказ</button>
            <button
              className="btn-sm btn-abort"
              onClick={() => {
                if (rejectTarget.type === 'volunteer')
                  verifyVolunteer.mutate({ userId: rejectTarget.userId, is_verified: false })
                else
                  verifyOperator.mutate({ userId: rejectTarget.userId, is_verified: false })
                setRejectTarget(null)
              }}
            >
              <Icon name="x" size={14} /> Потвърди отказ
            </button>
          </div>
        </div>
      </div>
    )}
    </>
  )
}
