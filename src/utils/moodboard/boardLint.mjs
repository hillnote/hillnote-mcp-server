/**
 * Checks returned to agents after they write to a moodboard, so most layout
 * mistakes can be fixed without looking at the board.
 *
 * lintBoard reports problems with the board as drawn. checkItemSpec and
 * checkConnectorSpec report input the parser would silently change or ignore.
 * All messages are English and go to the model, never to the UI.
 *
 * Pure ESM. Mirrored to mcp-server/src/utils/moodboard/ by
 * scripts/sync-moodboard-shared.mjs.
 */

import { containsRect, rectsIntersect } from './geometry.mjs'
import { labelPoint, pathHitsRect, resolveEndpoints, samplePath } from './connectors.mjs'
import { hasNoteBorder, shapeHeightFor, textBoxHeight } from './textFit.mjs'
import {
  CONNECTOR_CURVES,
  CONNECTOR_DASHES,
  CONNECTOR_ENDS,
  CONNECTOR_SIDES,
  FIT_MODES,
  SHAPE_KINDS,
  TEXT_ALIGNS,
  TINT_KEYS,
} from '../moodboardParser.mjs'

const DEFAULT_CAP = 20
// Overlaps and grazes this small are rounding, not mistakes.
const OVERLAP_TOLERANCE = 4
const EDGE_INSET = 2
const CODE_ORDER = ['edge_through_item', 'text_overflow', 'overlap', 'label_overlap', 'off_frame']

// Connector label pill, from ConnectorLayer's constants: 12 px text, 6 px side
// padding, 20 px tall. 0.6 em is a safe average for the UI sans face.
const LABEL_HEIGHT = 20
const LABEL_PAD_X = 6
const LABEL_FONT_PX = 12
const LABEL_CHAR_EM = 0.6

const isFrame = (item) => item.type === 'frame'
const centre = (r) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 })
const insideRect = (p, r) => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h
const inset = (r, by) => ({ x: r.x + by, y: r.y + by, w: Math.max(0, r.w - by * 2), h: Math.max(0, r.h - by * 2) })
const endpointItem = (ep) => (ep && typeof ep.item === 'string' ? ep.item : null)

function overlapsMeaningfully(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  return w > OVERLAP_TOLERANCE && h > OVERLAP_TOLERANCE
}

// Something placed wholly inside a shape is a deliberate label or panel.
const isDeliberatelyInside = (a, b) => (a.type === 'shape' && containsRect(a, b)) || (b.type === 'shape' && containsRect(b, a))

function labelRect(point, label) {
  const w = label.length * LABEL_FONT_PX * LABEL_CHAR_EM + LABEL_PAD_X * 2
  return { x: point.x - w / 2, y: point.y - LABEL_HEIGHT / 2, w, h: LABEL_HEIGHT }
}

function boundsOfPoints(points) {
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const p of points) {
    x0 = Math.min(x0, p.x)
    y0 = Math.min(y0, p.y)
    x1 = Math.max(x1, p.x)
    y1 = Math.max(y1, p.y)
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

/**
 * Problems with a board as drawn. `itemIds` and `connectorIds` narrow it to what
 * a call changed; omit both to check the whole board. Returns
 * { issues: [{ code, message, ids }], omitted }, worst first.
 */
export function lintBoard(data, { itemIds, connectorIds, cap = DEFAULT_CAP } = {}) {
  const items = Array.isArray(data?.items) ? data.items : []
  const connectors = Array.isArray(data?.connectors) ? data.connectors : []
  const everything = !itemIds && !connectorIds
  const wantedItems = new Set(itemIds || [])
  const wantedConnectors = new Set(connectorIds || [])
  const touchedItems = everything ? items : items.filter((it) => wantedItems.has(it.id))
  const touched = new Set(touchedItems.map((it) => it.id))
  const byId = new Map(items.map((it) => [it.id, it]))
  const solid = items.filter((it) => !isFrame(it))
  const issues = []
  const add = (code, message, ids) => issues.push({ code, message, ids })

  for (const item of touchedItems) {
    if (item.type === 'shape' && item.text) {
      const needs = shapeHeightFor(item.text, item.w, item.fontSize, item.kind)
      if (needs > item.h + 1) add('text_overflow', `label in ${item.id} needs h=${needs}, has h=${item.h}`, [item.id])
      continue
    }
    if ((item.type !== 'text' && item.type !== 'sticky') || !item.text) continue
    const needs = textBoxHeight(item.text, item.w, item.fontSize, { bordered: hasNoteBorder(item) })
    if (needs > item.h + 1) add('text_overflow', `text in ${item.id} needs h=${needs}, has h=${item.h}`, [item.id])
  }

  const reportedPairs = new Set()
  for (const a of touchedItems) {
    if (isFrame(a)) continue
    for (const b of solid) {
      if (a.id === b.id || !rectsIntersect(a, b) || !overlapsMeaningfully(a, b) || isDeliberatelyInside(a, b)) continue
      const pair = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`
      if (reportedPairs.has(pair)) continue
      reportedPairs.add(pair)
      add('overlap', `${a.id} overlaps ${b.id}`, [a.id, b.id])
    }
  }

  const lookup = (id) => byId.get(id)
  const placedLabels = []
  for (const conn of connectors) {
    const fromId = endpointItem(conn.from)
    const toId = endpointItem(conn.to)
    const inScope = everything || wantedConnectors.has(conn.id) || touched.has(fromId) || touched.has(toId)
    const candidates = inScope ? solid : touchedItems.filter((it) => !isFrame(it))
    if (!candidates.length) continue
    const ep = resolveEndpoints(conn, lookup)
    if (!ep) continue
    const curve = conn.style?.curve || 'curved'
    const points = samplePath(ep, curve)
    const extent = boundsOfPoints(points)
    const fromRect = fromId ? byId.get(fromId) : null
    const toRect = toId ? byId.get(toId) : null
    for (const item of candidates) {
      if (item.id === fromId || item.id === toId) continue
      // A panel behind an endpoint isn't something the arrow "goes through".
      if ((fromRect && containsRect(item, fromRect)) || (toRect && containsRect(item, toRect))) continue
      const body = inset(item, EDGE_INSET)
      if (rectsIntersect(extent, body) && pathHitsRect(points, body)) {
        add('edge_through_item', `connector ${conn.id} passes behind ${item.id} and looks cut off there`, [conn.id, item.id])
      }
    }
    if (!inScope || !conn.label) continue
    const pill = labelRect(labelPoint(ep, curve), conn.label)
    for (const item of solid) {
      if (rectsIntersect(pill, item)) add('label_overlap', `label of connector ${conn.id} is hidden behind ${item.id}`, [conn.id, item.id])
    }
    for (const other of placedLabels) {
      if (rectsIntersect(pill, other.pill)) add('label_overlap', `label of connector ${conn.id} collides with the label of ${other.id}`, [conn.id, other.id])
    }
    placedLabels.push({ id: conn.id, pill })
  }

  const frames = items.filter(isFrame)
  for (const frame of frames) {
    for (const item of solid) {
      if (!touched.has(item.id) && !touched.has(frame.id)) continue
      if (insideRect(centre(item), frame) && !containsRect(frame, item)) {
        add('off_frame', `${item.id} sticks out of frame ${frame.id}`, [item.id, frame.id])
      }
    }
  }

  issues.sort((a, b) => CODE_ORDER.indexOf(a.code) - CODE_ORDER.indexOf(b.code))
  return { issues: issues.slice(0, cap), omitted: Math.max(0, issues.length - cap) }
}

// ---- input checks ----------------------------------------------------------

const COMMON_FIELDS = new Set(['id', 'type', 'x', 'y', 'w', 'h', 'locked', 'opacity', 'ref', 'drawing'])
const ITEM_FIELDS = Object.freeze({
  image: ['src', 'fit', 'caption'],
  doc: ['path', 'expanded', 'previewHeight', 'color'],
  video: ['provider', 'videoId', 'url', 'title'],
  text: ['text', 'fontSize', 'align', 'color', 'tint'],
  link: ['url', 'title', 'description', 'image'],
  swatch: ['hex', 'label'],
  frame: ['title', 'color'],
  shape: ['kind', 'fill', 'stroke', 'strokeWidth', 'radius', 'text', 'fontSize', 'align', 'color'],
  sticky: ['text', 'fontSize', 'align', 'color'],
})

const ENUM_FIELDS = Object.freeze({
  image: { fit: FIT_MODES },
  text: { align: TEXT_ALIGNS },
  sticky: { align: TEXT_ALIGNS },
  shape: { kind: SHAPE_KINDS, align: TEXT_ALIGNS },
})

const isHex = (v) => typeof v === 'string' && /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(v.trim())
const isTint = (v) => typeof v === 'string' && TINT_KEYS.includes(v)
const tintList = TINT_KEYS.join(', ')
const shapePaint = {
  valid: (v) => v === 'transparent' || isHex(v) || isTint(v),
  expected: `#rrggbb, "transparent" or a tint: ${tintList}`,
}
const COLOUR_FIELDS = Object.freeze({
  text: {
    color: { valid: isHex, expected: '#rrggbb (use tint for a card colour)' },
    tint: { valid: isTint, expected: tintList },
  },
  doc: { color: { valid: isTint, expected: tintList } },
  frame: { color: { valid: (v) => isTint(v) || isHex(v), expected: `${tintList} or #rrggbb` } },
  sticky: { color: { valid: isTint, expected: tintList } },
  shape: { fill: shapePaint, stroke: shapePaint, color: { valid: isHex, expected: '#rrggbb' } },
})

const NUMERIC_RANGES = Object.freeze({
  w: [8, 1e6],
  h: [8, 1e6],
  opacity: [0, 1],
  fontSize: [8, 200],
  strokeWidth: [0, 40],
})

const asNumber = (v) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN)

/** What the parser will change or ignore in an item spec (or a typed patch). */
export function checkItemSpec(spec) {
  if (!spec || typeof spec !== 'object' || !ITEM_FIELDS[spec.type]) return []
  const { type } = spec
  const fields = ITEM_FIELDS[type]
  const warnings = []
  for (const key of Object.keys(spec)) {
    if (key.startsWith('__')) continue
    const value = spec[key]
    if (value === null || value === undefined) continue
    if (!COMMON_FIELDS.has(key) && !fields.includes(key)) {
      warnings.push(`field "${key}" does nothing on a ${type} (it uses: ${fields.join(', ')})`)
      continue
    }
    const allowed = ENUM_FIELDS[type]?.[key]
    if (allowed && !allowed.includes(value)) {
      warnings.push(`${key} "${value}" is not valid on a ${type}, so the default was used (expected ${allowed.join(', ')})`)
    }
    const colour = COLOUR_FIELDS[type]?.[key]
    if (colour && !colour.valid(value)) {
      warnings.push(`${key} "${value}" is not valid on a ${type}, so it was not applied (expected ${colour.expected})`)
    }
    const range = NUMERIC_RANGES[key]
    if (range) {
      const n = asNumber(value)
      if (Number.isFinite(n) && (n < range[0] || n > range[1])) warnings.push(`${key} ${value} was limited to the range ${range[0]}..${range[1]}`)
    }
  }
  return warnings
}

const STYLE_FIELDS = new Set(['color', 'width', 'dash', 'start', 'end', 'curve'])
const CONNECTOR_FIELDS = new Set(['id', 'from', 'to', 'style', 'label', 'ref'])
const STYLE_ENUMS = Object.freeze({ dash: CONNECTOR_DASHES, start: CONNECTOR_ENDS, end: CONNECTOR_ENDS, curve: CONNECTOR_CURVES })

/** The fields every agent write adds to its response. */
export function lintFields(board, scope) {
  const { issues, omitted } = lintBoard(board, scope)
  return omitted > 0 ? { issues, issuesOmitted: omitted } : { issues }
}

/** What the parser will change or ignore in a connector spec. */
export function checkConnectorSpec(spec) {
  if (!spec || typeof spec !== 'object') return []
  const warnings = []
  for (const key of Object.keys(spec)) {
    if (CONNECTOR_FIELDS.has(key)) continue
    warnings.push(STYLE_FIELDS.has(key) ? `"${key}" belongs inside style, so it was ignored` : `field "${key}" does nothing on a connector`)
  }
  for (const end of ['from', 'to']) {
    const side = spec[end]?.side
    if (side !== undefined && side !== null && !CONNECTOR_SIDES.includes(side)) {
      warnings.push(`${end}.side "${side}" is not valid, so "auto" was used (expected ${CONNECTOR_SIDES.join(', ')})`)
    }
  }
  const style = spec.style
  if (style && typeof style === 'object') {
    for (const key of Object.keys(style)) {
      if (!STYLE_FIELDS.has(key)) {
        warnings.push(`style.${key} does nothing on a connector`)
        continue
      }
      const allowed = STYLE_ENUMS[key]
      if (allowed && !allowed.includes(style[key])) warnings.push(`style.${key} "${style[key]}" is not valid, so the default was used (expected ${allowed.join(', ')})`)
    }
    if (style.color !== undefined && !isHex(style.color)) warnings.push(`style.color "${style.color}" is not valid, so the default was used (expected #rrggbb)`)
  }
  return warnings
}
