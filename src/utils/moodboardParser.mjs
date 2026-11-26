/**
 * Hillnote Moodboard parser — schema, sanitizer and line-stable serializer for
 * `<name>.moodboard.md` files.
 *
 * CANONICAL SOURCE: HillnoteApp/src/lib/moodboardParser.mjs
 * Byte-identical copies (keep in sync, `diff` after editing):
 *   - HillnoteApp/mcp-server/src/utils/moodboardParser.mjs   (npm package can't reach src/lib)
 *   - Accessory modules/hillnote-mcp-server/src/utils/moodboardParser.mjs
 *
 * Pure ESM, zero dependencies — imported by the renderer (webpack), the main
 * process' local tools and both Node MCP servers. No DOM/Node APIs at module
 * scope. Tests: `node --test 'tests/moodboard/*.test.mjs'` from HillnoteApp
 * (the bare directory form is rejected by Node 23's glob-based runner).
 *
 * File format (frontmatter + one fenced JSON block, like canvasParser.js):
 *
 *   ---
 *   type: moodboard
 *   ---
 *
 *   ```moodboard
 *   {
 *     "type": "moodboard",
 *     "version": 1,
 *     "board": {"bg":"paper","texture":"dots","grid":{"size":20,"snap":false},"locked":false},
 *     "viewport": {"x":0,"y":0,"zoom":1},
 *     "items": [
 *       {"id":"m_k3d9x1qz","type":"text","x":40,"y":40,"w":220,"h":120,"text":"Hello"}
 *     ],
 *     "connectors": [],
 *     "strokes": []
 *   }
 *   ```
 *
 * Invariants every consumer relies on:
 *   - `sanitizeBoard` is idempotent and produces the canonical in-memory shape:
 *     defaults filled (locked/opacity/fit/expanded/style…), empty optionals
 *     absent, rects rounded to integers. `serializeMoodboard` strips defaults
 *     and rounds the same way, so serialize→parse is a deep-equal round trip.
 *   - z-order = array order (last = topmost). Nothing here reorders.
 *   - Unknown item types and unknown fields (item, connector, stroke, top level)
 *     round-trip untouched so newer files survive older readers.
 *   - The only lossy rule: connectors whose endpoints don't resolve are dropped
 *     (a dangling arrow has no geometry). Agents are told to reference existing ids.
 *   - Nothing throws. `parseMoodboard` reports why it fell back via `reason`.
 *   - `applyItemPatch` is the ONE way an existing item is edited by id (app,
 *     MCP servers, plugin adapter): merge → normalize with the existing id, or
 *     refuse with a reason and leave the item untouched.
 */

export const MOODBOARD_EXT = '.moodboard.md';
export const MOODBOARD_VERSION = 1;

export const ITEM_TYPES = Object.freeze(['image', 'doc', 'video', 'text', 'link', 'swatch', 'frame', 'shape', 'sticky']);

// Persisted ids — labels live in the locale files (`moodboard.settings.textures.*`).
export const TEXTURES = Object.freeze(['none', 'dots', 'grid', 'lines', 'paper', 'cork']);

// Palette KEYS for board.bg (light/dark pairs resolved by the renderer).
// A raw `#rrggbb` is accepted as an escape hatch.
export const BG_KEYS = Object.freeze(['default', 'paper', 'sand', 'mint', 'fog', 'dusk', 'blossom', 'slate', 'cork']);

// The 8 NOTE_COLORS keys from src/lib/quickNotesBoard.js — duplicated because
// that module touches `window` and this file must stay runtime-agnostic.
export const TINT_KEYS = Object.freeze(['coral', 'peach', 'sand', 'mint', 'sage', 'fog', 'dusk', 'blossom']);

export const FIT_MODES = Object.freeze(['cover', 'contain']);
export const TEXT_ALIGNS = Object.freeze(['left', 'center', 'right']);
export const SHAPE_KINDS = Object.freeze(['rect', 'ellipse', 'diamond']);
export const VIDEO_PROVIDERS = Object.freeze(['youtube', 'vimeo']);
export const CONNECTOR_SIDES = Object.freeze(['auto', 'top', 'right', 'bottom', 'left']);
export const CONNECTOR_DASHES = Object.freeze(['solid', 'dashed', 'dotted']);
export const CONNECTOR_ENDS = Object.freeze(['none', 'arrow', 'dot']);
export const CONNECTOR_CURVES = Object.freeze(['curved', 'straight', 'elbow']);

// Default black is remapped to a light grey by the renderer in dark mode
// without touching the stored value, so one default serves both themes.
export const DEFAULT_INK = '#1e1e1e';

// Per-type defaults. Every key here is filled by normalizeItem and stripped
// by the serializer when the value is still the default (except ALWAYS_EMIT).
export const ITEM_DEFAULTS = Object.freeze({
  image: Object.freeze({ w: 320, h: 240, fit: 'cover', caption: '' }),
  doc: Object.freeze({ w: 260, h: 56, expanded: false, previewHeight: 320 }),
  video: Object.freeze({ w: 320, h: 180, title: '' }),
  text: Object.freeze({ w: 220, h: 120, text: '', fontSize: 16, align: 'left' }),
  link: Object.freeze({ w: 280, h: 96, title: '' }),
  swatch: Object.freeze({ w: 120, h: 120, label: '' }),
  frame: Object.freeze({ w: 600, h: 400, title: '' }),
  shape: Object.freeze({ w: 160, h: 120, kind: 'rect', fill: 'transparent', stroke: DEFAULT_INK, strokeWidth: 2 }),
  sticky: Object.freeze({ w: 200, h: 200, text: '', fontSize: 16, align: 'left', color: 'sand' }),
});

export const COMMON_DEFAULTS = Object.freeze({ locked: false, opacity: 1 });

export const CONNECTOR_STYLE_DEFAULTS = Object.freeze({
  color: DEFAULT_INK, width: 2, dash: 'solid', start: 'none', end: 'arrow', curve: 'curved',
});

export const STROKE_DEFAULTS = Object.freeze({ color: DEFAULT_INK, width: 4, opacity: 1 });
export const MAX_STROKE_POINTS = 5000;

const DEFAULT_GRID_SIZE = 20;
const COORD_LIMIT = 1e6;
const MIN_SIZE = 8;
const ZOOM_MIN = 0.1;
const ZOOM_MAX = 4;

// Unknown-size fallback for item types this version doesn't know.
const UNKNOWN_TYPE_SIZE = Object.freeze({ w: 160, h: 120 });

const FENCE_REGEX = /```moodboard\s*\n([\s\S]*?)\n```/;
const FRONTMATTER_REGEX = /^\s*---\s*\n[\s\S]*?\n---\s*(?:\n|$)/;
const HEX6 = /^#[0-9a-f]{6}$/i;
const HEX3 = /^#[0-9a-f]{3}$/i;
const HTTP_URL = /^https?:\/\/\S+$/i;
const RESOURCE_SCHEME = 'hillnote-resource://';
// The web app's raw-file route ('/api/web/ws/<id>/raw/<rel>?h=…'). Mirror of
// WEB_RAW_PREFIX in src/lib/resourceUrl.js — inlined because this file stays
// import-free (ported verbatim to the MCP servers and the backend). A
// session-bound display URL, never content.
const WEB_RAW_PREFIX = '/api/web/ws/';
// Hosts that serve that route: the web app, and a local dev server (any
// port). The same path on any other host is somebody else's URL — a desktop
// board may hold one, and it stays.
const WEB_APP_HOSTS = new Set(['app.hillnote.com', 'localhost']);

// Strict provider ids: a loose match would turn any 11-char word in a URL
// into a "video" and render a broken iframe.
const YOUTUBE_ID = /^[A-Za-z0-9_-]{6,64}$/;
const VIMEO_ID = /^\d{1,20}$/;
const YOUTUBE_URL_PATTERNS = [
  /(?:^|\/\/)(?:www\.|m\.|music\.)?youtube(?:-nocookie)?\.com\/watch\?(?:[^#]*&)?v=([A-Za-z0-9_-]+)/i,
  /(?:^|\/\/)(?:www\.|m\.)?youtube(?:-nocookie)?\.com\/(?:embed|shorts|live|v)\/([A-Za-z0-9_-]+)/i,
  /(?:^|\/\/)youtu\.be\/([A-Za-z0-9_-]+)/i,
];
const VIMEO_URL_PATTERN = /(?:^|\/\/)(?:www\.|player\.)?vimeo\.com\/(?:[^?#]*\/)?(\d+)(?=$|[?#/])/i;

// Top-level keys the schema owns; everything else is preserved verbatim.
const KNOWN_TOP_KEYS = new Set(['type', 'version', 'board', 'viewport', 'items', 'connectors', 'strokes']);

// Serializer field order (line-stable diffs). Unknown fields follow in their
// original order.
const COMMON_FIRST = ['id', 'type', 'x', 'y', 'w', 'h'];
const COMMON_LAST = ['locked', 'opacity'];
const TYPE_FIELDS = Object.freeze({
  image: ['src', 'fit', 'caption'],
  doc: ['path', 'expanded', 'previewHeight', 'color'],
  video: ['provider', 'videoId', 'url', 'title'],
  text: ['text', 'fontSize', 'align', 'color', 'tint'],
  link: ['url', 'title', 'description', 'image'],
  swatch: ['hex', 'label'],
  frame: ['title', 'color'],
  shape: ['kind', 'fill', 'stroke', 'strokeWidth', 'radius', 'text', 'fontSize', 'align', 'color'],
  sticky: ['text', 'fontSize', 'align', 'color'],
});
// Fields that stay in the file even when they equal the default — they are
// the item's identity/content and agents read them directly.
const ALWAYS_EMIT = new Set(['w', 'h', 'kind', 'text']);
const INT_FIELDS = new Set(['x', 'y', 'w', 'h', 'previewHeight', 'fontSize', 'strokeWidth', 'radius', 'width']);

// ---- small helpers ---------------------------------------------------------

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
// Math.round(-0.3) is -0, which JSON writes as 0 — fold it so serialize→parse
// stays strictly deep-equal after a tiny negative nudge.
const noNegZero = (v) => (v === 0 ? 0 : v);
const roundInt = (v) => noNegZero(Math.round(v));
const round1 = (v) => noNegZero(Math.round(v * 10) / 10);
const round2 = (v) => noNegZero(Math.round(v * 100) / 100);
const round3 = (v) => noNegZero(Math.round(v * 1000) / 1000);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const normSlashes = (p) => String(p).replace(/\\/g, '/');
const hasTraversal = (p) => p === '..' || p.startsWith('../') || p.includes('/../') || p.endsWith('/..');
const isAbsolutePath = (p) => p.startsWith('/') || /^[a-zA-Z]:\//.test(p);

// Numeric strings are accepted because agents occasionally quote numbers.
function num(v, fallback) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : fallback;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

const coord = (v, fallback = 0) => roundInt(clamp(num(v, fallback), -COORD_LIMIT, COORD_LIMIT));
const size = (v, fallback) => roundInt(clamp(num(v, fallback), MIN_SIZE, COORD_LIMIT));
const bool = (v, fallback = false) => (typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : fallback);
const str = (v) => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
const oneOf = (v, list, fallback) => (typeof v === 'string' && list.includes(v) ? v : fallback);

function toHex(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (HEX6.test(s)) return s.toLowerCase();
  if (HEX3.test(s)) return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`.toLowerCase();
  return null;
}

const toOpacity = (v) => round2(clamp(num(v, 1), 0, 1));

// Set-or-delete: known fields are either valid or absent, never raw junk.
function setOpt(target, key, value) {
  if (value === undefined || value === null || value === '') delete target[key];
  else target[key] = value;
}

function idOf(v) {
  const s = typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
  return s && s.length <= 64 ? s : null;
}

function toIdSet(knownIds) {
  if (knownIds instanceof Set) return knownIds;
  if (Array.isArray(knownIds)) return new Set(knownIds);
  return new Set();
}

function resolveAlias(ref, aliasMap) {
  if (!aliasMap) return null;
  const idx = Number(ref.slice(1));
  if (!Number.isInteger(idx) || idx < 0) return null;
  if (aliasMap instanceof Map) return aliasMap.get(idx) ?? null;
  if (Array.isArray(aliasMap)) return aliasMap[idx] ?? null;
  if (isObj(aliasMap)) return aliasMap[idx] ?? null;
  return null;
}

// ---- ids ---------------------------------------------------------------------

/** Fresh item/connector/stroke id: 'm_' + 8 base36 chars (unique per file is enough). */
export function newId() {
  let s = '';
  // toString(36) can yield fewer than 8 chars for small mantissas — loop, don't hope.
  while (s.length < 8) s += Math.random().toString(36).slice(2);
  return `m_${s.slice(0, 8)}`;
}

// ---- paths -------------------------------------------------------------------

/** Backslash-safe, case-insensitive suffix test. */
export function isMoodboardPath(p) {
  if (typeof p !== 'string') return false;
  return normSlashes(p).toLowerCase().endsWith(MOODBOARD_EXT);
}

// A web raw-file URL: the relative route, or it on a WEB_APP_HOSTS origin
// (userinfo and port ignored — they do not change whose route it is).
function isWebRawUrl(s) {
  if (s.startsWith(WEB_RAW_PREFIX)) return true;
  const m = /^https?:\/\/([^/?#]*)(.*)$/is.exec(s);
  if (!m || !m[2].startsWith(WEB_RAW_PREFIX)) return false;
  const host = m[1].replace(/^.*@/, '').replace(/:\d*$/, '').replace(/\.$/, '').toLowerCase();
  return WEB_APP_HOSTS.has(host);
}

/**
 * Make an image src portable: workspace-relative `resources/...` or http(s).
 * Mirrors toPortableImageValue (src/components/database/lib/imageValue.js)
 * without knowing the workspace path: absolute and `hillnote-resource://`
 * forms are cut at the `/resources/` segment (the workspace may be mounted
 * elsewhere later — Drive File Stream). Returns { src, warn? } or null when
 * nothing portable can be built (data:/blob:/file: payloads, absolute paths
 * outside resources/, traversal).
 */
export function toPortableImageSrc(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;
  // Web raw URLs are rejected outright (PLAN I6: stored content never holds
  // them) — the app converts its own display URLs before they get here.
  if (isWebRawUrl(s)) return null;
  if (HTTP_URL.test(s)) return { src: s };
  if (/^(?:data|blob|file):/i.test(s)) return null;

  let fromScheme = false;
  if (s.slice(0, RESOURCE_SCHEME.length).toLowerCase() === RESOURCE_SCHEME) {
    fromScheme = true;
    s = s.slice(RESOURCE_SCHEME.length);
    try { s = decodeURIComponent(s); } catch { /* legacy paths with a stray % — keep raw */ }
  }
  const p = normSlashes(s).replace(/^\.\//, '');
  const seg = p.indexOf('/resources/');
  if (seg >= 0) {
    const rel = p.slice(seg + 1);
    return hasTraversal(rel) ? null : { src: rel };
  }
  if (fromScheme || isAbsolutePath(p)) {
    // Machine-local path with no resources/ segment — cannot be made portable.
    return null;
  }
  const rel = p.replace(/^\/+/, '');
  if (!rel || hasTraversal(rel)) return null;
  if (rel.startsWith('resources/')) return { src: rel };
  // Allowed (it may still resolve via the workspace) but flagged so callers
  // can tell the agent it will not be served by hillnote-resource://.
  return { src: rel, warn: 'src-outside-resources' };
}

// Workspace-relative only. A leading `/` is read as "workspace root" (agents
// write `/documents/x.md`), but a drive letter (`C:/…`) is unambiguously a
// machine path that can never resolve elsewhere — as unusable as an empty one.
function toDocPath(raw) {
  const p = normSlashes(str(raw)).trim().replace(/^\.\//, '');
  if (/^[a-zA-Z]:\//.test(p)) return null;
  const rel = p.replace(/^\/+/, '');
  if (!rel || hasTraversal(rel)) return null;
  return rel;
}

// ---- video -------------------------------------------------------------------

/**
 * Strict provider/id extraction. Returns { provider, videoId } or null.
 * Accepts youtube watch/embed/shorts/live/v/youtu.be and vimeo.com/<id>,
 * player.vimeo.com/video/<id>, vimeo.com/channels/x/<id>.
 */
export function parseVideoUrl(url) {
  if (typeof url !== 'string') return null;
  const s = url.trim();
  if (!s) return null;
  for (const re of YOUTUBE_URL_PATTERNS) {
    const m = s.match(re);
    if (m && YOUTUBE_ID.test(m[1])) return { provider: 'youtube', videoId: m[1] };
  }
  const v = s.match(VIMEO_URL_PATTERN);
  if (v && VIMEO_ID.test(v[1])) return { provider: 'vimeo', videoId: v[1] };
  return null;
}

/** Canonical watch URL for a provider/id pair (what gets stored when only ids were given). */
export function videoWatchUrl(provider, videoId) {
  if (provider === 'youtube') return `https://www.youtube.com/watch?v=${videoId}`;
  if (provider === 'vimeo') return `https://vimeo.com/${videoId}`;
  return '';
}

function resolveVideo(spec) {
  const parsed = parseVideoUrl(spec.url);
  if (parsed) {
    return { ...parsed, url: spec.url.trim() };
  }
  const provider = oneOf(spec.provider, VIDEO_PROVIDERS, null);
  const videoId = str(spec.videoId).trim();
  if (provider === 'youtube' && YOUTUBE_ID.test(videoId)) return { provider, videoId, url: videoWatchUrl(provider, videoId) };
  if (provider === 'vimeo' && VIMEO_ID.test(videoId)) return { provider, videoId, url: videoWatchUrl(provider, videoId) };
  return null;
}

// ---- items -------------------------------------------------------------------

/**
 * Validate + canonicalize one item spec. Returns null when the type is unknown
 * or a required field is unusable (image without a portable src, video with
 * no resolvable id, link without an http(s) url, doc without a path, swatch
 * without a hex). Unknown fields are preserved; known fields are coerced or
 * removed. `__warn` (non-persisted) flags soft problems for the caller.
 *
 * opts.freshId — ignore any incoming id (tools that assign ids themselves).
 */
export function normalizeItem(spec, opts = {}) {
  if (!isObj(spec)) return null;
  const type = typeof spec.type === 'string' ? spec.type.trim() : '';
  if (!ITEM_TYPES.includes(type)) return null;
  const d = ITEM_DEFAULTS[type];

  const item = { ...spec };
  for (const k of Object.keys(item)) if (k.startsWith('__')) delete item[k];
  item.id = (!opts.freshId && idOf(spec.id)) || newId();
  item.type = type;
  item.x = coord(spec.x, 0);
  item.y = coord(spec.y, 0);
  item.w = size(spec.w, d.w);
  item.h = size(spec.h, d.h);

  switch (type) {
    case 'image': {
      const portable = toPortableImageSrc(spec.src);
      if (!portable) return null;
      item.src = portable.src;
      if (portable.warn) item.__warn = portable.warn;
      item.fit = oneOf(spec.fit, FIT_MODES, d.fit);
      setOpt(item, 'caption', str(spec.caption).trim());
      break;
    }
    case 'doc': {
      const p = toDocPath(spec.path);
      if (!p) return null;
      item.path = p;
      item.expanded = bool(spec.expanded, d.expanded);
      item.previewHeight = roundInt(clamp(num(spec.previewHeight, d.previewHeight), 40, 4000));
      setOpt(item, 'color', oneOf(spec.color, TINT_KEYS, undefined));
      break;
    }
    case 'video': {
      const v = resolveVideo(spec);
      if (!v) return null;
      item.provider = v.provider;
      item.videoId = v.videoId;
      item.url = v.url;
      setOpt(item, 'title', str(spec.title).trim());
      break;
    }
    case 'text': {
      item.text = str(spec.text);
      item.fontSize = roundInt(clamp(num(spec.fontSize, d.fontSize), 8, 200));
      item.align = oneOf(spec.align, TEXT_ALIGNS, d.align);
      setOpt(item, 'color', toHex(spec.color) ?? undefined);
      setOpt(item, 'tint', oneOf(spec.tint, TINT_KEYS, undefined));
      break;
    }
    case 'link': {
      const url = str(spec.url).trim();
      if (!HTTP_URL.test(url)) return null;
      item.url = url;
      setOpt(item, 'title', str(spec.title).trim());
      // OpenGraph preview (filled by the app when omitted): a short blurb and
      // an http(s) picture. Anything that is not a web URL is dropped.
      setOpt(item, 'description', str(spec.description).trim().slice(0, 300));
      const image = str(spec.image).trim();
      setOpt(item, 'image', HTTP_URL.test(image) ? image : undefined);
      break;
    }
    case 'swatch': {
      const hex = toHex(spec.hex);
      if (!hex) return null;
      item.hex = hex;
      setOpt(item, 'label', str(spec.label).trim());
      break;
    }
    case 'frame': {
      item.title = str(spec.title).trim();
      // Frames accept a tint key or a raw hex — both resolve in the renderer.
      setOpt(item, 'color', oneOf(spec.color, TINT_KEYS, null) ?? toHex(spec.color) ?? undefined);
      break;
    }
    case 'shape': {
      item.kind = oneOf(spec.kind, SHAPE_KINDS, d.kind);
      // A tint key adapts to dark mode; a hex stays exactly as given.
      const paint = (value, fallback) => (value === 'transparent' ? 'transparent' : (oneOf(value, TINT_KEYS, null) ?? toHex(value) ?? fallback));
      item.fill = paint(spec.fill, d.fill);
      item.stroke = paint(spec.stroke, d.stroke);
      item.strokeWidth = roundInt(clamp(num(spec.strokeWidth, d.strokeWidth), 0, 40));
      const radius = num(spec.radius, NaN);
      setOpt(item, 'radius', Number.isFinite(radius) ? roundInt(clamp(radius, 0, 1000)) : undefined);
      // The label and its styling exist only while there is a label.
      const label = str(spec.text);
      if (label.trim()) {
        item.text = label;
        const fontSize = num(spec.fontSize, NaN);
        setOpt(item, 'fontSize', Number.isFinite(fontSize) ? roundInt(clamp(fontSize, 8, 200)) : undefined);
        setOpt(item, 'align', oneOf(spec.align, TEXT_ALIGNS, undefined));
        setOpt(item, 'color', toHex(spec.color) ?? undefined);
      } else {
        for (const key of ['text', 'fontSize', 'align', 'color']) delete item[key];
      }
      break;
    }
    case 'sticky': {
      // A sticky note is always a coloured card: `color` is a tint key and
      // falls back to the yellow default (never "none", unlike a text tint).
      item.text = str(spec.text);
      item.fontSize = roundInt(clamp(num(spec.fontSize, d.fontSize), 8, 200));
      item.align = oneOf(spec.align, TEXT_ALIGNS, d.align);
      item.color = oneOf(spec.color, TINT_KEYS, d.color);
      break;
    }
    default:
      return null;
  }

  item.locked = bool(spec.locked, COMMON_DEFAULTS.locked);
  item.opacity = toOpacity(spec.opacity);
  return item;
}

// Unknown types survive as long as they have a usable rect, so a newer
// writer's items are moved/deleted but never silently lost by this reader.
function keepUnknownItem(spec) {
  if (!isObj(spec)) return null;
  const type = typeof spec.type === 'string' ? spec.type.trim() : '';
  if (!type) return null;
  const item = { ...spec };
  for (const k of Object.keys(item)) if (k.startsWith('__')) delete item[k];
  item.id = idOf(spec.id) || newId();
  item.type = type;
  item.x = coord(spec.x, 0);
  item.y = coord(spec.y, 0);
  item.w = size(spec.w, UNKNOWN_TYPE_SIZE.w);
  item.h = size(spec.h, UNKNOWN_TYPE_SIZE.h);
  item.locked = bool(spec.locked, COMMON_DEFAULTS.locked);
  item.opacity = toOpacity(spec.opacity);
  return item;
}

// ---- patches -------------------------------------------------------------------

// The only fields a patch may touch on an item whose type this version does
// not know: its other fields are opaque and must round-trip verbatim.
const UNKNOWN_TYPE_PATCH_KEYS = Object.freeze(['x', 'y', 'w', 'h', 'locked', 'opacity']);

// Reasons applyItemPatch reports (English, LLM-facing — never rendered in the UI).
export const PATCH_TYPE_WARNING = 'type cannot be changed — remove and re-add'; // i18n-ignore — LLM-facing
export const PATCH_LOCKED_ERROR = 'item is locked'; // i18n-ignore — LLM-facing

/**
 * Best-effort English explanation of why normalizeItem rejected a spec.
 * Shared by the MCP servers and the in-app tools so an agent reads the same
 * reason whichever surface dropped the item. Never throws.
 */
export function describeInvalidItem(spec) {
  // i18n-ignore-next — LLM-facing reasons, never rendered in the UI
  if (!isObj(spec)) return 'not an object';
  const type = typeof spec.type === 'string' ? spec.type.trim() : '';
  if (!ITEM_TYPES.includes(type)) return `unknown type "${spec.type}" (expected one of ${ITEM_TYPES.join(', ')})`;
  switch (type) {
    case 'image': return 'src must be "resources/images/<board>/<file>" or an https:// URL (never data:, blob:, hillnote-resource://, a /api/web/ws/… raw URL or an absolute path)';
    case 'video': return 'url must be a YouTube or Vimeo video URL (or pass provider + videoId)';
    case 'link': return 'url must be an http(s) URL';
    case 'doc': return 'path must be a non-empty workspace-relative document path without ".." or a drive letter';
    case 'swatch': return 'hex must be a #rrggbb colour';
    default: return 'invalid item spec';
  }
}

/**
 * Patch one existing (sanitized) item in place — the shared engine behind
 * update_moodboard_items in the app, both MCP servers and the plugin adapter.
 * Returns { item, warnings } on success or { error } when nothing may change:
 *
 *   - `merged = { ...existing, ...patch }` with `id`/`type` and `__*` keys of
 *     the patch ignored and every key whose patch value is `null` DELETED
 *     (that is how an optional field such as caption/title/label/color/tint/
 *     radius/description/image is removed; a required one removed this way
 *     fails validation).
 *   - Known types go through normalizeItem, so a patch that leaves the item
 *     invalid (image src no longer portable, link url not http(s), swatch hex
 *     bad…) is refused with describeInvalidItem's reason and the existing
 *     item is untouched. The id is always the existing one.
 *   - Unknown types (preserved by sanitizeBoard) accept only x/y/w/h/locked/
 *     opacity, coerced the same way; everything else stays verbatim and the
 *     ignored keys are reported as a warning.
 *   - A `type` in the patch is never applied: it is a warning when other
 *     fields change, and the error when it is all the patch asked for.
 *   - A locked item is refused ('item is locked') unless the patch itself
 *     sets `locked: false`, in which case the whole patch applies.
 */
export function applyItemPatch(existing, patch) {
  if (!isObj(existing) || !isObj(patch)) return { error: 'not an object' }; // i18n-ignore — LLM-facing
  const type = typeof existing.type === 'string' ? existing.type.trim() : '';
  if (!type) return { error: describeInvalidItem(existing) };

  const unlocks = patch.locked !== undefined && patch.locked !== null && bool(patch.locked, true) === false;
  if (existing.locked === true && !unlocks) return { error: PATCH_LOCKED_ERROR };

  const known = ITEM_TYPES.includes(type);
  const warnings = [];
  const ignored = [];
  const merged = { ...existing };
  let applied = 0;
  for (const k of Object.keys(patch)) {
    if (k === 'id' || k.startsWith('__')) continue;
    if (k === 'type') {
      const t = typeof patch.type === 'string' ? patch.type.trim() : patch.type;
      if (t !== undefined && t !== null && t !== type) warnings.push(PATCH_TYPE_WARNING);
      continue;
    }
    if (!known && !UNKNOWN_TYPE_PATCH_KEYS.includes(k)) { ignored.push(k); continue; }
    if (patch[k] === null) delete merged[k];
    else merged[k] = patch[k];
    applied += 1;
  }
  if (ignored.length) {
    warnings.push(`unknown type "${type}": only ${UNKNOWN_TYPE_PATCH_KEYS.join(', ')} can be changed (ignored: ${ignored.join(', ')})`); // i18n-ignore — LLM-facing
  }
  if (!applied) {
    if (warnings.length) return { error: warnings[0] };
    return { error: 'nothing to change' }; // i18n-ignore — LLM-facing
  }

  if (type === 'video') {
    // provider/videoId and url derive from each other and resolveVideo tries
    // the url first: a patch that sets one side must not let the stale other
    // side win, or a new id pair would be ignored and a bad url would
    // silently fall back to the old video.
    const setsUrl = 'url' in patch && patch.url !== null;
    const setsIds = ('provider' in patch && patch.provider !== null) || ('videoId' in patch && patch.videoId !== null);
    if (setsUrl && !setsIds) { delete merged.provider; delete merged.videoId; }
    else if (setsIds && !setsUrl) delete merged.url;
  }

  if (!known) {
    const item = { ...existing };
    item.x = coord(merged.x, existing.x);
    item.y = coord(merged.y, existing.y);
    item.w = size(merged.w, existing.w);
    item.h = size(merged.h, existing.h);
    item.locked = bool(merged.locked, existing.locked);
    item.opacity = toOpacity(merged.opacity);
    return { item, warnings };
  }

  const item = normalizeItem(merged);
  if (!item) return { error: describeInvalidItem(merged) };
  item.id = existing.id;
  return { item, warnings };
}

// ---- connectors ----------------------------------------------------------------

// Item refs go through idOf so a numeric ref matches a numeric item id the
// same way (both become strings); `#<index>` aliases resolve via aliasMap.
function resolveItemRef(ref, ids, aliasMap) {
  const s = idOf(ref);
  if (!s) return null;
  const id = s.startsWith('#') ? resolveAlias(s, aliasMap) : s;
  return id && ids.has(id) ? id : null;
}

function normalizeEndpoint(ref, ids, aliasMap) {
  if (typeof ref === 'string' || typeof ref === 'number') {
    const id = resolveItemRef(ref, ids, aliasMap);
    return id ? { item: id, side: 'auto' } : null;
  }
  if (!isObj(ref)) return null;
  if (ref.item !== undefined && ref.item !== null) {
    const id = resolveItemRef(ref.item, ids, aliasMap);
    if (!id) return null;
    return { item: id, side: oneOf(ref.side, CONNECTOR_SIDES, 'auto') };
  }
  const x = num(ref.x, NaN);
  const y = num(ref.y, NaN);
  if (Number.isFinite(x) && Number.isFinite(y)) return { x: coord(x), y: coord(y) };
  return null;
}

function normalizeStyle(raw) {
  const s = isObj(raw) ? raw : {};
  return {
    color: toHex(s.color) ?? CONNECTOR_STYLE_DEFAULTS.color,
    width: roundInt(clamp(num(s.width, CONNECTOR_STYLE_DEFAULTS.width), 1, 12)),
    dash: oneOf(s.dash, CONNECTOR_DASHES, CONNECTOR_STYLE_DEFAULTS.dash),
    start: oneOf(s.start, CONNECTOR_ENDS, CONNECTOR_STYLE_DEFAULTS.start),
    end: oneOf(s.end, CONNECTOR_ENDS, CONNECTOR_STYLE_DEFAULTS.end),
    curve: oneOf(s.curve, CONNECTOR_CURVES, CONNECTOR_STYLE_DEFAULTS.curve),
  };
}

/**
 * Validate + canonicalize a connector. `from`/`to` may be an id string, a
 * `#<index>` alias resolved through aliasMap (index → id; Map, array or
 * object), `{ item, side? }` or a free point `{ x, y }`. Returns null when an
 * attached endpoint does not resolve into knownIds (Set or array) or both
 * ends attach to the same item.
 */
export function normalizeConnector(spec, knownIds, aliasMap) {
  if (!isObj(spec)) return null;
  const ids = toIdSet(knownIds);
  const from = normalizeEndpoint(spec.from, ids, aliasMap);
  const to = normalizeEndpoint(spec.to, ids, aliasMap);
  if (!from || !to) return null;
  if (from.item && from.item === to.item) return null;

  const conn = { ...spec };
  for (const k of Object.keys(conn)) if (k.startsWith('__')) delete conn[k];
  conn.id = idOf(spec.id) || newId();
  conn.from = from;
  conn.to = to;
  conn.style = normalizeStyle(spec.style);
  setOpt(conn, 'label', str(spec.label).trim());
  return conn;
}

// ---- strokes -------------------------------------------------------------------

function normalizeStroke(spec) {
  if (!isObj(spec) || !Array.isArray(spec.points)) return null;
  const points = [];
  for (const p of spec.points) {
    if (points.length >= MAX_STROKE_POINTS) break;
    if (!Array.isArray(p)) continue;
    const x = num(p[0], NaN);
    const y = num(p[1], NaN);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    points.push([round1(clamp(x, -COORD_LIMIT, COORD_LIMIT)), round1(clamp(y, -COORD_LIMIT, COORD_LIMIT))]);
  }
  if (points.length < 2) return null;

  const stroke = { ...spec };
  for (const k of Object.keys(stroke)) if (k.startsWith('__')) delete stroke[k];
  stroke.id = idOf(spec.id) || newId();
  stroke.color = toHex(spec.color) ?? STROKE_DEFAULTS.color;
  stroke.width = roundInt(clamp(num(spec.width, STROKE_DEFAULTS.width), 1, 40));
  stroke.opacity = toOpacity(spec.opacity);
  stroke.points = points;
  return stroke;
}

// ---- board -----------------------------------------------------------------------

function normalizeSettings(raw) {
  const b = isObj(raw) ? raw : {};
  const grid = isObj(b.grid) ? b.grid : {};
  const bg = oneOf(b.bg, BG_KEYS, null) ?? toHex(b.bg) ?? 'default';
  return {
    bg,
    texture: oneOf(b.texture, TEXTURES, 'dots'),
    grid: {
      size: roundInt(clamp(num(grid.size, DEFAULT_GRID_SIZE), 4, 400)),
      snap: bool(grid.snap, false),
    },
    // View-only lock: the app refuses every structural edit (move/resize/add/
    // delete/draw) while set, and the MCP tools refuse to write. Persisted so
    // the lock travels with the file and survives reloads.
    locked: bool(b.locked, false),
  };
}

function normalizeViewport(raw) {
  const v = isObj(raw) ? raw : {};
  return {
    x: coord(v.x, 0),
    y: coord(v.y, 0),
    zoom: round3(clamp(num(v.zoom, 1), ZOOM_MIN, ZOOM_MAX)),
  };
}

function normalizeVersion(v) {
  const n = num(v, MOODBOARD_VERSION);
  return Math.max(MOODBOARD_VERSION, Math.floor(n));
}

/** The canonical empty board (fresh object every call — callers mutate). */
export function emptyBoard() {
  return {
    type: 'moodboard',
    version: MOODBOARD_VERSION,
    board: { bg: 'default', texture: 'dots', grid: { size: DEFAULT_GRID_SIZE, snap: false }, locked: false },
    viewport: { x: 0, y: 0, zoom: 1 },
    items: [],
    connectors: [],
    strokes: [],
  };
}

/**
 * Coerce anything JSON-shaped into the canonical board. Idempotent. Keeps
 * existing ids (later duplicates get a fresh id — React keys and connector
 * targets must be unambiguous; connectors keep pointing at the first).
 * Drops: items of known type that fail normalizeItem, unknown-type items
 * without a usable rect, connectors with unresolved endpoints, strokes with
 * fewer than 2 valid points. Never throws.
 */
export function sanitizeBoard(raw) {
  const src = isObj(raw) ? raw : {};
  const out = emptyBoard();

  for (const k of Object.keys(src)) {
    if (!KNOWN_TOP_KEYS.has(k) && !k.startsWith('__')) out[k] = src[k];
  }
  out.version = normalizeVersion(src.version);
  out.board = normalizeSettings(src.board);
  out.viewport = normalizeViewport(src.viewport);

  const seenItems = new Set();
  const items = [];
  const rawItems = Array.isArray(src.items) ? src.items : [];
  for (const spec of rawItems) {
    const known = isObj(spec) && ITEM_TYPES.includes(spec.type);
    const item = known ? normalizeItem(spec) : keepUnknownItem(spec);
    if (!item) {
      if (isObj(spec)) console.warn('[moodboardParser] dropping invalid item', spec.type, spec.id); // i18n-ignore — developer log
      continue;
    }
    if (seenItems.has(item.id)) item.id = newId();
    seenItems.add(item.id);
    items.push(item);
  }
  out.items = items;

  const seenConns = new Set();
  const connectors = [];
  const rawConns = Array.isArray(src.connectors) ? src.connectors : [];
  for (const spec of rawConns) {
    const conn = normalizeConnector(spec, seenItems);
    if (!conn) {
      if (isObj(spec)) console.warn('[moodboardParser] dropping connector with unresolved endpoint', spec.id); // i18n-ignore — developer log
      continue;
    }
    if (seenConns.has(conn.id)) conn.id = newId();
    seenConns.add(conn.id);
    connectors.push(conn);
  }
  out.connectors = connectors;

  const seenStrokes = new Set();
  const strokes = [];
  const rawStrokes = Array.isArray(src.strokes) ? src.strokes : [];
  for (const spec of rawStrokes) {
    const stroke = normalizeStroke(spec);
    if (!stroke) continue;
    if (seenStrokes.has(stroke.id)) stroke.id = newId();
    seenStrokes.add(stroke.id);
    strokes.push(stroke);
  }
  out.strokes = strokes;

  return out;
}

// ---- parse -------------------------------------------------------------------------

/**
 * Parse a .moodboard.md string. Never throws.
 *   { board, ok: true,  reason: 'ok' }            fence parsed and sanitized
 *   { board, ok: true,  reason: 'empty' }         blank / frontmatter-only / empty fence → emptyBoard()
 *   { board, ok: false, reason: 'no-fence' }      content present but no ```moodboard fence → emptyBoard()
 *   { board, ok: false, reason: 'invalid-json' }  fence present, JSON unusable → emptyBoard()
 * Hosts keep their last good board when ok is false and the content is non-blank.
 */
export function parseMoodboard(markdown) {
  if (typeof markdown !== 'string' || !markdown.trim()) {
    return { board: emptyBoard(), ok: true, reason: 'empty' };
  }
  const body = markdown.replace(FRONTMATTER_REGEX, '');
  if (!body.trim()) {
    return { board: emptyBoard(), ok: true, reason: 'empty' };
  }
  const match = markdown.match(FENCE_REGEX);
  if (!match) {
    return { board: emptyBoard(), ok: false, reason: 'no-fence' };
  }
  const json = match[1].trim();
  if (!json) {
    return { board: emptyBoard(), ok: true, reason: 'empty' };
  }
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { board: emptyBoard(), ok: false, reason: 'invalid-json' };
  }
  if (!isObj(parsed)) {
    return { board: emptyBoard(), ok: false, reason: 'invalid-json' };
  }
  return { board: sanitizeBoard(parsed), ok: true, reason: 'ok' };
}

// ---- serialize ---------------------------------------------------------------------

function roundField(key, value) {
  if (typeof value !== 'number') return value;
  if (INT_FIELDS.has(key)) return roundInt(value);
  if (key === 'opacity') return round2(value);
  return value;
}

// Ordered, default-stripped, rounded copy of one item as a JSON line.
function itemLine(item) {
  if (!isObj(item)) return null;
  const type = typeof item.type === 'string' ? item.type : '';
  const defaults = ITEM_DEFAULTS[type] || {};
  const typeFields = TYPE_FIELDS[type] || [];
  const ordered = [...COMMON_FIRST, ...typeFields, ...COMMON_LAST];
  const orderedSet = new Set(ordered);
  const keys = [...ordered, ...Object.keys(item).filter((k) => !orderedSet.has(k))];

  const out = {};
  for (const k of keys) {
    if (k.startsWith('__')) continue;
    let v = item[k];
    if (v === undefined || typeof v === 'function') continue;
    // Round only the fields this type owns: an unknown field that happens to
    // be called `radius` or `fontSize` was preserved verbatim by sanitizeBoard,
    // and rounding it here would break the serialize→parse deep-equal.
    if (orderedSet.has(k)) v = roundField(k, v);
    if (!ALWAYS_EMIT.has(k)) {
      if (k in defaults && v === defaults[k]) continue;
      if (k in COMMON_DEFAULTS && v === COMMON_DEFAULTS[k]) continue;
      // Optional typed strings (caption/title/label/color…) are absent in the
      // canonical form, so an empty one is noise. Unknown fields are not ours to judge.
      if (v === '' && typeFields.includes(k)) continue;
    }
    out[k] = v;
  }
  return JSON.stringify(out);
}

function endpointOut(ep) {
  if (!isObj(ep)) return ep;
  if (typeof ep.item === 'string') {
    return ep.side && ep.side !== 'auto' ? { item: ep.item, side: ep.side } : { item: ep.item };
  }
  return { x: roundInt(num(ep.x, 0)), y: roundInt(num(ep.y, 0)) };
}

function connectorLine(conn) {
  if (!isObj(conn)) return null;
  const out = {};
  const known = new Set(['id', 'from', 'to', 'style', 'label']);
  out.id = conn.id;
  out.from = endpointOut(conn.from);
  out.to = endpointOut(conn.to);
  if (isObj(conn.style)) {
    const style = {};
    for (const k of ['color', 'width', 'dash', 'start', 'end', 'curve']) {
      const v = roundField(k, conn.style[k]);
      if (v !== undefined && v !== CONNECTOR_STYLE_DEFAULTS[k]) style[k] = v;
    }
    if (Object.keys(style).length) out.style = style;
  }
  if (typeof conn.label === 'string' && conn.label !== '') out.label = conn.label;
  for (const k of Object.keys(conn)) {
    if (!known.has(k) && !k.startsWith('__') && conn[k] !== undefined) out[k] = conn[k];
  }
  return JSON.stringify(out);
}

function strokeLine(stroke) {
  if (!isObj(stroke) || !Array.isArray(stroke.points)) return null;
  const out = { id: stroke.id, color: stroke.color };
  const width = roundField('width', stroke.width);
  if (width !== undefined) out.width = width;
  const opacity = roundField('opacity', stroke.opacity);
  if (opacity !== undefined && opacity !== STROKE_DEFAULTS.opacity) out.opacity = opacity;
  const known = new Set(['id', 'color', 'width', 'opacity', 'points']);
  for (const k of Object.keys(stroke)) {
    if (!known.has(k) && !k.startsWith('__') && stroke[k] !== undefined) out[k] = stroke[k];
  }
  out.points = stroke.points
    .filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]))
    .map((p) => [round1(p[0]), round1(p[1])]);
  return JSON.stringify(out);
}

function arrayBlock(name, rows) {
  const lines = rows.filter((l) => l !== null);
  if (!lines.length) return `  "${name}": []`;
  return `  "${name}": [\n    ${lines.join(',\n    ')}\n  ]`;
}

/**
 * Write the markdown file: frontmatter + fence. Inside the fence a custom
 * writer emits top-level scalars/objects on their own lines and ONE JSON
 * object per line for items/connectors/strokes, so a 300-item board stays
 * diffable line-by-line and no line grows without bound. Rects are rounded
 * to integers, stroke points to 1 decimal, opacity to 2 decimals; defaults
 * are stripped; unknown keys are preserved; `version` never downgrades.
 * The output re-parses to a deep-equal board when `data` is sanitized.
 */
export function serializeMoodboard(data) {
  const d = isObj(data) ? data : {};
  const board = normalizeSettings(d.board);
  const viewport = normalizeViewport(d.viewport);
  const version = normalizeVersion(d.version);

  const lines = [
    '{',
    '  "type": "moodboard",',
    `  "version": ${version},`,
    `  "board": ${JSON.stringify(board)},`,
    `  "viewport": ${JSON.stringify(viewport)},`,
    arrayBlock('items', (Array.isArray(d.items) ? d.items : []).map(itemLine)) + ',',
    arrayBlock('connectors', (Array.isArray(d.connectors) ? d.connectors : []).map(connectorLine)) + ',',
    arrayBlock('strokes', (Array.isArray(d.strokes) ? d.strokes : []).map(strokeLine)),
  ];
  for (const k of Object.keys(d)) {
    if (KNOWN_TOP_KEYS.has(k) || k.startsWith('__')) continue;
    // Functions/symbols/undefined stringify to undefined, which would leave
    // `"k": undefined` in the fence and corrupt the file — skip them.
    const json = JSON.stringify(d[k]);
    if (json === undefined) continue;
    lines[lines.length - 1] += ',';
    lines.push(`  ${JSON.stringify(k)}: ${json}`);
  }
  lines.push('}');

  return `---
type: moodboard
---

\`\`\`moodboard
${lines.join('\n')}
\`\`\`
`;
}

/**
 * Default content for a new file. `name` is unused — API parity with
 * canvasParser.getDefaultCanvasContent / slides so creation sites can call
 * all three the same way.
 */
export function getDefaultMoodboardContent(name) {
  void name;
  return serializeMoodboard(emptyBoard());
}

// ---- summary (LLM-facing) --------------------------------------------------------------

// i18n-ignore — everything below is English prose for model context, never rendered in the UI.
const TYPE_NOUNS = Object.freeze({
  image: ['image', 'images'],
  doc: ['document', 'documents'],
  video: ['video', 'videos'],
  text: ['text note', 'text notes'],
  link: ['link', 'links'],
  swatch: ['swatch', 'swatches'],
  frame: ['frame', 'frames'],
  shape: ['shape', 'shapes'],
  sticky: ['sticky note', 'sticky notes'],
});
const SUMMARY_ITEM_CAP = 60;
const LABEL_MAX = 60;

const plural = (n, [one, many]) => `${n} ${n === 1 ? one : many}`;

function truncate(s, max = LABEL_MAX) {
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function itemLabel(item) {
  switch (item.type) {
    case 'image': return item.src || '';
    case 'doc': return item.path || '';
    case 'video': return item.title || item.url || `${item.provider}:${item.videoId}`;
    case 'text': return item.text || '';
    case 'link': return item.title ? `${item.title} <${item.url}>` : item.url || '';
    case 'swatch': return item.label ? `${item.hex} ${item.label}` : item.hex || '';
    case 'frame': return item.title || '';
    case 'shape': return item.text || [item.kind, item.fill !== 'transparent' ? item.fill : ''].filter(Boolean).join(' ');
    case 'sticky': return item.text || '';
    default: return '';
  }
}

/**
 * Compact English description for chat context / MCP reads — never raw JSON.
 * Example: 'Moodboard: 12 items (5 images, 3 documents, 2 links, 1 video,
 * 1 frame "Inspiration"), 4 connectors, 2 pen strokes. Background: paper,
 * texture dots.' followed by one line per item (capped).
 */
export function summarizeMoodboard(data) {
  const b = isObj(data) ? data : emptyBoard();
  const items = Array.isArray(b.items) ? b.items.filter(isObj) : [];
  const connectors = Array.isArray(b.connectors) ? b.connectors.length : 0;
  const strokes = Array.isArray(b.strokes) ? b.strokes.length : 0;
  const settings = normalizeSettings(b.board);

  const counts = new Map();
  for (const it of items) counts.set(it.type, (counts.get(it.type) || 0) + 1);
  const parts = [];
  // Known types first in schema order, then unknown types as they appear.
  const order = [...ITEM_TYPES, ...[...counts.keys()].filter((t) => !ITEM_TYPES.includes(t))];
  for (const type of order) {
    const n = counts.get(type);
    if (!n) continue;
    let part = TYPE_NOUNS[type] ? plural(n, TYPE_NOUNS[type]) : `${n} "${type}"`;
    if (type === 'frame') {
      const titles = items.filter((i) => i.type === 'frame' && i.title).slice(0, 3).map((i) => `"${truncate(i.title, 30)}"`);
      if (titles.length) part += ` ${titles.join(', ')}`;
    }
    parts.push(part);
  }

  const head = items.length
    ? `Moodboard: ${plural(items.length, ['item', 'items'])} (${parts.join(', ')}), ${plural(connectors, ['connector', 'connectors'])}, ${plural(strokes, ['pen stroke', 'pen strokes'])}.`
    : `Moodboard: empty (no items), ${plural(connectors, ['connector', 'connectors'])}, ${plural(strokes, ['pen stroke', 'pen strokes'])}.`;
  const bg = ` Background: ${settings.bg}, texture ${settings.texture}.${settings.locked ? ' LOCKED (view-only): edits are refused until the user unlocks the board.' : ''}`;

  const lines = [head + bg];
  if (items.length) {
    lines.push('Items (type id "label" at x,y size wxh):');
    for (const it of items.slice(0, SUMMARY_ITEM_CAP)) {
      const label = truncate(itemLabel(it));
      const flags = [it.locked ? 'locked' : '', it.type === 'doc' && it.expanded ? 'expanded' : '', it.type === 'sticky' ? it.color : ''].filter(Boolean);
      lines.push(`- ${it.type} ${it.id}${label ? ` "${label}"` : ''} at ${it.x},${it.y} size ${it.w}x${it.h}${flags.length ? ` [${flags.join(', ')}]` : ''}`);
    }
    if (items.length > SUMMARY_ITEM_CAP) lines.push(`...and ${items.length - SUMMARY_ITEM_CAP} more`);
  }
  return lines.join('\n');
}
