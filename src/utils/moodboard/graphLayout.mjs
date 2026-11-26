/**
 * Moodboard diagram layout: turns sized nodes and edges into positions.
 *
 * layoutLayered is a compact Sugiyama layout (flowcharts, trees, architecture
 * maps), layoutGrid places cards in rows and layoutMindmap builds a two-sided
 * tree around a root. All are deterministic: the same input draws the same way.
 *
 * Pure ESM, zero dependencies. Mirrored to mcp-server/src/utils/moodboard/ by
 * scripts/sync-moodboard-shared.mjs.
 */

export const DEFAULT_RANK_GAP = 90
export const DEFAULT_NODE_GAP = 56

const DUMMY_SIZE = 24
const ORDER_SWEEPS = 24
const PLACEMENT_PASSES = 8
const GRID_GAP = 40
const GRID_MAX_COLUMNS = 6
const MINDMAP_GAP_X = 110
const MINDMAP_GAP_Y = 28

// ---- cycles and ranks ------------------------------------------------------

// Indices of the edges that close a cycle, found by depth-first search in
// input order. Those edges are laid out as if reversed.
function findBackEdges(ids, edges) {
  const outgoing = new Map(ids.map((id) => [id, []]))
  edges.forEach((e, i) => outgoing.get(e.from).push({ to: e.to, index: i }))
  const state = new Map()
  const back = new Set()
  const visit = (id) => {
    state.set(id, 'open')
    for (const { to, index } of outgoing.get(id)) {
      if (state.get(to) === 'open') back.add(index)
      else if (!state.has(to)) visit(to)
    }
    state.set(id, 'done')
  }
  for (const id of ids) if (!state.has(id)) visit(id)
  return back
}

function assignRanks(ids, forward) {
  const incoming = new Map(ids.map((id) => [id, []]))
  const outgoing = new Map(ids.map((id) => [id, []]))
  for (const e of forward) {
    incoming.get(e.to).push(e.from)
    outgoing.get(e.from).push(e.to)
  }
  const remaining = new Map(ids.map((id) => [id, incoming.get(id).length]))
  const rank = new Map(ids.map((id) => [id, 0]))
  const queue = ids.filter((id) => remaining.get(id) === 0)
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head]
    for (const next of outgoing.get(id)) {
      rank.set(next, Math.max(rank.get(next), rank.get(id) + 1))
      remaining.set(next, remaining.get(next) - 1)
      if (remaining.get(next) === 0) queue.push(next)
    }
  }
  // A root feeding only deep nodes sits just above them, keeping edges short.
  for (const id of ids) {
    if (incoming.get(id).length === 0 && outgoing.get(id).length > 0) {
      rank.set(id, Math.min(...outgoing.get(id).map((next) => rank.get(next))) - 1)
    }
  }
  const lowest = Math.min(...rank.values())
  for (const id of ids) rank.set(id, rank.get(id) - lowest)
  return rank
}

// ---- layers and ordering ---------------------------------------------------

function countCrossings(layers, down, position) {
  let total = 0
  for (let r = 0; r + 1 < layers.length; r++) {
    const pairs = []
    for (const v of layers[r]) for (const w of down.get(v)) pairs.push([position.get(v), position.get(w)])
    pairs.sort((a, b) => a[0] - b[0] || a[1] - b[1])
    const tree = new Array(layers[r + 1].length + 1).fill(0)
    let seen = 0
    for (const [, target] of pairs) {
      let notAfter = 0
      for (let i = target + 1; i > 0; i -= i & -i) notAfter += tree[i]
      total += seen - notAfter
      for (let i = target + 1; i < tree.length; i += i & -i) tree[i] += 1
      seen += 1
    }
  }
  return total
}

function positionsOf(layers) {
  const position = new Map()
  for (const layer of layers) layer.forEach((v, i) => position.set(v, i))
  return position
}

// Depth-first seed order keeps connected parts together before the sweeps.
function seedLayers(vertices, down, layerCount) {
  const layers = Array.from({ length: layerCount }, () => [])
  const seen = new Set()
  const visit = (v) => {
    if (seen.has(v)) return
    seen.add(v)
    layers[v.rank].push(v)
    for (const next of down.get(v)) visit(next)
  }
  for (const v of vertices) if (!v.dummy) visit(v)
  return layers
}

function orderLayers(initial, up, down) {
  let layers = initial.map((l) => [...l])
  let best = layers.map((l) => [...l])
  let bestCrossings = countCrossings(layers, down, positionsOf(layers))
  for (let sweep = 0; sweep < ORDER_SWEEPS && bestCrossings > 0; sweep++) {
    const downward = sweep % 2 === 0
    const neighbours = downward ? up : down
    const indices = layers.map((_, r) => r)
    if (!downward) indices.reverse()
    for (const r of indices.slice(1)) {
      const position = positionsOf(layers)
      const keyed = layers[r].map((v, i) => {
        const near = neighbours.get(v)
        const key = near.length ? near.reduce((sum, n) => sum + position.get(n), 0) / near.length : i
        return { v, key, i }
      })
      keyed.sort((a, b) => a.key - b.key || a.i - b.i)
      layers[r] = keyed.map((k) => k.v)
    }
    const crossings = countCrossings(layers, down, positionsOf(layers))
    if (crossings < bestCrossings) {
      bestCrossings = crossings
      best = layers.map((l) => [...l])
    }
  }
  layers = best
  return layers
}

// ---- across-axis placement -------------------------------------------------

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

const separation = (a, b, gap) => (a.across + b.across) / 2 + (a.dummy || b.dummy ? gap / 2 : gap)

// Move a layer as close to `wanted` as it can go while keeping its order and
// spacing: push right, push left, average, then enforce spacing once more.
function settleLayer(layer, wanted, gap) {
  const n = layer.length
  const right = [...wanted]
  for (let i = 1; i < n; i++) right[i] = Math.max(right[i], right[i - 1] + separation(layer[i - 1], layer[i], gap))
  const left = [...wanted]
  for (let i = n - 2; i >= 0; i--) left[i] = Math.min(left[i], left[i + 1] - separation(layer[i], layer[i + 1], gap))
  const settled = right.map((v, i) => (v + left[i]) / 2)
  for (let i = 1; i < n; i++) settled[i] = Math.max(settled[i], settled[i - 1] + separation(layer[i - 1], layer[i], gap))
  layer.forEach((v, i) => { v.centre = settled[i] })
}

function placeAcross(layers, up, down, gap) {
  for (const layer of layers) {
    let cursor = 0
    layer.forEach((v, i) => {
      if (i > 0) cursor += separation(layer[i - 1], v, gap)
      v.centre = cursor
    })
    const shift = cursor / 2
    for (const v of layer) v.centre -= shift
  }
  const pull = (layer, neighbours) => {
    settleLayer(layer, layer.map((v) => {
      const near = neighbours.get(v)
      return near.length ? median(near.map((n) => n.centre)) : v.centre
    }), gap)
  }
  for (let pass = 0; pass < PLACEMENT_PASSES; pass++) {
    for (let r = 1; r < layers.length; r++) pull(layers[r], up)
    for (let r = layers.length - 2; r >= 0; r--) pull(layers[r], down)
  }
}

// ---- layered layout --------------------------------------------------------

/**
 * Lay out `nodes` ([{ key, w, h, equalize? }]) joined by `edges`
 * ([{ from, to, labelSize? }]; `labelSize` is the gap a label needs along the
 * flow). `direction` is 'TB' or 'LR'. Nodes marked `equalize` share the widest
 * width of their rank. Returns { rects: Map(key → rect), layers, size }.
 */
export function layoutLayered(nodes, edges, { direction = 'TB', rankGap = DEFAULT_RANK_GAP, nodeGap = DEFAULT_NODE_GAP } = {}) {
  const horizontal = direction === 'LR'
  const ids = nodes.map((n) => n.key)
  const back = findBackEdges(ids, edges)
  const forward = edges.map((e, i) => (back.has(i) ? { ...e, from: e.to, to: e.from } : e))
  const rank = assignRanks(ids, forward)

  const sized = new Map(nodes.map((n) => [n.key, { ...n }]))
  const widestInRank = new Map()
  for (const n of sized.values()) {
    if (n.equalize) widestInRank.set(rank.get(n.key), Math.max(widestInRank.get(rank.get(n.key)) || 0, n.w))
  }
  for (const n of sized.values()) if (n.equalize) n.w = widestInRank.get(rank.get(n.key))

  const vertices = []
  const vertexOf = new Map()
  for (const n of sized.values()) {
    const vertex = { key: n.key, dummy: false, rank: rank.get(n.key), across: horizontal ? n.h : n.w, along: horizontal ? n.w : n.h }
    vertices.push(vertex)
    vertexOf.set(n.key, vertex)
  }
  const up = new Map(vertices.map((v) => [v, []]))
  const down = new Map(vertices.map((v) => [v, []]))
  const link = (a, b) => {
    down.get(a).push(b)
    up.get(b).push(a)
  }
  for (const e of forward) {
    let previous = vertexOf.get(e.from)
    const target = vertexOf.get(e.to)
    for (let r = previous.rank + 1; r < target.rank; r++) {
      const dummy = { key: null, dummy: true, rank: r, across: DUMMY_SIZE, along: 0 }
      vertices.push(dummy)
      up.set(dummy, [])
      down.set(dummy, [])
      link(previous, dummy)
      previous = dummy
    }
    link(previous, target)
  }

  const layerCount = Math.max(...vertices.map((v) => v.rank)) + 1
  const layers = orderLayers(seedLayers(vertices, down, layerCount), up, down)
  placeAcross(layers, up, down, nodeGap)

  // A label sits at its edge's midpoint, so widen the gap that holds it.
  const gaps = new Array(Math.max(0, layerCount - 1)).fill(rankGap)
  for (const e of forward) {
    if (!e.labelSize) continue
    const a = rank.get(e.from)
    const b = rank.get(e.to)
    const gapIndex = Math.floor((a + b - 1) / 2)
    if (gapIndex >= 0 && gapIndex < gaps.length) gaps[gapIndex] = Math.max(gaps[gapIndex], e.labelSize)
  }

  const depth = layers.map((layer) => Math.max(0, ...layer.map((v) => v.along)))
  const alongCentre = []
  let cursor = 0
  depth.forEach((d, r) => {
    alongCentre.push(cursor + d / 2)
    cursor += d + (gaps[r] || 0)
  })

  let minAcross = Infinity
  for (const v of vertices) minAcross = Math.min(minAcross, v.centre - v.across / 2)
  let maxAcross = -Infinity
  const rects = new Map()
  for (const v of vertices) {
    maxAcross = Math.max(maxAcross, v.centre - minAcross + v.across / 2)
    if (v.dummy) continue
    const n = sized.get(v.key)
    const acrossStart = Math.round(v.centre - minAcross - v.across / 2)
    const alongStart = Math.round(alongCentre[v.rank] - v.along / 2)
    rects.set(v.key, {
      x: horizontal ? alongStart : acrossStart,
      y: horizontal ? acrossStart : alongStart,
      w: n.w,
      h: n.h,
    })
  }

  const totalAlong = Math.round(cursor)
  const totalAcross = Math.round(maxAcross)
  return {
    rects,
    layers: layers.map((layer) => layer.filter((v) => !v.dummy).map((v) => v.key)),
    size: horizontal ? { w: totalAlong, h: totalAcross } : { w: totalAcross, h: totalAlong },
  }
}

// ---- grid ------------------------------------------------------------------

/** Cards in rows: columns as wide as their widest card, rows as tall as their tallest. */
export function layoutGrid(nodes, { gap = GRID_GAP } = {}) {
  const columns = Math.min(GRID_MAX_COLUMNS, Math.max(1, Math.round(Math.sqrt(nodes.length * 1.2))))
  const widths = new Array(columns).fill(0)
  const heights = []
  nodes.forEach((n, i) => {
    const row = Math.floor(i / columns)
    widths[i % columns] = Math.max(widths[i % columns], n.w)
    heights[row] = Math.max(heights[row] || 0, n.h)
  })
  const rowY = []
  let y = 0
  for (const h of heights) {
    rowY.push(y)
    y += h + gap
  }
  const columnX = []
  let x = 0
  for (const w of widths) {
    columnX.push(x)
    x += w + gap
  }
  const rects = new Map()
  nodes.forEach((n, i) => {
    rects.set(n.key, { x: columnX[i % columns], y: rowY[Math.floor(i / columns)], w: n.w, h: n.h })
  })
  return { rects, layers: [], size: { w: Math.max(0, x - gap), h: Math.max(0, y - gap) } }
}

// ---- mind map --------------------------------------------------------------

/**
 * Two-sided tree around the first node nothing points to. Edges that don't fit
 * the tree still get drawn; they just don't affect placement.
 */
export function layoutMindmap(nodes, edges, { gapX = MINDMAP_GAP_X, gapY = MINDMAP_GAP_Y } = {}) {
  const byKey = new Map(nodes.map((n) => [n.key, n]))
  const pointedAt = new Set(edges.map((e) => e.to))
  const root = (nodes.find((n) => !pointedAt.has(n.key)) || nodes[0]).key
  const neighbours = new Map(nodes.map((n) => [n.key, []]))
  for (const e of edges) {
    neighbours.get(e.from).push(e.to)
    neighbours.get(e.to).push(e.from)
  }
  const children = new Map(nodes.map((n) => [n.key, []]))
  const seen = new Set([root])
  const queue = [root]
  for (let head = 0; head < queue.length; head++) {
    for (const next of neighbours.get(queue[head])) {
      if (seen.has(next)) continue
      seen.add(next)
      children.get(queue[head]).push(next)
      queue.push(next)
    }
  }
  // Anything unconnected hangs off the root so it still gets a place.
  for (const n of nodes) {
    if (!seen.has(n.key)) {
      seen.add(n.key)
      children.get(root).push(n.key)
    }
  }

  const span = new Map()
  const measure = (key) => {
    const kids = children.get(key)
    const total = kids.reduce((sum, kid) => sum + measure(kid), 0) + Math.max(0, kids.length - 1) * gapY
    const value = Math.max(byKey.get(key).h, total)
    span.set(key, value)
    return value
  }
  measure(root)

  // Biggest branches first, each to the lighter side; each side keeps input order.
  const branches = children.get(root)
  const heaviestFirst = branches.map((key, i) => ({ key, i })).sort((a, b) => span.get(b.key) - span.get(a.key) || a.i - b.i)
  const sides = { right: [], left: [] }
  const load = { right: 0, left: 0 }
  for (const branch of heaviestFirst) {
    const side = load.right <= load.left ? 'right' : 'left'
    sides[side].push(branch)
    load[side] += span.get(branch.key) + gapY
  }

  const rects = new Map()
  const place = (key, inner, centreY, sign) => {
    const n = byKey.get(key)
    rects.set(key, { x: sign > 0 ? inner : inner - n.w, y: Math.round(centreY - n.h / 2), w: n.w, h: n.h })
    placeStack(children.get(key), inner + sign * (n.w + gapX), centreY, sign)
  }
  const placeStack = (keys, inner, centreY, sign) => {
    if (!keys.length) return
    const total = keys.reduce((sum, key) => sum + span.get(key), 0) + (keys.length - 1) * gapY
    let y = centreY - total / 2
    for (const key of keys) {
      place(key, inner, y + span.get(key) / 2, sign)
      y += span.get(key) + gapY
    }
  }
  const rootNode = byKey.get(root)
  rects.set(root, { x: -rootNode.w / 2, y: Math.round(-rootNode.h / 2), w: rootNode.w, h: rootNode.h })
  placeStack(sides.right.sort((a, b) => a.i - b.i).map((b) => b.key), rootNode.w / 2 + gapX, 0, 1)
  placeStack(sides.left.sort((a, b) => a.i - b.i).map((b) => b.key), -rootNode.w / 2 - gapX, 0, -1)

  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const r of rects.values()) {
    x0 = Math.min(x0, r.x)
    y0 = Math.min(y0, r.y)
    x1 = Math.max(x1, r.x + r.w)
    y1 = Math.max(y1, r.y + r.h)
  }
  for (const r of rects.values()) {
    r.x = Math.round(r.x - x0)
    r.y = Math.round(r.y - y0)
  }
  return { rects, layers: [], size: { w: Math.round(x1 - x0), h: Math.round(y1 - y0) } }
}
