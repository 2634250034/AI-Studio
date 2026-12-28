import { z } from 'zod'
import { StudioError } from '@studio/shared'

export const figmaReadInput = z.strictObject({
  url: z.string().trim().min(1).max(2048),
  depth: z.int().min(1).max(6).default(4)
})

export const figmaReadOutput = z.strictObject({
  fileKey: z.string(),
  nodeId: z.string().nullable(),
  name: z.string(),
  truncated: z.boolean(),
  tree: z.json()
})

export function parseFigmaUrl(raw: string): { fileKey: string; nodeId: string | null } {
  let url: URL
  try { url = new URL(raw) } catch { throw new StudioError('FIGMA_URL_INVALID') }
  if (url.protocol !== 'https:' || !/(^|\.)figma\.com$/i.test(url.hostname)) {
    throw new StudioError('FIGMA_URL_INVALID')
  }
  const match = /^\/(?:design|file|board)\/([A-Za-z0-9_-]{6,64})(?:\/|$)/.exec(url.pathname)
  if (!match) throw new StudioError('FIGMA_URL_INVALID')
  const rawNode = url.searchParams.get('node-id')
  const nodeId = rawNode ? rawNode.replace('-', ':') : null
  if (nodeId && !/^\d+:\d+$/.test(nodeId)) throw new StudioError('FIGMA_URL_INVALID')
  return { fileKey: match[1], nodeId }
}

function toHex(color: { r?: number; g?: number; b?: number; a?: number } | undefined) {
  if (!color || typeof color.r !== 'number' || typeof color.g !== 'number' || typeof color.b !== 'number') return undefined
  const h = (n: number) => Math.round(Math.min(1, Math.max(0, n)) * 255).toString(16).padStart(2, '0')
  return `#${h(color.r)}${h(color.g)}${h(color.b)}`
}

function summarizeNode(node: any, remainingDepth: number, state: { count: number; truncated: boolean }): any {
  if (!node || typeof node !== 'object') return null
  if (++state.count > 120) {
    state.truncated = true
    return null
  }
  const out: Record<string, any> = { name: String(node.name ?? ''), type: String(node.type ?? '') }
  const box = node.absoluteBoundingBox
  if (box && typeof box.width === 'number' && typeof box.height === 'number') {
    out.size = { w: Math.round(box.width), h: Math.round(box.height) }
  }
  const fill = Array.isArray(node.fills) ? node.fills.find((f: any) => f?.visible !== false && f?.type === 'SOLID') : undefined
  const hex = toHex(fill?.color)
  if (hex) out.fill = hex
  if (typeof node.cornerRadius === 'number' && node.cornerRadius > 0) out.radius = Math.round(node.cornerRadius)
  if (typeof node.characters === 'string') out.text = node.characters.slice(0, 200)
  if (node.style && typeof node.style.fontSize === 'number') {
    out.font = { size: node.style.fontSize, weight: node.style.fontWeight, family: node.style.fontFamily }
  }
  if (node.layoutMode && node.layoutMode !== 'NONE') {
    out.layout = {
      dir: node.layoutMode,
      gap: node.itemSpacing ?? 0,
      pad: [node.paddingTop ?? 0, node.paddingRight ?? 0, node.paddingBottom ?? 0, node.paddingLeft ?? 0]
    }
  }
  if (remainingDepth > 0 && Array.isArray(node.children) && node.children.length) {
    const kids = node.children.map((c: any) => summarizeNode(c, remainingDepth - 1, state)).filter(Boolean)
    if (kids.length) out.children = kids
  } else if (Array.isArray(node.children) && node.children.length) {
    out.childCount = node.children.length
  }
  return out
}

export async function readFigmaNode(token: string, input: z.infer<typeof figmaReadInput>, signal: AbortSignal) {
  const { fileKey, nodeId } = parseFigmaUrl(input.url)
  const apiUrl = nodeId
    ? `https://api.figma.com/v1/files/${encodeURIComponent(fileKey)}/nodes?ids=${encodeURIComponent(nodeId)}&depth=${input.depth}`
    : `https://api.figma.com/v1/files/${encodeURIComponent(fileKey)}?depth=${input.depth}`
  const response = await fetch(apiUrl, {
    headers: { 'x-figma-token': token, accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)])
  }).catch(() => { throw new StudioError('FIGMA_NETWORK_ERROR') })
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel()
    throw new StudioError('FIGMA_TOKEN_INVALID')
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new StudioError('FIGMA_NETWORK_ERROR')
  }
  const payload = await response.json() as any
  const state = { count: 0, truncated: false }
  const rootNode = nodeId ? payload.nodes?.[nodeId]?.document : payload.document
  if (!rootNode) throw new StudioError('NOT_FOUND')
  const tree = summarizeNode(rootNode, input.depth, state)
  return {
    fileKey,
    nodeId,
    name: String(payload.name ?? rootNode.name ?? ''),
    truncated: state.truncated,
    tree
  }
}
