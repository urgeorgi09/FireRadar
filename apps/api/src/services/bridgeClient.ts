import type { DroneMissionStatus } from './droneStateMachine.js'

export interface BridgeDrone {
  is_simulated: boolean
  sysid?: number | null
  gva_registration_no?: string | null
}

export interface BridgeMissionCommand {
  missionId: number
  droneId: number
  status: DroneMissionStatus
  isSimulated: boolean
}

export interface BridgeAbortCommand extends BridgeMissionCommand {
  reason: string
}

export interface BridgeClient {
  isConfiguredFor(drone: BridgeDrone): boolean
  abortMission(command: BridgeAbortCommand): Promise<boolean>
  syncMission(command: BridgeMissionCommand): Promise<boolean>
}

export class MockBridgeClient implements BridgeClient {
  isConfiguredFor(_drone: BridgeDrone): boolean {
    return false
  }

  async abortMission(_command: BridgeAbortCommand): Promise<boolean> {
    return false
  }

  async syncMission(_command: BridgeMissionCommand): Promise<boolean> {
    return false
  }
}

export const bridgeClient: BridgeClient = new MockBridgeClient()
