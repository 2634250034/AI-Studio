import { z } from 'zod'
import type { Tool } from '@studio/shared'
import type { FigmaBridgeHub } from './hub'

const anyNode = z.record(z.string(), z.unknown())

const specs = [
  {
    name: 'figma_get_selection',
    access: 'read' as const,
    description: '读取已连接的本地 Figma 当前选中的图层节点与基本样式。',
    input: z.strictObject({ depth: z.int().min(0).max(5).optional() }),
    output: z.strictObject({ pageName: z.string(), nodes: z.array(anyNode) })
  },
  {
    name: 'figma_get_page_tree',
    access: 'read' as const,
    description: '读取已连接的本地 Figma 当前页面的图层树结构。',
    input: z.strictObject({ depth: z.int().min(1).max(5).optional() }),
    output: z.strictObject({ pageId: z.string(), pageName: z.string(), nodes: z.array(anyNode) })
  },
  {
    name: 'figma_get_styles',
    access: 'read' as const,
    description: '读取已连接的本地 Figma 文件的本地颜色样式与文字样式。',
    input: z.strictObject({}),
    output: z.strictObject({ paintStyles: z.array(anyNode), textStyles: z.array(anyNode) })
  },
  {
    name: 'figma_create_frame',
    access: 'write' as const,
    description: '在已连接的本地 Figma 画布新建 Frame（支持 Auto Layout、gap、padding、圆角与背景色）。',
    input: z.strictObject({
      name: z.string().optional(),
      parentId: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().min(1).optional(),
      height: z.number().min(1).optional(),
      fill: z.string().optional(),
      cornerRadius: z.number().min(0).optional(),
      layoutMode: z.enum(['NONE', 'HORIZONTAL', 'VERTICAL']).optional(),
      gap: z.number().min(0).optional(),
      padding: z.number().min(0).optional()
    }),
    output: z.strictObject({ node: anyNode })
  },
  {
    name: 'figma_create_rect',
    access: 'write' as const,
    description: '在已连接的本地 Figma 画布新建矩形节点。',
    input: z.strictObject({
      name: z.string().optional(),
      parentId: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().min(1).optional(),
      height: z.number().min(1).optional(),
      fill: z.string().optional(),
      cornerRadius: z.number().min(0).optional()
    }),
    output: z.strictObject({ node: anyNode })
  },
  {
    name: 'figma_create_text',
    access: 'write' as const,
    description: '在已连接的本地 Figma 画布新建文本节点（支持字号、字重与颜色）。',
    input: z.strictObject({
      text: z.string(),
      name: z.string().optional(),
      parentId: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      fontSize: z.number().min(1).optional(),
      fontWeight: z.number().min(100).max(900).optional(),
      fill: z.string().optional()
    }),
    output: z.strictObject({ node: anyNode })
  },
  {
    name: 'figma_update_node',
    access: 'write' as const,
    description: '修改已连接的本地 Figma 指定节点的位置、尺寸、名称、颜色、圆角或文本。',
    input: z.strictObject({
      nodeId: z.string(),
      name: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().min(1).optional(),
      height: z.number().min(1).optional(),
      fill: z.string().optional(),
      cornerRadius: z.number().min(0).optional(),
      text: z.string().optional(),
      fontSize: z.number().min(1).optional()
    }),
    output: z.strictObject({ node: anyNode })
  },
  {
    name: 'figma_delete_node',
    access: 'write' as const,
    description: '删除已连接的本地 Figma 指定节点。',
    input: z.strictObject({ nodeId: z.string() }),
    output: z.strictObject({ deleted: z.boolean(), id: z.string(), name: z.string() })
  }
]

export const figmaBridgeToolNames = specs.map(s => s.name)

export function createFigmaBridgeTools(
  userId: string,
  hub: FigmaBridgeHub,
  sanitize: <T>(data: T) => T
): Tool[] {
  if (!hub.isConnected(userId)) return []
  return specs.map(spec => ({
    name: spec.name,
    description: spec.description,
    access: spec.access,
    source: 'builtin' as const,
    input: spec.input,
    output: spec.output,
    async execute(input, signal) {
      return sanitize(await hub.call(userId, spec.name, input, signal))
    }
  }))
}
