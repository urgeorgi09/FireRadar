import { useEffect, useRef, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { getBasemapStyle, maplibregl } from '../lib/maplibre'
import 'maplibre-gl/dist/maplibre-gl.css'
import axios from 'axios'
import { useAuth } from '../hooks/authContext'
import { useTheme } from '../hooks/useTheme'
import { Icon } from '../components/Icon'
import { createIconElement } from '../components/iconDom'
import type { IconName } from '../components/iconPaths'

const STATUS_COLOR: Record<string, string> = {
  pending:      '#f97316',
  confirmed:    '#ef4444',
  false_alarm:  '#64748b',
  extinguished: '#22c55e',
}
const STATUS_LABEL: Record<string, string> = {
  pending:      'Чакащ',
  confirmed:    'Потвърден',
  false_alarm:  'Фалшив',
  extinguished: 'Угасен',
}
const DRONE_COLOR: Record<string, string> = {
  idle:        '#64748b',
  en_route:    '#3b82f6',
  inspecting:  '#a855f7',
  firefighting:'#ef4444',
  returning:   '#22c55e',
}
const DRONE_STATUS_LABEL: Record<string, string> = {
  idle:         'В база',
  en_route:     'В движение',
  inspecting:   'Разузнава',
  firefighting: 'Гаси',
  returning:    'Връща се',
}
const DRONE_ICON: Record<string, IconName> = {
  recon: 'search',
  tanker: 'droplet',
}
const CITIZEN_ALERT_COLOR: Record<string, string> = {
  pending: '#f97316',
  confirmed: '#ef4444',
  dismissed: '#64748b',
  extinguished: '#22c55e',
}
const CITIZEN_ALERT_LABEL: Record<string, string> = {
  pending: 'Чакащ',
  confirmed: 'Потвърден',
  dismissed: 'Отхвърлен',
  extinguished: 'Угасен',
}

function createPopup(titleText: string, lines: string[], titleColor?: string) {
  const container = document.createElement('div')
  container.className = 'popup'
  const title = document.createElement('strong')
  title.textContent = titleText
  if (titleColor) title.style.color = titleColor
  container.appendChild(title)
  for (const text of lines) {
    const line = document.createElement('p')
    line.textContent = text
    container.appendChild(line)
  }
  return container
}

type Point = [number, number]
type LayerVisibility = {
  airspace: boolean
  telemetry: boolean
  volunteers: boolean
  voronoi: boolean
}

function getRequestError(error: unknown) {
  return axios.isAxiosError(error)
    ? error.response?.data?.error ?? error.message
    : error instanceof Error ? error.message : 'Неочаквана грешка'
}

export default function OperationsPage() {
  const { role } = useAuth()
  const { theme } = useTheme()
  const qc = useQueryClient()
  const mapRef = useRef<HTMLDivElement>(null)
  const map    = useRef<maplibregl.Map | null>(null)
  const mapView = useRef<{
    center: [number, number]
    zoom: number
    bearing: number
    pitch: number
  } | null>(null)
  const markers = useRef<maplibregl.Marker[]>([])
  const drawingCoordinates = useRef<Point[]>([])
  const [layerVisibility, setLayerVisibility] = useState<LayerVisibility>({
    airspace: true,
    telemetry: false,
    volunteers: false,
    voronoi: false,
  })
  const [notamOpen, setNotamOpen] = useState(false)
  const [notamName, setNotamName] = useState('')
  const [notamValidUntil, setNotamValidUntil] = useState(() => {
    const date = new Date(Date.now() + 2 * 60 * 60 * 1000)
    date.setMinutes(date.getMinutes() - date.getTimezoneOffset())
    return date.toISOString().slice(0, 16)
  })
  const [isDrawingNotam, setIsDrawingNotam] = useState(false)
  const [notamCoordinates, setNotamCoordinates] = useState<Point[]>([])
  const [notamError, setNotamError] = useState('')
  const [_dispatchError, setDispatchError] = useState('')
  const [abortTarget, setAbortTarget] = useState<{ id: number; droneName: string } | null>(null)
  const [abortReason, setAbortReason] = useState('')

  const isOps = role === 'dispatcher' || role === 'admin'
  const { data: airspaceZones } = useQuery({
    queryKey: ['ops-airspace'],
    queryFn: () => axios.get('/api/drones/airspace-zones').then(response => response.data),
    enabled: isOps,
    refetchInterval: 30000,
  })
  const { data: towerTelemetry } = useQuery({
    queryKey: ['ops-tower-telemetry'],
    queryFn: () => axios.get('/api/towers/telemetry').then(response => response.data),
    enabled: isOps,
    refetchInterval: 30000,
  })
  const { data: onDutyVolunteers } = useQuery({
    queryKey: ['ops-volunteers-on-duty'],
    queryFn: () => axios.get('/api/volunteers/on-duty-locations').then(response => response.data),
    enabled: isOps,
    refetchInterval: 15000,
  })
  const { data: voronoiSectors } = useQuery({
    queryKey: ['ops-voronoi-sectors'],
    queryFn: () => axios.get('/api/drones/voronoi-sectors').then(response => response.data),
    enabled: isOps,
    refetchInterval: 60000,
  })

  const { data: towers,       isLoading: loadingTowers  } = useQuery({ queryKey: ['towers'],        queryFn: () => axios.get('/api/towers').then(r => r.data), refetchInterval: 15000 })
  const { data: towerAlerts,  isLoading: loadingAlerts  } = useQuery({ queryKey: ['tower-alerts'],  queryFn: () => axios.get('/api/towers/alerts').then(r => r.data), refetchInterval: 10000 })
  const { data: citizenAlerts } = useQuery({ queryKey: ['citizen-alerts'], queryFn: () => axios.get('/api/alerts').then(r => r.data), refetchInterval: 10000 })
  const { data: drones,       isLoading: loadingDrones  } = useQuery({ queryKey: ['drones'],        queryFn: () => axios.get('/api/drones').then(r => r.data), refetchInterval: 5000  })

  const updateAlertStatus = useMutation({
    mutationFn: ({ id, status }: { id: number; status: string }) =>
      axios.patch(`/api/towers/alerts/${id}`, { status }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['tower-alerts'] }),
  })

  const dispatchRecon = useMutation({
    mutationFn: (tower_alert_id: number) =>
      axios.post('/api/drones/dispatch/recon', { tower_alert_id }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['drones'] }); qc.invalidateQueries({ queryKey: ['tower-alerts'] }) },
    onMutate: () => setDispatchError(''),
    onError: error => setDispatchError(getDispatchError(error)),
  })

  const dispatchTanker = useMutation({
    mutationFn: (tower_alert_id: number) =>
      axios.post('/api/drones/dispatch/tanker', { tower_alert_id }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['drones'] }); qc.invalidateQueries({ queryKey: ['tower-alerts'] }) },
    onMutate: () => setDispatchError(''),
    onError: error => setDispatchError(getDispatchError(error)),
  })

  const updateCitizenAlertStatus = useMutation({
    mutationFn: ({ id, status }: { id: number; status: string }) =>
      axios.patch(`/api/alerts/${id}`, { status }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['citizen-alerts'] }),
  })

  const dispatchCitizenRecon = useMutation({
    mutationFn: (alert_id: number) =>
      axios.post('/api/drones/dispatch/citizen-alert', { alert_id }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['drones'] })
      qc.invalidateQueries({ queryKey: ['citizen-alerts'] })
    },
    onMutate: () => setDispatchError(''),
    onError: error => setDispatchError(getDispatchError(error)),
  })

  const dispatchCitizenTanker = useMutation({
    mutationFn: (alert_id: number) =>
      axios.post('/api/drones/dispatch/citizen-alert/tanker', { alert_id }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['drones'] })
      qc.invalidateQueries({ queryKey: ['citizen-alerts'] })
    },
    onMutate: () => setDispatchError(''),
    onError: error => setDispatchError(getDispatchError(error)),
  })

  function getDispatchError(error: unknown) {
    if (axios.isAxiosError(error) && error.response?.status === 409) {
      const zoneName = error.response.data?.zone?.name
      if (typeof zoneName === 'string')
        return `Зоната „${zoneName}“ блокира изпращането на дрона.`
    }
    return getRequestError(error)
  }

  const createNotam = useMutation({
    mutationFn: (input: { name: string; geometry: { type: 'Polygon'; coordinates: Point[][] }; valid_until: string }) =>
      axios.post('/api/admin/airspace', input),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ops-airspace'] })
      setNotamOpen(false)
      setIsDrawingNotam(false)
      setNotamCoordinates([])
      setNotamName('')
      setNotamError('')
    },
    onError: error => setNotamError(getRequestError(error)),
  })

  const abortMission = useMutation({
    mutationFn: (input: { missionId: number; reason: string }) =>
      axios.post(`/api/drones/missions/${input.missionId}/abort`, { reason: input.reason }),
    onSuccess: () => {
      setAbortTarget(null)
      setAbortReason('')
      qc.invalidateQueries({ queryKey: ['drones'] })
    },
  })

  const returnDrone = useMutation({
    mutationFn: (id: number) =>
      axios.patch(`/api/drones/${id}/status`, { status: 'idle' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['drones'] }),
  })

  // Инициализация на картата
  useEffect(() => {
    if (!mapRef.current) return
    const instance = new maplibregl.Map({
      container: mapRef.current,
      style: getBasemapStyle(theme),
      ...(mapView.current ?? { center: [25.5, 42.7] as [number, number], zoom: 7, bearing: 0, pitch: 0 }),
    })
    map.current = instance
    instance.addControl(new maplibregl.NavigationControl())
    return () => {
      const center = instance.getCenter()
      mapView.current = {
        center: [center.lng, center.lat],
        zoom: instance.getZoom(),
        bearing: instance.getBearing(),
        pitch: instance.getPitch(),
      }
      markers.current.forEach(marker => marker.remove())
      markers.current = []
      instance.remove()
      if (map.current === instance) map.current = null
    }
  }, [theme])

  // Рисуване на кули, зони, дронове
  useEffect(() => {
    const m = map.current
    if (!m) return

    const draw = () => {
      // Изчистваме стари маркери
      markers.current.forEach(mk => mk.remove())
      markers.current = []

      // Покривни зони на кулите
      const zonesGJ = {
        type: 'FeatureCollection',
        features: (towers ?? []).filter((t: any) => t.cover_zone).map((t: any) => ({
          type: 'Feature',
          geometry: t.cover_zone,
          properties: { name: t.name, status: t.status },
        })),
      }
      if (m.getSource('zones')) {
        (m.getSource('zones') as maplibregl.GeoJSONSource).setData(zonesGJ as any)
      } else {
        m.addSource('zones', { type: 'geojson', data: zonesGJ as any })
        m.addLayer({ id: 'zones-fill', type: 'fill', source: 'zones',
          paint: { 'fill-color': '#3b82f6', 'fill-opacity': 0.08 } })
        m.addLayer({ id: 'zones-line', type: 'line', source: 'zones',
          paint: { 'line-color': '#3b82f6', 'line-width': 1.5, 'line-dasharray': [4, 3] } })
      }

      // Маршрутни полигони на дронове
      const missionGJ = {
        type: 'FeatureCollection',
        features: (drones ?? []).filter((d: any) => d.mission_polygon && d.status !== 'idle').map((d: any) => ({
          type: 'Feature',
          geometry: d.mission_polygon,
          properties: { type: d.type, status: d.status },
        })),
      }
      if (m.getSource('missions')) {
        (m.getSource('missions') as maplibregl.GeoJSONSource).setData(missionGJ as any)
      } else {
        m.addSource('missions', { type: 'geojson', data: missionGJ as any })
        m.addLayer({ id: 'missions-fill', type: 'fill', source: 'missions',
          paint: { 'fill-color': ['match', ['get', 'type'], 'recon', '#a855f7', 'tanker', '#ef4444', '#888888'],
                   'fill-opacity': 0.15 } })
        m.addLayer({ id: 'missions-line', type: 'line', source: 'missions',
          paint: { 'line-color': ['match', ['get', 'type'], 'recon', '#a855f7', 'tanker', '#ef4444', '#888888'],
                   'line-width': 1.5, 'line-dasharray': [3, 2] } })
      }

      const emptyCollection = { type: 'FeatureCollection', features: [] }
      const updateSource = (id: string, data: unknown) => {
        const source = m.getSource(id) as maplibregl.GeoJSONSource | undefined
        if (source) source.setData(data as any)
        else m.addSource(id, { type: 'geojson', data: data as any })
      }
      const addLayerIfMissing = (layer: maplibregl.LayerSpecification) => {
        if (!m.getLayer(layer.id)) m.addLayer(layer)
      }

      updateSource('airspace-areas', airspaceZones ?? emptyCollection)
      addLayerIfMissing({
        id: 'airspace-areas-fill', type: 'fill', source: 'airspace-areas',
        paint: {
          'fill-color': ['match', ['get', 'zone_type'],
            'NOTAM_ACTIVE', '#ef4444', 'GVA_RESTRICTED', '#f97316',
            'NATURA2000', '#eab308', '#8b5cf6'],
          'fill-opacity': 0.2,
        },
      })
      addLayerIfMissing({
        id: 'airspace-areas-line', type: 'line', source: 'airspace-areas',
        paint: {
          'line-color': ['match', ['get', 'zone_type'],
            'NOTAM_ACTIVE', '#ef4444', 'GVA_RESTRICTED', '#f97316',
            'NATURA2000', '#eab308', '#8b5cf6'],
          'line-width': 2,
        },
      })

      updateSource('tower-telemetry', towerTelemetry ?? emptyCollection)
      addLayerIfMissing({
        id: 'tower-telemetry-points', type: 'circle', source: 'tower-telemetry',
        paint: {
          'circle-radius': 7,
          'circle-color': '#38bdf8',
          'circle-stroke-color': '#0f172a',
          'circle-stroke-width': 2,
        },
      })

      updateSource('on-duty-volunteers', onDutyVolunteers ?? emptyCollection)
      addLayerIfMissing({
        id: 'on-duty-volunteer-points', type: 'circle', source: 'on-duty-volunteers',
        paint: {
          'circle-radius': 7,
          'circle-color': '#22c55e',
          'circle-stroke-color': '#f8fafc',
          'circle-stroke-width': 2,
        },
      })

      updateSource('voronoi-sectors', voronoiSectors ?? emptyCollection)
      addLayerIfMissing({
        id: 'voronoi-sectors-fill', type: 'fill', source: 'voronoi-sectors',
        paint: { 'fill-color': '#a855f7', 'fill-opacity': 0.12 },
      })
      addLayerIfMissing({
        id: 'voronoi-sectors-line', type: 'line', source: 'voronoi-sectors',
        paint: { 'line-color': '#a855f7', 'line-width': 1.5, 'line-dasharray': [3, 2] },
      })

      const draftFeatures: unknown[] = []
      if (notamCoordinates.length >= 2) {
        draftFeatures.push({
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: notamCoordinates },
          properties: {},
        })
      }
      if (notamCoordinates.length >= 3) {
        const first = notamCoordinates[0]
        const last = notamCoordinates[notamCoordinates.length - 1]
        const ring = first[0] === last[0] && first[1] === last[1]
          ? notamCoordinates
          : [...notamCoordinates, first]
        draftFeatures.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [ring] },
          properties: {},
        })
      }
      updateSource('notam-draft', { type: 'FeatureCollection', features: draftFeatures })
      addLayerIfMissing({
        id: 'notam-draft-fill', type: 'fill', source: 'notam-draft',
        paint: { 'fill-color': '#ef4444', 'fill-opacity': 0.2 },
      })
      addLayerIfMissing({
        id: 'notam-draft-line', type: 'line', source: 'notam-draft',
        paint: { 'line-color': '#ef4444', 'line-width': 2, 'line-dasharray': [2, 2] },
      })
      for (const [layerIds, visible] of [
        [['airspace-areas-fill', 'airspace-areas-line'], layerVisibility.airspace],
        [['tower-telemetry-points'], layerVisibility.telemetry],
        [['on-duty-volunteer-points'], layerVisibility.volunteers],
        [['voronoi-sectors-fill', 'voronoi-sectors-line'], layerVisibility.voronoi],
        [['notam-draft-fill', 'notam-draft-line'], true],
      ] as const) {
        for (const layerId of layerIds)
          m.setLayoutProperty(layerId, 'visibility', visible ? 'visible' : 'none')
      }

      // Маркери за кули
      for (const t of (towers ?? [])) {
        const el = document.createElement('div')
        el.className = 'map-marker-icon tower-marker'
        el.appendChild(createIconElement('tower'))
        const mk = new maplibregl.Marker({ element: el })
          .setLngLat([t.lon, t.lat])
          .setPopup(new maplibregl.Popup({ offset: 12 }).setDOMContent(
            createPopup(t.name, [`Радиус: ${t.radius_km} км · ${t.status}`, 'Демо данни'])
          ))
          .addTo(m)
        markers.current.push(mk)
      }

      // Маркери за сигнали от кули
      for (const a of (towerAlerts ?? [])) {
        const el = document.createElement('div')
        el.style.cssText = `width:16px;height:16px;border-radius:50%;background:${STATUS_COLOR[a.status] ?? '#888'};border:2px solid white;cursor:pointer`
        if (a.status === 'pending' || a.status === 'confirmed') {
          el.style.animation = 'pulse 1.5s infinite'
        }
        const mk = new maplibregl.Marker({ element: el })
          .setLngLat([a.lon, a.lat])
          .setPopup(new maplibregl.Popup({ offset: 10 }).setDOMContent(
            createPopup(`Сигнал от ${a.tower_name}`, [
              `Увереност: ${Math.round(a.confidence * 100)}%`,
              `${new Date(a.created_at).toLocaleString('bg-BG')} · ${STATUS_LABEL[a.status] ?? a.status}`,
            ])
          ))
          .addTo(m)
        markers.current.push(mk)
      }

      // Маркери за граждански сигнали
      for (const a of (citizenAlerts ?? [])) {
        const el = document.createElement('div')
        el.style.cssText = `width:16px;height:16px;border-radius:50%;background:${CITIZEN_ALERT_COLOR[a.status] ?? '#888'};border:2px solid white;cursor:pointer`
        if (a.status === 'pending' || a.status === 'confirmed') el.style.animation = 'pulse 1.5s infinite'
        const mk = new maplibregl.Marker({ element: el })
          .setLngLat([a.lon, a.lat])
          .setPopup(new maplibregl.Popup({ offset: 10 }).setDOMContent(
            createPopup('Граждански сигнал', [
              a.description || 'Без описание',
              `${new Date(a.created_at).toLocaleString('bg-BG')} · ${CITIZEN_ALERT_LABEL[a.status] ?? a.status}`,
              a.drone_recon_name ? `Разузнавач: ${a.drone_recon_name} · ${DRONE_STATUS_LABEL[a.drone_recon_status] ?? a.drone_recon_status}` : 'Няма назначен разузнавач',
              a.drone_tanker_name ? `Водоноска: ${a.drone_tanker_name} · ${DRONE_STATUS_LABEL[a.drone_tanker_status] ?? a.drone_tanker_status}` : 'Няма изпратена водоноска',
            ], CITIZEN_ALERT_COLOR[a.status])
          ))
          .addTo(m)
        markers.current.push(mk)
      }

      // Маркери за дронове
      for (const d of (drones ?? [])) {
        const pos = d.current_lat ? [d.current_lon, d.current_lat] : [d.base_lon, d.base_lat]
        const el = document.createElement('div')
        el.className = 'map-marker-icon drone-marker'
        el.style.color = DRONE_COLOR[d.status] ?? 'var(--muted)'
        el.appendChild(createIconElement(DRONE_ICON[d.type] ?? 'drone'))
        const mk = new maplibregl.Marker({ element: el })
          .setLngLat(pos as [number, number])
          .setPopup(new maplibregl.Popup({ offset: 10 }).setDOMContent(
            createPopup(d.name.replace('Реконс', 'Разузнаване'), [
              d.type === 'tanker' ? `Капацитет: ${d.capacity_l} л` : 'Разузнавателен',
              `Статус: ${DRONE_STATUS_LABEL[d.status] ?? d.status}`,
              'Демо данни',
            ], DRONE_COLOR[d.status])
          ))
          .addTo(m)
        markers.current.push(mk)
      }
    }

    if (m.isStyleLoaded()) draw()
    else m.on('load', draw)
  }, [
    towers, towerAlerts, citizenAlerts, drones, airspaceZones, towerTelemetry,
    onDutyVolunteers, voronoiSectors, notamCoordinates, layerVisibility, theme,
  ])

  useEffect(() => {
    drawingCoordinates.current = notamCoordinates
  }, [notamCoordinates])

  useEffect(() => {
    const m = map.current
    if (!m || !isDrawingNotam) return

    const addPoint = (point: Point) => {
      const existing = drawingCoordinates.current
      const previous = existing[existing.length - 1]
      if (previous && previous[0] === point[0] && previous[1] === point[1]) return
      const next = [...existing, point]
      drawingCoordinates.current = next
      setNotamCoordinates(next)
    }
    const onMapClick = (event: maplibregl.MapMouseEvent) => {
      addPoint([event.lngLat.lng, event.lngLat.lat])
    }
    const onMapDoubleClick = (event: maplibregl.MapMouseEvent) => {
      event.preventDefault()
      addPoint([event.lngLat.lng, event.lngLat.lat])
      const coordinates = drawingCoordinates.current
      if (coordinates.length >= 3) setIsDrawingNotam(false)
    }

    m.doubleClickZoom.disable()
    m.on('click', onMapClick)
    m.on('dblclick', onMapDoubleClick)
    return () => {
      m.off('click', onMapClick)
      m.off('dblclick', onMapDoubleClick)
      m.doubleClickZoom.enable()
    }
  }, [isDrawingNotam, theme])

  useEffect(() => {
    if (!map.current?.isStyleLoaded()) return
    const visibility = {
      'airspace-areas-fill': layerVisibility.airspace,
      'airspace-areas-line': layerVisibility.airspace,
      'tower-telemetry-points': layerVisibility.telemetry,
      'on-duty-volunteer-points': layerVisibility.volunteers,
      'voronoi-sectors-fill': layerVisibility.voronoi,
      'voronoi-sectors-line': layerVisibility.voronoi,
    }
    for (const [layerId, visible] of Object.entries(visibility)) {
      if (map.current.getLayer(layerId))
        map.current.setLayoutProperty(layerId, 'visibility', visible ? 'visible' : 'none')
    }
  }, [layerVisibility, theme])

  if (!isOps) return (
    <div style={{ padding: '2rem', color: 'var(--muted)' }}>
      Само диспечери и администратори имат достъп до оперативния панел.
    </div>
  )

  const pendingAlerts = (towerAlerts ?? []).filter((a: any) => a.status === 'pending')
  const confirmedAlerts = (towerAlerts ?? []).filter((a: any) => a.status === 'confirmed')
  const pendingCitizenAlerts = (citizenAlerts ?? []).filter((a: any) => a.status === 'pending')
  const confirmedCitizenAlerts = (citizenAlerts ?? []).filter((a: any) => a.status === 'confirmed')
  const activeDrones = (drones ?? []).filter((d: any) => d.status !== 'idle')

  return (
    <>
    <div className="ops-page">
      {/* Карта */}
      <div ref={mapRef} className="ops-map" />

      {/* Панел */}
      <div className="ops-panel">
        <h2 className="icon-heading"><Icon name="shield" /> Оперативен панел</h2>

        {/* Слоеве */}
        <section>
          <h3 className="icon-heading"><Icon name="layers" size={16} /> Слоеве</h3>
          <div className="ops-layers">
            {([
              ['airspace',   'Въздушни зони'],
              ['telemetry',  'Телеметрия кули'],
              ['volunteers', 'Доброволци на дежурство'],
              ['voronoi',    'Вороной сектори'],
            ] as const).map(([key, label]) => (
              <label key={key} className="layer-toggle">
                <input
                  type="checkbox"
                  checked={layerVisibility[key]}
                  onChange={() => setLayerVisibility(prev => ({ ...prev, [key]: !prev[key] }))}
                />
                {label}
              </label>
            ))}
          </div>
          <button
            className="btn-sm btn-notam"
            style={{ marginTop: '0.5rem', width: '100%' }}
            onClick={() => setNotamOpen(true)}
          >
            <Icon name="map-pin" size={14} /> Нов NOTAM периметър
          </button>
        </section>

        {/* Статистика */}
        <div className="ops-stats">
          <div className="stat-box"><span>{loadingTowers ? '…' : (towers ?? []).length}</span><label>Кули</label></div>
          <div className="stat-box warn"><span>{loadingAlerts ? '…' : pendingAlerts.length + pendingCitizenAlerts.length}</span><label>Чакащи</label></div>
          <div className="stat-box danger"><span>{loadingAlerts ? '…' : confirmedAlerts.length + confirmedCitizenAlerts.length}</span><label>Потвърдени</label></div>
          <div className="stat-box info"><span>{loadingDrones ? '…' : activeDrones.length}</span><label>Активни дронове</label></div>
        </div>

        {/* Сигнали от кули */}
        <section>
          <h3 className="icon-heading"><Icon name="flame" size={16} /> Сигнали от кули <span className="meta">· демо данни</span></h3>
          {loadingAlerts && <p className="muted-text">Зареждане…</p>}
          {!loadingAlerts && !(towerAlerts?.length) && <p className="muted-text">Няма сигнали</p>}
          {(towerAlerts ?? []).map((a: any) => (
            <div key={a.id} className={`ops-card status-${a.status}`}>
              <div className="ops-card-header">
                <strong>{a.tower_name}</strong>
                <span className={`badge badge-${a.status}`}>{STATUS_LABEL[a.status] ?? a.status}</span>
              </div>
              <p className="ops-meta">{Number(a.lat).toFixed(4)}, {Number(a.lon).toFixed(4)} · {Math.round(a.confidence * 100)}% увереност</p>
              <p className="ops-meta">{new Date(a.created_at).toLocaleString('bg-BG')}</p>
              {a.status === 'pending' && (
                <div className="ops-actions">
                  <button className="btn-sm btn-confirm" onClick={() => updateAlertStatus.mutate({ id: a.id, status: 'confirmed' })}><Icon name="check" size={14} /> Потвърди</button>
                  <button className="btn-sm btn-dismiss" onClick={() => updateAlertStatus.mutate({ id: a.id, status: 'false_alarm' })}><Icon name="x" size={14} /> Фалшив</button>
                  <button className="btn-sm btn-recon"   onClick={() => dispatchRecon.mutate(a.id)}><Icon name="search" size={14} /> Разузнаване</button>
                </div>
              )}
              {a.status === 'confirmed' && (
                <div className="ops-actions">
                  <button className="btn-sm btn-tanker"  onClick={() => dispatchTanker.mutate(a.id)}><Icon name="droplet" size={14} /> Водоноска</button>
                  <button className="btn-sm btn-confirm" onClick={() => updateAlertStatus.mutate({ id: a.id, status: 'extinguished' })}><Icon name="check" size={14} /> Угасен</button>
                </div>
              )}
            </div>
          ))}
        </section>

        <section>
          <h3 className="icon-heading"><Icon name="flame" size={16} /> Граждански сигнали</h3>
          {dispatchCitizenRecon.error && (
            <p className="error" role="alert">
              {axios.isAxiosError(dispatchCitizenRecon.error)
                ? dispatchCitizenRecon.error.response?.data?.error ?? dispatchCitizenRecon.error.message
                : dispatchCitizenRecon.error.message}
            </p>
          )}
          {dispatchCitizenTanker.error && (
            <p className="error" role="alert">
              {axios.isAxiosError(dispatchCitizenTanker.error)
                ? dispatchCitizenTanker.error.response?.data?.error ?? dispatchCitizenTanker.error.message
                : dispatchCitizenTanker.error.message}
            </p>
          )}
          {updateCitizenAlertStatus.error && (
            <p className="error" role="alert">
              {axios.isAxiosError(updateCitizenAlertStatus.error)
                ? updateCitizenAlertStatus.error.response?.data?.error ?? updateCitizenAlertStatus.error.message
                : updateCitizenAlertStatus.error.message}
            </p>
          )}
          {!(citizenAlerts?.length) && <p className="muted-text">Няма граждански сигнали</p>}
          {(citizenAlerts ?? []).map((a: any) => (
            <div key={a.id} className={`ops-card status-${a.status}`}>
              <div className="ops-card-header">
                <strong>Сигнал #{a.id}</strong>
                <span className={`badge badge-${a.status}`}>{CITIZEN_ALERT_LABEL[a.status] ?? a.status}</span>
              </div>
              <p className="ops-meta">{Number(a.lat).toFixed(4)}, {Number(a.lon).toFixed(4)}</p>
              {a.description && <p>{a.description}</p>}
              <p className="ops-meta">{new Date(a.created_at).toLocaleString('bg-BG')}</p>
              <p className="ops-meta">
                {a.drone_recon_name
                  ? `Разузнавач: ${a.drone_recon_name} · ${DRONE_STATUS_LABEL[a.drone_recon_status] ?? a.drone_recon_status}`
                  : 'Чака свободен разузнавателен дрон'}
              </p>
              {a.drone_tanker_name && (
                <p className="ops-meta">
                  Водоноска: {a.drone_tanker_name} · {DRONE_STATUS_LABEL[a.drone_tanker_status] ?? a.drone_tanker_status}
                </p>
              )}
              <div className="ops-actions">
                {!a.drone_recon_id && a.status !== 'dismissed' && (
                  <button className="btn-sm btn-recon" disabled={dispatchCitizenRecon.isPending}
                    onClick={() => dispatchCitizenRecon.mutate(a.id)}>
                    <Icon name="search" size={14} /> Изпрати разузнавач
                  </button>
                )}
                {a.status === 'pending' && (
                  <>
                    <button className="btn-sm btn-confirm" onClick={() => updateCitizenAlertStatus.mutate({ id: a.id, status: 'confirmed' })}><Icon name="check" size={14} /> Потвърди</button>
                    <button className="btn-sm btn-dismiss" onClick={() => updateCitizenAlertStatus.mutate({ id: a.id, status: 'dismissed' })}><Icon name="x" size={14} /> Отхвърли</button>
                  </>
                )}
                {a.status === 'confirmed' && !a.drone_tanker_id && (
                  <button className="btn-sm btn-tanker" disabled={dispatchCitizenTanker.isPending}
                    onClick={() => dispatchCitizenTanker.mutate(a.id)}>
                    <Icon name="droplet" size={14} /> Изпрати водоноска
                  </button>
                )}
                {a.status === 'confirmed' && (
                  <button className="btn-sm btn-confirm" disabled={updateCitizenAlertStatus.isPending}
                    onClick={() => updateCitizenAlertStatus.mutate({ id: a.id, status: 'extinguished' })}>
                    <Icon name="check" size={14} /> Угасен
                  </button>
                )}
              </div>
            </div>
          ))}
        </section>

        {/* Дронове */}
        <section>
          <h3 className="icon-heading"><Icon name="drone" size={16} /> Дронове <span className="meta">· демо данни</span></h3>
          {loadingDrones && <p className="muted-text">Зареждане…</p>}
          {!loadingDrones && !(drones?.length) && <p className="muted-text">Няма дронове</p>}
          {returnDrone.error && (
            <p className="error" role="alert" style={{ marginBottom: '0.5rem' }}>
              {axios.isAxiosError(returnDrone.error)
                ? returnDrone.error.response?.data?.error ?? returnDrone.error.message
                : (returnDrone.error as Error).message}
            </p>
          )}
          {(drones ?? []).map((d: any) => (
            <div key={d.id} className="ops-card">
              <div className="ops-card-header">
                <strong className="icon-heading"><Icon name={DRONE_ICON[d.type] ?? 'drone'} size={16} /> {d.name.replace('Реконс', 'Разузнаване')}</strong>
                <span className="badge" style={{ background: DRONE_COLOR[d.status] }}>{DRONE_STATUS_LABEL[d.status] ?? d.status}</span>
              </div>
              {d.type === 'tanker' && <p className="ops-meta">Капацитет: {d.capacity_l}л</p>}
              {d.status !== 'idle' && (
                <div className="ops-actions">
                  <button className="btn-sm btn-dismiss" onClick={() => returnDrone.mutate(d.id)}><Icon name="arrow-return" size={14} /> Върни в база</button>
                  {d.active_mission_id && (
                    <button
                      className="btn-sm btn-abort"
                      onClick={() => { setAbortTarget({ id: d.active_mission_id, droneName: d.name.replace('Реконс', 'Разузнаване') }); setAbortReason('') }}
                    >
                      <Icon name="x" size={14} /> ПРЕКЪСНИ МИСИЯТА (RTL)
                    </button>
                  )}
                </div>
              )}
            </div>
          ))}
        </section>
      </div>
    </div>

    {/* NOTAM модал */}
    {notamOpen && (
      <div className="ops-modal-overlay" role="dialog" aria-modal="true" aria-label="Нов NOTAM периметър">
        <div className="ops-modal">
          <div className="ops-modal-header">
            <strong>Нов NOTAM периметър</strong>
            <button className="btn-sm btn-dismiss" onClick={() => { setNotamOpen(false); setIsDrawingNotam(false); setNotamCoordinates([]); setNotamError('') }}>
              <Icon name="x" size={14} />
            </button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
            <label style={{ fontSize: '0.82rem', color: 'var(--muted)' }}>
              Наименование
              <input
                className="ops-modal-input"
                value={notamName}
                onChange={e => setNotamName(e.target.value)}
                placeholder="напр. NOTAM-2025-001"
                maxLength={120}
              />
            </label>
            <label style={{ fontSize: '0.82rem', color: 'var(--muted)' }}>
              Валиден до
              <input
                type="datetime-local"
                className="ops-modal-input"
                value={notamValidUntil}
                onChange={e => setNotamValidUntil(e.target.value)}
              />
            </label>
            <div style={{ fontSize: '0.82rem', color: 'var(--muted)' }}>
              Контур: {notamCoordinates.length} точки
              {notamCoordinates.length >= 3 && !isDrawingNotam && (
                <span style={{ color: 'var(--low)', marginLeft: '0.4rem' }}>✓ готов</span>
              )}
            </div>
            <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
              <button
                className={`btn-sm ${isDrawingNotam ? 'btn-abort' : 'btn-recon'}`}
                onClick={() => {
                  if (isDrawingNotam) {
                    setIsDrawingNotam(false)
                  } else {
                    setNotamCoordinates([])
                    setIsDrawingNotam(true)
                  }
                }}
              >
                <Icon name="map-pin" size={14} />
                {isDrawingNotam ? 'Спри чертането' : 'Начертай на картата'}
              </button>
              {notamCoordinates.length > 0 && (
                <button className="btn-sm btn-dismiss" onClick={() => { setNotamCoordinates([]); setIsDrawingNotam(false) }}>
                  <Icon name="x" size={14} /> Изчисти
                </button>
              )}
            </div>
            {isDrawingNotam && (
              <p style={{ fontSize: '0.78rem', color: 'var(--primary)' }}>
                Кликни върху картата за точки. Двоен клик — завърши контура.
              </p>
            )}
            {notamError && <p className="error" role="alert">{notamError}</p>}
            <button
              className="btn-sm btn-confirm"
              style={{ marginTop: '0.25rem' }}
              disabled={createNotam.isPending || !notamName.trim() || notamCoordinates.length < 3}
              onClick={() => {
                const first = notamCoordinates[0]
                const last = notamCoordinates[notamCoordinates.length - 1]
                const ring = first[0] === last[0] && first[1] === last[1]
                  ? notamCoordinates
                  : [...notamCoordinates, first]
                createNotam.mutate({
                  name: notamName.trim(),
                  geometry: { type: 'Polygon', coordinates: [ring] },
                  valid_until: new Date(notamValidUntil).toISOString(),
                })
              }}
            >
              {createNotam.isPending ? 'Запазване…' : 'Запази NOTAM зона'}
            </button>
          </div>
        </div>
      </div>
    )}

    {/* Abort модал */}
    {abortTarget && (
      <div className="ops-modal-overlay" role="dialog" aria-modal="true" aria-label="Прекъсни мисията">
        <div className="ops-modal">
          <div className="ops-modal-header">
            <strong style={{ color: 'var(--extreme)' }}>ПРЕКЪСНИ МИСИЯТА (RTL)</strong>
            <button className="btn-sm btn-dismiss" onClick={() => setAbortTarget(null)}>
              <Icon name="x" size={14} />
            </button>
          </div>
          <p style={{ fontSize: '0.85rem', marginBottom: '0.6rem' }}>
            Дрон: <strong>{abortTarget.droneName}</strong> · Мисия #{abortTarget.id}
          </p>
          <label style={{ fontSize: '0.82rem', color: 'var(--muted)', display: 'block', marginBottom: '0.5rem' }}>
            Причина за прекъсване (задължителна, 10–500 знака)
            <textarea
              className="ops-modal-input"
              style={{ minHeight: '72px', resize: 'vertical', marginTop: '0.3rem' }}
              value={abortReason}
              onChange={e => setAbortReason(e.target.value)}
              placeholder="напр. Влошено метеорологично условие, опасност от сблъсък…"
              maxLength={500}
            />
          </label>
          {abortMission.error && (
            <p className="error" role="alert" style={{ marginBottom: '0.4rem' }}>
              {(() => {
                if (axios.isAxiosError(abortMission.error) && abortMission.error.response?.status === 409) {
                  const zoneName = abortMission.error.response.data?.zone?.name
                  if (typeof zoneName === 'string') return `Зоната „${zoneName}“ блокира операцията.`
                }
                return getRequestError(abortMission.error)
              })()}
            </p>
          )}
          <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end' }}>
            <button className="btn-sm btn-dismiss" onClick={() => setAbortTarget(null)}>Отказ</button>
            <button
              className="btn-sm btn-abort"
              disabled={abortMission.isPending || abortReason.trim().length < 10}
              onClick={() => abortMission.mutate({ missionId: abortTarget.id, reason: abortReason.trim() })}
            >
              <Icon name="x" size={14} /> {abortMission.isPending ? 'Прекъсване…' : 'Потвърди RTL'}
            </button>
          </div>
        </div>
      </div>
    )}
    </>
  )
}
