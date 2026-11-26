/**
 * Picks how each diagram arrow leaves and enters its boxes. A connector's path
 * is fully determined by its endpoints, sides and curve, so routing is a search
 * over those few choices for one that stays clear of every other box. Arrows
 * are drawn under items, so one that crosses a box looks like it stops there.
 *
 * Pure ESM. Mirrored to mcp-server/src/utils/moodboard/ by
 * scripts/sync-moodboard-shared.mjs.
 */

import { autoSides, labelPoint, pathHitsRect, resolveEndpoints, samplePath } from './connectors.mjs'

const CLEARANCE = 10
const ENDPOINT_INSET = 2
const LABEL_H = 20
const LABEL_PAD_X = 6
const LABEL_FONT_PX = 12
const LABEL_CHAR_EM = 0.6

const CURVES = ['curved', 'straight', 'elbow']

const grown = (r, by) => ({ x: r.x - by, y: r.y - by, w: r.w + by * 2, h: r.h + by * 2 })
const shrunk = (r, by) => ({ x: r.x + by, y: r.y + by, w: Math.max(0, r.w - by * 2), h: Math.max(0, r.h - by * 2) })
const midX = (r) => r.x + r.w / 2
const midY = (r) => r.y + r.h / 2
const overlaps = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y

/** The gap along the flow that a label needs between two ranks. */
export function labelGap(label, direction) {
  if (!label) return 0
  const margin = 36
  if (direction === 'LR') return Math.ceil(label.length * LABEL_FONT_PX * LABEL_CHAR_EM) + LABEL_PAD_X * 2 + margin * 2
  return LABEL_H + margin * 2
}

// Side pairs to try, most natural first.
function sidePairs(a, b, direction) {
  const horizontal = direction === 'LR'
  const along = horizontal ? midX(b) - midX(a) : midY(b) - midY(a)
  const across = horizontal ? midY(b) - midY(a) : midX(b) - midX(a)
  const sameRank = Math.abs(along) < (horizontal ? (a.w + b.w) / 2 : (a.h + b.h) / 2)
  const flowSides = horizontal ? ['right', 'left'] : ['bottom', 'top']
  const crossSides = horizontal ? ['bottom', 'top'] : ['right', 'left']
  const flow = along >= 0 ? flowSides : [flowSides[1], flowSides[0]]
  const sideways = across >= 0 ? crossSides : [crossSides[1], crossSides[0]]
  const outerFar = [crossSides[0], crossSides[0]]
  const outerNear = [crossSides[1], crossSides[1]]
  const flankFirst = across >= 0 ? [outerFar, outerNear] : [outerNear, outerFar]
  const ordered = sameRank
    ? [sideways, flow, ...flankFirst]
    : [flow, ...flankFirst, sideways, [flow[0], crossSides[across >= 0 ? 1 : 0]], [crossSides[across >= 0 ? 0 : 1], flow[1]]]
  return ordered
}

function isPathClear(ep, curve, fromKey, toKey, rects, label) {
  const points = samplePath(ep, curve)
  for (const [key, rect] of rects) {
    const body = key === fromKey || key === toKey ? shrunk(rect, ENDPOINT_INSET) : grown(rect, CLEARANCE)
    if (pathHitsRect(points, body)) return { clear: false, blocker: key === fromKey || key === toKey ? null : key }
  }
  if (label) {
    const at = labelPoint(ep, curve)
    const w = label.length * LABEL_FONT_PX * LABEL_CHAR_EM + LABEL_PAD_X * 2
    const pill = { x: at.x - w / 2, y: at.y - LABEL_H / 2, w, h: LABEL_H }
    for (const [, rect] of rects) if (overlaps(pill, rect)) return { clear: false, blocker: null }
  }
  return { clear: true }
}

/**
 * Route `edges` ([{ from, to, label?, curve? }]) between `rects` (Map key →
 * rect). `curve` on an edge pins it; otherwise `preferred` is tried first.
 * Returns { routes: [{ fromSide, toSide, curve, clear }], blocked: [{ edge,
 * blocker, path }] }. A side is null when the board's automatic choice agrees.
 */
export function routeEdges(rects, edges, { direction = 'TB', preferred = 'curved' } = {}) {
  const routes = []
  const blocked = []
  for (const edge of edges) {
    const a = rects.get(edge.from)
    const b = rects.get(edge.to)
    const curves = edge.curve ? [edge.curve] : [preferred, ...CURVES.filter((c) => c !== preferred)]
    const pairs = sidePairs(a, b, direction)
    let chosen = null
    let firstBlocker = null
    let firstPath = null
    for (const [fromSide, toSide] of pairs) {
      for (const curve of curves) {
        const ep = resolveEndpoints(
          { from: { item: edge.from, side: fromSide }, to: { item: edge.to, side: toSide } },
          (key) => rects.get(key),
        )
        const result = isPathClear(ep, curve, edge.from, edge.to, rects, edge.label)
        if (result.clear) {
          chosen = { fromSide, toSide, curve, clear: true }
          break
        }
        if (firstBlocker === null && result.blocker) {
          firstBlocker = result.blocker
          firstPath = samplePath(ep, curve)
        }
      }
      if (chosen) break
    }
    if (!chosen) {
      const [fromSide, toSide] = pairs[0]
      chosen = { fromSide, toSide, curve: curves[0], clear: false }
      blocked.push({ edge, blocker: firstBlocker, path: firstPath })
    }
    // Leave the side automatic when that gives the same answer, so the arrow
    // keeps adapting if someone moves the box later.
    const auto = autoSides(a, b)
    if (chosen.fromSide === auto.a && chosen.toSide === auto.b) {
      chosen.fromSide = null
      chosen.toSide = null
    }
    routes.push(chosen)
  }
  return { routes, blocked }
}

/**
 * Make room for arrows that couldn't get through: shift each blocking node,
 * and everything beyond it in its layer, off the arrow's path. Returns true
 * when anything moved.
 */
export function pushBlockers(rects, layers, blocked, direction) {
  const horizontal = direction === 'LR'
  const layerOf = new Map()
  layers.forEach((layer, i) => layer.forEach((key) => layerOf.set(key, i)))
  let moved = false
  const pushedAlready = new Set()
  for (const { blocker, path } of blocked) {
    if (blocker === null || pushedAlready.has(blocker) || !layerOf.has(blocker)) continue
    pushedAlready.add(blocker)
    const rect = rects.get(blocker)
    const alongMid = horizontal ? midX(rect) : midY(rect)
    let nearest = path[0]
    for (const p of path) {
      if (Math.abs((horizontal ? p.x : p.y) - alongMid) < Math.abs((horizontal ? nearest.x : nearest.y) - alongMid)) nearest = p
    }
    const crossing = horizontal ? nearest.y : nearest.x
    const start = horizontal ? rect.y : rect.x
    const size = horizontal ? rect.h : rect.w
    const pushForward = crossing <= start + size / 2
    const delta = pushForward ? crossing + CLEARANCE * 2 - start : start + size + CLEARANCE * 2 - crossing
    if (delta <= 0) continue
    const layer = layers[layerOf.get(blocker)]
    const at = layer.indexOf(blocker)
    const movedKeys = pushForward ? layer.slice(at) : layer.slice(0, at + 1)
    for (const key of movedKeys) {
      const r = rects.get(key)
      if (horizontal) r.y += pushForward ? delta : -delta
      else r.x += pushForward ? delta : -delta
    }
    moved = true
  }
  return moved
}
