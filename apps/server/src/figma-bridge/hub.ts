import { createHash, randomUUID } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const WS_PATH = '/figma-bridge/ws'
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024
const HEARTBEAT_MS = 25000
const COMMAND_TIMEOUT_MS = 15000

export function hashBridgeToken(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

function encodeFrame(data: Buffer | string, opcode = 0x81) {
  const payload = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.from([opcode, len])
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

interface Waiter {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
}

interface Connection {
  socket: Duplex
  connectedAt: number
  pluginVersion: string | null
  waiters: Map<string, Waiter>
  heartbeat: ReturnType<typeof setInterval>
}

export interface FigmaBridgeStatus {
  connected: boolean
  connectedAt: number | null
  pluginVersion: string | null
}

export interface FigmaBridgeHub {
  attach: (server: Server) => void
  isConnected: (userId: string) => boolean
  status: (userId: string) => FigmaBridgeStatus
  disconnect: (userId: string) => boolean
  call: (userId: string, name: string, args: unknown, signal?: AbortSignal) => Promise<unknown>
  close: () => void
}

function rejectUpgrade(socket: Duplex, status: number, text: string) {
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  } catch { /* ignore */ }
  socket.destroy()
}

export function createFigmaBridgeHub(
  resolveUserId: (tokenHash: string) => string | null,
  expectedHost?: string
): FigmaBridgeHub {
  const connections = new Map<string, Connection>()
  let attachedServer: Server | null = null

  function dropConnection(userId: string, conn: Connection, reason: string) {
    clearInterval(conn.heartbeat)
    if (connections.get(userId) === conn) connections.delete(userId)
    for (const [id, waiter] of conn.waiters) {
      conn.waiters.delete(id)
      waiter.reject(new Error(reason))
    }
    if (!conn.socket.destroyed) {
      try { conn.socket.destroy() } catch { /* ignore */ }
    }
  }

  function handleMessage(conn: Connection, raw: string) {
    let msg: Record<string, unknown>
    try { msg = JSON.parse(raw) } catch { return }
    if (msg.type === 'hello' && typeof msg.version === 'string') {
      conn.pluginVersion = msg.version.slice(0, 32)
      return
    }
    if (msg.type !== 'response' || typeof msg.id !== 'string') return
    const waiter = conn.waiters.get(msg.id)
    if (!waiter) return
    conn.waiters.delete(msg.id)
    if (msg.ok) waiter.resolve(msg.result)
    else waiter.reject(new Error(typeof msg.error === 'string' && msg.error ? msg.error : 'Figma 插件执行失败'))
  }

  const onUpgrade = (req: IncomingMessage, socket: Duplex) => {
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request')
      return
    }
    if (url.pathname !== WS_PATH) {
      rejectUpgrade(socket, 404, 'Not Found')
      return
    }
    if (expectedHost && req.headers.host !== expectedHost) {
      rejectUpgrade(socket, 403, 'Forbidden')
      return
    }
    const token = url.searchParams.get('token')?.trim() ?? ''
    if (!token || token.length < 16 || token.length > 256) {
      rejectUpgrade(socket, 401, 'Unauthorized')
      return
    }
    const userId = resolveUserId(hashBridgeToken(token))
    if (!userId) {
      rejectUpgrade(socket, 401, 'Unauthorized')
      return
    }
    const key = req.headers['sec-websocket-key']
    if (!key || typeof key !== 'string') {
      rejectUpgrade(socket, 400, 'Bad Request')
      return
    }
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
    )

    const existing = connections.get(userId)
    if (existing) dropConnection(userId, existing, 'Figma 插件已在其他窗口重连。')

    const heartbeat = setInterval(() => {
      if (!socket.destroyed) {
        try { socket.write(encodeFrame(Buffer.alloc(0), 0x89)) } catch { /* handled on close */ }
      }
    }, HEARTBEAT_MS)
    heartbeat.unref()

    const conn: Connection = {
      socket,
      connectedAt: Date.now(),
      pluginVersion: null,
      waiters: new Map(),
      heartbeat
    }
    connections.set(userId, conn)

    let buffer = Buffer.alloc(0)
    let fragChunks: Buffer[] = []
    let fragBytes = 0
    let fragActive = false

    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      while (buffer.length >= 2) {
        const fin = (buffer[0] & 0x80) !== 0
        const opcode = buffer[0] & 0x0f
        const masked = (buffer[1] & 0x80) !== 0
        let payloadLen = buffer[1] & 0x7f
        let offset = 2
        if (payloadLen === 126) {
          if (buffer.length < 4) return
          payloadLen = buffer.readUInt16BE(2)
          offset = 4
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return
          const big = buffer.readBigUInt64BE(2)
          if (big > BigInt(MAX_PAYLOAD_BYTES)) {
            dropConnection(userId, conn, 'Figma 消息超过大小限制。')
            return
          }
          payloadLen = Number(big)
          offset = 10
        }
        if (payloadLen > MAX_PAYLOAD_BYTES) {
          dropConnection(userId, conn, 'Figma 消息超过大小限制。')
          return
        }
        const maskOffset = offset
        if (masked) offset += 4
        if (buffer.length < offset + payloadLen) return
        const payload = Buffer.from(buffer.subarray(offset, offset + payloadLen))
        if (masked) {
          const mask = buffer.subarray(maskOffset, maskOffset + 4)
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
        }
        buffer = buffer.subarray(offset + payloadLen)

        if (opcode === 0x08) {
          try { socket.end(encodeFrame(Buffer.alloc(0), 0x88)) } catch { /* ignore */ }
          dropConnection(userId, conn, 'Figma 插件连接已断开。')
          return
        }
        if (opcode === 0x09) {
          try { socket.write(encodeFrame(payload, 0x8a)) } catch { /* ignore */ }
          continue
        }
        if (opcode === 0x0a) continue

        if (opcode === 0x01) {
          if (fin) {
            handleMessage(conn, payload.toString('utf8'))
          } else {
            fragChunks = [payload]
            fragBytes = payload.length
            fragActive = true
          }
        } else if (opcode === 0x00 && fragActive) {
          fragBytes += payload.length
          if (fragBytes > MAX_PAYLOAD_BYTES) {
            dropConnection(userId, conn, 'Figma 消息超过大小限制。')
            return
          }
          fragChunks.push(payload)
          if (fin) {
            const full = Buffer.concat(fragChunks).toString('utf8')
            fragChunks = []
            fragBytes = 0
            fragActive = false
            handleMessage(conn, full)
          }
        }
      }
    })

    const cleanup = () => dropConnection(userId, conn, 'Figma 插件连接已断开。')
    socket.on('close', cleanup)
    socket.on('error', cleanup)

    try {
      socket.write(encodeFrame(JSON.stringify({ type: 'welcome', connected: true })))
    } catch { /* ignore */ }
  }

  return {
    attach(server) {
      if (attachedServer === server) return
      attachedServer = server
      server.on('upgrade', onUpgrade)
    },
    isConnected(userId) {
      const conn = connections.get(userId)
      return Boolean(conn && !conn.socket.destroyed)
    },
    status(userId) {
      const conn = connections.get(userId)
      if (!conn || conn.socket.destroyed) {
        return { connected: false, connectedAt: null, pluginVersion: null }
      }
      return { connected: true, connectedAt: conn.connectedAt, pluginVersion: conn.pluginVersion }
    },
    disconnect(userId) {
      const conn = connections.get(userId)
      if (!conn) return false
      dropConnection(userId, conn, '已在网页端断开 Figma 插件连接。')
      return true
    },
    call(userId, name, args, signal) {
      return new Promise((resolve, reject) => {
        const conn = connections.get(userId)
        if (!conn || conn.socket.destroyed) {
          reject(new Error('Figma 插件未连接。请在 Figma Desktop 打开「AI Studio Figma Bridge」插件并确认显示已连接。'))
          return
        }
        if (signal?.aborted) {
          reject(new Error('请求已取消。'))
          return
        }
        const id = randomUUID()
        const onAbort = () => {
          conn.waiters.delete(id)
          clearTimeout(timer)
          reject(new Error('请求已取消。'))
        }
        const timer = setTimeout(() => {
          conn.waiters.delete(id)
          signal?.removeEventListener('abort', onAbort)
          reject(new Error('Figma 插件响应超时。'))
        }, COMMAND_TIMEOUT_MS)
        signal?.addEventListener('abort', onAbort, { once: true })
        conn.waiters.set(id, {
          resolve: value => {
            clearTimeout(timer)
            signal?.removeEventListener('abort', onAbort)
            resolve(value)
          },
          reject: err => {
            clearTimeout(timer)
            signal?.removeEventListener('abort', onAbort)
            reject(err)
          }
        })
        try {
          conn.socket.write(encodeFrame(JSON.stringify({ type: 'command', id, name, args: args ?? {} })))
        } catch (err) {
          conn.waiters.delete(id)
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          reject(err instanceof Error ? err : new Error('发送指令到 Figma 插件失败。'))
        }
      })
    },
    close() {
      if (attachedServer) {
        attachedServer.off('upgrade', onUpgrade)
        attachedServer = null
      }
      for (const [userId, conn] of [...connections.entries()]) {
        dropConnection(userId, conn, '服务已关闭。')
      }
    }
  }
}
