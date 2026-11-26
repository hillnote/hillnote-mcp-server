/**
 * Moodboard geometry — rect math, the screen<->world mapping and the pure
 * gesture maths (zoom-about-point, fit, resize handles, drop layout).
 *
 * Pure ESM, zero dependencies, no DOM at module scope: imported by the
 * renderer (webpack) and exercised directly by `node --test tests/moodboard`.
 *
 * Coordinate model: the world div is `translate(tx, ty) scale(z)` with
 * transform-origin 0 0, so `screen = world * z + t` where screen is measured
 * from the container's top-left. `view` is always `{ tx, ty, z }`.
 */

export const DEFAULT_ZOOM_LIMITS = Object.freeze({ min: 0.1, max: 4 })

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

// ---- rects -----------------------------------------------------------------

export function pointInRect(pt, r) {
  return pt.x >= r.x && pt.x <= r.x + r.w && pt.y >= r.y && pt.y <= r.y + r.h
}

// Strict overlap: rects that only share an edge do not intersect, so a
// marquee dragged up to an item's border leaves it unselected.
export function rectsIntersect(a, b) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
}

export function containsRect(outer, inner) {
  return inner.x >= outer.x && inner.y >= outer.y
    && inner.x + inner.w <= outer.x + outer.w
    && inner.y + inner.h <= outer.y + outer.h
}

// Either side may be null so callers can fold over a list without a seed.
export function unionRect(a, b) {
  if (!a) return b ? { ...b } : null
  if (!b) return { ...a }
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  return {
    x, y,
    w: Math.max(a.x + a.w, b.x + b.w) - x,
    h: Math.max(a.y + a.h, b.y + b.h) - y,
  }
}

// Union of a list of rects (null for an empty list): the multi-select box.
export function unionOfRects(rects) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const r of rects || []) {
    if (!r || !Number.isFinite(r.x) || !Number.isFinite(r.y)) continue
    const w = Number.isFinite(r.w) ? r.w : 0
    const h = Number.isFinite(r.h) ? r.h : 0
    if (r.x < x0) x0 = r.x
    if (r.y < y0) y0 = r.y
    if (r.x + w > x1) x1 = r.x + w
    if (r.y + h > y1) y1 = r.y + h
  }
  return x0 === Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

export function expandRect(r, pad) {
  return { x: r.x - pad, y: r.y - pad, w: r.w + pad * 2, h: r.h + pad * 2 }
}

export function rectCentre(r) {
  return { x: r.x + r.w / 2, y: r.y + r.h / 2 }
}

// Bounding box of every item rect and every stroke point; null when the
// board is empty (fitViewport treats null as "centre the origin").
export function boundsOf(items = [], strokes = []) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const it of items) {
    if (!it || !Number.isFinite(it.x) || !Number.isFinite(it.y)) continue
    const w = Number.isFinite(it.w) ? it.w : 0
    const h = Number.isFinite(it.h) ? it.h : 0
    if (it.x < minX) minX = it.x
    if (it.y < minY) minY = it.y
    if (it.x + w > maxX) maxX = it.x + w
    if (it.y + h > maxY) maxY = it.y + h
  }
  for (const s of strokes) {
    const pts = s?.points
    if (!Array.isArray(pts)) continue
    // Ink has a visible width; pad by half of it so fit never clips a stroke.
    const half = (Number.isFinite(s.width) ? s.width : 0) / 2
    for (const p of pts) {
      const x = p[0], y = p[1]
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue
      if (x - half < minX) minX = x - half
      if (y - half < minY) minY = y - half
      if (x + half > maxX) maxX = x + half
      if (y + half > maxY) maxY = y + half
    }
  }
  if (minX === Infinity) return null
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

// ---- screen <-> world ------------------------------------------------------

// `rect` is the container's bounding client rect (only left/top are read) so
// pointer events can be mapped straight from clientX/clientY.
export function screenToWorld({ clientX, clientY }, rect, view) {
  const left = rect?.left || 0
  const top = rect?.top || 0
  return {
    x: (clientX - left - view.tx) / view.z,
    y: (clientY - top - view.ty) / view.z,
  }
}

export function worldToScreen({ x, y }, rect, view) {
  const left = rect?.left || 0
  const top = rect?.top || 0
  return {
    x: x * view.z + view.tx + left,
    y: y * view.z + view.ty + top,
  }
}

export function viewportCentreWorld(view, cw, ch) {
  return { x: (cw / 2 - view.tx) / view.z, y: (ch / 2 - view.ty) / view.z }
}

// Visible world rect for culling / minimap.
export function viewportWorldRect(view, cw, ch) {
  return { x: -view.tx / view.z, y: -view.ty / view.z, w: cw / view.z, h: ch / view.z }
}

// Zoom about a container-local screen point so the world point under the
// cursor stays put: with s = w*z + t and s = w*z' + t' we get
// t' = s - (s - t) * (z'/z). Returns the same object when the zoom is pinned
// at a limit, so callers can skip a no-op apply().
export function zoomAt(view, sx, sy, factor, limits = DEFAULT_ZOOM_LIMITS) {
  const z = clamp(view.z * factor, limits.min, limits.max)
  if (z === view.z) return view
  const k = z / view.z
  return { tx: sx - (sx - view.tx) * k, ty: sy - (sy - view.ty) * k, z }
}

// Fit `bounds` inside a cw×ch container with `pad` px of screen margin.
// Empty boards land at zoom 1 with the world origin in the middle.
export function fitViewport(bounds, cw, ch, pad = 64, limits = DEFAULT_ZOOM_LIMITS) {
  if (!bounds || !(cw > 0) || !(ch > 0)) {
    return { tx: cw / 2 || 0, ty: ch / 2 || 0, z: 1 }
  }
  // A lone point or a hairline still needs a finite scale.
  const bw = Math.max(bounds.w, 1)
  const bh = Math.max(bounds.h, 1)
  const availW = Math.max(cw - pad * 2, 1)
  const availH = Math.max(ch - pad * 2, 1)
  const z = clamp(Math.min(availW / bw, availH / bh), limits.min, limits.max)
  return {
    tx: (cw - bw * z) / 2 - bounds.x * z,
    ty: (ch - bh * z) / 2 - bounds.y * z,
    z,
  }
}

export function snapToGrid(v, size) {
  if (!(size > 0)) return v
  // `|| 0` folds the -0 that Math.round(-0.4) yields into a plain 0.
  return Math.round(v / size) * size || 0
}

export function snapRect(r, size) {
  if (!(size > 0)) return r
  return { ...r, x: snapToGrid(r.x, size), y: snapToGrid(r.y, size) }
}

// ---- resize ----------------------------------------------------------------

export const RESIZE_HANDLES = Object.freeze(['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'])

/**
 * Apply a pointer delta to one of the 8 handles. The edge/corner opposite the
 * handle never moves. With `aspect` (= w/h) both dimensions scale together:
 * corners follow whichever axis the pointer moved more (relative to the
 * item's size), edge handles drive the other axis from their own.
 * `fromCentre` (Alt) grows symmetrically instead: the delta counts twice and
 * the rect stays centred on its original centre.
 */
export function applyResize(rect0, handle, dx, dy, opts = {}) {
  const aspect = opts.aspect > 0 ? opts.aspect : null
  const minW = Math.max(opts.minW ?? 40, 1)
  const minH = Math.max(opts.minH ?? 40, 1)
  const fromCentre = !!opts.fromCentre
  const hasW = handle.includes('w')
  const hasE = handle.includes('e')
  const hasN = handle.includes('n')
  const hasS = handle.includes('s')
  const k = fromCentre ? 2 : 1

  let w = rect0.w + (hasE ? dx * k : hasW ? -dx * k : 0)
  let h = rect0.h + (hasS ? dy * k : hasN ? -dy * k : 0)

  if (aspect) {
    const horizontal = hasW || hasE
    const vertical = hasN || hasS
    let driveWidth
    if (horizontal && vertical) {
      driveWidth = Math.abs(w / rect0.w - 1) >= Math.abs(h / rect0.h - 1)
    } else {
      driveWidth = horizontal
    }
    if (driveWidth) h = w / aspect
    else w = h * aspect
    // Enforce both minimums without breaking the ratio.
    if (w < minW || h < minH) {
      w = Math.max(minW, minH * aspect)
      h = w / aspect
    }
  } else {
    w = Math.max(w, minW)
    h = Math.max(h, minH)
  }

  if (fromCentre) {
    return { x: rect0.x + (rect0.w - w) / 2, y: rect0.y + (rect0.h - h) / 2, w, h }
  }
  // Anchor: the far edge stays where it was. Aspect growth from an edge
  // handle extends toward the handle's own axis and keeps the top/left of
  // the other axis, which reads as "the item grows from its corner".
  const x = hasW ? rect0.x + rect0.w - w : rect0.x
  const y = hasN ? rect0.y + rect0.h - h : rect0.y
  return { x, y, w, h }
}

// ---- frames / layout / hit testing ----------------------------------------

// Non-frame items whose centre lies inside the frame: moving a frame carries
// them along without a parenting model.
export function itemsInFrame(frame, items) {
  const out = []
  for (const it of items) {
    if (!it || it === frame || it.type === 'frame' || it.id === frame.id) continue
    if (pointInRect(rectCentre(it), frame)) out.push(it)
  }
  return out
}

/**
 * `ids` plus every member of each frame among them, so a frame's contents
 * travel with it through drag, nudge, duplicate, copy and delete. Locked
 * members stay put unless `skipLocked` is false. Nested frames are not
 * carried (itemsInFrame skips frames).
 */
export function expandWithFrameMembers(ids, items, opts = {}) {
  const skipLocked = opts.skipLocked !== false
  const out = new Set(ids)
  const list = Array.isArray(items) ? items : []
  for (const it of list) {
    if (!it || it.type !== 'frame' || !out.has(it.id)) continue
    for (const member of itemsInFrame(it, list)) {
      if (!skipLocked || !member.locked) out.add(member.id)
    }
  }
  return out
}

/**
 * Item ids a marquee `box` (world) selects: frames only when fully inside
 * (lassoing a frame's contents never grabs the frame), everything else on
 * overlap. Locked items are left out — matching ⌘A — unless the box caught
 * nothing else, so a locked item can still be lassoed on its own.
 */
export function marqueeHits(items, box) {
  const free = []
  const locked = []
  for (const it of items || []) {
    if (!it) continue
    const hit = it.type === 'frame' ? containsRect(box, it) : rectsIntersect(box, it)
    if (!hit) continue
    if (it.locked) locked.push(it.id)
    else free.push(it.id)
  }
  return free.length ? free : locked
}

/**
 * View between `from` and `to` at progress k ∈ [0, 1]: zoom interpolates in
 * log space (a 0.25 → 4 jump feels even) and the world point at the
 * container centre moves linearly, so the camera glides instead of swinging.
 */
export function interpolateView(from, to, k, cw, ch) {
  if (k <= 0) return { ...from }
  if (k >= 1) return { ...to }
  const z = Math.exp(Math.log(from.z) + (Math.log(to.z) - Math.log(from.z)) * k)
  const c0 = viewportCentreWorld(from, cw, ch)
  const c1 = viewportCentreWorld(to, cw, ch)
  const cx = c0.x + (c1.x - c0.x) * k
  const cy = c0.y + (c1.y - c0.y) * k
  return { tx: cw / 2 - cx * z, ty: ch / 2 - cy * z, z }
}

/**
 * Grid for a multi-image drop anchored at `anchor` (top-left). `sizes[i]` is
 * the natural {w,h} (or null); every cell is cellW wide and keeps its own
 * aspect, rows are as tall as their tallest cell. Missing sizes fall back to
 * 4:3 so a placeholder can be shown while the image is still measuring.
 */
export function gridLayout(n, anchor, sizes = [], opts = {}) {
  const cellW = opts.cellW ?? 240
  const gap = opts.gap ?? 16
  const cols = Math.max(1, Math.ceil(Math.sqrt(n)))
  const heights = []
  for (let i = 0; i < n; i++) {
    const s = sizes[i]
    const ratio = s && s.w > 0 && s.h > 0 ? s.h / s.w : 0.75
    heights.push(Math.round(cellW * ratio))
  }
  const rects = []
  let y = anchor.y
  for (let row = 0; row * cols < n; row++) {
    const start = row * cols
    const end = Math.min(start + cols, n)
    let rowH = 0
    for (let i = start; i < end; i++) rowH = Math.max(rowH, heights[i])
    for (let i = start; i < end; i++) {
      rects.push({ x: anchor.x + (i - start) * (cellW + gap), y, w: cellW, h: heights[i] })
    }
    y += rowH + gap
  }
  return rects
}

// z-order is array order, so the last matching item is the visible one.
export function hitTestItems(items, pt) {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it && pointInRect(pt, it)) return it
  }
  return null
}
