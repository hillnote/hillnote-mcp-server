/**
 * Small helpers behind the agent moodboard tools: named references on add,
 * connector edits and filtered reads.
 *
 * Pure ESM. Mirrored to mcp-server/src/utils/moodboard/ by
 * scripts/sync-moodboard-shared.mjs.
 */

import { normalizeConnector } from '../moodboardParser.mjs'
import { rectsIntersect } from './geometry.mjs'

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const asKey = (v) => (typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '')

/**
 * Resolve `ref` names on item specs so connectors can use them. Returns item
 * specs without `ref`, connector specs using "#index", and the names found.
 */
export function resolveItemRefs(items, connectors) {
  const names = new Map()
  const cleaned = (items || []).map((spec, i) => {
    if (!isObject(spec) || spec.ref === undefined || spec.ref === null) return spec
    const { ref, ...rest } = spec
    const name = asKey(ref)
    if (name) names.set(name, i)
    return rest
  })
  if (names.size === 0) return { items: cleaned, connectors, names }
  const swap = (value) => (typeof value === 'string' && names.has(value) ? `#${names.get(value)}` : value)
  const swapEnd = (end) => (isObject(end) && end.item !== undefined ? { ...end, item: swap(end.item) } : swap(end))
  const swapped = (connectors || []).map((c) => (isObject(c) ? { ...c, from: swapEnd(c.from), to: swapEnd(c.to) } : c))
  return { items: cleaned, connectors: swapped, names }
}

/**
 * Patch one connector. `label: null` removes the label; `style` merges over the
 * current style. Returns { connector } or { error } with the original untouched.
 */
export function applyConnectorPatch(existing, patch, knownIds) {
  if (!isObject(existing) || !isObject(patch)) return { error: 'not an object' }
  const merged = { ...existing }
  for (const key of ['from', 'to']) {
    if (patch[key] !== undefined && patch[key] !== null) merged[key] = patch[key]
  }
  if (patch.label === null) delete merged.label
  else if (patch.label !== undefined) merged.label = patch.label
  if (isObject(patch.style)) merged.style = { ...existing.style, ...patch.style }
  const connector = normalizeConnector(merged, knownIds)
  if (!connector) return { error: 'endpoints must be existing item ids or { x, y } points, and may not both attach to the same item' }
  connector.id = existing.id
  return { connector }
}

function labelOf(item) {
  return item.text || item.title || item.caption || item.label || item.path || item.url || item.src || item.hex || ''
}

/**
 * Narrow a board for reading. `ids` and `region` ({ x, y, w, h }) select items,
 * and a connector is kept when either end is selected. `compact` returns only
 * what most edits need. Returns { items, connectors, matched }.
 */
export function selectForRead(items, connectors, { ids, region, compact = false } = {}) {
  const idSet = Array.isArray(ids) && ids.length > 0 ? new Set(ids.map(String)) : null
  const area = isObject(region) && ['x', 'y', 'w', 'h'].every((k) => Number.isFinite(Number(region[k])))
    ? { x: Number(region.x), y: Number(region.y), w: Number(region.w), h: Number(region.h) }
    : null
  const chosen = items.filter((it) => (!idSet || idSet.has(String(it.id))) && (!area || rectsIntersect(area, it)))
  const chosenIds = new Set(chosen.map((it) => it.id))
  const narrowed = idSet !== null || area !== null
  const links = narrowed ? connectors.filter((c) => chosenIds.has(c.from?.item) || chosenIds.has(c.to?.item)) : connectors
  if (!compact) return { items: chosen, connectors: links, matched: chosen.length }
  return {
    items: chosen.map((it) => {
      const label = String(labelOf(it)).replace(/\s+/g, ' ').trim().slice(0, 80)
      return { id: it.id, type: it.type, x: it.x, y: it.y, w: it.w, h: it.h, ...(label ? { label } : {}) }
    }),
    connectors: links.map((c) => ({ id: c.id, from: c.from, to: c.to, ...(c.label ? { label: c.label } : {}) })),
    matched: chosen.length,
  }
}
