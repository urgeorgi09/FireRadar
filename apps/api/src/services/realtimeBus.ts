import { EventEmitter } from 'node:events'
import { RealtimeEventSchemas } from '@fireradar/shared'
import type { OpsRealtimeEvent, PublicRealtimeEvent } from '@fireradar/shared'

export type RealtimeChannel = 'public' | 'ops'

export interface RealtimeEventsByChannel {
  public: PublicRealtimeEvent
  ops: OpsRealtimeEvent
}

export interface RealtimePubSub {
  publish<Channel extends RealtimeChannel>(
    channel: Channel,
    event: RealtimeEventsByChannel[Channel],
  ): void
  subscribe<Channel extends RealtimeChannel>(
    channel: Channel,
    listener: (event: RealtimeEventsByChannel[Channel]) => void,
  ): () => void
}

export function toRealtimeTimestamp(value: Date | string): string {
  return new Date(value).toISOString()
}

export class InProcessRealtimeBus implements RealtimePubSub {
  private readonly emitter = new EventEmitter()

  publish<Channel extends RealtimeChannel>(
    channel: Channel,
    event: RealtimeEventsByChannel[Channel],
  ): void {
    if (process.env.NODE_ENV !== 'production') {
      const result = RealtimeEventSchemas[channel].safeParse(event)
      if (!result.success)
        throw new Error(`Invalid ${channel} realtime event: ${result.error.message}`)
    }

    this.emitter.emit(channel, event)
  }

  subscribe<Channel extends RealtimeChannel>(
    channel: Channel,
    listener: (event: RealtimeEventsByChannel[Channel]) => void,
  ): () => void {
    const handler = (event: RealtimeEventsByChannel[Channel]) => {
      try {
        listener(event)
      } catch (error) {
        console.error(`Realtime ${channel} listener failed`, error)
      }
    }
    this.emitter.on(channel, handler)
    return () => this.emitter.off(channel, handler)
  }
}

export const realtimeBus: RealtimePubSub = new InProcessRealtimeBus()
