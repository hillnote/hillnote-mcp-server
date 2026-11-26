/**
 * Sheet CSV/schema helpers — ESM PORT of HillnoteApp/src/lib/sheetSchema.js
 * (the CJS canonical source; SQLite DDL/migration bits deliberately excluded).
 * Keep SEMANTICS in sync with the canonical file — cell serialization and the
 * _hnid column are the wire format the app's 3-way sync merge depends on.
 * Byte-identical copies (keep in sync, `diff` after editing):
 *   - HillnoteApp/mcp-server/src/utils/sheetSchema.mjs
 *   - Accessory modules/hillnote-mcp-server/src/utils/sheetSchema.mjs
 *
 * A Sheet is a workspace folder containing sheet.json (config) + data.csv
 * (portable truth file). data.csv carries a hidden trailing `_hnid` column of
 * `r_<uuid>` row ids — preserve it on every rewrite: it is what lets the app
 * merge external edits row-by-row instead of clobbering.
 */

// SECURITY: column ids are interpolated into query/filter paths by callers.
export const VALID_COLUMN_KEY = /^[A-Za-z0-9_]{1,64}$/;

// Ids sanitizeColumnId never returns: rows are flat objects, so a DATA column
// whose id is 'id' or 'position' would occupy the same key as the row's
// identity/order (row.id = cell value corrupts every consumer). 'title' is in
// the set because it belongs exclusively to the reserved title column —
// callers assign it explicitly, never via sanitize.
export const RESERVED_COLUMN_IDS = new Set(['title', 'id', 'position']);

export const SHEET_CONFIG_FILENAME = 'sheet.json';
export const SHEET_DATA_FILENAME = 'data.csv';
export const MULTISELECT_JOIN = '; ';

// Hidden row-identity column appended to data.csv (LAST position).
export const SHEET_ID_HEADER = '_hnid';
export const ROW_ID_REGEX = /^r_[0-9a-f-]{8,}$/i;

// [[Title|doc:documents/Notes/Acme.md]] — global so String.matchAll finds every link in a cell
export const DOCLINK_REGEX = /\[\[([^\]|]+)\|doc:([^\]]+)\]\]/g;

// Same palette names the app's ManageColumnsDialog cycles for select options
export const OPTION_COLOR_PALETTE = [
  'gray', 'red', 'orange', 'amber', 'icing', 'lime', 'emerald', 'teal',
  'cyan', 'blue', 'purple', 'pink', 'rose', 'brown', 'darkGray',
];

/**
 * Turn a CSV header into a safe, unique column id.
 * Lowercase, non-alphanumerics collapse to '_', 'c_' prefix when empty or
 * leading-digit, truncated to 64, deduped with a numeric suffix against
 * usedIds AND against RESERVED_COLUMN_IDS (a header named "ID" mints 'id_2',
 * never 'id' — see the reserved-ids note above).
 */
export function sanitizeColumnId(headerText, usedIds) {
  let id = String(headerText || '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!id || /^\d/.test(id)) id = `c_${id}`;
  id = id.slice(0, 64);
  if (!VALID_COLUMN_KEY.test(id)) id = 'c_column';
  let unique = id;
  let n = 2;
  while (usedIds.has(unique) || RESERVED_COLUMN_IDS.has(unique)) {
    const suffix = `_${n}`;
    unique = id.slice(0, 64 - suffix.length) + suffix;
    n += 1;
  }
  usedIds.add(unique);
  return unique;
}

const CHECKBOX_VALUES = new Set(['true', 'false', 'yes', 'no']);
const NUMBER_RE = /^-?\d+(\.\d+)?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const URL_RE = /^https?:\/\//i;
const MAPS_URL_RE = /^https?:\/\/((www\.)?google\.[^/]+\/maps|maps\.app\.goo\.gl|maps\.google\.)/i;
// "48.85, 2.35" — both parts in range and at least one decimal point (a bare
// "3,4" is far more likely a European decimal than a coordinate pair)
const COORD_PAIR_RE = /^(-?\d{1,3}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)$/;
// Header names that mark a free-text column as a location column
const LOCATION_HEADER_RE = /^(location|city|town|address|place|country|venue|destination)$|[_ -](location|address|city)$/i;

const looksLikeCoordPair = (v) => {
  const m = COORD_PAIR_RE.exec(v);
  if (!m || !v.includes('.')) return false;
  const lat = parseFloat(m[1]);
  const lng = parseFloat(m[2]);
  return lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
};

/**
 * Infer the type of one column from its non-empty trimmed string values.
 * Returns { type, options?, optionColors? }. Empty column → text.
 * Dates are ISO-only (the app's date cells/filters compare ISO strings
 * lexicographically); non-ISO date columns import as text.
 */
export function inferColumnType(values) {
  if (!values.length) return { type: 'text' };

  const every = (fn) => {
    for (const v of values) {
      if (!fn(v)) return false;
    }
    return true;
  };

  if (every((v) => CHECKBOX_VALUES.has(v.toLowerCase()))) return { type: 'checkbox' };
  if (every((v) => NUMBER_RE.test(v))) return { type: 'number' };
  if (every((v) => DATETIME_RE.test(v))) return { type: 'datetime' };
  if (every((v) => DATE_RE.test(v))) return { type: 'date' };
  if (every((v) => EMAIL_RE.test(v))) return { type: 'email' };
  if (every((v) => MAPS_URL_RE.test(v))) return { type: 'location' };
  if (every((v) => URL_RE.test(v))) return { type: 'url' };
  if (every(looksLikeCoordPair)) return { type: 'location' };

  // select: few distinct short values relative to row count
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
  const maxDistinct = Math.max(2, Math.ceil(values.length * 0.05));
  if (counts.size <= 24 && counts.size <= maxDistinct) {
    let allShort = true;
    for (const key of counts.keys()) {
      if (key.length > 60) { allShort = false; break; }
    }
    if (allShort) {
      const options = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([value]) => value);
      const optionColors = {};
      options.forEach((opt, i) => {
        optionColors[opt] = OPTION_COLOR_PALETTE[i % OPTION_COLOR_PALETTE.length];
      });
      return { type: 'select', options, optionColors };
    }
  }

  return { type: 'text' };
}

/**
 * Infer column definitions for a parsed CSV.
 * @param {string[]} headers - header row cells
 * @param {string[][]} rows - data rows (raw string matrix, header excluded)
 * @returns {Array<{id, name, type, options?, optionColors?}>}
 * First column always becomes the title column (the app's TableView hardwires
 * row.title for column.type === 'title').
 */
export function inferColumnTypes(headers, rows) {
  const usedIds = new Set(['title']);
  return headers.map((header, idx) => {
    const name = String(header ?? '').trim() || `Column ${idx + 1}`;
    if (idx === 0) {
      return { id: 'title', name, type: 'title' };
    }
    const id = sanitizeColumnId(name, usedIds);
    const values = [];
    for (const row of rows) {
      const raw = row[idx];
      if (raw === undefined || raw === null) continue;
      const trimmed = String(raw).trim();
      if (trimmed !== '') values.push(trimmed);
    }
    const inferred = inferColumnType(values);
    // Free-form place strings are indistinguishable from text/select by
    // value, so a location-ish header upgrades those two types only — value
    // signals like numbers or dates always win.
    if (values.length && LOCATION_HEADER_RE.test(name) &&
        (inferred.type === 'text' || inferred.type === 'select')) {
      return { id, name, type: 'location' };
    }
    return { id, name, ...inferred };
  });
}

/** Serialize one in-memory cell value to its CSV string form. */
export function serializeCellToCsv(column, value) {
  if (value === undefined || value === null) return '';
  switch (column.type) {
    case 'checkbox':
      return value === true || value === 'true' ? 'true' : 'false';
    case 'multiselect': {
      const arr = Array.isArray(value) ? value : (value === '' ? [] : [value]);
      return arr.map((v) => String(v)).join(MULTISELECT_JOIN);
    }
    case 'doclink': {
      const links = Array.isArray(value) ? value : [];
      return links
        .filter((l) => l && l.href)
        .map((l) => {
          const title = String(l.title || 'Document').replace(/[[\]|]/g, '');
          const href = String(l.href);
          const path = href.startsWith('doc:') ? href.slice(4) : href;
          return `[[${title}|doc:${path}]]`;
        })
        .join(', ');
    }
    case 'number':
      return String(value);
    default:
      return String(value);
  }
}

/** Parse one raw CSV cell string into the in-memory value for its column type. */
export function parseCsvCellValue(column, rawString) {
  const raw = rawString === undefined || rawString === null ? '' : String(rawString);
  switch (column.type) {
    case 'checkbox': {
      const lower = raw.trim().toLowerCase();
      return lower === 'true' || lower === 'yes';
    }
    case 'number': {
      const trimmed = raw.trim();
      if (trimmed === '') return '';
      const num = Number(trimmed);
      return Number.isFinite(num) ? num : raw;
    }
    case 'multiselect': {
      if (raw.trim() === '') return [];
      return raw.split(';').map((v) => v.trim()).filter(Boolean);
    }
    case 'doclink': {
      const links = [];
      for (const match of raw.matchAll(DOCLINK_REGEX)) {
        links.push({ title: match[1].trim(), href: `doc:${match[2].trim()}` });
      }
      return links;
    }
    default:
      return raw;
  }
}

/**
 * Serialize row objects to a normalized CSV string (header row = column
 * NAMES, one line per row, RFC 4180 quoting via papaparse). Both import and
 * flush go through this so data.csv is hash-stable across round-trips.
 * @param {Array} columns - sheet.json column defs (order = CSV column order)
 * @param {Array<object>} rowObjects - data objects keyed by column id
 * @param {object} Papa - papaparse module (passed in by the caller)
 * @param {string[]} [rowIds] - per-row ids; when given, a trailing _hnid
 *   column is written so row identity survives the CSV round-trip
 */
export function rowsToCsv(columns, rowObjects, Papa, rowIds) {
  const withIds = Array.isArray(rowIds);
  const fields = columns.map((c) => c.name);
  if (withIds) fields.push(SHEET_ID_HEADER);
  const data = rowObjects.map((row, i) => {
    const cells = columns.map((c) => serializeCellToCsv(c, row ? row[c.id] : ''));
    if (withIds) cells.push(rowIds[i] || '');
    return cells;
  });
  return Papa.unparse({ fields, data }, { newline: '\n' });
}

/**
 * Convert a raw CSV string matrix (data rows, header excluded) into data
 * objects keyed by column id, applying per-type parsing.
 * @param {Array} columns - column defs aligned to CSV column order
 * @param {string[][]} matrixRows
 */
export function csvRowsToData(columns, matrixRows) {
  return matrixRows.map((row) => {
    const data = {};
    columns.forEach((col, idx) => {
      if (!col) return; // unmatched CSV column with no config counterpart
      data[col.id] = parseCsvCellValue(col, row[idx]);
    });
    return data;
  });
}

/**
 * Detect and strip the hidden _hnid column from a parsed CSV.
 * Must run BEFORE reconcileCsvColumns / inferColumnTypes at every parse site —
 * _hnid is transport metadata, never a user column.
 *
 * Ids are validated (ROW_ID_REGEX) and deduped within the file (a row
 * copy-pasted in Excel keeps the id on its first occurrence only); failures
 * become null, which callers treat as "new row".
 *
 * @returns {{ headers, matrixRows, rowIds: (string|null)[]|null, hasIdColumn: boolean }}
 */
export function splitHnidColumn(headers, matrixRows) {
  const idx = headers.findIndex(
    (h) => String(h ?? '').trim().toLowerCase() === SHEET_ID_HEADER
  );
  if (idx === -1) {
    return { headers, matrixRows, rowIds: null, hasIdColumn: false };
  }
  const outHeaders = headers.filter((_, i) => i !== idx);
  const seen = new Set();
  const rowIds = [];
  const outRows = matrixRows.map((row) => {
    const raw = row[idx];
    const id = typeof raw === 'string' ? raw.trim() : '';
    const valid = ROW_ID_REGEX.test(id) && !seen.has(id) ? id : null;
    if (valid) seen.add(valid);
    rowIds.push(valid);
    return row.filter((_, i) => i !== idx);
  });
  return { headers: outHeaders, matrixRows: outRows, rowIds, hasIdColumn: true };
}

/**
 * Match CSV headers against an existing column config (re-import path).
 * Identity is by name (case-insensitive), falling back to
 * sanitizeColumnId(header) === column.id — users reorder columns in Excel, so
 * position is never used.
 *
 * @returns {{
 *   orderedColumns: Array,      // per CSV index: matched or newly inferred column def
 *   columns: Array,             // updated full config column list (existing order + appended new)
 *   addedColumns: Array,        // subset of columns that are new (config must be rewritten)
 *   missingColumns: Array,      // config columns absent from the CSV (kept; rows get '')
 * }}
 */
export function reconcileCsvColumns(headers, existingColumns, matrixRows) {
  const remaining = new Map();
  existingColumns.forEach((col) => {
    remaining.set(String(col.name || '').trim().toLowerCase(), col);
  });
  const usedIds = new Set(['title']);
  existingColumns.forEach((col) => usedIds.add(col.id));

  const orderedColumns = [];
  const addedColumns = [];
  const renamedColumns = [];

  headers.forEach((header, idx) => {
    const nameKey = String(header ?? '').trim().toLowerCase();
    let match = remaining.get(nameKey) || null;
    if (!match) {
      // fallback: header sanitizes to an existing column id
      const sanitized = sanitizeColumnId(String(header ?? '').trim() || `Column ${idx + 1}`, new Set(['title']));
      match = existingColumns.find((c) => c.id === sanitized && remaining.has(String(c.name || '').trim().toLowerCase())) || null;
    }
    if (!match && idx === 0) {
      // First CSV column is the title by construction. If its header was
      // renamed externally, rebind to the reserved title column (renamed)
      // instead of inventing a new column and leaving every title empty.
      const titleCol = existingColumns.find((c) => c.id === 'title');
      if (titleCol && remaining.has(String(titleCol.name || '').trim().toLowerCase())) {
        match = { ...titleCol, name: String(header ?? '').trim() || titleCol.name };
        renamedColumns.push(match);
        remaining.delete(String(titleCol.name || '').trim().toLowerCase());
        orderedColumns.push(match);
        return;
      }
    }
    if (match) {
      remaining.delete(String(match.name || '').trim().toLowerCase());
      orderedColumns.push(match);
      return;
    }
    // brand-new CSV column → infer type from its values
    const name = String(header ?? '').trim() || `Column ${idx + 1}`;
    const id = sanitizeColumnId(name, usedIds);
    const values = [];
    for (const row of matrixRows) {
      const raw = row[idx];
      if (raw === undefined || raw === null) continue;
      const trimmed = String(raw).trim();
      if (trimmed !== '') values.push(trimmed);
    }
    const newCol = { id, name, ...inferColumnType(values) };
    orderedColumns.push(newCol);
    addedColumns.push(newCol);
  });

  const missingColumns = [...remaining.values()];
  const renamedIds = new Set(renamedColumns.map((c) => c.id));
  const columns = [
    ...existingColumns.map((c) => (renamedIds.has(c.id) ? renamedColumns.find((r) => r.id === c.id) : c)),
    ...addedColumns,
  ];
  return {
    orderedColumns,
    columns,
    addedColumns,
    renamedColumns,
    missingColumns,
  };
}

// ---------------------------------------------------------------------------
// Column specs + typed values for sheets written by agents and HTML tools
// (create_sheet / add_sheet_rows / update_sheet_rows / hillnote.sheet). The
// app's own column editor stores option columns as `options: string[]` +
// `optionColors: { option: paletteName }` (+ status `optionStates`), and cells
// expect typed values (numbers, booleans, string arrays, ISO dates). Loose
// model input is normalized here so created sheets render like hand-made ones.
// ---------------------------------------------------------------------------

// Types an agent may create — the app's COLUMN_TYPES minus person / recurring /
// formula (they need app-side configuration), plus the sheet-only doclink.
export const CREATABLE_COLUMN_TYPES = [
  'text', 'number', 'select', 'multiselect', 'status', 'date', 'datetime',
  'checkbox', 'url', 'email', 'location', 'image', 'doclink',
];
export const OPTION_COLUMN_TYPES = ['select', 'multiselect', 'status'];
export const COLUMN_TYPE_ALIASES = {
  string: 'text', str: 'text', textarea: 'text', long_text: 'text', longtext: 'text', rich_text: 'text', richtext: 'text', note: 'text', notes: 'text',
  int: 'number', integer: 'number', float: 'number', double: 'number', decimal: 'number', numeric: 'number', currency: 'number', money: 'number', percent: 'number', percentage: 'number', rating: 'number',
  bool: 'checkbox', boolean: 'checkbox', toggle: 'checkbox', check: 'checkbox', checkmark: 'checkbox',
  dropdown: 'select', enum: 'select', choice: 'select', option: 'select', single_select: 'select', singleselect: 'select', category: 'select',
  tags: 'multiselect', tag: 'multiselect', multi_select: 'multiselect', multiple_select: 'multiselect', labels: 'multiselect', list: 'multiselect', array: 'multiselect',
  state: 'status', stage: 'status',
  timestamp: 'datetime', date_time: 'datetime', time: 'datetime',
  link: 'url', uri: 'url', website: 'url', href: 'url',
  mail: 'email', e_mail: 'email',
  address: 'location', place: 'location', geo: 'location', map: 'location',
  photo: 'image', picture: 'image', img: 'image',
};
export const MAX_COLUMN_OPTIONS = 50;
const MAX_OPTION_CHARS = 60;
const DONE_OPTION_RE = /^(done|complete|completed|finished|closed|resolved|shipped)$/i;
const TRUE_WORDS = new Set(['true', 'yes', 'y', '1', 'x', 'on', 'checked', '✓', '✔']);

/** Supported column type for a loose name (case, aliases, '-'/' ' → '_'), or null if it isn't one. */
export function resolveColumnType(type) {
  const key = String(type ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!key) return null;
  if (CREATABLE_COLUMN_TYPES.includes(key)) return key;
  return COLUMN_TYPE_ALIASES[key] || null;
}

/** Like resolveColumnType, but unknown or missing types fall back to 'text'. */
export function normalizeColumnType(type) {
  return resolveColumnType(type) || 'text';
}

/** Next option colour — the app editor's rule: first unused palette colour (never gray), then round-robin. */
export function nextOptionColor(usedColors) {
  const used = new Set(usedColors || []);
  const free = OPTION_COLOR_PALETTE.find((c) => c !== 'gray' && !used.has(c));
  return free || OPTION_COLOR_PALETTE[(usedColors || []).length % OPTION_COLOR_PALETTE.length];
}

/**
 * Options for an option-type column from loose input: strings, a ';'/','
 * separated string, or objects { value | name | label, color? }. Trimmed,
 * de-duplicated, capped; a palette colour name is kept, anything else gets the
 * next palette colour.
 * @returns {{ options: string[], optionColors: object }}
 */
export function normalizeColumnOptions(rawOptions, givenColors) {
  const options = [];
  const optionColors = {};
  const colors = givenColors && typeof givenColors === 'object' ? givenColors : {};
  const list = Array.isArray(rawOptions)
    ? rawOptions
    : (typeof rawOptions === 'string' ? rawOptions.split(rawOptions.includes(';') ? ';' : ',') : []);
  for (const raw of list) {
    if (options.length >= MAX_COLUMN_OPTIONS) break;
    const isObj = raw !== null && typeof raw === 'object';
    const value = String(isObj ? (raw.value ?? raw.name ?? raw.label ?? '') : (raw ?? '')).trim();
    if (!value || value.length > MAX_OPTION_CHARS || options.includes(value)) continue;
    const given = isObj && typeof raw.color === 'string' ? raw.color : colors[value];
    options.push(value);
    optionColors[value] = OPTION_COLOR_PALETTE.includes(given) ? given : nextOptionColor(Object.values(optionColors));
  }
  return { options, optionColors };
}

/**
 * Type-specific config for a loose column spec ({ name, type?, options? }):
 * { type, options?, optionColors?, optionStates? } — merge it with the
 * caller's id and name. Status options named like "Done" start in the done state.
 */
export function columnConfigFromSpec(spec) {
  const type = normalizeColumnType(spec && spec.type);
  const config = { type };
  if (OPTION_COLUMN_TYPES.includes(type)) {
    const { options, optionColors } = normalizeColumnOptions(spec && spec.options, spec && spec.optionColors);
    config.options = options;
    config.optionColors = optionColors;
    if (type === 'status') {
      const optionStates = {};
      for (const option of options) if (DONE_OPTION_RE.test(option)) optionStates[option] = 'done';
      config.optionStates = optionStates;
    }
  }
  return config;
}

const optionValueOf = (v) => (v !== null && typeof v === 'object' ? String(v.value ?? v.name ?? v.label ?? '') : String(v ?? '')).trim();

/**
 * Coerce one incoming value to what the column's cells expect: numbers,
 * booleans, string arrays (multiselect), trimmed option strings, ISO dates.
 * Text-like columns get strings (objects as JSON). Other types, null and
 * undefined pass through unchanged.
 */
export function coerceCellValue(column, value) {
  if (value === undefined || value === null || !column) return value;
  switch (column.type) {
    case 'number': {
      if (typeof value === 'number') return Number.isFinite(value) ? value : '';
      if (typeof value === 'boolean') return value ? 1 : 0;
      const s = String(value).trim();
      if (s === '') return '';
      const n = Number(s.replace(/,/g, ''));
      return Number.isFinite(n) ? n : value;
    }
    case 'checkbox':
      if (typeof value === 'boolean') return value;
      if (typeof value === 'number') return value !== 0;
      return TRUE_WORDS.has(String(value).trim().toLowerCase());
    case 'multiselect': {
      const s = Array.isArray(value) ? null : String(value);
      const parts = Array.isArray(value) ? value : s.split(s.includes(';') ? ';' : ',');
      const out = [];
      for (const part of parts) {
        const v = optionValueOf(part);
        if (v && !out.includes(v)) out.push(v);
      }
      return out;
    }
    case 'select':
    case 'status':
      return optionValueOf(Array.isArray(value) ? value[0] : value);
    case 'date': {
      if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString().slice(0, 10);
      if (typeof value === 'number') {
        const d = new Date(value);
        return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
      }
      const s = String(value).trim();
      return DATETIME_RE.test(s) ? s.slice(0, 10) : s;
    }
    case 'datetime': {
      if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString();
      if (typeof value === 'number') {
        const d = new Date(value);
        return Number.isNaN(d.getTime()) ? '' : d.toISOString();
      }
      return String(value).trim();
    }
    case 'doclink':
      return Array.isArray(value) ? value : parseCsvCellValue(column, String(value));
    case 'title':
    case 'text':
    case 'url':
    case 'email':
    case 'location':
    case 'image':
      return typeof value === 'object' ? JSON.stringify(value) : String(value);
    default:
      return value;
  }
}

/**
 * Coerce a row keyed by column id, collecting option values its option
 * columns don't have yet. Keys that aren't columns pass through (callers
 * validate them).
 * @returns {{ row: object, newOptions: Map<string, string[]> }}
 */
export function coerceRowValues(row, columns) {
  const byId = new Map((columns || []).map((c) => [c.id, c]));
  const out = {};
  const newOptions = new Map();
  for (const [key, value] of Object.entries(row || {})) {
    const col = byId.get(key);
    if (!col) { out[key] = value; continue; }
    const v = coerceCellValue(col, value);
    out[key] = v;
    if (!OPTION_COLUMN_TYPES.includes(col.type)) continue;
    const have = new Set((Array.isArray(col.options) ? col.options : []).map(String));
    const values = Array.isArray(v) ? v : (v === '' || v === null || v === undefined ? [] : [String(v)]);
    for (const value2 of values) {
      if (have.has(value2) || value2.length > MAX_OPTION_CHARS) continue;
      if (!newOptions.has(key)) newOptions.set(key, []);
      if (!newOptions.get(key).includes(value2)) newOptions.get(key).push(value2);
    }
  }
  return { row: out, newOptions };
}

/**
 * Columns with new option values appended and coloured (capped per column).
 * @returns {{ columns: object[], changed: boolean }}
 */
export function withExtendedOptions(columns, newOptions) {
  let changed = false;
  const next = (columns || []).map((col) => {
    const add = newOptions && typeof newOptions.get === 'function' ? newOptions.get(col.id) : null;
    if (!add || !add.length || !OPTION_COLUMN_TYPES.includes(col.type)) return col;
    const options = Array.isArray(col.options) ? [...col.options] : [];
    const optionColors = { ...(col.optionColors || {}) };
    let touched = false;
    for (const value of add) {
      if (options.length >= MAX_COLUMN_OPTIONS) break;
      if (options.includes(value)) continue;
      options.push(value);
      if (!optionColors[value]) optionColors[value] = nextOptionColor(Object.values(optionColors));
      touched = true;
    }
    if (!touched) return col;
    changed = true;
    return { ...col, options, optionColors };
  });
  return { columns: next, changed };
}

/**
 * Give every option of every option column a colour (options that already
 * have one — any colour — keep it). Heals sheets created before agents'
 * columns got colours.
 * @returns {{ columns: object[], changed: boolean }}
 */
export function withOptionColors(columns) {
  let changed = false;
  const next = (columns || []).map((col) => {
    if (!col || !OPTION_COLUMN_TYPES.includes(col.type) || !Array.isArray(col.options)) return col;
    const optionColors = { ...(col.optionColors || {}) };
    let touched = false;
    for (const option of col.options) {
      const key = String(option);
      if (!optionColors[key]) {
        optionColors[key] = nextOptionColor(Object.values(optionColors));
        touched = true;
      }
    }
    if (!touched) return col;
    changed = true;
    return { ...col, optionColors };
  });
  return { columns: next, changed };
}
