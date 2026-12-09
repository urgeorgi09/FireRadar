export type DroneStatus = 'idle' | 'en_route' | 'inspecting' | 'firefighting' | 'returning'

const ALLOWED_TRANSITIONS: Record<DroneStatus, readonly DroneStatus[]> = {
  idle: ['en_route'],
  en_route: ['inspecting', 'firefighting', 'returning', 'idle'],
  inspecting: ['returning', 'idle'],
  firefighting: ['returning', 'idle'],
  returning: ['idle'],
}

export class DroneTransitionError extends Error {
  constructor(from: string, to: string) {
    super(`Преходът ${from} → ${to} не е позволен`)
    this.name = 'DroneTransitionError'
  }
}

export function assertTransition(from: string, to: string): asserts to is DroneStatus {
  const allowed = ALLOWED_TRANSITIONS[from as DroneStatus]
  if (!allowed?.includes(to as DroneStatus))
    throw new DroneTransitionError(from, to)
}
