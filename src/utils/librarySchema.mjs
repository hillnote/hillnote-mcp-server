/**
 * AUTO-GENERATED ESM PORT of HillnoteApp/src/lib/librarySchema.js — do not edit.
 * Regenerate with `node scripts/sync-library-schema.js` (HillnoteApp); the check
 * in `npm run lint` fails on drift. Edit the canonical CommonJS module and rerun.
 *
 * Byte-identical copies (kept in sync by scripts/check-library-copies.js):
 *   - HillnoteApp/mcp-server/src/utils/librarySchema.mjs
 *   - Accessory modules/hillnote-mcp-server/src/utils/librarySchema.mjs
 */

import Papa from 'papaparse';
import yaml from 'js-yaml';
import matter from 'gray-matter';

// Lazy in-function require() calls in the canonical module are served by a
// CommonJS require bound to this file.
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
// Library — shared schema module (CommonJS, environment-neutral).
//
// Single source of truth for the on-disk Library format described in
// reference/LIBRARY.md: ids, hashes, frontmatter, CSV manifests, generated
// markdown, citations, FTS query construction and the SQLite schema.
//
// Required from main.js, worker_threads, renderer code and (byte-identical
// ports) the MCP servers — so: no Electron, React, window or fs at module
// scope. Only Node built-ins (lazily, behind feature detection) plus
// 'papaparse', 'js-yaml' and 'gray-matter'.
//
// Everything here is deterministic: the same inputs always produce the same
// bytes, so derived files regenerate byte-identically on every machine.

// (import Papa — hoisted to the top of this generated module)
// (import yaml — hoisted to the top of this generated module)
// (import matter — hoisted to the top of this generated module)

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const LIBRARY_MARKER = 'library.json';
const VOLUME_MARKER = 'volume.json';
const SECTIONS_DIR = 'sections';
const SECTIONS_CSV = 'sections.csv';
const PAGES_CSV = 'pages.csv';
const FIGURES_CSV = 'figures.csv';
const SUMMARIES_CSV = 'summaries.csv';
const OUTLINE_MD = 'outline.md';
// Playbooks (reference/LIBRARY.md §1.10) — a sibling of the volume folders,
// holding no marker file, so listVolumes/findLibraryFolders never mistake it
// for one and the registry walk (which skips every directory inside a library)
// never registers what is in it.
const PLAYBOOKS_DIR = 'playbooks';

const SECTION_ID_RE = /^s-[a-z0-9]{8}$/;
const LIBRARY_ID_RE = /^lib-[a-z0-9]{8}$/;
const VOLUME_ID_RE = /^vol-[a-z0-9]{8}$/;
const UNIT_ID_RE = /^u-[a-z0-9]{8}$/;
const PLAYBOOK_ID_RE = /^pb-[a-z0-9]{8}$/;

const SECTIONS_CSV_COLUMNS = [
  'id', 'order', 'level', 'parent', 'title', 'file', 'pageStart', 'pageEnd',
  'printedStart', 'printedEnd', 'words', 'chars', 'childCount', 'figureCount',
  'ocr', 'retired', 'hash', 'ingestHash', 'edited', 'keywords',
];
const PAGES_CSV_COLUMNS = ['page', 'printed', 'section', 'prefix'];
const FIGURES_CSV_COLUMNS = [
  'id', 'section', 'page', 'file', 'width', 'height', 'source', 'caption',
  'ocrText', 'hash', 'updatedAt',
];
const SUMMARIES_CSV_COLUMNS = ['id', 'hash', 'model', 'updatedAt', 'summary'];

const DEFAULT_SECTIONING = { targetWords: 800, maxWords: 2500, minWords: 120 };

const LIMITS = {
  maxPages: 3000,
  maxSections: 5000,
  zipMaxCompressedBytes: 1024 * 1024 * 1024,
  zipMaxEntries: 200000,
  zipMaxUncompressedBytes: 8 * 1024 * 1024 * 1024,
  // Per-entry cap for streamed extraction: nothing in a library export
  // (sections, CSVs, images, ≤ 100 MB originals) legitimately exceeds it, and
  // a zip-bomb entry is refused the moment its inflated bytes cross it.
  zipMaxEntryBytes: 256 * 1024 * 1024,
};

const DEFAULT_LIBRARY_SETTINGS = {
  embeddings: 'lazy',
  // 'off' | 'local' | 'any' (renderer settingsManager.LIBRARY_SUMMARIES_MODES;
  // legacy 'on' reads as 'local'). 'off' is the only value main compares.
  summaries: 'local',
  extractFigures: true,
  ocrScannedPages: true,
  captionFigures: true,
};

const CARD_CONTENTS_NOTE = 'Sections: agents use get_library_section; humans open the links.';
const MAX_SLUG_LENGTH = 48;
const BASE36_8 = 36n ** 8n;

// ---------------------------------------------------------------------------
// Hashing and ids
// ---------------------------------------------------------------------------

const toStr = (v) => (v === null || v === undefined ? '' : String(v));

/** FNV-1a 32-bit over UTF-16 code units → 'fnv1a-' + 8 lowercase hex chars. */
function hashContent(text) {
  const s = toStr(text);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return 'fnv1a-' + (h >>> 0).toString(16).padStart(8, '0');
}

/** FNV-1a 64-bit (BigInt) over UTF-16 code units. */
function fnv1a64(text) {
  const s = toStr(text);
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < s.length; i++) {
    h ^= BigInt(s.charCodeAt(i));
    h = (h * prime) & mask;
  }
  return h;
}

// 8 base36 chars carry ~41 bits; a pure 32-bit value would always render with a
// leading '0', so the 64-bit hash is folded modulo 36^8 instead.
const base36x8 = (big) => (big % BASE36_8).toString(36).padStart(8, '0');

function randomBytesFallback(n) {
  const g = typeof globalThis !== 'undefined' ? globalThis.crypto : null;
  if (g && typeof g.getRandomValues === 'function') {
    const out = new Uint8Array(n);
    g.getRandomValues(out);
    return out;
  }
  const nodeCrypto = require('crypto');
  if (nodeCrypto && typeof nodeCrypto.randomBytes === 'function') return nodeCrypto.randomBytes(n);
  throw new Error('No secure random source available');
}

/**
 * 'lib-' + 8 random base36 chars. `random(n)` may be injected (tests) and must
 * return n bytes; defaults to crypto.randomBytes / getRandomValues.
 */
function mintLibraryId(random) {
  const rnd = typeof random === 'function' ? random : randomBytesFallback;
  const bytes = rnd(8);
  let big = 0n;
  for (let i = 0; i < 8; i++) big = (big << 8n) | BigInt(bytes[i] & 0xff);
  return 'lib-' + base36x8(big);
}

/**
 * 'pb-' + 8 random base36 chars. Random rather than content-derived: a playbook
 * has no stable content key (its title and body are meant to be edited), and
 * two playbooks in one library may legitimately share a title.
 */
function mintPlaybookId(random) {
  const rnd = typeof random === 'function' ? random : randomBytesFallback;
  const bytes = rnd(8);
  let big = 0n;
  for (let i = 0; i < 8; i++) big = (big << 8n) | BigInt(bytes[i] & 0xff);
  return 'pb-' + base36x8(big);
}

/** 'vol-' + 8 base36 chars of FNV-1a over `originalBasename|bytes|sha256Head`. */
function mintVolumeId({ originalBasename, bytes, sha256Head } = {}) {
  const key = `${toStr(originalBasename)}|${toStr(bytes)}|${toStr(sha256Head)}`;
  return 'vol-' + base36x8(fnv1a64(key));
}

/**
 * Lowercase, punctuation → space, whitespace collapsed. Digits and roman
 * numerals survive ("Article 21" → "article 21", "Part IV" → "part iv").
 */
function normalizeTitle(title) {
  return toStr(title)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 's-' + 8 base36 chars of FNV-1a-64 over `volumeId|level|normTitle|normAncestors`;
 * `|occurrenceIndex` appended only for repeats (occurrenceIndex ≥ 1).
 */
function mintSectionId({ volumeId, level, title, ancestorTitles, occurrenceIndex } = {}) {
  const ancestors = (Array.isArray(ancestorTitles) ? ancestorTitles : [])
    .map(normalizeTitle)
    .join('/');
  let key = `${toStr(volumeId)}|${toStr(level)}|${normalizeTitle(title)}|${ancestors}`;
  if (Number.isInteger(occurrenceIndex) && occurrenceIndex > 0) key += `|${occurrenceIndex}`;
  return 's-' + base36x8(fnv1a64(key));
}

/**
 * 'u-' + 8 base36 chars of FNV-1a-64 over `volumeId|sectionId|normTitle`,
 * `|occurrenceIndex` appended only for repeats. A unit is a `##`..`######`
 * heading inside a section body — the grain people cite (an Article, a
 * clinical subsection) when the reading grain is the whole chapter.
 */
function mintUnitId({ volumeId, sectionId, title, occurrenceIndex } = {}) {
  let key = `${toStr(volumeId)}|${toStr(sectionId)}|${normalizeTitle(title)}`;
  if (Number.isInteger(occurrenceIndex) && occurrenceIndex > 0) key += `|${occurrenceIndex}`;
  return 'u-' + base36x8(fnv1a64(key));
}

const UNIT_HEADING_RE = /^(#{2,6})\s+(\S.*?)\s*#*\r?$/;
// \u0060 not a literal backtick: scripts/sync-library-schema.js tracks fenced
// blocks by counting backticks per line, and one here would swallow the rest.
const FENCE_RE = /^[ \t]{0,3}(\u0060{3,}|~{3,})/;

/**
 * scanSectionUnits(body) -> [{ level, title, offset, ord, endOffset }]
 * Every `##`..`######` heading in a section body, in reading order, with the
 * raw-body offset of its heading line and the offset where its own text ends
 * (the next heading of equal or higher level, else the end of the body).
 * Deterministic; fenced code is skipped. `# ` is the section itself, never a unit.
 */
function scanSectionUnits(body) {
  const text = toStr(body);
  const out = [];
  let offset = 0;
  let inFence = false;
  for (const line of text.split('\n')) {
    if (FENCE_RE.test(line)) inFence = !inFence;
    else if (!inFence) {
      const m = UNIT_HEADING_RE.exec(line);
      if (m) out.push({ level: m[1].length, title: m[2].trim(), offset, ord: out.length + 1, endOffset: text.length });
    }
    offset += line.length + 1;
  }
  for (let i = 0; i < out.length; i++) {
    for (let j = i + 1; j < out.length; j++) {
      if (out[j].level <= out[i].level) { out[i].endOffset = out[j].offset; break; }
    }
  }
  return out;
}

const UNIT_NOUNS = ['article', 'section', 'rule', 'regulation', 'paragraph', 'clause'];
const UNIT_NOUN_RE = new RegExp(`\\b(${UNIT_NOUNS.join('|')})s?\\.?\\s+\\d`, 'gi');
const UNIT_NOUN_MIN_HITS = 10;

/**
 * How a work refers to its own numbered units, read off its own cross-
 * references ("…in article 21…" ⇒ 'article'). Returns null when the text does
 * not consistently name one, so a textbook is not forced into legal wording.
 * Deterministic: ties break alphabetically.
 */
function detectUnitNoun(texts) {
  const counts = new Map();
  for (const text of Array.isArray(texts) ? texts : [texts]) {
    const t = toStr(text);
    if (!t) continue;
    UNIT_NOUN_RE.lastIndex = 0;
    let m;
    while ((m = UNIT_NOUN_RE.exec(t)) !== null) {
      const key = m[1].toLowerCase();
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  let best = null;
  for (const noun of UNIT_NOUNS) {
    const n = counts.get(noun) || 0;
    if (n >= UNIT_NOUN_MIN_HITS && (!best || n > best.n)) best = { noun, n };
  }
  return best ? best.noun : null;
}

const ROMAN_VALUES = [['m', 1000], ['cm', 900], ['d', 500], ['cd', 400], ['c', 100], ['xc', 90], ['l', 50], ['xl', 40], ['x', 10], ['ix', 9], ['v', 5], ['iv', 4], ['i', 1]];
function romanToArabic(text) {
  const t = toStr(text).toLowerCase();
  if (!/^[ivxlcdm]+$/.test(t)) return null;
  let i = 0;
  let n = 0;
  while (i < t.length) {
    const two = ROMAN_VALUES.find(([r]) => r.length === 2 && t.startsWith(r, i));
    if (two) { n += two[1]; i += 2; continue; }
    const one = ROMAN_VALUES.find(([r]) => r.length === 1 && t[i] === r);
    if (!one) return null;
    n += one[1];
    i += 1;
  }
  return n > 0 && n < 4000 ? n : null;
}
function arabicToRoman(n) {
  let v = Math.floor(Number(n) || 0);
  if (v < 1 || v > 3999) return null;
  let out = '';
  for (const [r, val] of ROMAN_VALUES) { while (v >= val) { out += r; v -= val; } }
  return out;
}

const LABEL_KEYWORDS = ['part', 'book', 'title', 'chapter', 'article', 'section', 'rule', 'schedule', 'appendix', 'annex', 'unit', 'module', 'lesson', 'table', 'figure'];
const LABEL_KEYWORD_RE = new RegExp(`^(${LABEL_KEYWORDS.join('|')})\\s*\\.?\\s*(\\d{1,4}[a-z]{0,2}|[ivxlcdm]{1,8})(?![\\p{L}\\p{N}])`, 'iu');
const LEADING_NUMBER_RE = /^(\d{1,4}[A-Z]{0,2}(?:\.\d{1,3})*)\s*[.):—–-]?\s/;

/**
 * buildCitationLabels({ title, unitNoun, ancestorTitles }) -> string
 * The ways a reader would cite this row, space-joined for the `title_exact`
 * FTS column: "21. Protection of life…" in a work that says "article" yields
 * `article 21 art 21 21`; "PART III — FUNDAMENTAL RIGHTS" yields
 * `part iii part 3`. Numbers never reach the TF-IDF `keywords` column (its
 * tokenizer requires a letter start), so this is the only place a query for
 * "article 21" can land on a weighted field.
 */
function buildCitationLabels({ title, unitNoun = null, ancestorTitles = [] } = {}) {
  const raw = toStr(title).trim();
  const out = [];
  const push = (v) => { const t = normalizeTitle(v); if (t && !out.includes(t)) out.push(t); };

  const kw = LABEL_KEYWORD_RE.exec(raw);
  if (kw) {
    const noun = kw[1].toLowerCase();
    const numeral = kw[2].toLowerCase();
    push(`${noun} ${numeral}`);
    const arabic = /^\d/.test(numeral) ? Number.parseInt(numeral, 10) : romanToArabic(numeral);
    if (Number.isInteger(arabic)) {
      push(`${noun} ${arabic}`);
      const roman = arabicToRoman(arabic);
      if (roman) push(`${noun} ${roman}`);
    }
  } else {
    const num = LEADING_NUMBER_RE.exec(raw);
    if (num) {
      const n = num[1].toLowerCase();
      push(n);
      if (unitNoun) {
        push(`${unitNoun} ${n}`);
        push(`${unitNoun.slice(0, 3)} ${n}`);
      }
    }
  }
  // The nearest ancestor that is itself a labelled container ("PART III").
  for (const anc of Array.isArray(ancestorTitles) ? ancestorTitles : []) {
    const m = LABEL_KEYWORD_RE.exec(toStr(anc).trim());
    if (!m) continue;
    const noun = m[1].toLowerCase();
    const numeral = m[2].toLowerCase();
    push(`${noun} ${numeral}`);
    const arabic = /^\d/.test(numeral) ? Number.parseInt(numeral, 10) : romanToArabic(numeral);
    if (Number.isInteger(arabic)) push(`${noun} ${arabic}`);
    break;
  }
  return out.join(' ');
}

/**
 * Same rules as slugifyAnchor() in src/lib/sectionAnchors.js (ESM,
 * renderer-only), with dotted/colon/slash-separated numbering kept as
 * separate segments ("1.1 Atomic Structure" → "1-1-atomic-structure").
 */
function slugify(text, fallback) {
  const base = toStr(text)
    .toLowerCase()
    .trim()
    .replace(/[./:]+/g, ' ')
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-$/, '');
  return base || toStr(fallback) || 'section';
}

/** '0003-1-1-atomic-structure.md' — 4-digit ordinal (5 when > 9999). */
function sectionFileName(ordinal, title) {
  const n = Math.max(0, Math.floor(Number(ordinal) || 0));
  const digits = n > 9999 ? 5 : 4;
  return `${String(n).padStart(digits, '0')}-${slugify(title)}.md`;
}

/**
 * 'case-summary.md'. No ordinal: playbooks have no reading order. As with
 * section files the name is minted once from the title and never changes
 * afterwards — the `pb-` id in the frontmatter is the durable handle, so a
 * retitled playbook keeps its filename and nothing pointing at it breaks.
 */
function playbookFileName(title) {
  return `${slugify(title, 'playbook')}.md`;
}

// ---------------------------------------------------------------------------
// Config objects
// ---------------------------------------------------------------------------

/** Hash over volume manifestHashes in folder order (library.json.manifestHash). */
function libraryManifestHash(volumes) {
  const list = (Array.isArray(volumes) ? volumes : [])
    .slice()
    .sort((a, b) => cmpStr(a.folder, b.folder))
    .map((v) => `${toStr(v.folder)}:${toStr(v.manifestHash)}`);
  return hashContent(list.join('\n'));
}

function defaultLibraryConfig({ title, emoji, id, language, created, settings } = {}) {
  return {
    version: 1,
    id: id || mintLibraryId(),
    title: toStr(title) || 'Library', // i18n-ignore — on-disk fallback title written to library.json, never rendered untranslated
    emoji: toStr(emoji) || '📚',
    created: created || new Date().toISOString(),
    language: language || 'en',
    settings: { ...DEFAULT_LIBRARY_SETTINGS, ...(settings || {}) },
    volumes: [],
    stats: { volumes: 0, sections: 0, words: 0, figures: 0 },
    index: { version: 1, lastReindexAt: null, host: null },
    manifestHash: libraryManifestHash([]),
  };
}

function defaultVolumeConfig({ id, library, title, source, sectioning, language, now } = {}) {
  const ts = now || new Date().toISOString();
  const src = source || {};
  return {
    version: 1,
    id: id || null,
    library: library || null,
    title: toStr(title) || 'Volume', // i18n-ignore — on-disk fallback title written to volume.json
    language: language || 'und',
    files: {
      outline: OUTLINE_MD,
      sections: SECTIONS_CSV,
      pages: PAGES_CSV,
      figures: FIGURES_CSV,
      summaries: SUMMARIES_CSV,
      sectionsDir: SECTIONS_DIR,
    },
    source: {
      kind: src.kind || 'pdf',
      file: src.file === undefined ? null : src.file,
      synced: src.synced === undefined ? false : !!src.synced,
      originalName: src.originalName === undefined ? null : src.originalName,
      bytes: src.bytes === undefined ? 0 : src.bytes,
      sha256: src.sha256 === undefined ? null : src.sha256,
      pages: src.pages === undefined ? null : src.pages,
      hasTextLayer: src.hasTextLayer === undefined ? null : src.hasTextLayer,
      printedPageOffset: src.printedPageOffset === undefined ? 0 : src.printedPageOffset,
      imported: src.imported || ts,
    },
    ingest: {
      version: 1,
      converter: null,
      status: 'running',
      jobId: null,
      host: null,
      pid: null,
      heartbeatAt: null,
      startedAt: ts,
      finishedAt: null,
      lastPage: 0,
      nextOrdinal: 1,
      outlineSource: null,
      ocrEngine: null,
      figureEngine: null,
      imagesComplete: false,
      warnings: [],
    },
    sectioning: { ...DEFAULT_SECTIONING, strategy: 'auto', ...(sectioning || {}) },
    stats: { sections: 0, leafSections: 0, words: 0, chars: 0, figures: 0, ocrPages: 0 },
    manifestHash: null,
    contentHash: null,
  };
}

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

function cmpStr(a, b) {
  const x = toStr(a);
  const y = toStr(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

function cmpOrderId(a, b) {
  const oa = Number(a.order);
  const ob = Number(b.order);
  const na = Number.isFinite(oa);
  const nb = Number.isFinite(ob);
  if (na && nb && oa !== ob) return oa - ob;
  if (na !== nb) return na ? -1 : 1;
  return cmpStr(a.id, b.id);
}

const normalizePath = (p) => toStr(p).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');

/** 'sections/0003-x.md' whether `file` is a basename or already prefixed. */
function sectionRelPath(file) {
  const f = normalizePath(file);
  if (!f) return '';
  return f.startsWith(`${SECTIONS_DIR}/`) ? f : `${SECTIONS_DIR}/${f}`;
}

function pagesOf(row) {
  if (!row) return null;
  if (Array.isArray(row.pages) && row.pages.length && row.pages[0] !== null && row.pages[0] !== undefined) {
    const s = Number(row.pages[0]);
    const e = Number(row.pages[1] === undefined ? row.pages[0] : row.pages[1]);
    return Number.isFinite(s) ? [s, Number.isFinite(e) ? e : s] : null;
  }
  const s = Number(row.pageStart);
  if (!Number.isFinite(s) || row.pageStart === '' || row.pageStart === null || row.pageStart === undefined) return null;
  const e = Number(row.pageEnd);
  return [s, Number.isFinite(e) && row.pageEnd !== '' && row.pageEnd !== null ? e : s];
}

function printedPagesOf(row) {
  if (!row) return null;
  if (Array.isArray(row.printedPages) && row.printedPages.length) {
    return row.printedPages.map((v) => toStr(v));
  }
  if (row.printedStart !== undefined && row.printedStart !== null && row.printedStart !== '') {
    const e = row.printedEnd === undefined || row.printedEnd === null || row.printedEnd === '' ? row.printedStart : row.printedEnd;
    return [toStr(row.printedStart), toStr(e)];
  }
  return null;
}

function pageRangeLabel(pages) {
  if (!pages) return '';
  const [s, e] = pages;
  return s === e ? `p. ${s}` : `pp. ${s}–${e}`;
}

const wikiLabel = (text) => toStr(text).replace(/\|/g, '/').replace(/\]\]/g, '] ]').replace(/\r?\n/g, ' ').trim();
const mdLinkText = (text) => toStr(text).replace(/\r?\n/g, ' ').replace(/\]/g, '\\]').trim();

// ---------------------------------------------------------------------------
// Generated markdown
// ---------------------------------------------------------------------------

function renderContentsBlock({ libraryPath, volumes }) {
  const libPath = normalizePath(libraryPath);
  const lines = ['## Contents', '', CARD_CONTENTS_NOTE, ''];
  const vols = (Array.isArray(volumes) ? volumes : [])
    .slice()
    .sort((a, b) => cmpStr(a.folder || a.title, b.folder || b.title));
  for (const v of vols) {
    const folder = toStr(v.folder || v.title);
    const base = `doc:${libPath}/${folder}`;
    const parts = [`### 📖 [[${wikiLabel(v.title || folder)}|${base}/${OUTLINE_MD}]]`];
    const pages = Number(v.pages);
    if (Number.isFinite(pages) && pages > 0) parts.push(`${pages} ${pages === 1 ? 'page' : 'pages'}`);
    const secCount = Array.isArray(v.sections)
      ? (v.sectionCount === undefined ? v.sections.length : Number(v.sectionCount))
      : Number(v.sections);
    if (Number.isFinite(secCount) && secCount > 0) parts.push(`${secCount} ${secCount === 1 ? 'section' : 'sections'}`);
    lines.push(parts.join(' · '));
    lines.push('');
    // AI/user description of the volume (volume.json `summary`, P5 enrichment) —
    // one paragraph, never multi-line, so the block stays deterministic.
    const vSummary = toStr(v.summary).replace(/\s+/g, ' ').trim();
    if (vSummary) { lines.push(vSummary); lines.push(''); }
    let nodes = Array.isArray(v.topLevel) ? v.topLevel : null;
    if (!nodes && Array.isArray(v.sections)) nodes = v.sections.filter((r) => !r.parent && !r.retired);
    nodes = (nodes || []).slice().sort(cmpOrderId);
    for (const n of nodes) {
      const href = `${base}/${sectionRelPath(n.file)}#${toStr(n.id)}`;
      const label = pageRangeLabel(pagesOf(n));
      lines.push(`- [[${wikiLabel(n.title)}|${href}]]${label ? ` · ${label}` : ''}`);
    }
    if (nodes.length) lines.push('');
  }
  return lines.join('\n').replace(/\n+$/, '') + '\n';
}

// Split a card body into { preamble, sections: [{ heading, text }] } on H2 lines.
function splitH2Sections(body) {
  const lines = toStr(body).split('\n');
  const out = { preamble: [], sections: [] };
  let current = null;
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const m = !inFence && /^## +(.*?)\s*#*\s*$/.exec(line);
    if (m) {
      current = { heading: m[1].trim(), lines: [line] };
      out.sections.push(current);
    } else if (current) current.lines.push(line);
    else out.preamble.push(line);
  }
  return out;
}

const trimBlankEdges = (text) => toStr(text).replace(/^\s*\n/, '').replace(/\s+$/, '');

/**
 * Render the library card. With `existingCard`, the user's Summary body and any
 * other H2 sections are kept verbatim; only the heading-bounded `## Contents`
 * block is regenerated (appended when missing).
 */
// `#topic` chips (src/lib/topicsIndexWriter.js grammar: [a-z0-9][a-z0-9_-]*).
const TOPIC_RE = /^[a-z0-9][a-z0-9_-]*$/;
function normalizeTopics(topics) {
  const out = [];
  for (const raw of Array.isArray(topics) ? topics : []) {
    const t = toStr(raw).trim().toLowerCase().replace(/^#/, '').replace(/\s+/g, '-');
    if (TOPIC_RE.test(t) && !out.includes(t)) out.push(t);
    if (out.length >= 12) break;
  }
  return out;
}
function renderTopicsLine(topics) {
  const list = normalizeTopics(topics);
  return list.length ? list.map((t) => `#${t}`).join(' ') : '';
}
// A paragraph consisting only of #topic chips is the generated topics line.
const TOPICS_LINE_RE = /^(?:#[a-z0-9][a-z0-9_-]*)(?:[ \t]+#[a-z0-9][a-z0-9_-]*)*[ \t]*$/;
function stripTopicsLine(text) {
  const str = toStr(text);
  if (!str) return '';
  const paras = str.split(/\n{2,}/);
  return trimBlankEdges(paras.filter((p) => !TOPICS_LINE_RE.test(p.trim())).join('\n\n'));
}

function renderLibraryCard({ libraryPath, library, volumes, summaryBody, existingCard } = {}) {
  const lib = library || {};
  const title = toStr(lib.title) || 'Library';
  const emoji = toStr(lib.emoji) || '📚';
  const front = ['---', `emoji: ${emoji}`, 'hillnote: library-card', `library: ${toStr(lib.id)}`, '---', ''].join('\n');
  const contents = renderContentsBlock({ libraryPath, volumes });
  const defaultSummary = `${title} is a library of sectioned documents. Edit this summary to describe what it contains.`;

  let existingBody = null;
  if (typeof existingCard === 'string' && existingCard.trim()) {
    try {
      existingBody = matter(existingCard, { engines: { yaml: (s) => yaml.load(s) || {} } }).content;
    } catch {
      existingBody = existingCard.replace(/^---[\s\S]*?\n---\r?\n?/, '');
    }
  }

  const topicsLine = renderTopicsLine(lib.topics);
  if (existingBody === null) {
    const summary = trimBlankEdges(summaryBody) || defaultSummary;
    return `${front}\n# ${title}\n\n## Summary\n\n${summary}${topicsLine ? `\n\n${topicsLine}` : ''}\n\n${contents}`;
  }

  const parsed = splitH2Sections(existingBody);
  let preamble = parsed.preamble.join('\n');
  // Keep the H1 in sync with the library title (rename), leave the rest alone.
  if (/^\s*# /m.test(preamble)) preamble = preamble.replace(/^(\s*)# .*$/m, `$1# ${title}`);
  else preamble = `# ${title}\n\n${trimBlankEdges(preamble)}`;
  preamble = trimBlankEdges(preamble);

  const blocks = [];
  let sawSummary = false;
  let sawContents = false;
  for (const sec of parsed.sections) {
    const h = sec.heading.toLowerCase();
    if (h === 'contents' && !sawContents) {
      sawContents = true;
      blocks.push(contents.replace(/\n+$/, ''));
    } else if (h === 'summary' && !sawSummary) {
      sawSummary = true;
      const existingRaw = trimBlankEdges(sec.lines.slice(1).join('\n'));
      // The trailing `#topic` line is generated (library.topics): strip any
      // previous one from the user text before re-rendering.
      const existingText = stripTopicsLine(existingRaw);
      const text = summaryBody !== undefined && summaryBody !== null ? trimBlankEdges(stripTopicsLine(summaryBody)) : existingText;
      blocks.push(`## Summary\n\n${text || defaultSummary}${topicsLine ? `\n\n${topicsLine}` : ''}`);
    } else {
      blocks.push(trimBlankEdges(sec.lines.join('\n')));
    }
  }
  if (!sawSummary) {
    const text = trimBlankEdges(stripTopicsLine(summaryBody)) || defaultSummary;
    blocks.unshift(`## Summary\n\n${text}${topicsLine ? `\n\n${topicsLine}` : ''}`);
  }
  if (!sawContents) blocks.push(contents.replace(/\n+$/, ''));

  return `${front}\n${preamble}\n\n${blocks.join('\n\n')}\n`;
}

/** outline.md for one volume (generated, never registered). */
function renderOutlineMd({ library, volume, volumeFolder, sections } = {}) {
  const libId = typeof library === 'string' ? library : toStr(library && library.id);
  const volId = typeof volume === 'string' ? volume : toStr(volume && volume.id);
  const front = ['---', 'hillnote: library-outline', 'generated: true', `library: ${libId}`, `volume: ${volId}`, '---', ''].join('\n');
  const volTitle = typeof volume === 'object' && volume ? toStr(volume.title || volumeFolder) : toStr(volumeFolder);
  const tree = buildOutlineTree((sections || []).filter((r) => !r.retired));
  const lines = [];
  const walk = (node, depth) => {
    const indent = '  '.repeat(depth);
    const parts = [`- [${mdLinkText(node.title)}](${sectionRelPath(node.file)})`];
    const label = pageRangeLabel(pagesOf(node));
    if (label) parts.push(label);
    parts.push(toStr(node.id));
    lines.push(indent + parts.join(' · '));
    for (const child of node.children) walk(child, depth + 1);
  };
  for (const root of tree.roots) walk(root, 0);
  const heading = volTitle ? `# ${volTitle}\n\n` : '';
  return `${front}\n${heading}${lines.join('\n')}${lines.length ? '\n' : ''}`;
}

// ---------------------------------------------------------------------------
// Section frontmatter
// ---------------------------------------------------------------------------

const SECTION_META_ORDER = [
  'hillnote', 'library', 'volume', 'id', 'title', 'level', 'parent', 'order',
  'pages', 'printedPages', 'source', 'ocr', 'ingestHash', 'retired', 'language',
];

/**
 * Frontmatter block for a section file: `---\n<yaml>---\n` (fence lines
 * included, so callers prepend it directly). Keys follow the contract order;
 * null/undefined keys are omitted; arrays render inline (`pages: [12, 15]`).
 */
function serializeSectionFrontmatter(meta) {
  const m = meta || {};
  const out = {};
  const put = (k, v) => {
    if (v === null || v === undefined) return;
    out[k] = v;
  };
  put('hillnote', 'library-section');
  for (const k of SECTION_META_ORDER) {
    if (k === 'hillnote') continue;
    let v = m[k];
    if (k === 'pages') v = pagesOf(m);
    else if (k === 'printedPages') v = printedPagesOf(m);
    else if (k === 'parent' && !v) v = null;
    else if (k === 'retired' && !v) v = null;
    else if (k === 'title') v = v === undefined || v === null ? null : String(v);
    else if (k === 'ocr') v = !!v;
    put(k, v);
  }
  for (const k of Object.keys(m)) {
    if (SECTION_META_ORDER.includes(k) || k === 'pageStart' || k === 'pageEnd' || k === 'printedStart' || k === 'printedEnd') continue;
    put(k, m[k]);
  }
  const body = yaml.dump(out, { noCompatMode: true, lineWidth: -1, flowLevel: 1, quotingType: '"' });
  return `---\n${body}---\n`;
}

/** Full section file text: frontmatter + blank line + body. */
function serializeSectionFile(meta, body) {
  return `${serializeSectionFrontmatter(meta)}\n${toStr(body)}`;
}

const asInt = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
};

/**
 * Parse a section file. Never throws; `meta` is null when there is no
 * frontmatter or it cannot be parsed. `body` is the text after the closing
 * fence (one separating newline removed) — the exact string `ingestHash`
 * covers.
 */
function parseSectionFile(text) {
  const src = toStr(text);
  if (!/^---\r?\n/.test(src)) return { meta: null, body: src };
  let parsed;
  try {
    parsed = matter(src, { engines: { yaml: (s) => yaml.load(s) } });
  } catch {
    return { meta: null, body: src };
  }
  // gray-matter yields an empty `matter` when the block is absent or unclosed.
  if (!parsed || !parsed.matter) return { meta: null, body: src };
  const d = parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data) ? parsed.data : null;
  const body = toStr(parsed.content).replace(/^\r?\n/, '');
  if (!d) return { meta: null, body };
  const meta = { ...d };
  if (meta.title !== undefined && meta.title !== null) meta.title = String(meta.title);
  if (meta.id !== undefined && meta.id !== null) meta.id = String(meta.id);
  if (meta.parent !== undefined) meta.parent = meta.parent ? String(meta.parent) : null;
  if (meta.level !== undefined) meta.level = asInt(meta.level);
  if (meta.order !== undefined) meta.order = asInt(meta.order);
  if (meta.pages !== undefined) {
    const p = Array.isArray(meta.pages) ? meta.pages.map(asInt).filter((n) => n !== null) : [asInt(meta.pages)].filter((n) => n !== null);
    meta.pages = p.length ? [p[0], p[p.length - 1]] : null;
  }
  if (meta.printedPages !== undefined) {
    meta.printedPages = Array.isArray(meta.printedPages) ? meta.printedPages.map((v) => String(v)) : meta.printedPages === null ? null : [String(meta.printedPages)];
  }
  if (meta.ocr !== undefined) meta.ocr = meta.ocr === true || meta.ocr === 'true';
  if (meta.retired !== undefined) meta.retired = meta.retired === true || meta.retired === 'true';
  return { meta, body };
}

// ---------------------------------------------------------------------------
// Playbooks (reference/LIBRARY.md §1.10)
//
// A playbook is a hand-editable markdown file: frontmatter saying WHEN it
// applies and WHICH sources to read, then prose saying how to answer. Unlike
// every other file in a library it is authored by people and models rather
// than generated, so nothing here is derived and nothing regenerates it.
// ---------------------------------------------------------------------------

const PLAYBOOK_META_ORDER = [
  'hillnote', 'library', 'id', 'title', 'when', 'origin', 'references', 'tools', 'created', 'updated',
];

// Who wrote it. A playbook changes how later questions get answered, so the
// one thing a reader needs before trusting it is whether they wrote it or an
// assistant did. Set mechanically by the call site — never by the model's own
// judgement: 'user' from the UI, 'assistant' from create_playbook.
const PLAYBOOK_ORIGINS = ['user', 'assistant'];

/**
 * A reference is a `doc:` href — the app's own citation form, so the same
 * string works as a link in the body, as a citation in an answer, and as a
 * retrieval key here. Bare paths are accepted and normalised to `doc:`.
 * Returns [] for anything unusable rather than throwing: a hand-edited file
 * must never fail to load because one line is malformed.
 */
function normalizePlaybookReferences(list) {
  const src = Array.isArray(list) ? list : (list === null || list === undefined || list === '' ? [] : [list]);
  const out = [];
  const seen = new Set();
  for (const entry of src) {
    const parsed = parsePlaybookHref(entry);
    if (!parsed || seen.has(parsed.href)) continue;
    seen.add(parsed.href);
    out.push(parsed.href);
  }
  return out;
}

/**
 * Split a reference into its parts. A library section href carries BOTH the
 * path and the stable `s-` id, so a reference survives a renamed or re-slugged
 * volume: the path is tried first, the id is the fallback. `kind` is
 * 'section' when the fragment is a section id, else 'document'.
 */
function parsePlaybookHref(href) {
  const raw = toStr(typeof href === 'object' && href ? href.href : href).trim();
  if (!raw) return null;
  const rest = raw.startsWith('doc:') ? raw.slice(4) : raw;
  const hash = rest.indexOf('#');
  const docPath = normalizePath(hash === -1 ? rest : rest.slice(0, hash));
  const anchorId = hash === -1 ? '' : rest.slice(hash + 1).trim();
  if (!docPath || docPath.split('/').some((seg) => seg === '.' || seg === '..')) return null;
  const sectionId = anchorId && SECTION_ID_RE.test(anchorId) ? anchorId : null;
  return {
    href: `doc:${docPath}${anchorId ? `#${anchorId}` : ''}`,
    docPath,
    anchorId: anchorId || null,
    sectionId,
    kind: sectionId ? 'section' : 'document',
  };
}

function defaultPlaybookConfig({ id, library, title, when, origin, references, tools, created, updated } = {}) {
  const now = new Date().toISOString();
  return {
    hillnote: 'library-playbook',
    library: toStr(library) || null,
    id: id || mintPlaybookId(),
    title: toStr(title) || 'Playbook', // i18n-ignore — on-disk fallback title, never rendered untranslated
    when: toStr(when),
    origin: PLAYBOOK_ORIGINS.includes(origin) ? origin : 'user',
    references: normalizePlaybookReferences(references),
    tools: (Array.isArray(tools) ? tools : []).map(toStr).filter(Boolean),
    created: created || now,
    updated: updated || created || now,
  };
}

/**
 * Frontmatter block for a playbook: `---\n<yaml>---\n`. Block-style lists
 * (flowLevel -1, unlike a section's inline `pages: [12, 15]`) because these
 * are edited by hand — adding a source should be adding a `- ` line, not
 * editing inside brackets. Unknown keys are preserved so a hand-added field
 * survives a tool-side rewrite.
 */
function serializePlaybookFrontmatter(meta) {
  const m = meta || {};
  const out = {};
  const put = (k, v) => {
    if (v === null || v === undefined) return;
    if (Array.isArray(v) && v.length === 0) return;
    out[k] = v;
  };
  put('hillnote', 'library-playbook');
  for (const k of PLAYBOOK_META_ORDER) {
    if (k === 'hillnote') continue;
    let v = m[k];
    if (k === 'references') v = normalizePlaybookReferences(v);
    else if (k === 'tools') v = (Array.isArray(v) ? v : []).map(toStr).filter(Boolean);
    else if (k === 'when' || k === 'title') v = v === undefined || v === null ? null : String(v);
    else if (k === 'origin') v = PLAYBOOK_ORIGINS.includes(v) ? v : 'user';
    put(k, v);
  }
  for (const k of Object.keys(m)) {
    if (PLAYBOOK_META_ORDER.includes(k)) continue;
    put(k, m[k]);
  }
  const body = yaml.dump(out, { noCompatMode: true, lineWidth: -1, flowLevel: -1, quotingType: '"' });
  return `---\n${body}---\n`;
}

/** Full playbook file text: frontmatter + blank line + body. */
function serializePlaybookFile(meta, body) {
  return `${serializePlaybookFrontmatter(meta)}\n${toStr(body)}`;
}

/**
 * Parse a playbook file. Never throws; `meta` is null when there is no
 * frontmatter or it cannot be parsed, so a half-written file still opens in
 * the editor instead of disappearing from the list.
 */
function parsePlaybookFile(text) {
  const { meta, body } = parseSectionFile(text);
  if (!meta) return { meta: null, body };
  const out = { ...meta };
  for (const k of ['library', 'id', 'title', 'when', 'created', 'updated']) {
    if (out[k] !== undefined && out[k] !== null) out[k] = String(out[k]);
  }
  // A hand-edited file may say anything; an unknown origin reads as the
  // user's own, which is the safer default — it never overstates AI authorship.
  out.origin = PLAYBOOK_ORIGINS.includes(out.origin) ? out.origin : 'user';
  out.references = normalizePlaybookReferences(out.references);
  out.tools = (Array.isArray(out.tools) ? out.tools : out.tools ? [out.tools] : []).map(toStr).filter(Boolean);
  return { meta: out, body };
}

/**
 * The body a new playbook starts with. English on purpose: it is written to
 * disk and read by models, so it follows the same rule as tool descriptions
 * and prompt text. No HTML comments — reference/LIBRARY.md §1.2 records that
 * they do not survive a round trip through the editor, and this file's whole
 * point is that people edit it there.
 */
function renderPlaybookStarter({ title } = {}) {
  return [
    `# ${toStr(title) || 'Playbook'}`, // i18n-ignore — on-disk starter body, read by models
    '',
    '> Edit this freely. `when:` in the frontmatter is what an assistant reads to',
    '> decide whether this playbook applies, and `references:` are the exact',
    '> sources it reads before answering. Everything below is instructions.',
    '',
    '## Steps',
    '',
    '1. ',
    '',
    '## Output',
    '',
    '',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// CSV manifests (papaparse; deterministic)
// ---------------------------------------------------------------------------

const csvCell = (v) => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (Array.isArray(v)) return v.map((x) => toStr(x)).join('; ');
  return String(v);
};

function serializeCsv(columns, rows, sortFn) {
  const list = (Array.isArray(rows) ? rows : []).slice();
  if (sortFn) list.sort(sortFn);
  const data = list.map((row) => columns.map((c) => csvCell(row ? row[c] : null)));
  const text = Papa.unparse({ fields: columns, data }, { newline: '\n', quotes: false, escapeFormulae: false });
  return text + '\n';
}

function parseCsv(text) {
  const src = toStr(text).replace(/^﻿/, '');
  if (!src.trim()) return [];
  const res = Papa.parse(src, { header: true, skipEmptyLines: 'greedy', dynamicTyping: false });
  return Array.isArray(res.data) ? res.data : [];
}

const SECTIONS_INT_COLS = ['order', 'level', 'pageStart', 'pageEnd', 'words', 'chars', 'childCount', 'figureCount'];
const SECTIONS_BOOL_COLS = ['ocr', 'retired', 'edited'];
const SECTIONS_NULLABLE_STR = ['parent', 'printedStart', 'printedEnd', 'hash', 'ingestHash'];

function coerceRow(raw, columns, { ints = [], bools = [], nullable = [] } = {}) {
  const row = {};
  for (const c of columns) {
    const v = raw[c] === undefined ? '' : raw[c];
    if (ints.includes(c)) row[c] = asInt(v);
    else if (bools.includes(c)) row[c] = v === 'true' || v === true;
    else if (nullable.includes(c)) row[c] = v === '' || v === null || v === undefined ? null : String(v);
    else row[c] = v === null || v === undefined ? '' : String(v);
  }
  return row;
}

const sectionRowForCsv = (r) => ({
  ...r,
  pageStart: r.pageStart !== undefined ? r.pageStart : (pagesOf(r) || [null])[0],
  pageEnd: r.pageEnd !== undefined ? r.pageEnd : (pagesOf(r) || [null, null])[1],
  printedStart: r.printedStart !== undefined ? r.printedStart : (printedPagesOf(r) || [null])[0],
  printedEnd: r.printedEnd !== undefined ? r.printedEnd : (printedPagesOf(r) || [null, null])[1],
  ocr: !!r.ocr,
  retired: !!r.retired,
  edited: !!r.edited,
  childCount: r.childCount === undefined ? 0 : r.childCount,
  figureCount: r.figureCount === undefined ? 0 : r.figureCount,
});

function serializeSectionsCsv(rows) {
  return serializeCsv(SECTIONS_CSV_COLUMNS, (rows || []).map(sectionRowForCsv), cmpOrderId);
}

function parseSectionsCsv(text) {
  return parseCsv(text).map((raw) => coerceRow(raw, SECTIONS_CSV_COLUMNS, {
    ints: SECTIONS_INT_COLS, bools: SECTIONS_BOOL_COLS, nullable: SECTIONS_NULLABLE_STR,
  }));
}

const cmpPage = (a, b) => {
  const pa = Number(a.page);
  const pb = Number(b.page);
  if (pa !== pb) return pa - pb;
  return cmpStr(a.section, b.section);
};

function serializePagesCsv(rows) {
  return serializeCsv(PAGES_CSV_COLUMNS, rows, cmpPage);
}

function parsePagesCsv(text) {
  return parseCsv(text).map((raw) => coerceRow(raw, PAGES_CSV_COLUMNS, { ints: ['page'], nullable: ['printed'] }));
}

const cmpFigure = (a, b) => {
  const pa = Number(a.page);
  const pb = Number(b.page);
  if (Number.isFinite(pa) && Number.isFinite(pb) && pa !== pb) return pa - pb;
  return cmpStr(a.id, b.id);
};

function serializeFiguresCsv(rows) {
  return serializeCsv(FIGURES_CSV_COLUMNS, rows, cmpFigure);
}

function parseFiguresCsv(text) {
  return parseCsv(text).map((raw) => coerceRow(raw, FIGURES_CSV_COLUMNS, {
    ints: ['page', 'width', 'height'], nullable: ['section', 'hash', 'updatedAt'],
  }));
}

function serializeSummariesCsv(rows) {
  return serializeCsv(SUMMARIES_CSV_COLUMNS, rows, (a, b) => cmpStr(a.id, b.id));
}

function parseSummariesCsv(text) {
  return parseCsv(text).map((raw) => coerceRow(raw, SUMMARIES_CSV_COLUMNS, { nullable: ['hash', 'model', 'updatedAt'] }));
}

/**
 * Row-union of a truth CSV with its sync twin. Rows sharing `key` are decided
 * by `prefer(canonicalRow, twinRow)` (returns the winner; default canonical).
 * Twin-only rows are appended in twin order.
 */
function mergeCsvTwin(canonicalRows, twinRows, { key = 'id', prefer } = {}) {
  const pick = typeof prefer === 'function' ? prefer : (a) => a;
  const out = [];
  const index = new Map();
  for (const row of Array.isArray(canonicalRows) ? canonicalRows : []) {
    if (!row) continue;
    const k = toStr(row[key]);
    if (index.has(k)) continue;
    index.set(k, out.length);
    out.push(row);
  }
  for (const row of Array.isArray(twinRows) ? twinRows : []) {
    if (!row) continue;
    const k = toStr(row[key]);
    if (index.has(k)) {
      const i = index.get(k);
      const winner = pick(out[i], row);
      if (winner && typeof winner === 'object') out[i] = winner;
    } else {
      index.set(k, out.length);
      out.push(row);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Keywords (deterministic TF-IDF)
// ---------------------------------------------------------------------------

const STOPWORDS = {
  en: 'a an and are as at be been but by can could do does did for from had has have he her here his how i if in into is it its just me more most my no nor not of on one only or other our out she should so some such than that the their them then there these they this those to too very was we were what when where which while who whom why will with would you your'.split(' '),
  de: 'aber alle als also am an auch auf aus bei bin bis bist da damit dann das dass dem den der des die dies diese dieser dieses doch dort du durch ein eine einem einen einer eines er es für gegen hat hatte haben hier hin ich ihr ihre im in ist ja jede jedem jeden jeder jedes kann kein keine können mein mit nach nicht noch nun nur ob oder sein seine sich sie sind so über um und uns unser vom von vor war was weil wenn wer werden wie wir wird wo zu zum zur'.split(' '),
  fr: 'a à afin ainsi alors au aucun aussi autre aux avec ce cela ces cet cette ceux chaque ci comme dans de des donc dont du elle elles en entre est et été être eux il ils je la le les leur leurs lui ma mais me même mes moi mon ne ni nos notre nous on ont ou où par pas plus pour qu que quel quelle qui sa sans se ses si son sont sur ta te tes toi ton tous tout toute toutes tu un une vos votre vous y'.split(' '),
  es: 'a al algo algunos ante antes aquel aquellos así como con contra cual cuales cuando de del desde donde dos e el ella ellas ellos en entre era eran es esa esas ese eso esos esta estas este esto estos fue fueron ha hace han hasta hay la las le les lo los más me mi mis muy nada ni no nos nosotros nuestra nuestro o os otra otro para pero poco por porque que quien se sea ser si sí sin sobre son su sus también tan te tiene todo todos tu tus un una uno unos y ya yo'.split(' '),
};
const STOPSETS = {};
for (const lang of Object.keys(STOPWORDS)) STOPSETS[lang] = new Set(STOPWORDS[lang]);

const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const WORD_RE = /\p{L}[\p{L}\p{N}'’-]*/gu;

function stopSetFor(language) {
  const lang = toStr(language).toLowerCase().slice(0, 2);
  if (lang && lang !== 'en' && STOPSETS[lang]) return new Set([...STOPSETS.en, ...STOPSETS[lang]]);
  return STOPSETS.en;
}

/** Tokens in order of appearance: unicode words (lowercased) + CJK bigrams. */
function tokenize(text, language) {
  const stop = stopSetFor(language);
  const out = [];
  const src = toStr(text);
  const latin = src.replace(CJK_RUN_RE, (run) => {
    if (run.length === 1) out.push(run);
    for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2));
    return ' ';
  });
  const matches = latin.toLowerCase().match(WORD_RE) || [];
  for (let raw of matches) {
    raw = raw.replace(/^['’-]+|['’-]+$/g, '');
    if (raw.length < 2 || raw.length > 40) continue;
    if (stop.has(raw)) continue;
    out.push(raw);
  }
  return out;
}

function termFrequencies(tokens) {
  const tf = new Map(); // insertion order = first occurrence order
  for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
  return tf;
}

function rankTerms(tf, totalTokens, df, totalDocs, top) {
  const n = Math.max(1, Number(totalDocs) || 1);
  const scored = [];
  let ix = 0;
  for (const [term, count] of tf) {
    const d = Number(df && df[term]) || 0;
    const idf = Math.log((n + 1) / (d + 1)) + 1;
    scored.push({ term, score: (count / Math.max(1, totalTokens)) * idf, ix: ix++ });
  }
  scored.sort((a, b) => (b.score - a.score) || (a.ix - b.ix));
  return scored.slice(0, top).map((s) => s.term);
}

/**
 * TF-IDF keywords for every body in a volume. Returns
 * `{ keywordsById: { id: string[] }, df: { term: docCount }, totalDocs }`.
 */
function extractKeywords(bodiesById, { top = 24, language } = {}) {
  const ids = Object.keys(bodiesById || {});
  const tfs = {};
  const df = {};
  for (const id of ids) {
    const tokens = tokenize(bodiesById[id], language);
    const tf = termFrequencies(tokens);
    tfs[id] = { tf, total: tokens.length };
    for (const term of tf.keys()) df[term] = (df[term] || 0) + 1;
  }
  const keywordsById = {};
  for (const id of ids) keywordsById[id] = rankTerms(tfs[id].tf, tfs[id].total, df, ids.length, top);
  return { keywordsById, df, totalDocs: ids.length };
}

/**
 * Incremental keywords for one body using a persisted DF map. Identical to
 * extractKeywords' ranking for that body ONLY when `df` already counts this
 * body's current terms (and not its previous ones) — see adjustDf.
 */
function keywordsForSection(body, df, totalDocs, { top = 24, language } = {}) {
  const tokens = tokenize(body, language);
  return rankTerms(termFrequencies(tokens), tokens.length, df || {}, totalDocs, top);
}

/**
 * Exact per-volume DF maintenance for a single changed section, so the save
 * path ranks byte-identically to a full Reindex without re-tokenizing the
 * whole volume: subtract the term set of `previousBody` (null when the
 * section is new), add the term set of `body` (null when it was deleted).
 * Returns a NEW map (zero counts dropped); `df` is not mutated.
 * Invariant: adjustDf(extractKeywords(A).df, { previousBody: A[id], body: B[id] })
 * deep-equals extractKeywords(B).df when A and B differ only in `id`.
 */
function adjustDf(df, { previousBody, body, language } = {}) {
  const out = {};
  for (const [term, n] of Object.entries(df || {})) {
    const c = Number(n) || 0;
    if (c > 0) out[term] = c;
  }
  if (previousBody !== null && previousBody !== undefined) {
    for (const term of new Set(tokenize(previousBody, language))) {
      const c = (out[term] || 0) - 1;
      if (c > 0) out[term] = c; else delete out[term];
    }
  }
  if (body !== null && body !== undefined) {
    for (const term of new Set(tokenize(body, language))) out[term] = (out[term] || 0) + 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Text hygiene — characters no store downstream can hold
// ---------------------------------------------------------------------------

// PDF fonts without a ToUnicode map (diagram and symbol faces above all) emit
// C0 control codes as "text". They mean nothing to a reader, and Postgres
// refuses them outright: a NUL in a text column is an invalid byte sequence,
// and its JSON escape in a jsonb value is an "unsupported Unicode escape
// sequence". A lone surrogate (a pair cut in half by a slice) is likewise
// invalid JSON to Postgres.
//
// Every replacement is ONE UTF-16 code unit for one code unit, so the string
// keeps its length: chunk offsets in an exported vector bundle, unit offsets
// and page breaks all still point at the same characters afterwards.
const UNSAFE_CONTROL_RE = /[ --]/g;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const UNSAFE_TEXT_TEST_RE = /[ --\uD800-\uDFFF]/;

function sanitizeText(text) {
  const t = toStr(text);
  if (!UNSAFE_TEXT_TEST_RE.test(t)) return t;
  return t.replace(UNSAFE_CONTROL_RE, ' ').replace(LONE_SURROGATE_RE, '�');
}

// sanitizeText over every string inside a JSON-shaped value (keys included).
// Returns the input itself when nothing had to change.
function sanitizeJsonValue(value, depth = 0) {
  if (typeof value === 'string') return sanitizeText(value);
  if (!value || typeof value !== 'object' || depth > 32) return value;
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((v) => { const s = sanitizeJsonValue(v, depth + 1); if (s !== v) changed = true; return s; });
    return changed ? out : value;
  }
  let changed = false;
  const out = {};
  for (const key of Object.keys(value)) {
    const k = sanitizeText(key);
    const s = sanitizeJsonValue(value[key], depth + 1);
    if (k !== key || s !== value[key]) changed = true;
    out[k] = s;
  }
  return changed ? out : value;
}

// ---------------------------------------------------------------------------
// Conflict markers (port of localTools.js buildStrippedView — incoming side kept)
// ---------------------------------------------------------------------------

const HEAD_RX = /^<{7}( |$)/;
const SEP_RX = /^={7}\s*$/;
const FOOTER_RX = /^>{7}( |$)/;

function stripConflictMarkers(text) {
  const diskLines = toStr(text).split('\n');
  const stripped = [];
  let blocks = 0;
  let i = 0;
  while (i < diskLines.length) {
    if (HEAD_RX.test(diskLines[i])) {
      let sepIdx = -1;
      let footerIdx = -1;
      let j = i + 1;
      while (j < diskLines.length) {
        if (HEAD_RX.test(diskLines[j])) break;
        if (sepIdx === -1 && SEP_RX.test(diskLines[j])) sepIdx = j;
        else if (FOOTER_RX.test(diskLines[j])) { footerIdx = j; break; }
        j++;
      }
      if (sepIdx !== -1 && footerIdx !== -1) {
        for (let k = sepIdx + 1; k < footerIdx; k++) stripped.push(diskLines[k]);
        blocks++;
        i = footerIdx + 1;
        continue;
      }
      // Malformed — emit as plain content so nothing is lost.
    }
    stripped.push(diskLines[i]);
    i++;
  }
  return { text: stripped.join('\n'), pendingUserReview: blocks > 0 };
}

// ---------------------------------------------------------------------------
// Outline tree + navigation
// ---------------------------------------------------------------------------

function buildOutlineTree(rows) {
  const list = (Array.isArray(rows) ? rows : []).filter(Boolean).slice().sort(cmpOrderId);
  const byId = {};
  for (const r of list) byId[toStr(r.id)] = { ...r, children: [] };
  const roots = [];
  for (const r of list) {
    const node = byId[toStr(r.id)];
    const parent = r.parent ? byId[toStr(r.parent)] : null;
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  return { roots, byId, order: list.map((r) => toStr(r.id)) };
}

function neighborsFor(rows, sectionId) {
  const list = (Array.isArray(rows) ? rows : []).filter(Boolean).slice().sort(cmpOrderId);
  const id = toStr(sectionId);
  const ix = list.findIndex((r) => toStr(r.id) === id);
  if (ix === -1) return { prev: null, next: null, parent: null, firstChild: null };
  const row = list[ix];
  const parent = row.parent ? list.find((r) => toStr(r.id) === toStr(row.parent)) || null : null;
  const firstChild = list.find((r) => toStr(r.parent) === id) || null;
  return {
    prev: ix > 0 ? list[ix - 1] : null,
    next: ix + 1 < list.length ? list[ix + 1] : null,
    parent,
    firstChild,
  };
}

// ---------------------------------------------------------------------------
// Body slicing + page re-anchoring
// ---------------------------------------------------------------------------

/** [start, end) char ranges of fenced code blocks (``` or ~~~). */
function fenceRanges(body) {
  const ranges = [];
  const re = /^[ \t]{0,3}(`{3,}|~{3,})/gm;
  let open = null;
  let m;
  while ((m = re.exec(body))) {
    const marker = m[1][0];
    if (!open) open = { start: m.index, marker };
    else if (marker === open.marker) {
      const lineEnd = body.indexOf('\n', m.index);
      ranges.push([open.start, lineEnd === -1 ? body.length : lineEnd + 1]);
      open = null;
    }
  }
  if (open) ranges.push([open.start, body.length]);
  return ranges;
}

/**
 * Slice a body at a paragraph boundary. Never splits inside a fenced code
 * block when a boundary before the fence is available.
 */
function sliceBody(body, { offset = 0, maxChars } = {}) {
  const src = toStr(body);
  const total = src.length;
  const start = Math.min(total, Math.max(0, Math.floor(Number(offset) || 0)));
  const max = Number(maxChars);
  if (!Number.isFinite(max) || max <= 0 || start + max >= total) {
    return { slice: src.slice(start), offset: start, end: total, total, hasMore: false };
  }
  const hardEnd = start + max;
  const floor = start + Math.max(1, Math.floor(max * 0.4));
  let cut = -1;
  const para = src.lastIndexOf('\n\n', hardEnd);
  if (para >= floor) cut = para + 2;
  else {
    const nl = src.lastIndexOf('\n', hardEnd);
    if (nl >= floor) cut = nl + 1;
  }
  if (cut === -1) cut = hardEnd;
  for (const [fs, fe] of fenceRanges(src)) {
    if (cut > fs && cut < fe) {
      if (fs > start) cut = fs;
      break;
    }
  }
  if (cut <= start) cut = Math.min(total, hardEnd);
  return { slice: src.slice(start, cut), offset: start, end: cut, total, hasMore: cut < total };
}

const SOFT_CHARS_RE = /[*_`#>\[\]|~]/;

// Normalised view of a body (lowercase, markdown decoration and whitespace
// collapsed) with a map back to original offsets.
function normalizedIndex(text) {
  const chars = [];
  const map = [];
  let pendingSpace = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (/\s/.test(ch)) { pendingSpace = chars.length > 0; continue; }
    if (SOFT_CHARS_RE.test(ch)) continue;
    if (pendingSpace) { chars.push(' '); map.push(i); pendingSpace = false; }
    chars.push(ch.toLowerCase());
    map.push(i);
  }
  return { text: chars.join(''), map };
}

const lineStartBefore = (text, offset) => {
  const nl = text.lastIndexOf('\n', Math.max(0, offset - 1));
  return nl === -1 ? 0 : nl + 1;
};

/**
 * Re-anchor page starts inside a (possibly edited) body from the page-start
 * prefixes recorded at ingest. Confidence: 'exact' (verbatim or
 * whitespace-normalised hit), 'approx' (first 20 chars only), 'section'
 * (not found; offset null, or 0 for the section's first page).
 */
function pageBreaksFor(body, pagePrefixes) {
  const src = toStr(body);
  const list = Array.isArray(pagePrefixes) ? pagePrefixes : [];
  const norm = normalizedIndex(src);
  const out = [];
  let cursor = 0;
  let normCursor = 0;
  list.forEach((entry, ix) => {
    const prefix = toStr(entry && entry.prefix).trim();
    const page = entry ? entry.page : null;
    const printed = entry && entry.printed !== undefined ? entry.printed : null;
    let offset = null;
    let confidence = 'section';
    if (prefix) {
      let hit = src.indexOf(prefix, cursor);
      if (hit !== -1) {
        offset = lineStartBefore(src, hit);
        confidence = 'exact';
      } else {
        const np = normalizedIndex(prefix).text;
        if (np) {
          let nhit = norm.text.indexOf(np, normCursor);
          if (nhit !== -1) {
            offset = lineStartBefore(src, norm.map[nhit]);
            confidence = 'exact';
          } else {
            const short = np.slice(0, 20);
            if (short.length >= 8) {
              nhit = norm.text.indexOf(short, normCursor);
              if (nhit !== -1) {
                offset = lineStartBefore(src, norm.map[nhit]);
                confidence = 'approx';
              }
            }
          }
        }
      }
    }
    if (offset === null && ix === 0) offset = 0;
    if (offset !== null) {
      cursor = Math.max(cursor, offset);
      // Advance the normalised cursor to the same point.
      let n = normCursor;
      while (n < norm.map.length && norm.map[n] < offset) n++;
      normCursor = n;
    }
    out.push({ page, printed, offset, confidence });
  });
  return out;
}

// ---------------------------------------------------------------------------
// Citations + path predicates
// ---------------------------------------------------------------------------

function buildCitation({ libraryPath, volumeFolder, volumeTitle, section, sourceFile } = {}) {
  const sec = section || {};
  const libPath = normalizePath(libraryPath);
  const folder = toStr(volumeFolder);
  const title = toStr(sec.title);
  const volTitle = toStr(volumeTitle) || folder;
  const label = volTitle ? `${volTitle} › ${title}` : title;
  const href = `doc:${libPath}/${folder}/${sectionRelPath(sec.file)}#${toStr(sec.id)}`;
  const pages = pagesOf(sec);
  const printedPages = printedPagesOf(sec);
  const src = normalizePath(sourceFile);
  const page = src && pages ? `doc:${src}#p${pages[0]}` : null;
  return {
    label,
    section: href,
    page,
    pages: pages || null,
    printedPages: printedPages || null,
    markdown: `[[${wikiLabel(label)}|${href}]]`,
  };
}

// Path-shape predicates. A segment is `[^/]+` minus the traversal names `.`
// and `..`, so `documents/../../x/sections/a.md` never matches and callers
// that join a matched path onto the workspace can't be walked out of it.
const SEG = '(?:(?!\\.\\.?\\/)[^/]+\\/)';
const SECTION_PATH_RE = new RegExp(`^documents\\/${SEG}{2,}sections\\/(?!\\.\\.?$)[^/]+\\.md$`);
// One segment, not two: a playbook sits directly under the library folder,
// where a volume would be — `documents/<Library>/playbooks/<file>.md`.
const PLAYBOOK_PATH_RE = new RegExp(`^documents\\/${SEG}{1,}playbooks\\/(?!\\.\\.?$)[^/]+\\.md$`);
const GENERATED_FILE_RE = new RegExp(`^documents\\/${SEG}{2,}(?:sections\\.csv|outline\\.md)$`);
const TRUTH_CSV_RE = new RegExp(`^documents\\/${SEG}{2,}(?:pages|figures|summaries)(?:-conflict[^/]*)?\\.csv$`);

const isLibrarySectionPath = (relPath) => SECTION_PATH_RE.test(normalizePath(relPath));
const isLibraryPlaybookPath = (relPath) => PLAYBOOK_PATH_RE.test(normalizePath(relPath));
const isLibraryGeneratedFile = (relPath) => GENERATED_FILE_RE.test(normalizePath(relPath));
const isLibraryTruthCsv = (relPath) => TRUTH_CSV_RE.test(normalizePath(relPath));

// Every ingested section starts with `---\nhillnote: library-section` (see
// serializeSectionFrontmatter — 'hillnote' is always the first key). Renderer
// consumers that hold the file body use this instead of the bare path regex,
// so a user folder literally named `sections/` two levels deep is never
// mistaken for a volume (no marker IO needed). Only the first 4 KB is scanned
// and the key must sit inside the opening frontmatter fence.
const SECTION_FRONT_RE = /^---\r?\n(?:(?!---\r?\n)[^\n]*\n){0,40}?hillnote:[ \t]*['"]?library-section\b/;
const hasLibrarySectionFrontmatter = (text) => SECTION_FRONT_RE.test(toStr(text).slice(0, 4096));
const isLibrarySectionDoc = (relPath, text) => isLibrarySectionPath(relPath) && hasLibrarySectionFrontmatter(text);

const PLAYBOOK_FRONT_RE = /^---\r?\n(?:(?!---\r?\n)[^\n]*\n){0,40}?hillnote:[ \t]*['"]?library-playbook\b/;
const hasLibraryPlaybookFrontmatter = (text) => PLAYBOOK_FRONT_RE.test(toStr(text).slice(0, 4096));
const isLibraryPlaybookDoc = (relPath, text) => isLibraryPlaybookPath(relPath) && hasLibraryPlaybookFrontmatter(text);

// Exactly one safe path segment (no separators, no traversal, no control
// chars, ≤ 255 chars). Readers apply it to on-disk config values that are
// later joined onto a folder (volume.files.sectionsDir, volumeFolder args).
const isSafePathSegment = (name) => typeof name === 'string'
  && name.length > 0 && name.length <= 255
  && !/[\\/\x00-\x1f\x7f]/.test(name)
  && name !== '.' && name !== '..';

// ---------------------------------------------------------------------------
// Language detection + FTS helpers
// ---------------------------------------------------------------------------

const LANG_MARKERS = {
  en: 'the and of to in is that for with as are was this which by from be have not on it or an at'.split(' '),
  de: 'der die das und ist nicht mit von den dem ein eine auch sich auf für werden wird nach bei zu'.split(' '),
  fr: 'le la les des une est et dans pour que qui pas sur avec par ce cette sont au aux ne plus'.split(' '),
  es: 'el la los las una es y en que por con para del se no como más pero sus este esta'.split(' '),
  it: 'il la gli le della delle di che è per con non una sono nel nella del anche come più'.split(' '),
  pt: 'o os as uma é não com para que por dos das mais como mas ao aos pelo pela são'.split(' '),
  nl: 'de het een en van is dat niet met voor zijn op te ook maar aan bij naar worden'.split(' '),
};
const LANG_SETS = {};
for (const l of Object.keys(LANG_MARKERS)) LANG_SETS[l] = new Set(LANG_MARKERS[l]);

const SCRIPT_TESTS = [
  ['ja', /[\p{Script=Hiragana}\p{Script=Katakana}]/u],
  ['ko', /\p{Script=Hangul}/u],
  ['zh', /\p{Script=Han}/u],
  ['ru', /\p{Script=Cyrillic}/u],
  ['ar', /\p{Script=Arabic}/u],
  ['he', /\p{Script=Hebrew}/u],
  ['el', /\p{Script=Greek}/u],
  ['th', /\p{Script=Thai}/u],
  ['hi', /\p{Script=Devanagari}/u],
];

function detectLanguage(sampleText) {
  const src = toStr(sampleText).slice(0, 20000);
  if (!src.trim()) return 'und';
  const letters = src.match(/\p{L}/gu) || [];
  if (!letters.length) return 'und';
  for (const [lang, re] of SCRIPT_TESTS) {
    const hits = letters.filter((c) => re.test(c)).length;
    if (hits / letters.length >= 0.3) return lang;
  }
  const words = (src.toLowerCase().match(/\p{L}+/gu) || []).slice(0, 1500);
  if (words.length < 12) return 'und';
  const scores = Object.keys(LANG_SETS).map((l) => {
    let n = 0;
    for (const w of words) if (LANG_SETS[l].has(w)) n++;
    return { lang: l, n };
  }).sort((a, b) => b.n - a.n);
  const best = scores[0];
  const second = scores[1];
  if (best.n < Math.max(3, words.length * 0.02)) return 'und';
  if (second && second.n * 1.3 > best.n) return 'und';
  return best.lang;
}

const NO_SPACE_LANGS = new Set(['zh', 'ja', 'ko', 'th']);

function ftsTableFor(language) {
  const lang = toStr(language).toLowerCase().slice(0, 2);
  if (lang === 'en') return 'library_fts_en';
  if (NO_SPACE_LANGS.has(lang)) return 'library_fts_tri';
  return 'library_fts_uni';
}

// FTS5 MATCH construction lives in ftsQuery.js — dependency-free, so the
// renderer's document content index builds queries exactly as the library
// does. Re-exported below; this module's API is unchanged.
// (inlined from src/lib/ftsQuery.js by scripts/sync-library-schema.js)
const { buildFtsQuery } = (() => {
// FTS5 query construction shared by the Library index and the document
// content index (global search, ⌘K).
//
// Extracted from librarySchema.js so the renderer's document indexer and the
// main-process library index build MATCH strings the same way without the
// schema module's CSV/YAML dependencies. librarySchema.js requires and
// re-exports buildFtsQuery, so its public API is unchanged. Dependency-free
// CommonJS on purpose — both processes (and the library workers, through
// librarySchema) load it; no window/fs at module scope.
//
// module.exports stays a single literal object — webpack's CJS named-export
// analysis needs that for `import { buildFtsQuery } from './ftsQuery'`.

const toStr = (v) => (v === null || v === undefined ? '' : String(v));

const QUERY_STOP = new Set('a an and are as at be by for from has have in is it its of on or that the this to was were will with not but if then than so do does did which who whom what when where how their there they them he she we you your our i me my'.split(' '));
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
const ftsQuote = (s) => `"${s.replace(/"/g, '""')}"`;

/**
 * FTS5 MATCH terms: every token double-quoted (implicit AND), user-quoted
 * phrases preserved, `*` on the last unquoted token (≥ 3 chars), stoplist
 * tokens dropped only when other terms remain. Never empty: falls back to
 * quoting the whole string. Scope tokens are added by the caller.
 */
function buildFtsQuery(query, { prefix = true } = {}) {
  const src = toStr(query).trim();
  if (!src) return '""';
  const phrases = [];
  const rest = src.replace(/"([^"]*)"|“([^”]*)”/g, (m, a, b) => {
    const inner = toStr(a !== undefined ? a : b).trim();
    if (inner) phrases.push(inner);
    return ' ';
  });
  const rawTokens = rest.match(/[\p{L}\p{N}_][\p{L}\p{N}_'’-]*/gu) || [];
  let tokens = rawTokens.map((t) => t.replace(/^['’-]+|['’-]+$/g, '')).filter(Boolean);
  const kept = tokens.filter((t) => !QUERY_STOP.has(t.toLowerCase()));
  if (kept.length || phrases.length) tokens = kept;
  const terms = phrases.map(ftsQuote);
  tokens.forEach((t, ix) => {
    const last = ix === tokens.length - 1;
    const canPrefix = prefix && last && t.length >= 3 && !CJK_CHAR_RE.test(t);
    terms.push(ftsQuote(t) + (canPrefix ? '*' : ''));
  });
  if (!terms.length) return ftsQuote(src);
  return terms.join(' ');
}

// FTS5 ANDs every token, so one absent word returns nothing at all — the
// common failure for clinical and legal phrasing ("metformin contraindications
// renal impairment"). When the strict tier comes back thin, the same terms are
// retried as OR and bm25 ranks by how many actually matched.
const RELAX_MIN_RESULTS = 3;
function orQueryOf(terms) {
  const parts = String(terms || '').match(/"[^"]*"\*?|\S+/g) || [];
  if (parts.length < 2) return null;
  return parts.join(' OR ');
}

return {
  QUERY_STOP,
  CJK_CHAR_RE,
  ftsQuote,
  buildFtsQuery,
  RELAX_MIN_RESULTS,
  orQueryOf,
};
})();

// ---------------------------------------------------------------------------
// Section matching (re-import)
// ---------------------------------------------------------------------------

function bigrams(s) {
  const out = new Map();
  for (let i = 0; i + 1 < s.length; i++) {
    const g = s.slice(i, i + 2);
    out.set(g, (out.get(g) || 0) + 1);
  }
  return out;
}

/** Sørensen–Dice similarity over character bigrams of normalised titles. */
function titleSimilarity(a, b) {
  const x = normalizeTitle(a);
  const y = normalizeTitle(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const bx = bigrams(x);
  const by = bigrams(y);
  let inter = 0;
  for (const [g, n] of bx) inter += Math.min(n, by.get(g) || 0);
  const total = (x.length - 1) + (y.length - 1);
  return total > 0 ? (2 * inter) / total : 0;
}

/** exact id → fuzzy title within ±3 order → new (prevId null). */
function matchSections(prevRows, nextSections) {
  const prev = (Array.isArray(prevRows) ? prevRows : []).filter(Boolean);
  const next = (Array.isArray(nextSections) ? nextSections : []).filter(Boolean);
  const prevById = new Map(prev.map((r) => [toStr(r.id), r]));
  const used = new Set();
  const out = new Array(next.length);
  next.forEach((n, ix) => {
    const id = toStr(n.id);
    if (prevById.has(id) && !used.has(id)) {
      used.add(id);
      out[ix] = { prevId: id, next: n };
    }
  });
  next.forEach((n, ix) => {
    if (out[ix]) return;
    let best = null;
    let bestScore = 0;
    for (const p of prev) {
      const pid = toStr(p.id);
      if (used.has(pid)) continue;
      if (Math.abs((Number(p.order) || 0) - (Number(n.order) || 0)) > 3) continue;
      const score = titleSimilarity(p.title, n.title);
      if (score >= 0.8 && score > bestScore) { best = p; bestScore = score; }
    }
    if (best) {
      used.add(toStr(best.id));
      out[ix] = { prevId: toStr(best.id), next: n };
    } else out[ix] = { prevId: null, next: n };
  });
  return out;
}

// ---------------------------------------------------------------------------
// Share zip
// ---------------------------------------------------------------------------

function parseZipManifest(json) {
  let m = json;
  if (typeof json === 'string') {
    try { m = JSON.parse(json); } catch { throw new Error('Library manifest is not valid JSON'); }
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error('Library manifest must be an object');
  if (m.format !== 'hillnote-library') throw new Error('Not a Hillnote library archive (format mismatch)');
  const version = Number(m.version);
  if (!Number.isInteger(version) || version < 1) throw new Error('Library manifest has an invalid version');
  if (version > 1) throw new Error(`Library manifest version ${version} is newer than this app supports`);
  const lib = m.library;
  if (!lib || typeof lib !== 'object' || Array.isArray(lib)) throw new Error('Library manifest is missing "library"');
  if (!toStr(lib.title).trim()) throw new Error('Library manifest is missing the library title');
  const volumes = Array.isArray(lib.volumes) ? lib.volumes : [];
  for (const v of volumes) {
    if (!v || typeof v !== 'object' || !toStr(v.folder).trim()) throw new Error('Library manifest has a volume without a folder');
    if (!validateZipEntryName(`documents/x/${v.folder}`) || toStr(v.folder).includes('/')) throw new Error(`Invalid volume folder "${v.folder}"`);
  }
  const entries = Number(m.entries);
  if (m.entries !== undefined && (!Number.isInteger(entries) || entries < 0)) throw new Error('Library manifest has an invalid entry count');
  if (Number.isInteger(entries) && entries > LIMITS.zipMaxEntries) throw new Error('Library archive has too many entries');
  return {
    format: 'hillnote-library',
    version,
    exportedAt: m.exportedAt === undefined ? null : m.exportedAt,
    app: m.app === undefined ? null : m.app,
    library: {
      id: LIBRARY_ID_RE.test(toStr(lib.id)) ? lib.id : null,
      title: String(lib.title).trim(),
      emoji: toStr(lib.emoji) || '📚',
      volumes: volumes.map((v) => ({
        id: VOLUME_ID_RE.test(toStr(v.id)) ? v.id : null,
        title: toStr(v.title) || toStr(v.folder),
        folder: String(v.folder),
        sourceKind: v.sourceKind === undefined ? null : v.sourceKind,
        pages: asInt(v.pages),
        sections: asInt(v.sections),
      })),
    },
    includesOriginals: !!m.includesOriginals,
    includesImages: m.includesImages === undefined ? true : !!m.includesImages,
    entries: Number.isInteger(entries) ? entries : null,
  };
}

/** Safe, workspace-relative, forward-slash entry name. */
/**
 * Safe, workspace-relative, forward-slash entry name. A single trailing '/'
 * (a directory entry as written by `zip -r` / Finder) is tolerated — the
 * importer skips directory entries but must not refuse the whole archive.
 * Dot-prefixed segments are rejected everywhere: `.hillnote/**` is
 * machine-local by contract and a `documents/.evil/` library would import
 * invisibly (every walker skips dot-folders).
 */
function validateZipEntryName(name) {
  if (typeof name !== 'string' || !name) return false;
  if (name.length > 1024) return false;
  if (/[\x00-\x1f\x7f]/.test(name)) return false;
  if (name.includes('\\')) return false;
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.startsWith('//')) return false;
  const trimmed = name.endsWith('/') ? name.slice(0, -1) : name;
  if (!trimmed) return false;
  const parts = trimmed.split('/');
  if (parts.some((p) => p === '' || p.startsWith('.'))) return false;
  return true;
}

// ---------------------------------------------------------------------------
// SQLite schema (main-process connection only)
// ---------------------------------------------------------------------------

// `summary` is appended, never inserted: snippet() addresses `body` by index 4.
const FTS_COLUMNS = 'scope, item_id UNINDEXED, title, title_exact, body, keywords, figure_text, summary';

const LIBRARY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS libraries (
  workspace_id TEXT NOT NULL,
  library_id TEXT NOT NULL,
  folder_path TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  emoji TEXT,
  language TEXT,
  fts_table TEXT,
  summary TEXT,
  volumes INTEGER NOT NULL DEFAULT 0,
  sections INTEGER NOT NULL DEFAULT 0,
  figures INTEGER NOT NULL DEFAULT 0,
  status TEXT,
  updated_at TEXT,
  manifest_hash TEXT,
  embeddings_enabled INTEGER NOT NULL DEFAULT 0,
  indexed_at TEXT,
  UNIQUE(workspace_id, library_id)
);
CREATE INDEX IF NOT EXISTS idx_libraries_ws_path ON libraries(workspace_id, folder_path);

CREATE TABLE IF NOT EXISTS library_volumes (
  workspace_id TEXT NOT NULL,
  library_id TEXT NOT NULL,
  volume_id TEXT NOT NULL,
  folder_path TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  source_kind TEXT,
  source_file TEXT,
  source_synced INTEGER NOT NULL DEFAULT 0,
  pages INTEGER,
  sections INTEGER NOT NULL DEFAULT 0,
  figures INTEGER NOT NULL DEFAULT 0,
  status TEXT,
  manifest_hash TEXT,
  sections_csv_hash TEXT,
  content_hash TEXT,
  df_blob BLOB,
  unit_noun TEXT,
  updated_at TEXT,
  UNIQUE(workspace_id, volume_id)
);
CREATE INDEX IF NOT EXISTS idx_library_volumes_ws_lib ON library_volumes(workspace_id, library_id);

CREATE TABLE IF NOT EXISTS library_sections (
  workspace_id TEXT NOT NULL,
  library_id TEXT NOT NULL,
  volume_id TEXT NOT NULL,
  section_id TEXT NOT NULL,
  parent_id TEXT,
  level INTEGER NOT NULL DEFAULT 1,
  ord INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL DEFAULT '',
  file TEXT NOT NULL DEFAULT '',
  page_start INTEGER,
  page_end INTEGER,
  printed_start TEXT,
  printed_end TEXT,
  words INTEGER NOT NULL DEFAULT 0,
  chars INTEGER NOT NULL DEFAULT 0,
  child_count INTEGER NOT NULL DEFAULT 0,
  figure_count INTEGER NOT NULL DEFAULT 0,
  ocr INTEGER NOT NULL DEFAULT 0,
  retired INTEGER NOT NULL DEFAULT 0,
  hash TEXT,
  ingest_hash TEXT,
  edited INTEGER NOT NULL DEFAULT 0,
  pending_review INTEGER NOT NULL DEFAULT 0,
  keywords TEXT,
  summary TEXT,
  mtime_ms REAL,
  size INTEGER,
  fts_rowid INTEGER,
  page_prefixes TEXT,
  UNIQUE(workspace_id, section_id)
);
CREATE INDEX IF NOT EXISTS idx_library_sections_ws_vol_ord ON library_sections(workspace_id, volume_id, ord);
CREATE INDEX IF NOT EXISTS idx_library_sections_ws_vol_parent_ord ON library_sections(workspace_id, volume_id, parent_id, ord);
CREATE INDEX IF NOT EXISTS idx_library_sections_ws_file ON library_sections(workspace_id, file);
CREATE INDEX IF NOT EXISTS idx_library_sections_ws_lib ON library_sections(workspace_id, library_id);

CREATE VIRTUAL TABLE IF NOT EXISTS library_fts_en USING fts5(${FTS_COLUMNS}, tokenize = 'porter unicode61');
CREATE VIRTUAL TABLE IF NOT EXISTS library_fts_uni USING fts5(${FTS_COLUMNS}, tokenize = 'unicode61 remove_diacritics 2');

CREATE TABLE IF NOT EXISTS library_units (
  workspace_id TEXT NOT NULL,
  library_id TEXT NOT NULL,
  volume_id TEXT NOT NULL,
  section_id TEXT NOT NULL,
  unit_id TEXT NOT NULL,
  level INTEGER NOT NULL DEFAULT 2,
  ord INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL DEFAULT '',
  label TEXT,
  body_offset INTEGER NOT NULL DEFAULT 0,
  end_offset INTEGER NOT NULL DEFAULT 0,
  page INTEGER,
  printed TEXT,
  chars INTEGER NOT NULL DEFAULT 0,
  fts_rowid INTEGER,
  UNIQUE(workspace_id, unit_id)
);
CREATE INDEX IF NOT EXISTS idx_library_units_ws_sec_off ON library_units(workspace_id, section_id, body_offset);
CREATE INDEX IF NOT EXISTS idx_library_units_ws_vol_ord ON library_units(workspace_id, volume_id, ord);

CREATE TABLE IF NOT EXISTS library_figures (
  workspace_id TEXT NOT NULL,
  volume_id TEXT NOT NULL,
  figure_id TEXT NOT NULL,
  section_id TEXT,
  page INTEGER,
  file TEXT,
  caption TEXT,
  ocr_text TEXT,
  UNIQUE(workspace_id, volume_id, figure_id)
);
CREATE INDEX IF NOT EXISTS idx_library_figures_ws_vol_section ON library_figures(workspace_id, volume_id, section_id);

CREATE TABLE IF NOT EXISTS library_vectors (
  workspace_id TEXT NOT NULL,
  volume_id TEXT NOT NULL,
  section_id TEXT NOT NULL,
  chunk_ix INTEGER NOT NULL DEFAULT 0,
  text_hash TEXT,
  model TEXT,
  dim INTEGER,
  scale REAL,
  vec BLOB,
  UNIQUE(workspace_id, section_id, chunk_ix, model)
);
CREATE INDEX IF NOT EXISTS idx_library_vectors_ws_vol ON library_vectors(workspace_id, volume_id);

CREATE TABLE IF NOT EXISTS library_scope_ids (
  workspace_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  rowid_int INTEGER NOT NULL,
  UNIQUE(workspace_id, kind, key)
);
`;

// Executed separately: SQLite builds without the trigram tokenizer (< 3.34)
// throw here, so main falls back to LIBRARY_TRIGRAM_FALLBACK_SQL.
const LIBRARY_TRIGRAM_SQL = `CREATE VIRTUAL TABLE IF NOT EXISTS library_fts_tri USING fts5(${FTS_COLUMNS}, tokenize = 'trigram');`;
const LIBRARY_TRIGRAM_FALLBACK_SQL = `CREATE VIRTUAL TABLE IF NOT EXISTS library_fts_tri USING fts5(${FTS_COLUMNS}, tokenize = 'unicode61 remove_diacritics 2');`;

// ---------------------------------------------------------------------------
// Semantic search (P4): paragraph-aligned chunking, int8 vectors, reciprocal
// rank fusion and bounded top-k. Pure and deterministic — the main process
// (libraryEmbed.js / libraryIndex.js), the tests and future ports share it.
// ---------------------------------------------------------------------------

const CHUNK_DEFAULTS = { maxChars: 1200, minChars: 200 };
// Sentence enders: Latin punctuation followed by whitespace (optionally after a
// closing quote/bracket), or CJK full-width enders which take no space.
const CHUNK_SENTENCE_RE = /[.!?][)\]"'”’]*(?=\s)|[。！？]/g;
const CHUNK_CLAUSE_RE = /[,;:](?=\s)|[，；、]/g;
const CHUNK_SPACE_RE = /\s/g;

/**
 * Markdown → plain text for embedding: image/link syntax reduced to its text,
 * heading/list/quote/table markers, fences, anchors, html and emphasis
 * markers dropped, whitespace collapsed. The words themselves are kept.
 */
function cleanChunkText(raw) {
  const t = toStr(raw);
  if (!t.trim()) return '';
  return t
    .replace(/^[ \t]*```[^\n]*$/gm, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?[A-Za-z][^>\n]{0,200}>/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[\[([^\]|]*)(?:\|[^\]]*)?\]\]/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1')
    .replace(/\{#[^}\n]*\}/g, ' ')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/^[ \t]*(?:[-*+]|\d{1,3}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, '')
    .replace(/^[ \t]*[-*_]{3,}[ \t]*$/gm, ' ')
    .replace(/^[ \t]*\|?(?:[ \t]*:?-{2,}:?[ \t]*\|)+[ \t]*:?-{0,}:?[ \t]*\|?[ \t]*$/gm, ' ')
    .replace(/\|/g, ' ')
    .replace(/[*`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// [start, end) raw offsets of blank-line separated paragraphs.
function splitParagraphRanges(src) {
  const out = [];
  const re = /\n[ \t]*\n\s*/g;
  let start = 0;
  let m;
  while ((m = re.exec(src))) {
    out.push([start, m.index]);
    start = m.index + m[0].length;
    if (m[0].length === 0) re.lastIndex++;
  }
  out.push([start, src.length]);
  return out;
}

// Never split a surrogate pair (CJK-safe hard cut).
function safeCut(text, at) {
  if (at <= 0 || at >= text.length) return Math.max(0, Math.min(text.length, at));
  const code = text.charCodeAt(at - 1);
  return code >= 0xd800 && code <= 0xdbff ? at - 1 : at;
}

// Split one over-long paragraph into ≤ maxChars pieces at the last sentence
// end (then clause end, then whitespace) inside the upper half of the window.
function splitLongUnit(text, maxChars) {
  const pieces = [];
  let rest = text;
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars + 1);
    const floor = Math.max(1, Math.floor(maxChars * 0.5));
    let cut = -1;
    for (const re of [CHUNK_SENTENCE_RE, CHUNK_CLAUSE_RE, CHUNK_SPACE_RE]) {
      re.lastIndex = 0;
      let last = -1;
      let mm;
      while ((mm = re.exec(window))) {
        const at = mm.index + mm[0].length;
        if (mm[0].length === 0) re.lastIndex++;
        if (at > maxChars) break;
        if (at >= floor) last = at;
      }
      if (last !== -1) { cut = last; break; }
    }
    if (cut === -1) cut = safeCut(rest, maxChars);
    const head = rest.slice(0, cut).trim();
    if (head) pieces.push(head);
    rest = rest.slice(cut).trim();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

/**
 * chunkBody(body, { maxChars = 1200, minChars = 200 }) -> [{ ix, text, hash, offset }]
 * Paragraph-aligned, deterministic embedding chunks of a section body.
 * Paragraphs are cleaned (cleanChunkText) and packed greedily up to maxChars;
 * an over-long paragraph is split at sentence boundaries; chunks shorter than
 * minChars merge into their previous (else next) neighbour, so a chunk may
 * exceed maxChars by at most minChars. `offset` is the raw-body offset of the
 * chunk's first paragraph; `hash` = hashContent(text) is what library_vectors
 * .text_hash stores, so a changed chunk is detected without re-embedding.
 */
function chunkBody(body, opts = {}) {
  const maxChars = Math.max(100, Math.min(20000, Math.floor(Number(opts.maxChars) || CHUNK_DEFAULTS.maxChars)));
  const minChars = Math.max(0, Math.min(maxChars, Math.floor(Number(opts.minChars === undefined ? CHUNK_DEFAULTS.minChars : opts.minChars) || 0)));
  const src = toStr(body).replace(/\r\n?/g, '\n');
  if (!src.trim()) return [];
  const units = [];
  for (const [start, end] of splitParagraphRanges(src)) {
    const text = cleanChunkText(src.slice(start, end));
    if (!text) continue;
    if (text.length <= maxChars) units.push({ text, offset: start });
    else for (const piece of splitLongUnit(text, maxChars)) units.push({ text: piece, offset: start });
  }
  const chunks = [];
  let cur = null;
  for (const u of units) {
    if (cur && cur.text.length + 1 + u.text.length > maxChars) { chunks.push(cur); cur = null; }
    if (!cur) cur = { text: u.text, offset: u.offset };
    else cur.text += '\n' + u.text;
  }
  if (cur) chunks.push(cur);
  for (let i = chunks.length - 1; i >= 0 && chunks.length > 1; i--) {
    if (chunks[i].text.length >= minChars) continue;
    if (i > 0) {
      chunks[i - 1].text += '\n' + chunks[i].text;
      chunks.splice(i, 1);
    } else {
      chunks[1].text = chunks[0].text + '\n' + chunks[1].text;
      chunks[1].offset = chunks[0].offset;
      chunks.splice(0, 1);
    }
  }
  return chunks.map((c, ix) => ({ ix, text: c.text, hash: hashContent(c.text), offset: c.offset }));
}

/**
 * Symmetric per-vector int8 quantisation: vec[i] = round(v[i] / scale) with
 * scale = max|v| / 127, so dot(a, b) ≈ dotInt8(a.vec, b.vec) * a.scale * b.scale.
 * A zero/non-finite vector quantises to all zeros with scale 0.
 */
function quantizeInt8(vec) {
  const n = vec ? vec.length : 0;
  const out = new Int8Array(n);
  let maxAbs = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.abs(Number(vec[i]));
    if (a > maxAbs) maxAbs = a;
  }
  if (!(maxAbs > 0) || !Number.isFinite(maxAbs)) return { scale: 0, vec: out };
  const scale = maxAbs / 127;
  const inv = 127 / maxAbs;
  for (let i = 0; i < n; i++) {
    let q = Math.round(Number(vec[i]) * inv);
    if (q > 127) q = 127;
    else if (q < -127) q = -127;
    out[i] = q;
  }
  return { scale, vec: out };
}

/** Integer dot product of two int8 vectors (multiply by both scales for the real value). */
function dotInt8(a, b) {
  const n = Math.min(a.length, b.length);
  let acc = 0;
  for (let i = 0; i < n; i++) acc += a[i] * b[i];
  return acc;
}

/**
 * Reciprocal rank fusion of ranked id lists (items are ids or { id }):
 * score(id) = Σ 1 / (k + rank + 1) over the lists containing it (0-based
 * rank; duplicates inside one list count once). Sorted by score desc, then
 * best rank, then id — deterministic. `ranks[i]` is the id's rank in list i
 * (null when absent).
 */
function rrfFuse(lists, opts = {}) {
  const k = Number.isFinite(Number(opts.k)) && Number(opts.k) > 0 ? Number(opts.k) : 60;
  const arr = Array.isArray(lists) ? lists : [];
  const acc = new Map();
  arr.forEach((list, li) => {
    const seen = new Set();
    (Array.isArray(list) ? list : []).forEach((item, rank) => {
      const id = item && typeof item === 'object' ? item.id : item;
      if (id === undefined || id === null || seen.has(id)) return;
      seen.add(id);
      let e = acc.get(id);
      if (!e) {
        e = { id, score: 0, ranks: new Array(arr.length).fill(null) };
        acc.set(id, e);
      }
      e.score += 1 / (k + rank + 1);
      e.ranks[li] = rank;
    });
  });
  const bestRank = (e) => e.ranks.reduce((m, r) => (r === null ? m : Math.min(m, r)), Infinity);
  return [...acc.values()].sort((a, b) => (b.score - a.score) || (bestRank(a) - bestRank(b)) || String(a.id).localeCompare(String(b.id)));
}

// Bounded min-heap on parallel typed arrays (scores / ids) used by topKInt8.
function heapPush(hs, hi, size, score, id) {
  let i = size;
  hs[i] = score; hi[i] = id;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (hs[p] <= hs[i]) break;
    const ts = hs[p]; hs[p] = hs[i]; hs[i] = ts;
    const ti = hi[p]; hi[p] = hi[i]; hi[i] = ti;
    i = p;
  }
}

function heapReplaceRoot(hs, hi, size, score, id) {
  hs[0] = score; hi[0] = id;
  let i = 0;
  for (;;) {
    const l = 2 * i + 1;
    const r = l + 1;
    let m = i;
    if (l < size && hs[l] < hs[m]) m = l;
    if (r < size && hs[r] < hs[m]) m = r;
    if (m === i) break;
    const ts = hs[m]; hs[m] = hs[i]; hs[i] = ts;
    const ti = hi[m]; hi[m] = hi[i]; hi[i] = ti;
    i = m;
  }
}

function heapTopK(scoreOf, count, k) {
  const hs = new Float64Array(k);
  const hi = new Int32Array(k);
  let size = 0;
  for (let i = 0; i < count; i++) {
    const sc = scoreOf(i);
    if (sc === -Infinity || Number.isNaN(sc)) continue;
    if (size < k) heapPush(hs, hi, size++, sc, i);
    else if (sc > hs[0]) heapReplaceRoot(hs, hi, size, sc, i);
  }
  const out = [];
  for (let i = 0; i < size; i++) out.push({ id: hi[i], score: hs[i] });
  out.sort((a, b) => (b.score - a.score) || (a.id - b.id));
  return out;
}

/**
 * Bounded top-k over a resident int8 matrix (rows of `dim` bytes, per-row
 * `scales`). `query` is a normalised Float32Array/number[] (quantised here)
 * or `{ vec: Int8Array, scale }`. Optional scope: row r is considered only
 * when `mask[maskOf[r]]` is truthy. Optional grouping: `groupOf[r]` maps a
 * row (chunk) to its group (section); the score of a group is the max over
 * its rows and hits are `{ group, row, score }` (else `{ row, score }`).
 * Returns { hits (score desc), considered (rows in scope) }.
 */
function topKInt8({ mat, dim, scales, query, k = 10, mask = null, maskOf = null, groupOf = null, groupCount = 0 }) {
  const d = Math.max(1, Math.floor(Number(dim) || 0));
  const n = mat ? Math.floor(mat.length / d) : 0;
  const kk = Math.max(1, Math.floor(Number(k) || 10));
  if (!n) return { hits: [], considered: 0 };
  let q;
  let qScale;
  if (query && query.vec instanceof Int8Array) { q = query.vec; qScale = Number(query.scale) || 0; }
  else { const qz = quantizeInt8(query || []); q = qz.vec; qScale = qz.scale; }
  if (q.length < d) { const padded = new Int8Array(d); padded.set(q); q = padded; }
  const useMask = !!(mask && maskOf);
  const grouped = !!(groupOf && groupCount > 0);
  let considered = 0;
  if (grouped) {
    const best = new Float64Array(groupCount).fill(-Infinity);
    const bestRow = new Int32Array(groupCount).fill(-1);
    for (let r = 0; r < n; r++) {
      if (useMask && !mask[maskOf[r]]) continue;
      considered++;
      let acc = 0;
      const off = r * d;
      for (let i = 0; i < d; i++) acc += mat[off + i] * q[i];
      const score = acc * qScale * scales[r];
      const g = groupOf[r];
      if (score > best[g]) { best[g] = score; bestRow[g] = r; }
    }
    const top = heapTopK((g) => best[g], groupCount, kk);
    return { hits: top.map(h => ({ group: h.id, row: bestRow[h.id], score: h.score })), considered };
  }
  const rowScores = new Float64Array(n).fill(-Infinity);
  for (let r = 0; r < n; r++) {
    if (useMask && !mask[maskOf[r]]) continue;
    considered++;
    let acc = 0;
    const off = r * d;
    for (let i = 0; i < d; i++) acc += mat[off + i] * q[i];
    rowScores[r] = acc * qScale * scales[r];
  }
  const top = heapTopK((r) => rowScores[r], n, kk);
  return { hits: top.map(h => ({ row: h.id, score: h.score })), considered };
}

const MAP_SUMMARY_CHARS = 180;

/**
 * A compact map of what a library or volume actually contains, for a model to
 * read BEFORE it goes looking.
 *
 * Retrieval hands a model a handful of matching sections and nothing else, so
 * it cannot tell a structural question from a lookup, cannot follow an argument
 * across chapters, and — worst — reads "my twelve blocks did not mention X" as
 * "the library does not contain X". A map fixes all three for a few KB, because
 * one book's table of contents fits in a prompt even when the book does not.
 *
 * With `includeIds` (the default) every line carries the section id, so the map
 * is also an index: a model can go straight to `get_library_section(id)`. Turn
 * it OFF wherever the model cannot then fetch that section — an answer prompt,
 * say — or it will cite ids it has never read, which is a fabricated citation
 * however real the id is.
 *
 * `volumes`: [{ title, sections: [{ id, title, level, parent, order, pages,
 * summary?, words? }] }] — the shape both `sectionRowToNode` (SQLite) and a
 * parsed sections.csv row already have. Bounded by `maxChars`: whole lines are
 * dropped from the end and the omission is stated rather than hidden, since a
 * silently truncated map is exactly the false "that's all there is" the map
 * exists to prevent.
 * → { text, lines, truncated, sections }
 */
function renderLibraryMap({ title = null, volumes = [], maxChars = 4000, includeSummaries = true, includeIds = true } = {}) {
  const list = Array.isArray(volumes) ? volumes.filter(Boolean) : [];
  const out = [];
  let sections = 0;
  let dropped = 0;

  for (const vol of list) {
    const rows = (Array.isArray(vol.sections) ? vol.sections : []).filter(r => r && !r.retired);
    const volTitle = toStr(vol.title || vol.folder || '').trim();
    if (volTitle) out.push({ depth: 0, text: `## ${volTitle}${rows.length ? ` (${rows.length} sections)` : ''}` });
    const tree = buildOutlineTree(rows);
    const walk = (node, depth) => {
      sections++;
      const name = toStr(node.title).trim() || toStr(node.id);
      const parts = [includeIds ? `[${toStr(node.id)}] ${name}` : name];
      const label = pageRangeLabel(pagesOf(node));
      if (label) parts.push(label);
      let line = `${'  '.repeat(depth)}- ${parts.join(' · ')}`;
      const summary = includeSummaries && node.summary ? toStr(node.summary).replace(/\s+/g, ' ').trim() : '';
      if (summary) {
        line += ` — ${summary.length > MAP_SUMMARY_CHARS ? `${summary.slice(0, MAP_SUMMARY_CHARS).trimEnd()}…` : summary}`;
      }
      out.push({ depth, text: line });
      for (const child of node.children) walk(child, depth + 1);
    };
    for (const root of tree.roots) walk(root, 0);
  }

  const header = title ? `Map of "${toStr(title)}"` : 'Map';
  const lines = [];
  let used = header.length + 2;
  // A PREFIX, not a filter: skipping over a long line and keeping a later short
  // one would orphan children from the parent that gives them their meaning.
  for (let i = 0; i < out.length; i++) {
    if (used + out[i].text.length + 1 > maxChars) { dropped = out.length - i; break; }
    used += out[i].text.length + 1;
    lines.push(out[i].text);
  }
  const tail = dropped ? `\n… ${dropped} more entries not listed (ask for an outline of a specific section to see them).` : '';
  return {
    text: lines.length ? `${header}:\n${lines.join('\n')}${tail}` : '',
    lines: lines.length,
    truncated: dropped > 0,
    sections,
  };
}

/**
 * Pack a vector's signs, one bit per dimension: bit j of byte b carries
 * dimension b*8 + j and is set when that value is >= 0. 384 dimensions become
 * 48 bytes instead of 384 — the 8x that keeps a workspace resident well past
 * the point where the exact int8 matrix stops fitting in a sane amount of RAM.
 * Trailing bits of the last byte (dim not a multiple of 8) stay clear.
 */
function packBinaryInto(out, byteOffset, vec, dim) {
  const d = Math.max(0, Math.floor(Number(dim) || 0));
  const stride = (d + 7) >> 3;
  for (let b = 0; b < stride; b++) out[byteOffset + b] = 0;
  const n = Math.min(d, vec ? vec.length : 0);
  for (let i = 0; i < n; i++) if (vec[i] >= 0) out[byteOffset + (i >> 3)] |= 1 << (i & 7);
  return out;
}

/** packBinaryInto a fresh Uint8Array of ceil(dim/8) bytes. */
function packBinary(vec, dim) {
  const d = Math.max(0, Math.floor(Number(dim) || (vec ? vec.length : 0)));
  return packBinaryInto(new Uint8Array((d + 7) >> 3), 0, vec, d);
}

/**
 * Bounded top-k over a resident BINARY matrix — the prefilter half of the
 * two-stage search a large workspace uses. Rows are ceil(dim/8) bytes of
 * packed signs (packBinaryInto) while the query keeps its full precision, so a
 * row scores Σ ±query[i], taking + where the row's sign bit is set. That
 * asymmetry preserves far more of the true ranking than comparing two binary
 * codes would, and a byte-wide lookup table costs one table hit per 8
 * dimensions instead of a multiply each.
 *
 * The scores are approximate BY CONSTRUCTION — the magnitudes are gone, and
 * they share no scale with topKInt8's. Callers rescore the winners against the
 * real int8 vectors; these numbers must never reach a user or be compared
 * across queries.
 *
 * Scope works as in topKInt8: row r counts only when `mask[maskOf[r]]`.
 * Ungrouped by design — grouping belongs after the rescore, on exact scores.
 * Returns { hits: [{ row, score }] (score desc, row asc on ties), considered }.
 */
function topKBinary({ codes, dim, query, k = 10, mask = null, maskOf = null }) {
  const d = Math.max(1, Math.floor(Number(dim) || 0));
  const stride = (d + 7) >> 3;
  const n = codes ? Math.floor(codes.length / stride) : 0;
  const kk = Math.max(1, Math.floor(Number(k) || 10));
  if (!n) return { hits: [], considered: 0 };
  const q = query && query.vec instanceof Int8Array ? query.vec : (query || []);
  // lut[(b << 8) | p] = Σ over byte b's 8 dimensions of ±q[i], + where p's bit
  // is set. Built once per query, then read once per byte of every row.
  const lut = new Float64Array(stride << 8);
  for (let b = 0; b < stride; b++) {
    const base = b * 8;
    const off = b << 8;
    for (let p = 0; p < 256; p++) {
      let acc = 0;
      for (let j = 0; j < 8; j++) {
        const i = base + j;
        if (i >= d) break;
        const v = Number(q[i]) || 0;
        acc += (p & (1 << j)) ? v : -v;
      }
      lut[off + p] = acc;
    }
  }
  const useMask = !!(mask && maskOf);
  const hs = new Float64Array(kk);
  const hi = new Int32Array(kk);
  let size = 0;
  let considered = 0;
  for (let r = 0; r < n; r++) {
    if (useMask && !mask[maskOf[r]]) continue;
    considered++;
    let acc = 0;
    const off = r * stride;
    for (let b = 0; b < stride; b++) acc += lut[(b << 8) | codes[off + b]];
    if (size < kk) heapPush(hs, hi, size++, acc, r);
    else if (acc > hs[0]) heapReplaceRoot(hs, hi, size, acc, r);
  }
  const hits = [];
  for (let i = 0; i < size; i++) hits.push({ row: hi[i], score: hs[i] });
  hits.sort((a, b) => (b.score - a.score) || (a.row - b.row));
  return { hits, considered };
}

// ---------------------------------------------------------------------------
// Cloud libraries (reference/LIBRARY.md §1.11)
//
// A library hosted on Hillnote Cloud is addressed by a `cl-` id; a workspace
// that CONNECTS to one holds a stub `library.json` carrying a `remote` block
// and no volumes. Everything below is shared by the app (stub + publish
// bundle), the remote server (ingest + query) and the MCP servers.
// ---------------------------------------------------------------------------

const CLOUD_ID_RE = /^cl-[a-z0-9]{8}$/;
// The one embedding model every cloud library is indexed with — the bundled
// MiniLM — so any reader's app can embed a query for it without a download.
const CLOUD_EMBED_MODEL = 'Xenova/all-MiniLM-L6-v2';
const CLOUD_EMBED_DIM = 384;
const CLOUD_VECTORS_DIR = 'vectors';
const CLOUD_VISIBILITIES = ['private', 'public'];
const CLOUD_LIMITS = {
  maxEntries: 200000,
  maxFileBytes: 100 * 1024 * 1024,
  maxTitleChars: 200,
  maxSummaryChars: 2000,
  vectorBundleVersion: 1,
};
const VECTOR_BUNDLE_FORMAT = 'hillnote-vectors';
const VECTOR_ROW_ID_BYTES = 10; // 's-' + 8 base36 chars, exactly

/** 'cl-' + 8 random base36 chars (minted by the server; random like a library id). */
function mintCloudId(random) {
  const rnd = typeof random === 'function' ? random : randomBytesFallback;
  const bytes = rnd(8);
  let big = 0n;
  for (let i = 0; i < 8; i++) big = (big << 8n) | BigInt(bytes[i] & 0xff);
  return 'cl-' + base36x8(big);
}

/** True for a stub library.json that points at a cloud library (read-only on this machine). */
function isRemoteLibraryConfig(config) {
  return !!(config && typeof config === 'object' && config.remote && typeof config.remote === 'object'
    && CLOUD_ID_RE.test(toStr(config.remote.id)));
}

/**
 * The stub written when a workspace connects to a cloud library. Keeps the
 * owner's `lib-` id so section frontmatter and citations stay consistent;
 * carries no settings/index/manifestHash because nothing here is built.
 */
function defaultRemoteLibraryConfig({ id, title, emoji, language, created, remote, volumes, stats } = {}) {
  const r = remote && typeof remote === 'object' ? remote : {};
  const now = new Date().toISOString();
  return {
    version: 1,
    id: LIBRARY_ID_RE.test(toStr(id)) ? id : mintLibraryId(),
    title: toStr(title) || 'Library', // i18n-ignore — on-disk fallback title written to library.json
    emoji: toStr(emoji) || '📚',
    created: created || now,
    language: language || 'en',
    remote: {
      id: toStr(r.id),
      host: toStr(r.host),
      version: Number.isFinite(Number(r.version)) ? Number(r.version) : 0,
      sourcePath: normalizePath(r.sourcePath),
      owner: r.owner && typeof r.owner === 'object' ? { name: toStr(r.owner.name) } : { name: '' },
      visibility: CLOUD_VISIBILITIES.includes(r.visibility) ? r.visibility : 'private',
      connectedAt: r.connectedAt || now,
      checkedAt: r.checkedAt || now,
    },
    volumes: Array.isArray(volumes) ? volumes : [],
    stats: stats && typeof stats === 'object' ? stats : { volumes: 0, sections: 0, words: 0, figures: 0 },
  };
}

/**
 * Re-root every workspace-relative path in a cloud response from the owner's
 * library folder (`sourcePath`) to the reader's stub folder, so `file`,
 * `citation.section`, `citation.markdown`, hrefs and card paths all resolve in
 * the reader's workspace. Deep and type-preserving; only strings that start
 * with the exact folder prefix (followed by '/' or end of string) or carry it
 * as a `doc:` href change, so a sibling folder sharing the prefix is never
 * touched. Idempotent once `from` no longer occurs.
 */
function rerootStrings(value, fromPath, toPath, depth = 0) {
  const from = normalizePath(fromPath);
  const to = normalizePath(toPath);
  if (!from || !to || from === to || depth > 16) return value;
  // Every occurrence of the owner's path that is a whole path segment run:
  // the string itself, a prefix, a doc: href, and the path embedded in a
  // citation line or a map entry ("… (documents/Case Law/…#s-…)"). Not a
  // longer folder name that merely starts the same way, and not a file that
  // shares the stem (documents/Case Law.md).
  const esc = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('(^|[^\\w/])' + esc + '(?=$|[/#)\\]|"\'])', 'g');
  const fix = (s) => {
    if (s === from) return to;
    if (s.indexOf(from) === -1) return s;
    return s.replace(re, (m, pre) => pre + to);
  };
  if (typeof value === 'string') return fix(value);
  if (Array.isArray(value)) return value.map((v) => rerootStrings(v, from, to, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = rerootStrings(value[k], from, to, depth + 1);
    return out;
  }
  return value;
}

/**
 * Which root of the publish bundle an entry belongs to, or null when it is
 * outside every allowed root. `libraryFolder` is the library's folder name
 * (the last segment of its path) — the server pins every entry to it.
 */
function cloudEntryRoot(name, libraryPath) {
  const rel = normalizePath(name);
  const lib = normalizePath(libraryPath);
  if (!rel || !lib) return null;
  const folder = lib.split('/').pop();
  if (!folder) return null;
  if (rel === lib || rel.startsWith(lib + '/')) return 'library';
  if (rel.startsWith('resources/images/' + folder + '/')) return 'images';
  if (rel.startsWith('resources/pdfs/' + folder + '/')) return 'pdfs';
  if (rel.startsWith(CLOUD_VECTORS_DIR + '/') && rel.split('/').length === 2 && rel.endsWith('.bin')) return 'vectors';
  return null;
}

/** validateZipEntryName plus the root rule above — the manifest guard on both ends. */
function validateCloudEntryName(name, libraryPath) {
  return validateZipEntryName(name) && !name.endsWith('/') && cloudEntryRoot(name, libraryPath) !== null;
}

// --- Vector bundle: `vectors/<volumeId>.bin` -------------------------------
// One JSON header line, then fixed-size rows:
//   sectionId (10 ASCII bytes) · chunkIx u16 LE · offset u32 LE · scale f32 LE · int8[dim]
// Rows are the app's own int8 quantised chunk vectors (library_vectors), so a
// publish uploads what is already on disk and the server dequantises with
// `scale` into its own store. Uint8Array/DataView only: usable in main,
// workers and the renderer alike.

function vectorRowBytes(dim) {
  return VECTOR_ROW_ID_BYTES + 2 + 4 + 4 + dim;
}

function encodeVectorBundle({ model, dim, rows } = {}) {
  const d = Math.max(1, Math.floor(Number(dim) || 0));
  const list = Array.isArray(rows) ? rows : [];
  const header = JSON.stringify({ format: VECTOR_BUNDLE_FORMAT, version: CLOUD_LIMITS.vectorBundleVersion, model: toStr(model), dim: d, rows: list.length }) + '\n';
  const head = new TextEncoder().encode(header);
  const rowBytes = vectorRowBytes(d);
  const out = new Uint8Array(head.length + rowBytes * list.length);
  out.set(head, 0);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const enc = new TextEncoder();
  let at = head.length;
  for (const row of list) {
    const id = enc.encode(toStr(row.sectionId).slice(0, VECTOR_ROW_ID_BYTES));
    out.fill(32, at, at + VECTOR_ROW_ID_BYTES);
    out.set(id, at);
    view.setUint16(at + VECTOR_ROW_ID_BYTES, Math.max(0, Math.min(65535, Math.floor(Number(row.chunkIx) || 0))), true);
    view.setUint32(at + VECTOR_ROW_ID_BYTES + 2, Math.max(0, Math.min(0xffffffff, Math.floor(Number(row.offset) || 0))), true);
    view.setFloat32(at + VECTOR_ROW_ID_BYTES + 6, Number(row.scale) || 0, true);
    const vec = row.vec || [];
    const base = at + VECTOR_ROW_ID_BYTES + 10;
    for (let i = 0; i < d; i++) {
      let q = Math.round(Number(vec[i]) || 0);
      if (q > 127) q = 127; else if (q < -127) q = -127;
      out[base + i] = q & 0xff;
    }
    at += rowBytes;
  }
  return out;
}

/** Inverse of encodeVectorBundle. Throws on a malformed header or a truncated body. */
function decodeVectorBundle(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  let nl = -1;
  for (let i = 0; i < Math.min(buf.length, 4096); i++) if (buf[i] === 10) { nl = i; break; }
  if (nl === -1) throw new Error('vector bundle: missing header line');
  let header;
  try { header = JSON.parse(new TextDecoder().decode(buf.subarray(0, nl))); } catch { throw new Error('vector bundle: malformed header'); }
  if (!header || header.format !== VECTOR_BUNDLE_FORMAT) throw new Error('vector bundle: unknown format');
  const dim = Math.max(1, Math.floor(Number(header.dim) || 0));
  const count = Math.max(0, Math.floor(Number(header.rows) || 0));
  const rowBytes = vectorRowBytes(dim);
  if (buf.length !== nl + 1 + rowBytes * count) throw new Error('vector bundle: length does not match the header');
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const dec = new TextDecoder();
  const rows = [];
  let at = nl + 1;
  for (let r = 0; r < count; r++) {
    const sectionId = dec.decode(buf.subarray(at, at + VECTOR_ROW_ID_BYTES)).trim();
    const chunkIx = view.getUint16(at + VECTOR_ROW_ID_BYTES, true);
    const offset = view.getUint32(at + VECTOR_ROW_ID_BYTES + 2, true);
    const scale = view.getFloat32(at + VECTOR_ROW_ID_BYTES + 6, true);
    const vec = new Int8Array(dim);
    const base = at + VECTOR_ROW_ID_BYTES + 10;
    for (let i = 0; i < dim; i++) vec[i] = (buf[base + i] << 24) >> 24;
    rows.push({ sectionId, chunkIx, offset, scale, vec });
    at += rowBytes;
  }
  return { model: toStr(header.model), dim, rows };
}

export {
  CLOUD_ID_RE, CLOUD_EMBED_MODEL, CLOUD_EMBED_DIM, CLOUD_VECTORS_DIR, CLOUD_VISIBILITIES, CLOUD_LIMITS,
  mintCloudId, isRemoteLibraryConfig, defaultRemoteLibraryConfig, rerootStrings,
  cloudEntryRoot, validateCloudEntryName, encodeVectorBundle, decodeVectorBundle,
  normalizeTopics, renderTopicsLine, stripTopicsLine,
  LIBRARY_MARKER, VOLUME_MARKER, SECTIONS_DIR,
  SECTIONS_CSV, PAGES_CSV, FIGURES_CSV, SUMMARIES_CSV, OUTLINE_MD, PLAYBOOKS_DIR,
  SECTION_ID_RE, LIBRARY_ID_RE, VOLUME_ID_RE, UNIT_ID_RE, PLAYBOOK_ID_RE,
  SECTIONS_CSV_COLUMNS, PAGES_CSV_COLUMNS, FIGURES_CSV_COLUMNS, SUMMARIES_CSV_COLUMNS,
  DEFAULT_SECTIONING, DEFAULT_LIBRARY_SETTINGS, LIMITS, CARD_CONTENTS_NOTE,
  hashContent, fnv1a64,
  mintLibraryId, mintVolumeId, mintSectionId, mintUnitId, mintPlaybookId,
  normalizeTitle, slugify, sectionFileName, playbookFileName,
  scanSectionUnits, detectUnitNoun, buildCitationLabels, romanToArabic, arabicToRoman,
  defaultLibraryConfig, defaultVolumeConfig, libraryManifestHash,
  renderLibraryCard, renderOutlineMd,
  serializeSectionFrontmatter, serializeSectionFile, parseSectionFile,
  PLAYBOOK_META_ORDER, PLAYBOOK_ORIGINS, defaultPlaybookConfig, normalizePlaybookReferences, parsePlaybookHref,
  serializePlaybookFrontmatter, serializePlaybookFile, parsePlaybookFile, renderPlaybookStarter,
  serializeSectionsCsv, parseSectionsCsv, serializePagesCsv, parsePagesCsv,
  serializeFiguresCsv, parseFiguresCsv, serializeSummariesCsv, parseSummariesCsv,
  mergeCsvTwin,
  tokenize, extractKeywords, keywordsForSection, adjustDf,
  stripConflictMarkers, sanitizeText, sanitizeJsonValue,
  buildOutlineTree, neighborsFor,
  sliceBody, pageBreaksFor,
  buildCitation, sectionRelPath,
  isLibrarySectionPath, isLibraryGeneratedFile, isLibraryTruthCsv,
  hasLibrarySectionFrontmatter, isLibrarySectionDoc, isSafePathSegment,
  isLibraryPlaybookPath, hasLibraryPlaybookFrontmatter, isLibraryPlaybookDoc,
  detectLanguage, ftsTableFor, buildFtsQuery,
  matchSections, titleSimilarity,
  parseZipManifest, validateZipEntryName,
  LIBRARY_SCHEMA_SQL, LIBRARY_TRIGRAM_SQL, LIBRARY_TRIGRAM_FALLBACK_SQL,
  CHUNK_DEFAULTS, cleanChunkText, chunkBody, quantizeInt8, dotInt8, rrfFuse, topKInt8,
  packBinary, packBinaryInto, topKBinary,
  renderLibraryMap,
};
