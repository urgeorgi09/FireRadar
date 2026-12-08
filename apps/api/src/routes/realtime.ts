import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { WebSocket } from 'ws'
import { REALTIME_REAUTH_CLOSE_CODE } from '@fireradar/shared'
import { requireActiveUser } from '../services/authorization.js'
import { realtimeBus, type RealtimeChannel } from '../services/realtimeBus.js'

const MAX_PAYLOAD_BYTES = 4 * 1024
const MAX_CONNECTIONS_PER_IP = 5
const MAX_OPS_CONNECTIONS_PER_USER = 2
const MAX_MESSAGES_PER_IP_PER_MINUTE = 200
const HEARTBEAT_INTERVAL_MS = 30_000

function messageSize(data: Buffer | ArrayBuffer | Buffer[]): number {
  if (Array.isArray(data)) return data.reduce((size, chunk) => size + chunk.length, 0)
  return data.byteLength
}

type OpsUser = { id: number; exp?: number }
type Connection = {
  socket: WebSocket
  channel: RealtimeChannel
  ip: string
  userId?: number
  isAlive: boolean
}

function originAllowed(allowedOrigins: readonly string[], request: FastifyRequest, reply: FastifyReply): void {
  const origin = request.headers.origin
  if (typeof origin === 'string' && allowedOrigins.includes(origin)) return
  reply.code(403).send({ error: 'Origin is not allowed' })
}

export default async function realtimeRoutes(
  app: FastifyInstance,
  options: { allowedOrigins: string[] },
) {
  const connections = new Set<Connection>()
  const connectionsByIp = new Map<string, Set<Connection>>()
  const opsConnectionsByUser = new Map<number, Set<Connection>>()
  const inboundMessagesByIp = new Map<string, { startedAt: number; count: number }>()

  const unsubscribe = (['public', 'ops'] as const).map(channel =>
    realtimeBus.subscribe(channel, event => {
      const serialized = JSON.stringify(event)
      for (const connection of connections) {
        if (connection.channel === channel &&
            connection.socket.readyState === connection.socket.OPEN) {
          connection.socket.send(serialized, error => {
            if (error) app.log.warn({ err: error }, 'Failed to send realtime event')
          })
        }
      }
    }),
  )

  const heartbeat = setInterval(() => {
    for (const connection of connections) {
      if (connection.socket.readyState !== connection.socket.OPEN) {
        connection.socket.terminate()
        continue
      }
      if (!connection.isAlive) {
        connection.socket.terminate()
        continue
      }
      connection.isAlive = false
      connection.socket.ping()
    }
  }, HEARTBEAT_INTERVAL_MS)
  heartbeat.unref()

  const releaseConnection = (connection: Connection) => {
    connections.delete(connection)
    const ipConnections = connectionsByIp.get(connection.ip)
    ipConnections?.delete(connection)
    if (ipConnections?.size === 0) {
      connectionsByIp.delete(connection.ip)
      inboundMessagesByIp.delete(connection.ip)
    }
    if (connection.userId !== undefined) {
      const userConnections = opsConnectionsByUser.get(connection.userId)
      userConnections?.delete(connection)
      if (userConnections?.size === 0) opsConnectionsByUser.delete(connection.userId)
    }
  }

  const acceptConnection = (channel: RealtimeChannel, socket: WebSocket, request: FastifyRequest) => {
    const ip = request.ip
    const userId = channel === 'ops'
      ? (request.user as OpsUser).id
      : undefined
    const userConnections = userId === undefined ? undefined : opsConnectionsByUser.get(userId)
    const ipConnections = connectionsByIp.get(ip)
    if ((ipConnections?.size ?? 0) >= MAX_CONNECTIONS_PER_IP ||
        (userConnections?.size ?? 0) >= MAX_OPS_CONNECTIONS_PER_USER) {
      socket.close(1013, 'Connection limit reached')
      return
    }

    const connection: Connection = { socket, channel, ip, userId, isAlive: true }
    connections.add(connection)
    if (ipConnections) ipConnections.add(connection)
    else connectionsByIp.set(ip, new Set([connection]))
    if (userId !== undefined) {
      if (userConnections) userConnections.add(connection)
      else opsConnectionsByUser.set(userId, new Set([connection]))
    }

    const user = request.user as OpsUser | undefined
    const expiresAt = user?.exp === undefined ? undefined : user.exp * 1000
    const expiresIn = expiresAt === undefined ? undefined : expiresAt - Date.now()
    const expiryTimer = channel === 'ops'
      ? setTimeout(() => socket.close(REALTIME_REAUTH_CLOSE_CODE, 'JWT expired; reauthenticate'), Math.max(0, expiresIn ?? 0))
      : undefined
    expiryTimer?.unref()

    const handleInboundFrame = (data: Buffer | ArrayBuffer | Buffer[]) => {
      const now = Date.now()
      let counter = inboundMessagesByIp.get(ip)
      if (!counter || now - counter.startedAt >= 60_000) {
        counter = { startedAt: now, count: 0 }
        inboundMessagesByIp.set(ip, counter)
      }
      counter.count++
      if (messageSize(data) > MAX_PAYLOAD_BYTES) {
        socket.close(1009, 'Message too large')
      } else if (counter.count > MAX_MESSAGES_PER_IP_PER_MINUTE) {
        socket.close(1008, 'Rate limit exceeded')
      }
    }

    socket.on('pong', data => {
      connection.isAlive = true
      handleInboundFrame(data)
    })
    socket.on('ping', handleInboundFrame)
    socket.on('message', handleInboundFrame)
    socket.on('close', () => {
      if (expiryTimer) clearTimeout(expiryTimer)
      releaseConnection(connection)
    })
    socket.on('error', error => app.log.warn({ err: error }, 'Realtime websocket error'))
  }

  const checkPublicOrigin = async (request: FastifyRequest, reply: FastifyReply) => {
    originAllowed(options.allowedOrigins, request, reply)
  }
  const authenticateOps = requireActiveUser(['admin', 'dispatcher', 'pilot', 'volunteer'], { skipCsrf: true })
  const checkOpsOriginAndAuth = async (request: FastifyRequest, reply: FastifyReply) => {
    originAllowed(options.allowedOrigins, request, reply)
    if (reply.sent) return
    await authenticateOps(request, reply)
    if (reply.sent) return
    const user = request.user as OpsUser
    if (typeof user.exp !== 'number')
      return reply.code(401).send({ error: 'JWT must have an expiration time' })
  }

  app.get('/ws/public', {
    websocket: true,
    config: { rateLimit: { max: 200, timeWindow: '1 minute' } },
    preValidation: checkPublicOrigin,
  }, (socket, request) => acceptConnection('public', socket, request))

  app.get('/ws/ops', {
    websocket: true,
    config: { rateLimit: { max: 200, timeWindow: '1 minute' } },
    preValidation: checkOpsOriginAndAuth,
  }, (socket, request) => acceptConnection('ops', socket, request))

  app.addHook('onClose', async () => {
    clearInterval(heartbeat)
    for (const removeListener of unsubscribe) removeListener()
    for (const connection of connections) connection.socket.close(1001, 'Server is closing')
    inboundMessagesByIp.clear()
  })
}
