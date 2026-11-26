/**
 * Moodboard text fitting without a DOM: how many lines a note's text takes and
 * how tall its box must be. Used by the agent tools, which run in plain Node.
 *
 * Mirrors the note's CSS (`white-space: pre-wrap; overflow-wrap: break-word`,
 * Excalifont, line-height 1.4, 12 px padding). Widths are summed from the
 * generated advance table with no kerning, which errs slightly wide, so a box
 * sized here has room for its text.
 *
 * Pure ESM. Mirrored to mcp-server/src/utils/moodboard/ by
 * scripts/sync-moodboard-shared.mjs.
 */

import { HAND_FONT_ADVANCES, HAND_FONT_UNITS_PER_EM } from './handFontMetrics.mjs'

export const TEXT_PAD = 12
export const TEXT_LINE_HEIGHT = 1.4
export const TEXT_MIN_H = 40
export const TEXT_DEFAULT_SIZE = 16

// Tinted text notes and stickies have a 1 px border inside their box.
const BORDER_WIDTH = 1
const DEFAULT_TEXT_W = 220
const DEFAULT_STICKY_W = 200
const DEFAULT_STICKY_H = 200
const TAB_SPACES = 8

const isWide = (cp) => (cp >= 0x1100 && cp <= 0x115f)
  || (cp >= 0x2e80 && cp <= 0xa4cf)
  || (cp >= 0xac00 && cp <= 0xd7a3)
  || (cp >= 0xf900 && cp <= 0xfaff)
  || (cp >= 0xfe30 && cp <= 0xfe4f)
  || (cp >= 0xff00 && cp <= 0xff60)
  || (cp >= 0xffe0 && cp <= 0xffe6)
  || (cp >= 0x20000 && cp <= 0x3fffd)
const isEmoji = (cp) => (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x2600 && cp <= 0x27bf)
const isZeroWidth = (cp) => (cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f)

const SPACE_ADVANCE = HAND_FONT_ADVANCES.get(32) ?? 300

/** Width in em of one code point, including characters the font doesn't have. */
function advanceEm(cp) {
  if (cp === 9) return (SPACE_ADVANCE * TAB_SPACES) / HAND_FONT_UNITS_PER_EM
  const advance = HAND_FONT_ADVANCES.get(cp)
  if (advance !== undefined) return advance / HAND_FONT_UNITS_PER_EM
  if (isZeroWidth(cp)) return 0
  if (isEmoji(cp)) return 1.25
  if (isWide(cp)) return 1
  return 0.6
}

/** A `measure(string) → px` function for note text at `fontSize`. */
export function handMeasure(fontSize = TEXT_DEFAULT_SIZE) {
  return (s) => {
    let em = 0
    for (const ch of s) em += advanceEm(ch.codePointAt(0))
    return em * fontSize
  }
}

const isSpace = (ch) => ch === ' ' || ch === '\t'
const isHyphen = (ch) => ch === '-' || ch === '‐' || ch === '–' || ch === '—'
const isDigit = (ch) => ch >= '0' && ch <= '9'

// One paragraph → [{ word, space }]: unbreakable runs plus their hanging
// spaces. Only breaks the browser certainly takes count, so a missed
// opportunity costs a line of spare room and never a clipped one.
function segmentsOf(paragraph) {
  const chars = [...paragraph]
  const segments = []
  let word = ''
  let i = 0
  const flush = (space = '') => {
    segments.push({ word, space })
    word = ''
  }
  while (i < chars.length) {
    const ch = chars[i]
    if (isSpace(ch)) {
      let space = ''
      while (i < chars.length && isSpace(chars[i])) space += chars[i++]
      flush(space)
      continue
    }
    if (isWide(ch.codePointAt(0))) {
      if (word) flush()
      word = ch
      flush()
      i += 1
      continue
    }
    word += ch
    i += 1
    if (isHyphen(ch) && i < chars.length && !isSpace(chars[i]) && !isDigit(chars[i])) flush()
  }
  if (word) flush()
  return segments
}

/**
 * Greedy `pre-wrap` + `break-word` line breaking. Returns the visual lines
 * (hanging spaces kept on the line they follow). `measure(string)` gives px.
 */
export function wrapLines(text, maxWidth, measure) {
  const width = Math.max(1, maxWidth)
  const lines = []
  for (const paragraph of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    let line = ''
    let used = 0
    let placed = false
    const newLine = () => {
      lines.push(line)
      line = ''
      used = 0
      placed = false
    }
    for (const { word, space } of segmentsOf(paragraph)) {
      const wordWidth = measure(word)
      if (placed && used + wordWidth > width) newLine()
      if (wordWidth <= width) {
        line += word
        used += wordWidth
      } else {
        // Longer than a whole line: break-word splits it between characters.
        for (const ch of word) {
          const charWidth = measure(ch)
          if (placed && used + charWidth > width) newLine()
          line += ch
          used += charWidth
          placed = true
        }
      }
      placed = true
      line += space
      used += measure(space)
    }
    lines.push(line)
  }
  return lines
}

const positive = (v, fallback) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isFinite(n) && n > 0 ? n : fallback
}

const borderTotal = (bordered) => (bordered ? BORDER_WIDTH * 2 : 0)

/** Whether an item (or spec) of this shape draws the 1 px card border. */
export const hasNoteBorder = (item) => item?.type === 'sticky' || (item?.type === 'text' && !!item.tint)

/** Box height (px) that holds `text` in a note `w` px wide. */
export function textBoxHeight(text, w, fontSize = TEXT_DEFAULT_SIZE, { bordered = false } = {}) {
  const border = borderTotal(bordered)
  const size = positive(fontSize, TEXT_DEFAULT_SIZE)
  const inner = positive(w, DEFAULT_TEXT_W) - TEXT_PAD * 2 - border
  const lines = wrapLines(text, inner, handMeasure(size)).length
  return Math.max(TEXT_MIN_H, Math.ceil(lines * size * TEXT_LINE_HEIGHT) + TEXT_PAD * 2 + border)
}

/**
 * Box width (px) for a label kept between `minW` and `maxW`: as narrow as its
 * widest unwrapped line allows, wrapping only past `maxW`.
 */
export function textBoxWidth(text, fontSize = TEXT_DEFAULT_SIZE, { minW = 0, maxW = Infinity, bordered = false } = {}) {
  const measure = handMeasure(positive(fontSize, TEXT_DEFAULT_SIZE))
  let widest = 0
  for (const line of String(text ?? '').split('\n')) widest = Math.max(widest, measure(line))
  // A little slack so a label sized to fit exactly can't wrap in the browser.
  const natural = Math.ceil(widest) + TEXT_PAD * 2 + borderTotal(bordered) + 2
  return Math.min(maxW, Math.max(minW, natural))
}

const isTextType = (type) => type === 'text' || type === 'sticky'

const SHAPE_DEFAULT_W = 160
const SHAPE_DEFAULT_H = 120
// How much of a shape's width and height its label can use: the rectangle that
// fits inside an ellipse or a diamond.
const SHAPE_TEXT_SHARE = Object.freeze({ rect: 1, ellipse: Math.SQRT1_2, diamond: 0.5 })

export const shapeTextShare = (kind) => SHAPE_TEXT_SHARE[kind] ?? 1

/** Height a shape needs for its label at this width. */
export function shapeHeightFor(text, w, fontSize, kind) {
  const share = shapeTextShare(kind)
  return Math.ceil(textBoxHeight(text, w * share, fontSize, { bordered: false }) / share)
}

const hasLabel = (item) => item.type === 'shape' && typeof item.text === 'string' && item.text.trim() !== ''

/**
 * Fill in `h` on an add spec whose text note gave none. A sticky keeps at
 * least its usual square; anything else is returned as it came.
 */
export function fitSpecHeight(spec) {
  if (!spec || typeof spec !== 'object') return spec
  if (spec.h !== undefined && spec.h !== null) return spec
  if (hasLabel(spec)) {
    const h = shapeHeightFor(spec.text, positive(spec.w, SHAPE_DEFAULT_W), spec.fontSize, spec.kind)
    return { ...spec, h: Math.max(SHAPE_DEFAULT_H, h) }
  }
  if (!isTextType(spec.type)) return spec
  if (typeof spec.text !== 'string' || spec.text === '') return spec
  const sticky = spec.type === 'sticky'
  const w = positive(spec.w, sticky ? DEFAULT_STICKY_W : DEFAULT_TEXT_W)
  const h = textBoxHeight(spec.text, w, spec.fontSize, { bordered: hasNoteBorder(spec) })
  return { ...spec, h: sticky ? Math.max(DEFAULT_STICKY_H, h) : h }
}

/**
 * Add a fitted `h` to a patch that changes a note's text, width or font size
 * without setting a height. A sticky only ever grows, matching in-app editing.
 */
export function fitPatchHeight(existing, patch) {
  if (!existing || !patch || typeof patch !== 'object') return patch
  if (patch.h !== undefined && patch.h !== null) return patch
  if (existing.type === 'shape') {
    const merged = { ...existing, ...patch }
    if (!hasLabel(merged) || !('text' in patch || 'fontSize' in patch || 'w' in patch || 'kind' in patch)) return patch
    const h = Math.max(existing.h, shapeHeightFor(merged.text, merged.w, merged.fontSize, merged.kind))
    return h === existing.h ? patch : { ...patch, h }
  }
  if (!isTextType(existing.type)) return patch
  if (!('text' in patch || 'fontSize' in patch || 'w' in patch)) return patch
  const merged = { ...existing, ...patch }
  const fitted = textBoxHeight(merged.text, merged.w, merged.fontSize, { bordered: hasNoteBorder(merged) })
  const h = existing.type === 'sticky' ? Math.max(existing.h, fitted) : fitted
  return h === existing.h ? patch : { ...patch, h }
}
