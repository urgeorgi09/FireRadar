import { z } from 'zod'
import type { AlertSubmission } from './types.js'

const BULGARIA_BBOX = {
  minLon: 22.36,
  minLat: 41.24,
  maxLon: 28.61,
  maxLat: 44.21,
} as const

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
})

export const SensorAlertPayloadSchema = z.object({
  lat: z.number().min(BULGARIA_BBOX.minLat).max(BULGARIA_BBOX.maxLat),
  lon: z.number().min(BULGARIA_BBOX.minLon).max(BULGARIA_BBOX.maxLon),
  confidence: z.number().min(0).max(1).default(0.8),
  smoke_density: z.number().optional(),
  temperature: z.number().optional(),
})

export const PushSubscribeSchema = z.object({
  endpoint: z.string().url(),
  keys: z.object({
    p256dh: z.string().min(1),
    auth: z.string().min(1),
  }),
})

export const VolunteerLocationSchema = z.object({
  lat: z.number().min(BULGARIA_BBOX.minLat).max(BULGARIA_BBOX.maxLat),
  lon: z.number().min(BULGARIA_BBOX.minLon).max(BULGARIA_BBOX.maxLon),
})

export type SensorAlertPayload = z.infer<typeof SensorAlertPayloadSchema>
export type PushSubscribe = z.infer<typeof PushSubscribeSchema>
export type VolunteerLocation = z.infer<typeof VolunteerLocationSchema>
