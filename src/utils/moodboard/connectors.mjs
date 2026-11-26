/**
 * Moodboard connectors — anchor selection and SVG path maths for the arrows
 * between items (or free world points).
 *
 * Pure ESM, zero dependencies, no DOM at module scope. The ConnectorLayer
 * calls these both from React renders and from the drag loop's imperative
 * `setAttribute('d')` path, so everything here must stay allocation-light.
 *
 * Endpoint shape (persisted): `{ item, side? }` where side is
 * 'auto'|'top'|'right'|'bottom'|'left', or a free point `{ x, y }`.
 * Resolved shape: `{ x, y, side }` — free endpoints also carry a side (the
 * face that points at the other end) so curve control points and arrowheads
 * treat both kinds uniformly.
 */

export const CURVES = Object.freeze(['curved', 'straight', 'elbow'])
export const SIDES = Object.freeze(['top', 'right', 'bottom', 'left'])

const NORMALS = {
  top: { x: 0, y: -1 },
  right: { x: 1, y: 0 },
  bottom: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
}

const r1 = (v) => Math.round(v * 10) / 10

export function sideNormal(side) {
  return NORMALS[side] || NORMALS.right
}

export function anchorPoint(rect, side) {
  switch (side) {
    case 'top': return { x: rect.x + rect.w / 2, y: rect.y }
    case 'bottom': return { x: rect.x + rect.w / 2, y: rect.y + rect.h }
    case 'left': return { x: rect.x, y: rect.y + rect.h / 2 }
    case 'right':
    default: return { x: rect.x + rect.w, y: rect.y + rect.h / 2 }
  }
}

// Pick the facing sides from the centre-to-centre direction: mostly
// horizontal offsets connect right→left, otherwise bottom→top.
export function autoSides(rectA, rectB) {
  const dx = (rectB.x + rectB.w / 2) - (rectA.x + rectA.w / 2)
  const dy = (rectB.y + rectB.h / 2) - (rectA.y + rectA.h / 2)
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? { a: 'right', b: 'left' } : { a: 'left', b: 'right' }
  }
  return dy >= 0 ? { a: 'bottom', b: 'top' } : { a: 'top', b: 'bottom' }
}

const isItemEndpoint = (ep) => !!ep && typeof ep.item === 'string' && ep.item.length > 0
const isFreeEndpoint = (ep) => !!ep && Number.isFinite(ep.x) && Number.isFinite(ep.y)
const pointRect = (ep) => ({ x: ep.x, y: ep.y, w: 0, h: 0 })
const explicitSide = (ep) => (ep.side && ep.side !== 'auto' && NORMALS[ep.side] ? ep.side : null)

/**
 * Resolve a connector's endpoints to world points. `lookup(id)` returns the
 * item rect or undefined; a missing rect yields null so the layer can skip
 * the connector (stale ids are dropped on the next commit).
 */
export function resolveEndpoints(conn, lookup) {
  const from = conn?.from
  const to = conn?.to
  const rectA = isItemEndpoint(from) ? lookup(from.item) : isFreeEndpoint(from) ? pointRect(from) : null
  const rectB = isItemEndpoint(to) ? lookup(to.item) : isFreeEndpoint(to) ? pointRect(to) : null
  if (!rectA || !rectB) return null

  const auto = autoSides(rectA, rectB)
  // An explicit side wins; 'auto' (or a free point) follows the direction to
  // the other end. Free points are zero-size rects so anchorPoint collapses
  // to the point itself.
  const sideA = (isItemEndpoint(from) && explicitSide(from)) || auto.a
  const sideB = (isItemEndpoint(to) && explicitSide(to)) || auto.b
  const a = anchorPoint(rectA, sideA)
  const b = anchorPoint(rectB, sideB)
  return { a: { x: a.x, y: a.y, side: sideA }, b: { x: b.x, y: b.y, side: sideB } }
}

// ---- path construction -----------------------------------------------------

function curveControls(ep) {
  const { a, b } = ep
  const dist = Math.hypot(b.x - a.x, b.y - a.y)
  const k = Math.max(40, 0.35 * dist)
  const na = sideNormal(a.side)
  const nb = sideNormal(b.side)
  return {
    c1: { x: a.x + na.x * k, y: a.y + na.y * k },
    c2: { x: b.x + nb.x * k, y: b.y + nb.y * k },
  }
}

// Orthogonal route with a single midpoint bend axis. Same-axis sides share a
// midline; mixed sides bend once at the corner that leaves both anchors
// perpendicular to their faces.
function elbowPoints(ep) {
  const { a, b } = ep
  const aH = a.side === 'left' || a.side === 'right'
  const bH = b.side === 'left' || b.side === 'right'
  if (aH && bH) {
    const mx = (a.x + b.x) / 2
    return [a, { x: mx, y: a.y }, { x: mx, y: b.y }, b]
  }
  if (!aH && !bH) {
    const my = (a.y + b.y) / 2
    return [a, { x: a.x, y: my }, { x: b.x, y: my }, b]
  }
  return aH ? [a, { x: b.x, y: a.y }, b] : [a, { x: a.x, y: b.y }, b]
}

export function connectorPath(ep, curve = 'curved') {
  const { a, b } = ep
  if (curve === 'straight') {
    return `M ${r1(a.x)} ${r1(a.y)} L ${r1(b.x)} ${r1(b.y)}`
  }
  if (curve === 'elbow') {
    const pts = elbowPoints(ep)
    let d = `M ${r1(pts[0].x)} ${r1(pts[0].y)}`
    for (let i = 1; i < pts.length; i++) d += ` L ${r1(pts[i].x)} ${r1(pts[i].y)}`
    return d
  }
  const { c1, c2 } = curveControls(ep)
  return `M ${r1(a.x)} ${r1(a.y)} C ${r1(c1.x)} ${r1(c1.y)}, ${r1(c2.x)} ${r1(c2.y)}, ${r1(b.x)} ${r1(b.y)}`
}

function normalize(v) {
  const len = Math.hypot(v.x, v.y)
  return len > 1e-9 ? { x: v.x / len, y: v.y / len } : { x: 1, y: 0 }
}

// Unit direction of travel INTO the endpoint (for 'end': arriving at b; for
// 'start': leaving the path toward a). Arrowheads point along it.
export function endTangent(ep, curve, which) {
  const { a, b } = ep
  const tip = which === 'start' ? a : b
  let from
  if (curve === 'straight') {
    from = which === 'start' ? b : a
  } else if (curve === 'elbow') {
    const pts = elbowPoints(ep)
    from = which === 'start' ? pts[1] : pts[pts.length - 2]
    // Degenerate bends (anchor already on the midline) collapse to zero
    // length; fall back to the face normal so the head still points inward.
    if (Math.hypot(tip.x - from.x, tip.y - from.y) < 1e-6) {
      const n = sideNormal(tip.side)
      return { x: -n.x, y: -n.y }
    }
  } else {
    const { c1, c2 } = curveControls(ep)
    from = which === 'start' ? c1 : c2
  }
  return normalize({ x: tip.x - from.x, y: tip.y - from.y })
}

// Triangle with its tip on the endpoint, as an SVG <polygon points> string.
// `curve` defaults to the one stamped on the resolved endpoints (the layer
// sets `ep.curve` once per connector) and finally to 'curved'.
export function arrowheadPolygon(ep, which, size = 10, curve = ep.curve || 'curved') {
  const tip = which === 'start' ? ep.a : ep.b
  const d = endTangent(ep, curve, which)
  const bx = tip.x - d.x * size
  const by = tip.y - d.y * size
  const half = size * 0.5
  const px = -d.y * half
  const py = d.x * half
  return `${r1(tip.x)},${r1(tip.y)} ${r1(bx + px)},${r1(by + py)} ${r1(bx - px)},${r1(by - py)}`
}

export function dotMarker(ep, which, r = 4) {
  const p = which === 'start' ? ep.a : ep.b
  return { cx: p.x, cy: p.y, r }
}

function bezierAt(a, c1, c2, b, t) {
  const mt = 1 - t
  const w0 = mt * mt * mt, w1 = 3 * mt * mt * t, w2 = 3 * mt * t * t, w3 = t * t * t
  return {
    x: w0 * a.x + w1 * c1.x + w2 * c2.x + w3 * b.x,
    y: w0 * a.y + w1 * c1.y + w2 * c2.y + w3 * b.y,
  }
}

// Point along a polyline at a fraction of its total length.
function polylineAt(pts, frac) {
  let total = 0
  const lens = []
  for (let i = 1; i < pts.length; i++) {
    const l = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y)
    lens.push(l)
    total += l
  }
  if (total === 0) return { x: pts[0].x, y: pts[0].y }
  let target = total * frac
  for (let i = 0; i < lens.length; i++) {
    if (target <= lens[i]) {
      const t = lens[i] === 0 ? 0 : target / lens[i]
      const p = pts[i], q = pts[i + 1]
      return { x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t }
    }
    target -= lens[i]
  }
  const last = pts[pts.length - 1]
  return { x: last.x, y: last.y }
}

// Where the label pill sits: bezier t=0.5 for curves, arc-length midpoint
// otherwise (an elbow's vertex midpoint would sit on a bend).
export function labelPoint(ep, curve = 'curved') {
  const { a, b } = ep
  if (curve === 'straight') return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
  if (curve === 'elbow') return polylineAt(elbowPoints(ep), 0.5)
  const { c1, c2 } = curveControls(ep)
  return bezierAt(a, c1, c2, b, 0.5)
}

// Polyline approximation shared by hit testing; `segments` samples per path.
export function samplePath(ep, curve = 'curved', segments = 24) {
  if (curve === 'elbow') return elbowPoints(ep)
  if (curve === 'straight') return [ep.a, ep.b]
  const { c1, c2 } = curveControls(ep)
  const pts = new Array(segments + 1)
  for (let i = 0; i <= segments; i++) pts[i] = bezierAt(ep.a, c1, c2, ep.b, i / segments)
  return pts
}

function segmentHitsRect(a, b, r) {
  // Liang-Barsky clip: the segment hits the rect when a parameter range survives.
  let t0 = 0
  let t1 = 1
  const dx = b.x - a.x
  const dy = b.y - a.y
  const edges = [[-dx, a.x - r.x], [dx, r.x + r.w - a.x], [-dy, a.y - r.y], [dy, r.y + r.h - a.y]]
  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) return false
      continue
    }
    const t = q / p
    if (p < 0) {
      if (t > t1) return false
      if (t > t0) t0 = t
    } else {
      if (t < t0) return false
      if (t < t1) t1 = t
    }
  }
  return true
}

// Whether a polyline from samplePath passes through a rect.
export function pathHitsRect(points, rect) {
  for (let i = 1; i < points.length; i++) {
    if (segmentHitsRect(points[i - 1], points[i], rect)) return true
  }
  return false
}

function distToSegment(p, a, b) {
  const vx = b.x - a.x, vy = b.y - a.y
  const len2 = vx * vx + vy * vy
  let t = len2 === 0 ? 0 : ((p.x - a.x) * vx + (p.y - a.y) * vy) / len2
  t = Math.max(0, Math.min(1, t))
  return Math.hypot(p.x - (a.x + vx * t), p.y - (a.y + vy * t))
}

// Minimum distance from a world point to the path (24 samples for curves).
export function distanceToPath(ep, curve, pt) {
  const pts = samplePath(ep, curve, 24)
  let best = Infinity
  for (let i = 1; i < pts.length; i++) {
    const d = distToSegment(pt, pts[i - 1], pts[i])
    if (d < best) best = d
  }
  return best
}
