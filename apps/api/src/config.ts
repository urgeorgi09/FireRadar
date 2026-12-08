// FireRadar, Copyright (C) 2026 Георги Урумов
// SPDX-License-Identifier: AGPL-3.0-only

/** Географски обхват на България (WGS-84). */
export const BULGARIA_BBOX = {
  minLon: 22.36,
  minLat: 41.24,
  maxLon: 28.61,
  maxLat: 44.21,
} as const

/** Форматиран bbox за FIRMS API: "lon_min,lat_min,lon_max,lat_max". */
export const FIRMS_BBOX =
  `${BULGARIA_BBOX.minLon},${BULGARIA_BBOX.minLat},${BULGARIA_BBOX.maxLon},${BULGARIA_BBOX.maxLat}`

/** FIRMS NRT продукти за последните засичания. */
export const FIRMS_NRT_PRODUCTS = [
  'VIIRS_SNPP_NRT',
  'VIIRS_NOAA20_NRT',
  'VIIRS_NOAA21_NRT',
] as const

/** Стъпка на клетъчната мрежа в градуси (~10 км). */
export const CELL_STEP = 0.1

/** Стъпка на метеорологичната мрежа в градуси (~55 км). */
export const METEO_STEP = 0.5

/** Начална дата на историческите FIRMS данни (тестов период). */
export const FIRMS_HISTORY_START = '2024-01-01'

/** Системен актьор за audit log записи от автоматични задачи. */
export const SYSTEM_ACTOR = 'system@fireradar-bg.org'

/** Replay кеш — TTL и максимален брой записи. */
export const REPLAY_CACHE_TTL_MS = 30 * 60 * 1000
export const REPLAY_CACHE_MAX_ENTRIES = 10

export function getAllowedOrigins(): string[] {
  const productionOrigins = 'https://fireradar-bg.org,https://www.fireradar-bg.org,https://admin.fireradar-bg.org'
  const developmentOrigins = `http://localhost:5173,http://admin.localhost:5173,${productionOrigins}`
  const origins = (process.env.ALLOWED_ORIGINS ??
    (process.env.NODE_ENV === 'production' ? productionOrigins : developmentOrigins))
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean)

  if (origins.includes('*'))
    throw new Error('ALLOWED_ORIGINS must contain explicit origins; wildcard CORS is not allowed')

  return origins
}
