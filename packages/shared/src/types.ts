export interface AlertSubmission {
  lat: number
  lon: number
  description?: string
  captchaToken: string
  client_idempotency_key?: string
  camera_heading_deg?: number
  photo_url?: string
}

export type FwiClass = 'very-low' | 'low' | 'moderate' | 'high' | 'extreme'

export type RiskLevel = 'very-low' | 'low' | 'moderate' | 'high' | 'extreme'

export const REALTIME_REAUTH_CLOSE_CODE = 4401

export type PublicRealtimeEvent =
  | {
      type: 'risk.cell.updated'
      cellId: number
      riskLevel: RiskLevel
      riskScore: number
      updatedAt: string
    }
  | {
      type: 'firms.detections.updated'
      cellId: number
      count: number
      detectedAt: string
    }

export type OpsRealtimeEvent =
  | {
      type: 'alert.created'
      id: number
      status: string
      lat: number
      lon: number
      createdAt: string
    }
  | {
      type: 'alert.updated'
      id: number
      status: string
    }
  | {
      type: 'tower.alert.created'
      id: number
      towerId: number
      status: string
      lat: number
      lon: number
      confidence: number
      createdAt: string
    }
  | {
      type: 'tower.alert.updated'
      id: number
      status: string
    }
  | {
      type: 'drone.status.updated'
      id: number
      status: string
      lat: number | null
      lon: number | null
    }
  | {
      type: 'drone.position.updated'
      id: number
      lat: number
      lon: number
    }
  | {
      type: 'drone.mission.updated'
      id: number
      droneId: number
      status: string
      bridgeSyncRequired: boolean
    }
