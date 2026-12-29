#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'

const PORT = Number(process.env.FIGMA_BRIDGE_PORT || 3055)
const HOST = '127.0.0.1'
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

const nodeObjectSchema = {
  type: 'object',
  additionalProperties: true
}

const tools = [
  {
    name: 'figma_get_selection',
    description: '读取本地 Figma 当前选中的图层节点与基本样式。',
    inputSchema: {
      type: 'object',
      properties: { depth: { type: 'integer', minimum: 0, maximum: 5 } },
      additionalProperties: false
    },
    outputSchema: {
      type: 'object',
      properties: {
        pageName: { type: 'string' },
        nodes: { type: 'array', items: nodeObjectSchema }
      },
      required: ['pageName', 'nodes'],
      additionalProperties: false
    }
  },
  {
    name: 'figma_get_page_tree',
    description: '读取本地 Figma 当前页面的图层树结构。',
    inputSchema: {
      type: 'object',
      properties: { depth: { type: 'integer', minimum: 1, maximum: 5 } },
      additionalProperties: false
    },
    outputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string' },
        pageName: { type: 'string' },
        nodes: { type: 'array', items: nodeObjectSchema }
      },
      required: ['pageId', 'pageName', 'nodes'],
      additionalProperties: false
    }
  },
  {
    name: 'figma_get_styles',
    description: '读取本地 Figma 文件的本地颜色样式与文字样式。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: {
        paintStyles: { type: 'array', items: nodeObjectSchema },
        textStyles: { type: 'array', items: nodeObjectSchema }
      },
      required: ['paintStyles', 'textStyles'],
      additionalProperties: false
    }
  },
  {
    name: 'figma_create_frame',
    description: '在本地 Figma 画布新建 Frame（支持 Auto Layout、gap、padding、圆角与背景色）。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        parentId: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number', minimum: 1 },
        height: { type: 'number', minimum: 1 },
        fill: { type: 'string' },
        cornerRadius: { type: 'number', minimum: 0 },
        layoutMode: { type: 'string', enum: ['NONE', 'HORIZONTAL', 'VERTICAL'] },
        gap: { type: 'number', minimum: 0 },
        padding: { type: 'number', minimum: 0 }
      },
      additionalProperties: false
    },
    outputSchema: {
      type: 'object',
      properties: { node: nodeObjectSchema },
      required: ['node'],
      additionalProperties: false
    }
  },
  {
    name: 'figma_create_rect',
    description: '在本地 Figma 画布新建矩形节点。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        parentId: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number', minimum: 1 },
        height: { type: 'number', minimum: 1 },
        fill: { type: 'string' },
        cornerRadius: { type: 'number', minimum: 0 }
      },
      additionalProperties: false
    },
    outputSchema: {
      type: 'object',
      properties: { node: nodeObjectSchema },
      required: ['node'],
      additionalProperties: false
    }
  },
  {
    name: 'figma_create_text',
    description: '在本地 Figma 画布新建文本节点（支持字号、字重与颜色）。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        name: { type: 'string' },
        parentId: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
        fontSize: { type: 'number', minimum: 1 },
        fontWeight: { type: 'number', minimum: 100, maximum: 900 },
        fill: { type: 'string' }
      },
      required: ['text'],
      additionalProperties: false
    },
    outputSchema: {
      type: 'object',
      properties: { node: nodeObjectSchema },
      required: ['node'],
      additionalProperties: false
    }
  },
  {
    name: 'figma_update_node',
    description: '修改本地 Figma 指定节点的位置、尺寸、名称、颜色、圆角或文本。',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'string' },
        name: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number', minimum: 1 },
        height: { type: 'number', minimum: 1 },
        fill: { type: 'string' },
        cornerRadius: { type: 'number', minimum: 0 },
        text: { type: 'string' },
        fontSize: { type: 'number', minimum: 1 }
      },
      required: ['nodeId'],
      additionalProperties: false
    },
    outputSchema: {
      type: 'object',
      properties: { node: nodeObjectSchema },
      required: ['node'],
      additionalProperties: false
    }
  },
  {
    name: 'figma_delete_node',
    description: '删除本地 Figma 指定节点。',
    inputSchema: {
      type: 'object',
      properties: { nodeId: { type: 'string' } },
      required: ['nodeId'],
      additionalProperties: false
    },
    outputSchema: {
      type: 'object',
      properties: {
        deleted: { type: 'boolean' },
        id: { type: 'string' },
        name: { type: 'string' }
      },
      required: ['deleted', 'id', 'name'],
      additionalProperties: false
    }
  }
]

// Minimal zero-dependency RFC 6455 WebSocket server bound strictly to 127.0.0.1.
let activeSocket = null
const waiters = new Map()

function encodeFrame(text, opcode = 0x81) {
  const payload = Buffer.from(text, 'utf8')
  const len = payload.length
  let header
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

function sendToPlugin(command) {
  return new Promise((resolve, reject) => {
    if (!activeSocket || activeSocket.destroyed) {
      reject(new Error('Figma 插件未连接。请在 Figma Desktop 打开 AI Studio Figma Bridge 插件并确认已连接。'))
      return
    }
    const id = randomUUID()
    const timer = setTimeout(() => {
      waiters.delete(id)
      reject(new Error('Figma 插件响应超时。'))
    }, 15000)
    waiters.set(id, {
      resolve: value => { clearTimeout(timer); resolve(value) },
      reject: err => { clearTimeout(timer); reject(err) }
    })
    activeSocket.write(encodeFrame(JSON.stringify({ type: 'command', id, name: command.name, args: command.args || {} })))
  })
}

function handlePluginMessage(raw) {
  let msg
  try { msg = JSON.parse(raw) } catch { return }
  if (msg.type !== 'response' || !msg.id) return
  const waiter = waiters.get(msg.id)
  if (!waiter) return
  waiters.delete(msg.id)
  if (msg.ok) waiter.resolve(msg.result)
  else waiter.reject(new Error(msg.error || 'Figma command failed'))
}

const httpServer = createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, connected: Boolean(activeSocket && !activeSocket.destroyed) }))
    return
  }
  res.writeHead(404).end()
})

httpServer.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key']
  if (!key || typeof key !== 'string') {
    socket.destroy()
    return
  }
  const accept = createHash('sha1').update(key + WS_GUID).digest('base64')
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  )
  if (activeSocket && !activeSocket.destroyed) {
    try { activeSocket.destroy() } catch {}
  }
  activeSocket = socket

  let buffer = Buffer.alloc(0)
  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk])
    while (buffer.length >= 2) {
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
        payloadLen = Number(buffer.readBigUInt64BE(2))
        offset = 10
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
        socket.end()
        return
      }
      if (opcode === 0x09) {
        socket.write(encodeFrame(payload.toString('utf8'), 0x8a))
        continue
      }
      if (opcode === 0x01) {
        handlePluginMessage(payload.toString('utf8'))
      }
    }
  })

  const cleanup = () => {
    if (activeSocket === socket) activeSocket = null
    for (const [id, waiter] of waiters) {
      waiters.delete(id)
      waiter.reject(new Error('Figma 插件连接已断开。'))
    }
  }
  socket.on('close', cleanup)
  socket.on('error', cleanup)
})

httpServer.listen(PORT, HOST)

// MCP JSON-RPC 2.0 over stdio
function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
}
function replyError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n')
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', async line => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try { msg = JSON.parse(trimmed) } catch { return }
  const { id, method, params } = msg
  if (id === undefined || id === null) return

  if (method === 'initialize') {
    reply(id, {
      protocolVersion: params?.protocolVersion || '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'ai-studio-figma-bridge', version: '1.0.0' }
    })
    return
  }
  if (method === 'ping') {
    reply(id, {})
    return
  }
  if (method === 'tools/list') {
    reply(id, { tools })
    return
  }
  if (method === 'tools/call') {
    const name = params?.name
    const args = params?.arguments ?? {}
    if (!tools.some(t => t.name === name)) {
      reply(id, { isError: true, content: [{ type: 'text', text: 'Unknown tool: ' + name }] })
      return
    }
    try {
      const result = await sendToPlugin({ name, args })
      reply(id, {
        structuredContent: result,
        content: [{ type: 'text', text: JSON.stringify(result) }]
      })
    } catch (err) {
      reply(id, {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : 'Figma bridge error' }]
      })
    }
    return
  }
  replyError(id, -32601, 'Method not found: ' + method)
})

function shutdown() {
  for (const [, waiter] of waiters) waiter.reject(new Error('Bridge shutting down'))
  waiters.clear()
  if (activeSocket) { try { activeSocket.destroy() } catch {} }
  httpServer.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 500).unref()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
rl.on('close', shutdown)
