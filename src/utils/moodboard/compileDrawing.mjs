/**
 * Compiles a `draw_on_moodboard` request (nodes and edges, no coordinates) into
 * ordinary moodboard item and connector specs with "#index" aliases, so every
 * tool surface can apply it through its existing add path.
 *
 * Also holds the tool's description and schema so the surfaces can't drift.
 * Tool text is English and goes to the model, never to the UI.
 *
 * Pure ESM. Mirrored to mcp-server/src/utils/moodboard/ by
 * scripts/sync-moodboard-shared.mjs.
 */

import { CONNECTOR_CURVES, TINT_KEYS, describeInvalidItem, normalizeItem } from '../moodboardParser.mjs'
import { checkConnectorSpec } from './boardLint.mjs'
import { labelGap, pushBlockers, routeEdges } from './edgeRouting.mjs'
import { layoutGrid, layoutLayered, layoutMindmap } from './graphLayout.mjs'
import { fitSpecHeight, shapeTextShare, textBoxHeight, textBoxWidth } from './textFit.mjs'

export const MAX_DRAW_NODES = 200
export const MAX_DRAW_EDGES = 400

const LAYOUTS = ['flow', 'tree', 'mindmap', 'grid']
const DIRECTIONS = ['auto', 'TB', 'LR']
const EDGE_STYLES = ['auto', ...CONNECTOR_CURVES]

const NODE_MIN_W = 140
const NODE_MAX_W = 280
const NODE_DEFAULT_TINT = 'fog'
const NODE_DEFAULT_FONT = 16
const NODE_SHAPES = ['box', 'diamond', 'ellipse']
// A diamond or ellipse wraps its label in a smaller area, so it starts from a
// narrower text width and grows to fit around it.
const SHAPED_LABEL_MIN_W = 96
const SHAPED_LABEL_MAX_W = 200
const NODE_OUTLINE = '#1e1e1e'
const GROUP_PAD = 32
const GROUP_TITLE_BAR = 28
const PLACEMENT_GAP = 120
const TARGET_ASPECT = 1.6

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const asKey = (v) => (typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '')
const groupKey = (id) => `group:${id}`

// ---- reading the request ---------------------------------------------------

function readGroups(spec, errors, warnings) {
  const groups = new Map()
  if (spec.groups === undefined || spec.groups === null) return groups
  if (!Array.isArray(spec.groups)) {
    errors.push('groups must be an array of { id, title?, tint? }')
    return groups
  }
  spec.groups.forEach((raw, i) => {
    const id = asKey(raw?.id)
    if (!id) {
      errors.push(`groups[${i}] needs an id`)
      return
    }
    if (groups.has(id)) {
      errors.push(`groups[${i}]: duplicate group id "${id}"`)
      return
    }
    let tint = raw.tint
    if (tint !== undefined && tint !== null && !TINT_KEYS.includes(tint)) {
      warnings.push(`groups[${i}]: tint "${tint}" is not valid, so the default was used (expected ${TINT_KEYS.join(', ')})`)
      tint = undefined
    }
    groups.set(id, { id, title: typeof raw.title === 'string' ? raw.title : id, tint: tint || undefined, members: [] })
  })
  return groups
}

function readNode(raw, i, groups, errors, warnings) {
  const where = `nodes[${i}]`
  if (typeof raw === 'string' || typeof raw === 'number') {
    const key = asKey(raw)
    if (!key) {
      errors.push(`${where} is empty`)
      return null
    }
    return { key, label: key, tint: NODE_DEFAULT_TINT, fontSize: NODE_DEFAULT_FONT }
  }
  if (!isObject(raw)) {
    errors.push(`${where} must be a string or { id, label?, tint?, group?, item? }`)
    return null
  }
  const key = asKey(raw.id) || asKey(raw.label)
  if (!key) {
    errors.push(`${where} needs an id or a label`)
    return null
  }
  const node = { key, label: typeof raw.label === 'string' && raw.label.trim() ? raw.label : key, tint: NODE_DEFAULT_TINT, fontSize: NODE_DEFAULT_FONT }
  if (raw.tint !== undefined && raw.tint !== null) {
    if (TINT_KEYS.includes(raw.tint)) node.tint = raw.tint
    else warnings.push(`${where}: tint "${raw.tint}" is not valid, so "${NODE_DEFAULT_TINT}" was used (expected ${TINT_KEYS.join(', ')})`)
  }
  if (raw.fontSize !== undefined && raw.fontSize !== null) {
    const size = Number(raw.fontSize)
    if (Number.isFinite(size) && size >= 8 && size <= 200) node.fontSize = Math.round(size)
    else warnings.push(`${where}: fontSize "${raw.fontSize}" is not valid, so ${NODE_DEFAULT_FONT} was used`)
  }
  if (raw.shape !== undefined && raw.shape !== null) {
    if (!NODE_SHAPES.includes(raw.shape)) warnings.push(`${where}: shape "${raw.shape}" is not valid, so "box" was used (expected ${NODE_SHAPES.join(', ')})`)
    else if (raw.shape !== 'box') node.shape = raw.shape
  }
  if (raw.group !== undefined && raw.group !== null) {
    const group = asKey(raw.group)
    if (groups.has(group)) node.group = group
    else errors.push(`${where}: unknown group "${raw.group}"`)
  }
  if (raw.item !== undefined && raw.item !== null) {
    const item = isObject(raw.item) ? normalizeItem(fitSpecHeight(raw.item), { freshId: true }) : null
    if (!item) {
      errors.push(`${where}.item is invalid: ${describeInvalidItem(raw.item)}`)
      return null
    }
    node.item = { ...raw.item, w: item.w, h: item.h }
  }
  return node
}

function readEdge(raw, i, errors, warnings) {
  const where = `edges[${i}]`
  let edge
  if (Array.isArray(raw)) {
    edge = { from: asKey(raw[0]), to: asKey(raw[1]), label: typeof raw[2] === 'string' ? raw[2].trim() : '' }
  } else if (isObject(raw)) {
    edge = { from: asKey(raw.from), to: asKey(raw.to), label: typeof raw.label === 'string' ? raw.label.trim() : '' }
    const style = {}
    for (const key of ['dash', 'color', 'start', 'end', 'width']) if (raw[key] !== undefined && raw[key] !== null) style[key] = raw[key]
    if (raw.curve !== undefined && raw.curve !== null) {
      if (CONNECTOR_CURVES.includes(raw.curve)) edge.curve = raw.curve
      else warnings.push(`${where}: curve "${raw.curve}" is not valid, so it was ignored (expected ${CONNECTOR_CURVES.join(', ')})`)
    }
    if (Object.keys(style).length) {
      edge.style = style
      for (const warning of checkConnectorSpec({ from: 'a', to: 'b', style })) warnings.push(`${where}: ${warning}`)
    }
  } else {
    errors.push(`${where} must be [from, to, label?] or { from, to, label?, dash?, color?, curve? }`)
    return null
  }
  if (!edge.from || !edge.to) {
    errors.push(`${where} needs both a from and a to`)
    return null
  }
  if (edge.from === edge.to) {
    errors.push(`${where} joins "${edge.from}" to itself, which a connector can't draw`)
    return null
  }
  return edge
}

function readRequest(spec) {
  const errors = []
  const warnings = []
  if (!isObject(spec)) return { errors: ['the request must be an object with nodes and/or edges'], warnings }

  const pick = (name, value, allowed, fallback) => {
    if (value === undefined || value === null) return fallback
    if (allowed.includes(value)) return value
    warnings.push(`${name} "${value}" is not valid, so "${fallback}" was used (expected ${allowed.join(', ')})`)
    return fallback
  }
  const layout = pick('layout', spec.layout, LAYOUTS, 'flow')
  const direction = pick('direction', spec.direction, DIRECTIONS, 'auto')
  const edgeStyle = pick('edgeStyle', spec.edgeStyle, EDGE_STYLES, 'auto')

  const groups = readGroups(spec, errors, warnings)
  const nodes = new Map()
  const nodesGiven = Array.isArray(spec.nodes)
  if (spec.nodes !== undefined && spec.nodes !== null && !nodesGiven) errors.push('nodes must be an array')
  if (nodesGiven) {
    spec.nodes.forEach((raw, i) => {
      const node = readNode(raw, i, groups, errors, warnings)
      if (!node) return
      if (nodes.has(node.key)) errors.push(`nodes[${i}]: duplicate node id "${node.key}"`)
      else if (groups.has(node.key)) errors.push(`nodes[${i}]: "${node.key}" is already a group id`)
      else nodes.set(node.key, node)
    })
  }

  const edges = []
  if (spec.edges !== undefined && spec.edges !== null && !Array.isArray(spec.edges)) errors.push('edges must be an array')
  const edgeSpecs = Array.isArray(spec.edges) ? spec.edges : []
  edgeSpecs.forEach((raw, i) => {
    const edge = readEdge(raw, i, errors, warnings)
    if (!edge) return
    for (const end of [edge.from, edge.to]) {
      if (nodes.has(end)) continue
      if (nodesGiven) errors.push(`edges[${i}]: unknown node "${end}"`)
      else nodes.set(end, { key: end, label: end, tint: NODE_DEFAULT_TINT, fontSize: NODE_DEFAULT_FONT })
    }
    edges.push(edge)
  })

  if (nodes.size === 0 && errors.length === 0) errors.push('nothing to draw: give nodes, or edges that name them')
  if (nodes.size > MAX_DRAW_NODES) errors.push(`too many nodes: ${nodes.size} (max ${MAX_DRAW_NODES} per drawing)`)
  if (edges.length > MAX_DRAW_EDGES) errors.push(`too many edges: ${edges.length} (max ${MAX_DRAW_EDGES} per drawing)`)

  if (layout === 'mindmap') {
    if (groups.size > 0) warnings.push('groups are not used by the mindmap layout, so they were ignored')
    groups.clear()
    for (const node of nodes.values()) delete node.group
  }
  for (const node of nodes.values()) if (node.group) groups.get(node.group).members.push(node)
  for (const group of [...groups.values()]) {
    if (group.members.length === 0) {
      warnings.push(`group "${group.id}" has no nodes, so it was left out`)
      groups.delete(group.id)
    }
  }
  return { errors, warnings, layout, direction, edgeStyle, nodes, edges, groups }
}

// ---- layout ----------------------------------------------------------------

function layoutNodeOf(node) {
  if (node.item) return { key: node.key, w: node.item.w, h: node.item.h }
  if (node.shape) {
    const share = shapeTextShare(node.shape)
    const w = textBoxWidth(node.label, node.fontSize, { minW: SHAPED_LABEL_MIN_W, maxW: SHAPED_LABEL_MAX_W })
    return { key: node.key, w: Math.ceil(w / share), h: Math.ceil(textBoxHeight(node.label, w, node.fontSize) / share) }
  }
  const w = textBoxWidth(node.label, node.fontSize, { minW: NODE_MIN_W, maxW: NODE_MAX_W, bordered: true })
  return { key: node.key, w, h: textBoxHeight(node.label, w, node.fontSize, { bordered: true }), equalize: true }
}

// A group is laid out as one block, so a node outside it with arrows both from
// and to its members cannot sit between them: the arrows run back into it.
function splitGroupWarnings(nodes, edges, groups) {
  const warnings = []
  for (const group of groups.values()) {
    const members = new Set(group.members.map((m) => m.key))
    const bridges = [...nodes.keys()].filter((key) => !members.has(key)
      && edges.some((e) => e.to === key && members.has(e.from))
      && edges.some((e) => e.from === key && members.has(e.to)))
    if (bridges.length === 0) continue
    const names = bridges.map((key) => `"${key}"`).join(', ')
    warnings.push(`group "${group.id}": ${names} ${bridges.length === 1 ? 'is' : 'are'} outside the group but between its members, so arrows run back into it. Put ${bridges.length === 1 ? 'it' : 'them'} in the group too.`)
  }
  return warnings
}

function arrange({ nodes, edges, groups, layout }, direction) {
  const run = (layoutNodes, layoutEdges) => {
    if (layout === 'mindmap') return layoutMindmap(layoutNodes, layoutEdges)
    if (layout === 'grid' || layoutEdges.length === 0) return layoutGrid(layoutNodes)
    return layoutLayered(layoutNodes, layoutEdges, { direction })
  }
  const withLabel = (edge) => ({ from: edge.from, to: edge.to, labelSize: labelGap(edge.label, direction) })
  const allNodes = [...nodes.values()].map(layoutNodeOf)
  const sized = new Map(allNodes.map((n) => [n.key, n]))

  if (groups.size === 0) {
    const result = run(allNodes, edges.map(withLabel))
    return { rects: result.rects, frames: [], layers: result.layers, size: result.size }
  }

  // Each group is laid out on its own, then placed as one big node.
  const blockOf = new Map()
  const blocks = []
  for (const group of groups.values()) {
    const members = new Set(group.members.map((m) => m.key))
    const inner = run(group.members.map((m) => sized.get(m.key)), edges.filter((e) => members.has(e.from) && members.has(e.to)).map(withLabel))
    const key = groupKey(group.id)
    for (const member of members) blockOf.set(member, key)
    blocks.push({ key, w: inner.size.w + GROUP_PAD * 2, h: inner.size.h + GROUP_PAD * 2 + GROUP_TITLE_BAR, group, inner })
  }
  const topNodes = [...allNodes.filter((n) => !blockOf.has(n.key)), ...blocks.map(({ key, w, h }) => ({ key, w, h }))]
  const seen = new Set()
  const topEdges = []
  for (const edge of edges) {
    const from = blockOf.get(edge.from) || edge.from
    const to = blockOf.get(edge.to) || edge.to
    const pair = `${from}\0${to}`
    if (from === to || seen.has(pair)) continue
    seen.add(pair)
    topEdges.push({ from, to, labelSize: labelGap(edge.label, direction) })
  }
  const outer = run(topNodes, topEdges)

  const rects = new Map()
  for (const n of allNodes) if (!blockOf.has(n.key)) rects.set(n.key, { ...outer.rects.get(n.key) })
  const frames = []
  for (const block of blocks) {
    const frame = outer.rects.get(block.key)
    frames.push({ group: block.group, rect: { x: frame.x, y: frame.y, w: block.w, h: block.h } })
    for (const [key, rect] of block.inner.rects) {
      rects.set(key, { ...rect, x: rect.x + frame.x + GROUP_PAD, y: rect.y + frame.y + GROUP_PAD + GROUP_TITLE_BAR })
    }
  }
  untangleGroups(blocks, rects, edges, blockOf, direction)
  return { rects, frames, layers: [], size: outer.size }
}

// Groups are ordered without seeing each other, so arrows between them can
// cross needlessly. Mirror a group when that shortens the arrows leaving it.
function untangleGroups(blocks, rects, edges, blockOf, direction) {
  const horizontal = direction === 'LR'
  const startOf = (r) => (horizontal ? r.y : r.x)
  const sizeOf = (r) => (horizontal ? r.h : r.w)
  const centreOf = (key) => startOf(rects.get(key)) + sizeOf(rects.get(key)) / 2
  const stretch = (block) => edges.reduce((sum, e) => {
    const inside = (key) => blockOf.get(key) === block.key
    return inside(e.from) === inside(e.to) ? sum : sum + Math.abs(centreOf(e.from) - centreOf(e.to))
  }, 0)
  const mirror = (block) => {
    const members = [...block.inner.rects.keys()].map((key) => rects.get(key))
    const low = Math.min(...members.map(startOf))
    const high = Math.max(...members.map((r) => startOf(r) + sizeOf(r)))
    for (const r of members) {
      const flipped = low + high - startOf(r) - sizeOf(r)
      if (horizontal) r.y = flipped
      else r.x = flipped
    }
  }
  for (let pass = 0; pass < 2; pass++) {
    for (const block of blocks) {
      const before = stretch(block)
      mirror(block)
      if (stretch(block) >= before) mirror(block)
    }
  }
}

const aspectMiss = ({ w, h }) => Math.abs(Math.log((w / Math.max(h, 1)) / TARGET_ASPECT))

function isForest(edges) {
  const targets = new Set()
  const parent = new Map()
  const find = (k) => {
    while (parent.has(k) && parent.get(k) !== k) k = parent.get(k)
    return k
  }
  for (const { from, to } of edges) {
    if (targets.has(to)) return false
    targets.add(to)
    const a = find(from)
    const b = find(to)
    if (a === b) return false
    parent.set(b, a)
  }
  return true
}

function preferredCurve(request) {
  if (request.edgeStyle !== 'auto') return request.edgeStyle
  if (request.layout === 'mindmap' || request.layout === 'grid') return 'curved'
  return isForest(request.edges) ? 'elbow' : 'curved'
}

function boundsOf(rects) {
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const r of rects) {
    x0 = Math.min(x0, r.x)
    y0 = Math.min(y0, r.y)
    x1 = Math.max(x1, r.x + r.w)
    y1 = Math.max(y1, r.y + r.h)
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

function chooseOrigin(spec, existingItems, origin) {
  const at = spec.at
  if (isObject(at) && Number.isFinite(Number(at.x)) && Number.isFinite(Number(at.y))) return { x: Math.round(Number(at.x)), y: Math.round(Number(at.y)) }
  if (origin) return origin
  if (!existingItems.length) return { x: 0, y: 0 }
  return {
    x: Math.max(...existingItems.map((it) => it.x + it.w)) + PLACEMENT_GAP,
    y: Math.min(...existingItems.map((it) => it.y)),
  }
}

// ---- compile ---------------------------------------------------------------

/**
 * Returns { errors, warnings, items, connectors, refs, bounds }. Any error means
 * nothing should be drawn. `refs` maps node and group ids to indices in `items`.
 * `existingItems` decides the default placement (right of existing content);
 * `origin` overrides it (a redraw keeps its place); `spec.at` overrides both.
 */
export function compileDrawing(spec, { existingItems = [], origin = null } = {}) {
  const request = readRequest(spec)
  const empty = { errors: request.errors, warnings: request.warnings, items: [], connectors: [], refs: {}, bounds: null }
  if (request.errors.length > 0) return empty
  const { warnings, layout, nodes, edges, groups } = request
  warnings.push(...splitGroupWarnings(nodes, edges, groups))

  let direction = request.direction
  if (layout === 'mindmap' || layout === 'grid') direction = 'LR'
  else if (direction === 'auto') {
    const tall = arrange(request, 'TB')
    const wide = arrange(request, 'LR')
    direction = aspectMiss(wide.size) < aspectMiss(tall.size) ? 'LR' : 'TB'
  }
  const arranged = arrange(request, direction)
  const preferred = preferredCurve(request)
  let routed = routeEdges(arranged.rects, edges, { direction, preferred })
  if (routed.blocked.length > 0 && arranged.layers.length > 0 && pushBlockers(arranged.rects, arranged.layers, routed.blocked, direction)) {
    routed = routeEdges(arranged.rects, edges, { direction, preferred })
  }

  const rects = [...arranged.rects.values(), ...arranged.frames.map((f) => f.rect)]
  const extent = boundsOf(rects)
  const start = chooseOrigin(spec, existingItems, origin)
  const dx = start.x - extent.x
  const dy = start.y - extent.y
  const name = typeof spec.name === 'string' && spec.name.trim() ? spec.name.trim() : null
  const tag = (key) => (name ? { drawing: { name, key } } : {})

  const items = []
  const refs = {}
  for (const { group, rect } of arranged.frames) {
    refs[group.id] = items.length
    items.push({
      type: 'frame', x: rect.x + dx, y: rect.y + dy, w: rect.w, h: rect.h, title: group.title,
      ...(group.tint ? { color: group.tint } : {}), ...tag(groupKey(group.id)),
    })
  }
  for (const node of nodes.values()) {
    const rect = arranged.rects.get(node.key)
    refs[node.key] = items.length
    const box = { x: rect.x + dx, y: rect.y + dy, w: rect.w, h: rect.h }
    items.push(node.item
      ? { ...node.item, ...box, ...tag(node.key) }
      : node.shape
        ? { type: 'shape', kind: node.shape, ...box, text: node.label, fontSize: node.fontSize, fill: node.tint, stroke: NODE_OUTLINE, strokeWidth: 1, ...tag(node.key) }
        : { type: 'text', x: rect.x + dx, y: rect.y + dy, w: rect.w, h: rect.h, text: node.label, fontSize: node.fontSize, align: 'center', tint: node.tint, ...tag(node.key) })
  }

  const connectors = edges.map((edge, i) => {
    const route = routed.routes[i]
    const endpoint = (key, side) => ({ item: `#${refs[key]}`, ...(side ? { side } : {}) })
    return {
      from: endpoint(edge.from, route.fromSide),
      to: endpoint(edge.to, route.toSide),
      ...(edge.label ? { label: edge.label } : {}),
      style: { ...edge.style, curve: route.curve },
    }
  })

  return {
    errors: [],
    warnings,
    items,
    connectors,
    refs,
    bounds: { x: extent.x + dx, y: extent.y + dy, w: extent.w, h: extent.h },
  }
}

// ---- redraw and named references -------------------------------------------

/**
 * Items belonging to a named drawing already on the board: { ids, byKey,
 * origin }, or null if there are none.
 */
export function findDrawing(items, name) {
  const wanted = typeof name === 'string' ? name.trim() : ''
  if (!wanted) return null
  const found = (items || []).filter((it) => it?.drawing?.name === wanted)
  if (found.length === 0) return null
  return {
    ids: new Set(found.map((it) => it.id)),
    byKey: new Map(found.map((it) => [it.drawing.key, it.id])),
    origin: { x: Math.min(...found.map((it) => it.x)), y: Math.min(...found.map((it) => it.y)) },
  }
}

/** Give a redraw's specs the ids of the items they replace. */
export function reuseDrawingIds(specs, previous) {
  if (!previous) return specs
  return specs.map((spec) => {
    const id = previous.byKey.get(spec.drawing?.key)
    return id ? { ...spec, id } : spec
  })
}

/**
 * Connectors of the old board a redraw leaves alone: those not touching the
 * drawing, and those from outside it to a node that is still there. Arrows
 * inside the drawing are redrawn.
 */
export function connectorsSurvivingRedraw(connectors, previous, specs) {
  if (!previous) return connectors
  const kept = new Set(specs.map((spec) => spec.id).filter(Boolean))
  return connectors.filter((c) => {
    const ends = [c.from?.item, c.to?.item].filter((id) => previous.ids.has(id))
    if (ends.length === 0) return true
    return ends.length === 1 && kept.has(ends[0])
  })
}

// ---- tool definition -------------------------------------------------------

export const DRAW_TOOL_NAME = 'draw_on_moodboard'

export const DRAW_TOOL_DESCRIPTION = `Draw a diagram on a moodboard in one call: flowcharts, pipelines, architecture maps, org charts, mind maps or card grids. Give nodes and edges; Hillnote does the layout, sizes each box to its text and routes the arrows, so you never compute coordinates. Prefer this over add_moodboard_items for anything with connections or more than a few items. Edges alone are enough: edges [["Browser","API"],["API","Database","reads"]] creates all three nodes. Returns refs (your node ids → item ids, for later edits), bounds, warnings and issues. Empty issues means nothing overlaps, is cut off or is hidden behind a box. New drawings go to the right of existing content unless "at" is given. Pass "name" to redraw the same diagram in place later: its items keep their ids, but any positions changed by hand are reset.`

export const DRAW_INPUT_PROPERTIES = {
  layout: { type: 'string', enum: LAYOUTS, description: 'flow (default): flowcharts, pipelines, architecture, dependencies. tree: org charts and hierarchies. mindmap: branches around the first node. grid: cards in rows, for things with no structure.' },
  direction: { type: 'string', enum: DIRECTIONS, description: 'For flow and tree: TB is top to bottom, LR is left to right. auto (default) picks whichever shape fits a screen better.' },
  nodes: {
    type: 'array',
    description: `Boxes to draw (max ${MAX_DRAW_NODES}). A plain string is both id and label. Optional when edges name every node.`,
    items: {
      anyOf: [
        { type: 'string' },
        {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'How edges refer to this node. Defaults to the label.' },
            label: { type: 'string', description: 'Text in the box. Defaults to the id.' },
            tint: { type: 'string', enum: TINT_KEYS, description: `Box colour (default "${NODE_DEFAULT_TINT}"). Use one tint per category; they adapt to dark mode.` },
            shape: { type: 'string', enum: NODE_SHAPES, description: 'box (default), diamond for a decision, or ellipse for a start or end' },
            fontSize: { type: 'number', description: 'Text size: 14, 16, 20 or 28 (default 16)' },
            group: { type: 'string', description: 'Id of a group to place this node inside' },
            item: { type: 'object', description: 'Draw this node as a real board item instead of a box: any add_moodboard_items item spec, such as { "type": "doc", "path": "documents/spec.md" } or an image. x and y are ignored.' },
          },
        },
      ],
    },
  },
  edges: {
    type: 'array',
    description: `Arrows between node ids (max ${MAX_DRAW_EDGES}): ["from", "to"], ["from", "to", "label"], or { from, to, label?, dash?, color?, curve?, start?, end?, width? }. Keep labels to 3 words.`,
    items: {
      anyOf: [
        { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 3 },
        {
          type: 'object',
          properties: {
            from: { type: 'string' },
            to: { type: 'string' },
            label: { type: 'string' },
            dash: { type: 'string', enum: ['solid', 'dashed', 'dotted'] },
            color: { type: 'string', description: '#rrggbb' },
            curve: { type: 'string', enum: [...CONNECTOR_CURVES] },
            start: { type: 'string', enum: ['none', 'arrow', 'dot'] },
            end: { type: 'string', enum: ['none', 'arrow', 'dot'] },
            width: { type: 'number', description: '1..12' },
          },
          required: ['from', 'to'],
        },
      ],
    },
  },
  groups: {
    type: 'array',
    description: 'Titled frames that hold nodes (flow, tree and grid). Nodes join one with "group".',
    items: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        title: { type: 'string', description: 'Defaults to the id' },
        tint: { type: 'string', enum: TINT_KEYS },
      },
      required: ['id'],
    },
  },
  edgeStyle: { type: 'string', enum: EDGE_STYLES, description: 'Arrow shape. auto (default) uses right angles for trees and curves otherwise.' },
  at: {
    type: 'object',
    description: 'Top-left corner in world pixels. Defaults to the right of existing content.',
    properties: { x: { type: 'number' }, y: { type: 'number' } },
    required: ['x', 'y'],
  },
  name: { type: 'string', description: 'Names this drawing so calling again with the same name replaces it in place and keeps its item ids. Positions changed by hand are reset.' },
}
