import { z } from 'zod'
import type { AlertSubmission, OpsRealtimeEvent, PublicRealtimeEvent } from './types.js'

const BULGARIA_BBOX = {
  minLon: 22.36,
  minLat: 41.24,
  maxLon: 28.61,
  maxLat: 44.21,
} as const

/** Разрешени домейни за photo_url. Само HTTPS от доверен домейн. */
const ALLOWED_PHOTO_HOSTNAMES = new Set([
  'fireradar-bg.org',
  'media.fireradar-bg.org',
  'storage.googleapis.com',
])

export const RiskLevelSchema = z.enum(['very-low', 'low', 'moderate', 'high', 'extreme'])

export const AlertSchema: z.ZodType<AlertSubmission> = z.object({
  lat: z.number()
    .min(BULGARIA_BBOX.minLat, 'Координатата е извън България (N)')
    .max(BULGARIA_BBOX.maxLat, 'Координатата е извън България (N)'),
  lon: z.number()
    .min(BULGARIA_BBOX.minLon, 'Координатата е извън България (E)')
    .max(BULGARIA_BBOX.maxLon, 'Координатата е извън България (E)'),
  description: z.string()
    .max(500, 'Описанието е прекалено дълго (макс. 500 знака)')
    .optional(),
  captchaToken: z.string().min(1, 'Потвърди CAPTCHA проверката'),
  // UUID клиентски ключ за идемпотентност — мобилното приложение го генерира
  // веднъж на заявка; уеб-формата може да го пропусне.
  client_idempotency_key: z.string().uuid('Невалиден идемпотентен ключ').optional(),
  // Посока на камерата при снимането (0–360°, по часовниковата стрелка от Север)
  camera_heading_deg: z.number().min(0).max(360).optional(),
  // URL на снимка — само HTTPS от разрешен домейн
  photo_url: z.string()
    .refine(
      value => {
        // Regex вместо new URL() — shared пакетът работи и в среди без DOM (tsc ES2022)
        // Формат: https://<разрешен-домейн>/...
        const match = /^https:\/\/([^/?#]+)(\/.*)?$/.exec(value)
        return match !== null && ALLOWED_PHOTO_HOSTNAMES.has(match[1])
      },
      { message: 'photo_url трябва да е HTTPS URL от разрешен домейн (fireradar-bg.org, media.fireradar-bg.org, storage.googleapis.com)' },
    )
    .optional(),
})

export const SensorAlertPayloadSchema = z.object({
  lat: z.number().min(BULGARIA_BBOX.minLat).max(BULGARIA_BBOX.maxLat),
  lon: z.number().min(BULGARIA_BBOX.minLon).max(BULGARIA_BBOX.maxLon),
  confidence: z.number().min(0).max(1).default(0.8),
  smoke_density: z.number().optional(),
  temperature: z.number().optional(),
})

/**
 * Схема за абониране за Expo Push нотификации.
 * device_platform е задължителен — FCM/APNs канала зависи от него.
 * home_lon / home_lat / radius_km определят зоната, за която потребителят
 * иска да получава сигнали (радиус ≤ 250 км, съгласно таблицата push_subscriptions).
 */
export const PushSubscribeSchema = z.object({
  expo_push_token: z.string().min(1, 'Токенът е задължителен'),
  device_platform: z.enum(['ios', 'android']),
  home_lon: z.number().min(-180).max(180),
  home_lat: z.number().min(-90).max(90),
  radius_km: z.number().positive().max(250, 'Максималният радиус е 250 км'),
  min_risk_class: z.enum(['very-low', 'low', 'moderate', 'high', 'extreme']).optional(),
})

export const VolunteerLocationSchema = z.object({
  lat: z.number().min(BULGARIA_BBOX.minLat).max(BULGARIA_BBOX.maxLat),
  lon: z.number().min(BULGARIA_BBOX.minLon).max(BULGARIA_BBOX.maxLon),
})

const PublicRealtimeEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('risk.cell.updated'),
    cellId: z.number().int().positive(),
    riskLevel: RiskLevelSchema,
    riskScore: z.number().min(0).max(1),
    updatedAt: z.string().datetime(),
  }).strict(),
  z.object({
    type: z.literal('firms.detections.updated'),
    cellId: z.number().int().positive(),
    count: z.number().int().positive(),
    detectedAt: z.string().datetime(),
  }).strict(),
])

const OpsRealtimeEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('alert.created'),
    id: z.number().int().positive(),
    status: z.string(),
    lat: z.number(),
    lon: z.number(),
    createdAt: z.string().datetime(),
  }).strict(),
  z.object({
    type: z.literal('alert.updated'),
    id: z.number().int().positive(),
    status: z.string(),
  }).strict(),
  z.object({
    type: z.literal('tower.alert.created'),
    id: z.number().int().positive(),
    towerId: z.number().int().positive(),
    status: z.string(),
    lat: z.number(),
    lon: z.number(),
    confidence: z.number().min(0).max(1),
    createdAt: z.string().datetime(),
  }).strict(),
  z.object({
    type: z.literal('tower.alert.updated'),
    id: z.number().int().positive(),
    status: z.string(),
  }).strict(),
  z.object({
    type: z.literal('drone.status.updated'),
    id: z.number().int().positive(),
    status: z.string(),
    lat: z.number().nullable(),
    lon: z.number().nullable(),
  }).strict(),
  z.object({
    type: z.literal('drone.position.updated'),
    id: z.number().int().positive(),
    lat: z.number(),
    lon: z.number(),
  }).strict(),
  z.object({
    type: z.literal('drone.mission.updated'),
    id: z.number().int().positive(),
    droneId: z.number().int().positive(),
    status: z.string(),
    bridgeSyncRequired: z.boolean(),
  }).strict(),
])

export const RealtimeEventSchemas = {
  public: PublicRealtimeEventSchema,
  ops: OpsRealtimeEventSchema,
} as const

export type { PublicRealtimeEvent, OpsRealtimeEvent }
export type SensorAlertPayload = z.infer<typeof SensorAlertPayloadSchema>
export type PushSubscribe = z.infer<typeof PushSubscribeSchema>
export type VolunteerLocation = z.infer<typeof VolunteerLocationSchema>
