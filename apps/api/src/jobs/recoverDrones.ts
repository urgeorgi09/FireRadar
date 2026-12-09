import sql from '../db/client.js'
import { bridgeClient, type BridgeClient } from '../services/bridgeClient.js'
import type { DroneMissionStatus } from '../services/droneStateMachine.js'

interface RecoverDronesOptions {
  bridgeClient?: BridgeClient
  onBridgeError?: (error: unknown, missionId: number) => void
}

interface UnfinishedMission {
  mission_id: number
  drone_id: number
  status: DroneMissionStatus
  is_simulated: boolean
  bridge_sync_required: boolean
}

let recoveryRun: Promise<void> | null = null

export function recoverDrones(options: RecoverDronesOptions = {}): Promise<void> {
  if (recoveryRun) return recoveryRun

  recoveryRun = runRecovery(options).finally(() => {
    recoveryRun = null
  })
  return recoveryRun
}

async function runRecovery({ bridgeClient: client = bridgeClient, onBridgeError }: RecoverDronesOptions) {
  const missions = await sql<UnfinishedMission[]>`
    SELECT
      m.id AS mission_id,
      m.drone_id,
      m.status,
      m.bridge_sync_required,
      d.is_simulated
    FROM drone_missions m
    JOIN drones d ON d.id = m.drone_id
    WHERE m.status IN ('queued', 'dispatched', 'en_route', 'on_station', 'returning')
       OR m.bridge_sync_required
    ORDER BY m.id
  `

  for (const mission of missions) {
    await sql`
      UPDATE drone_missions
      SET bridge_sync_required = true, updated_at = NOW()
      WHERE id = ${mission.mission_id} AND status = ${mission.status}
    `

    try {
      const acknowledged = await client.syncMission({
        missionId: mission.mission_id,
        droneId: mission.drone_id,
        status: mission.status,
        isSimulated: mission.is_simulated,
      })
      if (!acknowledged) {
        const error = new Error('Bridge did not acknowledge mission resynchronization')
        if (onBridgeError) onBridgeError(error, mission.mission_id)
        else console.warn('Drone mission remains pending bridge resynchronization', { missionId: mission.mission_id })
        continue
      }
      await sql`
        UPDATE drone_missions
        SET bridge_sync_required = false, updated_at = NOW()
        WHERE id = ${mission.mission_id} AND status = ${mission.status}
      `
    } catch (error) {
      if (onBridgeError) onBridgeError(error, mission.mission_id)
      else console.error('Drone bridge resynchronization failed', { error, missionId: mission.mission_id })
    }
  }
}
