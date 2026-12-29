figma.showUI(__html__, { width: 340, height: 390, themeColors: true })

function hexToRgb(hex) {
  if (typeof hex !== 'string') return null
  const clean = hex.trim().replace(/^#/, '')
  const full = clean.length === 3
    ? clean.split('').map(c => c + c).join('')
    : clean
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return null
  return {
    r: parseInt(full.slice(0, 2), 16) / 255,
    g: parseInt(full.slice(2, 4), 16) / 255,
    b: parseInt(full.slice(4, 6), 16) / 255
  }
}

function rgbToHex(color) {
  if (!color || typeof color.r !== 'number') return null
  const h = n => Math.round(Math.min(1, Math.max(0, n)) * 255).toString(16).padStart(2, '0')
  return '#' + h(color.r) + h(color.g) + h(color.b)
}

function serializeNode(node, depth) {
  const out = {
    id: node.id,
    name: node.name,
    type: node.type
  }
  if ('x' in node) out.x = Math.round(node.x)
  if ('y' in node) out.y = Math.round(node.y)
  if ('width' in node) out.width = Math.round(node.width)
  if ('height' in node) out.height = Math.round(node.height)
  if ('fills' in node && Array.isArray(node.fills)) {
    const solid = node.fills.find(f => f && f.visible !== false && f.type === 'SOLID')
    if (solid && solid.color) out.fill = rgbToHex(solid.color)
  }
  if ('cornerRadius' in node && typeof node.cornerRadius === 'number') {
    out.cornerRadius = Math.round(node.cornerRadius)
  }
  if (node.type === 'TEXT') {
    out.text = node.characters
    if (typeof node.fontSize === 'number') out.fontSize = node.fontSize
  }
  if (depth > 0 && 'children' in node && Array.isArray(node.children)) {
    out.children = node.children.slice(0, 80).map(child => serializeNode(child, depth - 1))
  } else if ('children' in node && Array.isArray(node.children)) {
    out.childCount = node.children.length
  }
  return out
}

function getParent(parentId) {
  if (!parentId) return figma.currentPage
  const target = figma.getNodeById(parentId)
  if (target && 'appendChild' in target) return target
  throw new Error('Parent node not found or cannot contain children: ' + parentId)
}

async function loadBestFont(weight) {
  const style = weight >= 700 ? 'Bold' : weight >= 500 ? 'Medium' : 'Regular'
  try {
    await figma.loadFontAsync({ family: 'Inter', style })
    return { family: 'Inter', style }
  } catch {
    await figma.loadFontAsync({ family: 'Inter', style: 'Regular' })
    return { family: 'Inter', style: 'Regular' }
  }
}

async function handleCommand(name, args) {
  switch (name) {
    case 'figma_get_selection': {
      const depth = typeof args.depth === 'number' ? Math.min(Math.max(args.depth, 0), 5) : 3
      return {
        pageName: figma.currentPage.name,
        nodes: figma.currentPage.selection.map(node => serializeNode(node, depth))
      }
    }
    case 'figma_get_page_tree': {
      const depth = typeof args.depth === 'number' ? Math.min(Math.max(args.depth, 1), 5) : 3
      return {
        pageId: figma.currentPage.id,
        pageName: figma.currentPage.name,
        nodes: figma.currentPage.children.slice(0, 80).map(node => serializeNode(node, depth))
      }
    }
    case 'figma_get_styles': {
      const paintStyles = figma.getLocalPaintStyles().slice(0, 100).map(s => ({
        id: s.id,
        name: s.name,
        color: s.paints[0] && s.paints[0].type === 'SOLID' ? rgbToHex(s.paints[0].color) : null
      }))
      const textStyles = figma.getLocalTextStyles().slice(0, 100).map(s => ({
        id: s.id,
        name: s.name,
        fontSize: s.fontSize,
        fontFamily: s.fontName ? s.fontName.family : null
      }))
      return { paintStyles, textStyles }
    }
    case 'figma_create_frame': {
      const frame = figma.createFrame()
      frame.name = args.name || 'Frame'
      frame.resize(Number(args.width || 360), Number(args.height || 240))
      if (typeof args.x === 'number') frame.x = args.x
      if (typeof args.y === 'number') frame.y = args.y
      const fillRgb = hexToRgb(args.fill)
      if (fillRgb) frame.fills = [{ type: 'SOLID', color: fillRgb }]
      if (typeof args.cornerRadius === 'number') frame.cornerRadius = args.cornerRadius
      if (args.layoutMode === 'HORIZONTAL' || args.layoutMode === 'VERTICAL') {
        frame.layoutMode = args.layoutMode
        if (typeof args.gap === 'number') frame.itemSpacing = args.gap
        if (typeof args.padding === 'number') {
          frame.paddingTop = args.padding
          frame.paddingRight = args.padding
          frame.paddingBottom = args.padding
          frame.paddingLeft = args.padding
        }
        frame.primaryAxisSizingMode = 'AUTO'
        frame.counterAxisSizingMode = 'AUTO'
      }
      const parent = getParent(args.parentId)
      parent.appendChild(frame)
      figma.currentPage.selection = [frame]
      figma.viewport.scrollAndZoomIntoView([frame])
      return { node: serializeNode(frame, 1) }
    }
    case 'figma_create_rect': {
      const rect = figma.createRectangle()
      rect.name = args.name || 'Rectangle'
      rect.resize(Number(args.width || 160), Number(args.height || 48))
      if (typeof args.x === 'number') rect.x = args.x
      if (typeof args.y === 'number') rect.y = args.y
      const fillRgb = hexToRgb(args.fill)
      if (fillRgb) rect.fills = [{ type: 'SOLID', color: fillRgb }]
      if (typeof args.cornerRadius === 'number') rect.cornerRadius = args.cornerRadius
      const parent = getParent(args.parentId)
      parent.appendChild(rect)
      figma.currentPage.selection = [rect]
      return { node: serializeNode(rect, 0) }
    }
    case 'figma_create_text': {
      const text = figma.createText()
      const font = await loadBestFont(Number(args.fontWeight || 400))
      text.fontName = font
      text.characters = String(args.text || 'Text')
      text.name = args.name || text.characters.slice(0, 32)
      if (typeof args.fontSize === 'number') text.fontSize = args.fontSize
      if (typeof args.x === 'number') text.x = args.x
      if (typeof args.y === 'number') text.y = args.y
      const fillRgb = hexToRgb(args.fill)
      if (fillRgb) text.fills = [{ type: 'SOLID', color: fillRgb }]
      const parent = getParent(args.parentId)
      parent.appendChild(text)
      figma.currentPage.selection = [text]
      return { node: serializeNode(text, 0) }
    }
    case 'figma_update_node': {
      const node = figma.getNodeById(args.nodeId)
      if (!node) throw new Error('Node not found: ' + args.nodeId)
      if (typeof args.name === 'string') node.name = args.name
      if (typeof args.x === 'number' && 'x' in node) node.x = args.x
      if (typeof args.y === 'number' && 'y' in node) node.y = args.y
      if ('resize' in node && (typeof args.width === 'number' || typeof args.height === 'number')) {
        node.resize(
          typeof args.width === 'number' ? args.width : node.width,
          typeof args.height === 'number' ? args.height : node.height
        )
      }
      if (typeof args.cornerRadius === 'number' && 'cornerRadius' in node) {
        node.cornerRadius = args.cornerRadius
      }
      const fillRgb = hexToRgb(args.fill)
      if (fillRgb && 'fills' in node) {
        node.fills = [{ type: 'SOLID', color: fillRgb }]
      }
      if (node.type === 'TEXT' && typeof args.text === 'string') {
        const font = node.fontName && node.fontName !== figma.mixed
          ? node.fontName
          : { family: 'Inter', style: 'Regular' }
        await figma.loadFontAsync(font)
        node.characters = args.text
      }
      if (node.type === 'TEXT' && typeof args.fontSize === 'number') {
        const font = node.fontName && node.fontName !== figma.mixed
          ? node.fontName
          : { family: 'Inter', style: 'Regular' }
        await figma.loadFontAsync(font)
        node.fontSize = args.fontSize
      }
      return { node: serializeNode(node, 1) }
    }
    case 'figma_delete_node': {
      const node = figma.getNodeById(args.nodeId)
      if (!node) throw new Error('Node not found: ' + args.nodeId)
      const id = node.id
      const nodeName = node.name
      node.remove()
      return { deleted: true, id, name: nodeName }
    }
    default:
      throw new Error('Unknown Figma command: ' + name)
  }
}

const STORAGE_KEY = 'ai-studio-bridge-config'

figma.ui.onmessage = async msg => {
  if (!msg) return
  if (msg.type === 'storage-load') {
    try {
      const config = await figma.clientStorage.getAsync(STORAGE_KEY)
      figma.ui.postMessage({ type: 'storage-loaded', config: config || null })
    } catch {
      figma.ui.postMessage({ type: 'storage-loaded', config: null })
    }
    return
  }
  if (msg.type === 'storage-save') {
    try {
      await figma.clientStorage.setAsync(STORAGE_KEY, msg.config || null)
    } catch { /* ignore */ }
    return
  }
  if (msg.type !== 'command') return
  try {
    const result = await handleCommand(msg.name, msg.args || {})
    figma.ui.postMessage({ type: 'response', id: msg.id, ok: true, result })
  } catch (err) {
    figma.ui.postMessage({
      type: 'response',
      id: msg.id,
      ok: false,
      error: err && err.message ? String(err.message) : 'Command failed'
    })
  }
}
