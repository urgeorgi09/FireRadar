export type DroneStatus = 'idle' | 'en_route' | 'inspecting' | 'firefighting' | 'returning'
export type DroneMissionStatus =
  | 'queued'
  | 'dispatched'
  | 'en_route'
  | 'on_station'
  | 'returning'
  | 'completed'
  | 'aborted_override'
  | 'failed'
export type VolunteerMissionStatus = 'assigned' | 'en_route' | 'on_scene' | 'completed' | 'aborted'

const ALLOWED_TRANSITIONS: Record<DroneStatus, readonly DroneStatus[]> = {
  idle: ['en_route'],
  en_route: ['inspecting', 'firefighting', 'returning', 'idle'],
  inspecting: ['returning', 'idle'],
  firefighting: ['returning', 'idle'],
  returning: ['idle'],
}

const ALLOWED_MISSION_TRANSITIONS: Record<DroneMissionStatus, readonly DroneMissionStatus[]> = {
  queued: ['dispatched', 'aborted_override', 'failed'],
  dispatched: ['en_route', 'aborted_override', 'failed'],
  en_route: ['on_station', 'returning', 'aborted_override', 'failed'],
  on_station: ['returning', 'aborted_override', 'failed'],
  returning: ['completed', 'aborted_override', 'failed'],
  completed: [],
  aborted_override: [],
  failed: [],
}

const ALLOWED_VOLUNTEER_MISSION_TRANSITIONS: Record<VolunteerMissionStatus, readonly VolunteerMissionStatus[]> = {
  assigned: ['en_route', 'aborted'],
  en_route: ['on_scene', 'aborted'],
  on_scene: ['completed', 'aborted'],
  completed: [],
  aborted: [],
}

export class DroneTransitionError extends Error {
  constructor(from: string, to: string) {
    super(`Преходът ${from} → ${to} не е позволен`)
    this.name = 'DroneTransitionError'
  }
}

export function assertTransition(from: string, to: string): void
export function assertTransition(entity: 'drone_mission', from: string, to: string): void
export function assertTransition(entity: 'volunteer_mission', from: VolunteerMissionStatus, to: VolunteerMissionStatus): void
export function assertTransition(first: string, second: string, third?: string): void {
  const isMission = third !== undefined
  const from = isMission ? second : first
  const to = isMission ? third : second
  const allowed = isMission
    ? first === 'volunteer_mission'
      ? ALLOWED_VOLUNTEER_MISSION_TRANSITIONS[from as VolunteerMissionStatus]
      : ALLOWED_MISSION_TRANSITIONS[from as DroneMissionStatus]
    : ALLOWED_TRANSITIONS[from as DroneStatus]
  if (!(allowed as readonly string[] | undefined)?.includes(to))
    throw new DroneTransitionError(from, to)
}
