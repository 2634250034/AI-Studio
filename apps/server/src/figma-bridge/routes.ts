import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { StudioError } from '@studio/shared'
import type { FigmaBridgeHub } from './hub'

const assetsDir = fileURLToPath(new URL('./assets/', import.meta.url))
const allowedFiles = new Map<string, string>([
  ['manifest.json', 'application/json; charset=utf-8'],
  ['code.js', 'application/javascript; charset=utf-8'],
  ['ui.html', 'text/html; charset=utf-8'],
  ['server.mjs', 'application/javascript; charset=utf-8']
])

export interface BridgeAuthOptions {
  hub: FigmaBridgeHub
  canUse: () => boolean
  isCurrent: (req: FastifyRequest) => boolean
  getTokenMeta: (userId: string) => { hint: string; createdAt: number } | null
  issueToken: (userId: string) => { token: string; hint: string; createdAt: number }
  revokeToken: (userId: string) => boolean
}

function toWsOrigin(origin: string) {
  const url = new URL(origin)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.origin
}

export function buildPluginInstallScript(origin: string) {
  const safeOrigin = new URL(origin).origin
  return `#!/bin/sh
set -eu

BRIDGE_DIR="$HOME/.ai-studio/figma-bridge"
ORIGIN="${safeOrigin}"

echo "正在下载 AI Studio Figma 插件到 $BRIDGE_DIR ..."
mkdir -p "$BRIDGE_DIR"

for file in manifest.json code.js ui.html; do
  curl -fsSL "$ORIGIN/figma-bridge/files/$file" -o "$BRIDGE_DIR/$file"
done

cat <<EOF

下载完成！（无需安装 Node.js、无需修改 config.json、无需重启服务）

接下来只需 2 步：
1. 在 Figma 桌面端打开菜单：Plugins -> Development -> Import plugin from manifest...
   选择文件：$BRIDGE_DIR/manifest.json
2. 打开「AI Studio Figma Bridge」插件，切换到「直连平台」，粘贴网页「我的凭证 -> Figma」生成的连接码，点击连接即可读写画布。
EOF
`
}

export function buildInstallScript(origin: string) {
  const safeOrigin = new URL(origin).origin
  return `#!/bin/sh
set -eu

BRIDGE_DIR="$HOME/.ai-studio/figma-bridge"
ORIGIN="${safeOrigin}"

echo "正在安装 AI Studio Figma Bridge 到 $BRIDGE_DIR ..."
mkdir -p "$BRIDGE_DIR"

for file in manifest.json code.js ui.html server.mjs; do
  curl -fsSL "$ORIGIN/figma-bridge/files/$file" -o "$BRIDGE_DIR/$file"
done

chmod +x "$BRIDGE_DIR/server.mjs"

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "警告：未检测到 node 命令，请先安装 Node.js 22+。" >&2
  NODE_BIN="node"
fi

cat <<EOF

安装完成！

推荐方式（直连平台，免改 config.json、免重启）：
1. 在 Figma 桌面端导入：$BRIDGE_DIR/manifest.json
2. 打开插件，粘贴网页「我的凭证 -> Figma」生成的连接码并连接即可。

高级方式（纯本机 stdio MCP，可选）：
在你的 AI Studio 同目录 config.json 的 mcpServers 数组中添加：
   {
     "name": "figmaLocal",
     "enabled": true,
     "transport": "stdio",
     "timeoutMs": 30000,
     "command": "$NODE_BIN",
     "args": ["$BRIDGE_DIR/server.mjs"]
   }
然后重启服务，并在插件内切换到「本机 stdio」模式。
EOF
`
}

export function registerFigmaBridge(
  app: FastifyInstance,
  publicOrigin?: string,
  bridge?: BridgeAuthOptions
) {
  const resolveOrigin = (req: FastifyRequest) =>
    publicOrigin ?? (req.headers.host ? `http://${req.headers.host}` : 'http://127.0.0.1:8787')

  app.get('/figma-bridge/plugin-install.sh', async (req, reply) => {
    return reply
      .header('Content-Type', 'text/x-shellscript; charset=utf-8')
      .header('Cache-Control', 'no-store')
      .send(buildPluginInstallScript(resolveOrigin(req)))
  })

  app.get('/figma-bridge/install.sh', async (req, reply) => {
    return reply
      .header('Content-Type', 'text/x-shellscript; charset=utf-8')
      .header('Cache-Control', 'no-store')
      .send(buildInstallScript(resolveOrigin(req)))
  })

  app.get<{ Params: { name: string } }>('/figma-bridge/files/:name', async (req, reply) => {
    const name = req.params.name
    const contentType = allowedFiles.get(name)
    if (!contentType) return reply.code(404).send({ code: 'NOT_FOUND' })
    let body = readFileSync(join(assetsDir, name), 'utf8')
    const safeOrigin = new URL(resolveOrigin(req)).origin
    const wsOrigin = toWsOrigin(safeOrigin)
    if (name === 'manifest.json') {
      const manifest = JSON.parse(body) as {
        id?: string
        networkAccess?: { allowedDomains?: string[]; reasoning?: string; devAllowedDomains?: string[] }
      }
      delete manifest.id
      const isHttps = safeOrigin.startsWith('https://')
      manifest.networkAccess = isHttps
        ? {
            allowedDomains: [safeOrigin, wsOrigin],
            reasoning: 'Connects to AI Studio over secure WebSocket to read and update the active Figma canvas.',
            devAllowedDomains: ['ws://localhost:3055', 'http://localhost:3055']
          }
        : {
            allowedDomains: ['none'],
            devAllowedDomains: ['ws://localhost:3055', 'http://localhost:3055', safeOrigin, wsOrigin]
          }
      body = JSON.stringify(manifest, null, 2) + '\n'
    } else if (name === 'ui.html') {
      body = body.replaceAll('__STUDIO_ORIGIN__', safeOrigin)
    }
    return reply
      .header('Content-Type', contentType)
      .header('Cache-Control', 'no-store')
      .send(body)
  })

  if (!bridge) return

  const requireSession = (req: FastifyRequest) => {
    if (!bridge.canUse() || !req.user || !bridge.isCurrent(req)) throw new StudioError('FORBIDDEN')
  }

  const readStatus = (userId: string) => {
    const meta = bridge.getTokenMeta(userId)
    const live = bridge.hub.status(userId)
    return {
      hasToken: Boolean(meta),
      hint: meta?.hint ?? null,
      createdAt: meta?.createdAt ?? null,
      connected: live.connected,
      connectedAt: live.connectedAt,
      pluginVersion: live.pluginVersion
    }
  }

  app.get('/api/credentials/figma/bridge', async req => {
    requireSession(req)
    return readStatus(req.user.id)
  })

  app.post('/api/credentials/figma/bridge/token', async req => {
    requireSession(req)
    bridge.hub.disconnect(req.user.id)
    const issued = bridge.issueToken(req.user.id)
    return {
      ...readStatus(req.user.id),
      token: issued.token
    }
  })

  app.post('/api/credentials/figma/bridge/disconnect', async req => {
    requireSession(req)
    bridge.hub.disconnect(req.user.id)
    return readStatus(req.user.id)
  })

  app.delete('/api/credentials/figma/bridge', async req => {
    requireSession(req)
    bridge.hub.disconnect(req.user.id)
    bridge.revokeToken(req.user.id)
    return readStatus(req.user.id)
  })
}
