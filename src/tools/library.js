/**
 * Library tools — read-only access to Libraries (reference/LIBRARY.md in the
 * app checkout): user-created 📚 folders of sectioned volumes, where every
 * outline node of a large document (a textbook, a statute, a long report) is
 * one editable markdown file plus plain-text CSV manifests.
 *
 * Four tools with the same names, parameters, envelopes and error texts as
 * the in-app Chat tools and the remote MCP server (contract §5):
 * list_libraries, get_library_outline, search_library, get_library_section.
 * This surface has no SQLite index, so it serves the CSV manifests (the
 * portable truth) from an in-memory cache:
 *
 *   - discovery: one depth-capped glob for `documents/**\/library.json`
 *     (pruning `sections/` trees), cached per workspace for 30 s, plus one
 *     card + one volume.json read per volume in that pass;
 *   - per-volume manifests: parsed `sections.csv` in a module LRU (~32 MB by
 *     CSV bytes) keyed by `path|mtimeMs|size` — one stat validates a warm
 *     entry — with a lazily built inverted map token → rows over titles +
 *     TF-IDF keywords;
 *   - search: tier 1 scores titles/keywords from the inverted map; tier 2
 *     greps the top-20 keyword-scored section files (concurrency 10, 1.5 s
 *     wall-clock budget → `contentSearchPartial: true`) for body hits and
 *     snippets. `engine` reports which tiers ran ('csv-keywords' or
 *     'csv-keywords+grep'); semantic modes are not available here
 *     (`semanticUnavailable`).
 *
 * Cloud libraries (contract §1.11): a library CONNECTED from Hillnote Cloud is
 * a stub folder (library.json with a `remote` block, no sections on disk).
 * The scanner keeps it as a row with `remote`; any query against it is
 * proxied to the running Hillnote app over the Agent Bridge
 * (`libraryQuery { workspacePath, tool, args }` runs the app's own read-only
 * library tool), so the envelopes are the app's and account tokens never
 * leave the app. With the app closed the tool fails with the bridge's
 * actionable message plus a pointer to the remote MCP server.
 *
 * Every id starts with a letter; every path in a payload is workspace-relative
 * with forward slashes; tool names/descriptions stay English.
 */
import fs from 'fs/promises';
import path from 'path';
import { glob, escape as escapeGlob } from 'glob';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { resolveWorkspace, resolveInsideWorkspace, readFileCapped } from '../utils/helpers.js';
import { callBridge } from '../utils/bridge.js';
import * as S from '../utils/librarySchema.mjs';

// ============================================================================
// Constants
// ============================================================================

const DISCOVERY_TTL_MS = 30_000;
// documents/<a>/<b>/…/library.json — libraries may nest under folders, but a
// volume never contains one, so the walk stays shallow and prunes sections/.
const DISCOVERY_MAX_DEPTH = 8;
const CSV_LRU_MAX_BYTES = 32 * 1024 * 1024;
const GREP_MAX_FILES = 20;
const GREP_CONCURRENCY = 10;
// Overridable for tests (a 1 ms budget must surface contentSearchPartial).
const GREP_BUDGET_MS = Number(process.env.HILLNOTE_MCP_GREP_BUDGET_MS) > 0
  ? Number(process.env.HILLNOTE_MCP_GREP_BUDGET_MS)
  : 1500;
const MAX_SECTION_BYTES = 8 * 1024 * 1024;
const ENCRYPTED_HEADER = '---HILLNOTE-ENC-V1---';

const LIST_DEFAULT_LIMIT = 50;
const LIST_MAX_LIMIT = 200;
const OUTLINE_DEFAULT_LIMIT = 100;
const OUTLINE_MAX_LIMIT = 300;
const OUTLINE_MAX_DEPTH = 6;
const TOP_LEVEL_MAX = 12;
const SEARCH_DEFAULT_LIMIT = 20;
const SEARCH_MAX_LIMIT = 100;
const SNIPPET_DEFAULT_CHARS = 240;
const SNIPPET_MIN_CHARS = 40;
const SNIPPET_MAX_CHARS = 2000;
const SECTION_DEFAULT_MAX_CHARS = 6000;
const SECTION_MIN_MAX_CHARS = 200;
const SECTION_MAX_MAX_CHARS = 60000;
const LIST_SUMMARY_MAX = 300;
const OUTLINE_SUMMARY_MAX = 1200;
const MAX_ALTERNATIVES = 10;

const MODES = ['keyword', 'semantic', 'hybrid'];
const KINDS = ['section', 'figure'];
const INCLUDES = ['body', 'summary', 'children', 'neighbors', 'figures', 'pages'];

// Same wording as the in-app tool (MCP surfaces say replace_content).
const SECTION_HINT = 'Body is a slice; call again with offset=bodyRange.end while hasMore. To edit, call replace_content with documentId = section.file and keep the frontmatter. Cite with citation.markdown.';
const SECTION_HINT_REVIEW = 'This section contains unresolved sync conflict markers (pendingUserReview). Do not edit it until the user resolves them. ' + SECTION_HINT;
const LIST_HINT = 'Start with get_library_map to see what a library actually contains, then get_library_outline for volumes and chapters, search_library to find passages, and get_library_section to read one section with a citation. Never read_document a whole book.';
const MAP_HINT = 'This is a table of contents, not source text — do not quote or cite from it. Read a section with get_library_section { section: <id> }, or find passages with search_library. If a subject is absent from the map, the library genuinely does not cover it; say so rather than reporting an empty search.';
const OUTLINE_LIBRARY_HINT = 'Pass volume (id, folder or title) for the full outline of one volume; use search_library to find sections by topic and get_library_section to read one.';
const OUTLINE_VOLUME_HINT = 'Pass parent = a node id to list its subtree, or page with offset while hasMore; read a node with get_library_section(section = id).';
const SEARCH_HINT = 'Call get_library_section with a hit\'s section.id for the full text; cite with citation.markdown. Narrow with library/volume or quote an exact phrase for body-only terms — this surface ranks titles and keywords first and greps a bounded set of section bodies.';
const SEMANTIC_UNAVAILABLE = 'not-available-on-this-surface';

const TOOL_LABEL = {
  list_libraries: 'list libraries',
  get_library_map: 'get library map',
  get_library_outline: 'get library outline',
  search_library: 'search library',
  get_library_section: 'get library section',
  list_playbooks: 'list playbooks',
  read_playbook: 'read playbook',
  create_playbook: 'create playbook',
  update_playbook: 'update playbook',
};

// Every failure reaches the model as `Failed to <tool>: <actionable text>`.
async function run(tool, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof McpError) throw err;
    throw new McpError(ErrorCode.InvalidRequest, `Failed to ${TOOL_LABEL[tool]}: ${err && err.message ? err.message : String(err)}`);
  }
}

// ============================================================================
// Small helpers
// ============================================================================

const toPosix = (p) => String(p || '').replace(/\\/g, '/');
const normRel = (p) => toPosix(p).replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
const clampInt = (v, def, min, max) => {
  const n = Number(v);
  if (v === undefined || v === null || v === '' || !Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.trunc(n)));
};
const truncate = (text, max) => {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  const cut = s.lastIndexOf(' ', max);
  return `${s.slice(0, cut > max * 0.6 ? cut : max).trimEnd()}…`;
};
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const quoteList = (items) => items.join('; ');

function withConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const ix = next++;
      try { results[ix] = await fn(items[ix], ix); } catch { results[ix] = undefined; }
    }
  });
  return Promise.all(workers).then(() => results);
}

async function readJsonOrNull(absPath) {
  try {
    return JSON.parse(await fs.readFile(absPath, 'utf-8'));
  } catch {
    return null;
  }
}

async function readTextOrNull(absPath, maxBytes = MAX_SECTION_BYTES) {
  try {
    return await readFileCapped(absPath, maxBytes);
  } catch {
    return null;
  }
}

// The user-editable `## Summary` block of a library card (topics line dropped).
function cardSummary(cardText) {
  if (!cardText) return '';
  const body = cardText.replace(/^---[\s\S]*?\n---\r?\n?/, '');
  const start = body.search(/^## +Summary[ \t]*$/m);
  if (start === -1) return '';
  const afterHeading = body.indexOf('\n', start);
  if (afterHeading === -1) return '';
  const rest = body.slice(afterHeading + 1);
  const next = rest.search(/^## /m);
  return S.stripTopicsLine(next === -1 ? rest : rest.slice(0, next)).trim();
}

// Validated list parameter: array, or a comma-separated string.
function listParam(value, name, allowed, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const raw = Array.isArray(value) ? value : String(value).split(',');
  const list = raw.map((v) => String(v).trim()).filter(Boolean);
  if (!list.length) return fallback;
  const bad = list.filter((v) => !allowed.includes(v));
  if (bad.length) throw new Error(`${name} must be a subset of ${JSON.stringify(allowed)} (got '${Array.isArray(value) ? value.join(',') : value}')`);
  return Array.from(new Set(list));
}

// ============================================================================
// Discovery (cached 30 s per workspace)
// ============================================================================

const discoveryCache = new Map(); // workspacePath → { at, promise }

async function scanLibraries(workspacePath) {
  const markers = await glob(`documents/**/${S.LIBRARY_MARKER}`, {
    cwd: workspacePath,
    nodir: true,
    posix: true,
    maxDepth: DISCOVERY_MAX_DEPTH,
    ignore: ['**/node_modules/**', '**/.*/**', `**/${S.SECTIONS_DIR}/**`],
  });
  const libraries = [];
  await withConcurrency(markers.sort(), 8, async (marker) => {
    const libRel = normRel(path.posix.dirname(marker));
    if (!libRel.startsWith('documents/')) return;
    const absDir = path.join(workspacePath, ...libRel.split('/'));
    const config = await readJsonOrNull(path.join(absDir, S.LIBRARY_MARKER));
    if (!config || typeof config !== 'object') return;
    const folderName = path.posix.basename(libRel);
    const card = `${libRel}/${folderName}.md`;
    if (S.isRemoteLibraryConfig(config)) {
      libraries.push(remoteLibraryRow(config, libRel, folderName, card));
      return;
    }
    const declared = (Array.isArray(config.volumes) ? config.volumes : []).filter((v) => v && S.isSafePathSegment(String(v.folder || '')));
    const [cardText, volumeConfigs] = await Promise.all([
      readTextOrNull(path.join(absDir, `${folderName}.md`), 512 * 1024),
      withConcurrency(declared, 8, (v) => readJsonOrNull(path.join(absDir, String(v.folder), S.VOLUME_MARKER))),
    ]);
    const volumes = declared
      .map((v, ix) => {
        const cfg = volumeConfigs[ix] || {};
        const src = cfg.source || {};
        const ingest = cfg.ingest || {};
        const stats = cfg.stats || {};
        return {
          id: String(v.id || cfg.id || ''),
          title: String(v.title || cfg.title || v.folder),
          folder: String(v.folder),
          path: `${libRel}/${v.folder}`,
          sourceKind: src.kind || v.sourceKind || null,
          sourceFile: src.file === undefined ? null : src.file,
          synced: src.synced === undefined ? (src.file ? true : null) : !!src.synced,
          hasTextLayer: src.hasTextLayer === undefined ? null : src.hasTextLayer,
          pages: src.pages ?? v.pages ?? null,
          sections: v.sections ?? stats.sections ?? 0,
          words: v.words ?? stats.words ?? 0,
          figures: v.figures ?? stats.figures ?? 0,
          status: ingest.status || v.status || null,
          updatedAt: v.updatedAt || ingest.finishedAt || null,
          language: cfg.language || config.language || null,
          outlineSource: ingest.outlineSource || null,
          converter: ingest.converter || null,
          summary: typeof cfg.summary === 'string' ? cfg.summary : '',
        };
      })
      .filter((v) => v.id && S.VOLUME_ID_RE.test(v.id));
    const stats = config.stats && typeof config.stats === 'object' ? config.stats : {};
    const nonDone = volumes.find((v) => v.status && v.status !== 'done');
    const updatedAt = volumes.map((v) => v.updatedAt).filter(Boolean).sort().pop() || config.created || null;
    libraries.push({
      id: String(config.id || ''),
      title: String(config.title || folderName),
      path: libRel,
      card,
      emoji: String(config.emoji || '📚'),
      language: config.language || null,
      stats: {
        volumes: Number.isFinite(Number(stats.volumes)) ? Number(stats.volumes) : volumes.length,
        sections: Number.isFinite(Number(stats.sections)) ? Number(stats.sections) : volumes.reduce((n, v) => n + (Number(v.sections) || 0), 0),
        words: Number.isFinite(Number(stats.words)) ? Number(stats.words) : volumes.reduce((n, v) => n + (Number(v.words) || 0), 0),
        figures: Number.isFinite(Number(stats.figures)) ? Number(stats.figures) : volumes.reduce((n, v) => n + (Number(v.figures) || 0), 0),
      },
      volumes,
      summary: cardSummary(cardText),
      status: nonDone ? nonDone.status : 'ready',
      updatedAt,
    });
  });
  libraries.sort((a, b) => a.title.localeCompare(b.title) || a.path.localeCompare(b.path));
  return libraries;
}

/**
 * Discover every library of a workspace (cached 30 s). Exported for the UI
 * and search tools.
 */
export async function discoverLibraries(workspacePath, { fresh = false } = {}) {
  const key = path.resolve(workspacePath);
  const hit = discoveryCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < DISCOVERY_TTL_MS) return hit.promise;
  const promise = scanLibraries(key).catch((err) => {
    discoveryCache.delete(key);
    throw err;
  });
  discoveryCache.set(key, { at: Date.now(), promise });
  return promise;
}

// ============================================================================
// Cloud libraries (§1.11) — stub rows + the Agent Bridge proxy
// ============================================================================

const BRIDGE_LIBRARY_TIMEOUT_MS = 15_000;
const CLOUD_HINT = 'Connected cloud libraries live on Hillnote Cloud and are answered through the running Hillnote app; with the app closed, use the remote MCP server (https://hillnote.com/mcp), which reads them directly.';

/** The row for a connected library: everything comes from its stub, no HTTP. */
function remoteLibraryRow(config, libRel, folderName, card) {
  const r = config.remote;
  const stats = config.stats && typeof config.stats === 'object' ? config.stats : {};
  const volumes = (Array.isArray(config.volumes) ? config.volumes : [])
    .filter((v) => v && S.isSafePathSegment(String(v.folder || '')))
    .map((v) => ({
      id: String(v.id || ''),
      title: String(v.title || v.folder),
      folder: String(v.folder),
      path: `${libRel}/${v.folder}`,
      sourceKind: v.sourceKind || null,
      sourceFile: null,
      synced: false,
      hasTextLayer: null,
      pages: v.pages ?? null,
      sections: v.sections ?? 0,
      words: v.words ?? 0,
      figures: v.figures ?? 0,
      status: 'done',
      updatedAt: null,
      language: config.language || null,
      outlineSource: null,
      converter: null,
      summary: typeof v.summary === 'string' ? v.summary : '',
    }))
    .filter((v) => v.id && S.VOLUME_ID_RE.test(v.id));
  return {
    id: String(config.id || ''),
    title: String(config.title || folderName),
    path: libRel,
    card,
    emoji: String(config.emoji || '📚'),
    language: config.language || null,
    stats: {
      volumes: Number.isFinite(Number(stats.volumes)) ? Number(stats.volumes) : volumes.length,
      sections: Number(stats.sections) || volumes.reduce((n, v) => n + (Number(v.sections) || 0), 0),
      words: Number(stats.words) || volumes.reduce((n, v) => n + (Number(v.words) || 0), 0),
      figures: Number(stats.figures) || volumes.reduce((n, v) => n + (Number(v.figures) || 0), 0),
    },
    volumes,
    summary: typeof config.summary === 'string' ? config.summary : '',
    status: 'ready',
    updatedAt: r.checkedAt || r.connectedAt || null,
    remote: { id: r.id, owner: r.owner || { name: '' }, version: Number(r.version) || 0, visibility: r.visibility || 'private', host: r.host || null },
  };
}

const splitLibraries = (libraries) => ({ local: libraries.filter((l) => !l.remote), remote: libraries.filter((l) => l.remote) });
const remoteNames = (remote) => quoteList(remote.map((l) => `"${l.title}" (${l.remote.id}, ${l.path})`));
const readOnlyCloud = (lib) => new Error(`Library "${lib.title}" (${lib.remote.id}) is connected from Hillnote Cloud and is read-only here — create playbooks in a library you own.`);

/** A library folder path (or a path inside one) that belongs to a connected library. */
function pathUnderRemote(remote, rel) {
  const lower = normRel(rel).toLowerCase();
  if (!lower) return null;
  return remote.find((l) => lower === l.path.toLowerCase() || lower.startsWith(`${l.path.toLowerCase()}/`)) || null;
}

/** The connected library that declares the given volume (id, folder, title or path). */
function remoteForVolume(remote, volume) {
  const raw = String(volume ?? '').trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  const rel = normRel(raw).toLowerCase();
  return remote.find((l) => l.volumes.some((v) => v.id === raw || v.folder.toLowerCase() === lower || v.title.toLowerCase() === lower || v.path.toLowerCase() === rel)) || null;
}

/**
 * Run one of the app's read-only library tools against a connected library.
 * The result is the app's own envelope (contract §8): cloud routing, citation
 * re-rooting and `remote` flags included.
 */
async function bridgeLibraryTool(ws, tool, args, lib = null) {
  let res;
  try {
    res = await callBridge('libraryQuery', { workspacePath: ws.path, tool, args }, { timeoutMs: BRIDGE_LIBRARY_TIMEOUT_MS });
  } catch (err) {
    const who = lib ? `Cloud library "${lib.title}" (${lib.remote.id})` : 'The connected cloud libraries';
    throw new Error(`${who} could not be reached through the Hillnote app: ${err && err.message ? err.message : String(err)} ${CLOUD_HINT}`);
  }
  if (res && res.success === false) throw new Error(res.error || 'The Hillnote app refused the cloud library query');
  return res;
}

/** Reciprocal-rank fusion of ranked hit lists (local first), keyed by library + section/figure. */
function rrfMerge(lists, k = 60) {
  const scores = new Map();
  const first = new Map();
  lists.forEach((list, li) => {
    (list || []).forEach((hit, rank) => {
      const key = `${hit.library && hit.library.id}:${hit.kind === 'figure' ? (hit.figure && hit.figure.id) : (hit.section && hit.section.id)}`;
      scores.set(key, (scores.get(key) || 0) + 1 / (k + rank + 1));
      if (!first.has(key)) first.set(key, { hit, li, rank });
    });
  });
  return Array.from(scores.entries())
    .sort((a, b) => (b[1] - a[1]) || (first.get(a[0]).li - first.get(b[0]).li) || (first.get(a[0]).rank - first.get(b[0]).rank))
    .map(([key, score]) => ({ ...first.get(key).hit, score: Math.round(score * 10000) / 10000 }));
}

/**
 * Glob ignore patterns (relative to the workspace) covering every volume's
 * `sections/` tree and generated `outline.md` inside the discovered
 * libraries — so `search_documents` never reads 12k section files, while a
 * user folder that merely happens to be called `sections/` is still searched.
 */
export async function libraryIgnoreGlobs(workspacePath) {
  let libraries = [];
  try { libraries = await discoverLibraries(workspacePath); } catch { libraries = []; }
  const out = [];
  for (const lib of libraries) {
    const base = escapeGlob(lib.path, { windowsPathsNoEscape: false });
    out.push(`${base}/*/${S.SECTIONS_DIR}/**`);
    out.push(`${base}/*/${S.OUTLINE_MD}`);
  }
  return out;
}

// ============================================================================
// Reference resolution (contract §5: identical on every surface)
// ============================================================================

// A library reference as a workspace-relative folder path: strips `doc:`,
// `#fragment`, a trailing `/library.json` marker or the `<Library>.md` card.
function libraryRefPath(raw) {
  let rel = normRel(raw.replace(/^doc:/, '').replace(/#.*$/, ''));
  if (rel.toLowerCase().endsWith(`/${S.LIBRARY_MARKER}`)) rel = rel.slice(0, -(S.LIBRARY_MARKER.length + 1));
  else if (rel.toLowerCase() === S.LIBRARY_MARKER) rel = '';
  else if (rel.toLowerCase().endsWith('.md')) {
    const dir = path.posix.dirname(rel);
    if (dir !== '.' && path.posix.basename(rel).slice(0, -3).toLowerCase() === path.posix.basename(dir).toLowerCase()) rel = dir;
  }
  return rel;
}

const knownLibraries = (libraries) => quoteList(libraries.map((l) => `"${l.title}" (${l.id}, ${l.path})`));

/**
 * lib-… id → folder path (documents/<Library>, <Library>, the card,
 * …/library.json, doc: prefix) → title (case-insensitive) → folder basename →
 * unique substring (≥ 3 chars). Throws the contract's actionable errors.
 */
export function resolveLibraryRef(libraries, ref, workspaceName = '') {
  const raw = String(ref ?? '').trim();
  if (!raw) throw new Error('library parameter is required (library id, folder path or title). Call list_libraries to see them.');
  if (!libraries.length) throw new Error(`No libraries found in workspace '${workspaceName}'. Create one from the sidebar (Data → Library) and import a document on its landing page.`);
  const lower = raw.toLowerCase();
  const rel = libraryRefPath(raw);
  const relLower = rel.toLowerCase();
  const byId = libraries.find((l) => l.id === raw);
  if (byId) return byId;
  const byPath = relLower && libraries.find((l) => l.path.toLowerCase() === relLower || l.path.toLowerCase() === `documents/${relLower}`);
  if (byPath) return byPath;
  const byTitle = libraries.find((l) => l.title.toLowerCase() === lower);
  if (byTitle) return byTitle;
  const byBase = libraries.find((l) => {
    const base = path.posix.basename(l.path).toLowerCase();
    return base === lower || base === relLower;
  });
  if (byBase) return byBase;
  if (lower.length >= 3) {
    const subs = libraries.filter((l) => l.title.toLowerCase().includes(lower) || l.path.toLowerCase().includes(lower));
    if (subs.length === 1) return subs[0];
  }
  throw new Error(`Library '${raw}' not found in workspace '${workspaceName}'. Known libraries: ${knownLibraries(libraries)}. Pass the library id, folder path or title (case-insensitive), or call list_libraries.`);
}

const knownVolumes = (library) => quoteList(library.volumes.map((v) => `"${v.title}" (${v.id}, folder "${v.folder}")`));

/**
 * vol-… id → folder path (workspace-relative, or relative to the library) →
 * folder name → title (case-insensitive) → unique substring. Scoped to the
 * given library; `libraries` lets the error name the library a stray volume
 * id really belongs to.
 */
export function resolveVolumeRef(library, ref, libraries = []) {
  const raw = String(ref ?? '').trim();
  if (!raw) throw new Error('volume parameter is required (volume id, folder name or title). Call get_library_outline to see them.');
  const lower = raw.toLowerCase();
  const rel = normRel(raw.replace(/^doc:/, '').replace(/#.*$/, ''));
  const relLower = rel.toLowerCase();
  const vols = library.volumes;
  const byId = vols.find((v) => v.id === raw);
  if (byId) return byId;
  const byPath = relLower && vols.find((v) => {
    const p = v.path.toLowerCase();
    return p === relLower || p === `documents/${relLower}` || p === `${library.path.toLowerCase()}/${relLower}` || relLower.startsWith(`${p}/`);
  });
  if (byPath) return byPath;
  const byFolder = vols.find((v) => v.folder.toLowerCase() === lower);
  if (byFolder) return byFolder;
  const byTitle = vols.find((v) => v.title.toLowerCase() === lower);
  if (byTitle) return byTitle;
  if (lower.length >= 3) {
    const subs = vols.filter((v) => v.title.toLowerCase().includes(lower) || v.folder.toLowerCase().includes(lower));
    if (subs.length === 1) return subs[0];
  }
  if (S.VOLUME_ID_RE.test(raw)) {
    const other = libraries.find((l) => l.id !== library.id && l.volumes.some((v) => v.id === raw));
    if (other) throw new Error(`Volume '${raw}' (${raw}) belongs to library ${other.id}, not to "${library.title}" (${library.id}). Omit library or pass the right one.`);
  }
  throw new Error(`Volume '${raw}' not found in library "${library.title}". Known volumes: ${knownVolumes(library) || 'none (import a document on the landing page)'}. Pass the volume id, folder name or title.`);
}

// Volume reference without a library: search every library.
function resolveVolumeAnywhere(libraries, ref, workspaceName) {
  const raw = String(ref ?? '').trim();
  for (const lib of libraries) {
    try { return { library: lib, volume: resolveVolumeRef(lib, raw, libraries) }; } catch { /* next library */ }
  }
  throw new Error(`Volume '${raw}' not found in any library of workspace '${workspaceName}'. Known libraries: ${knownLibraries(libraries) || 'none'}. Pass the volume id, folder name or title (and library to narrow it).`);
}

// ============================================================================
// Per-volume manifest cache (LRU by CSV bytes)
// ============================================================================

const csvCache = new Map(); // absVolumeDir → entry
let csvCacheBytes = 0;

function lruTouch(dir, entry) {
  csvCache.delete(dir);
  csvCache.set(dir, entry);
}

function lruInsert(dir, entry) {
  const old = csvCache.get(dir);
  if (old) { csvCache.delete(dir); csvCacheBytes -= old.bytes; }
  csvCache.set(dir, entry);
  csvCacheBytes += entry.bytes;
  while (csvCacheBytes > CSV_LRU_MAX_BYTES && csvCache.size > 1) {
    const oldestKey = csvCache.keys().next().value;
    const oldest = csvCache.get(oldestKey);
    csvCache.delete(oldestKey);
    csvCacheBytes -= oldest.bytes;
  }
}

const volumeDir = (workspacePath, volume) => resolveInsideWorkspace(workspacePath, volume.path, 'volume path');

/**
 * Parsed sections.csv for a volume: `{ rows, byId, byFile, tree }`, validated
 * by one stat per call. Rows keep `file` as the CSV basename; use fullFile()
 * for the workspace-relative path payloads carry.
 */
async function loadManifest(workspacePath, volume, { optional = false } = {}) {
  const dir = volumeDir(workspacePath, volume);
  const csvPath = path.join(dir, S.SECTIONS_CSV);
  let st = null;
  try { st = await fs.stat(csvPath); } catch { st = null; }
  if (!st) {
    if (optional) return null;
    throw new Error(`Volume "${volume.title}" has no ${S.SECTIONS_CSV} yet — it may still be importing, or needs Reindex on the library landing page in Hillnote.`);
  }
  const key = `${st.mtimeMs}|${st.size}`;
  const hit = csvCache.get(dir);
  if (hit && hit.key === key) {
    lruTouch(dir, hit);
    return hit;
  }
  const text = await readFileCapped(csvPath);
  const rows = S.parseSectionsCsv(text).filter((r) => r && r.id);
  const tree = S.buildOutlineTree(rows);
  const ordered = tree.order.map((id) => tree.byId[id]);
  const entry = {
    key,
    bytes: st.size,
    dir,
    volume,
    rows: ordered,
    byId: new Map(ordered.map((r) => [r.id, r])),
    byFile: new Map(ordered.map((r) => [path.posix.basename(S.sectionRelPath(r.file)), r])),
    tree,
    inverted: null,
    pages: null,
    figures: null,
    summaries: null,
  };
  lruInsert(dir, entry);
  return entry;
}

// Truth CSVs (pages/figures/summaries) — stat-validated, cached on the entry.
async function loadTruthCsv(entry, slot, fileName, parse) {
  const csvPath = path.join(entry.dir, fileName);
  let st = null;
  try { st = await fs.stat(csvPath); } catch { st = null; }
  if (!st) { entry[slot] = { key: null, rows: [] }; return entry[slot].rows; }
  const key = `${st.mtimeMs}|${st.size}`;
  if (entry[slot] && entry[slot].key === key) return entry[slot].rows;
  const text = await readTextOrNull(csvPath);
  const rows = text === null ? [] : parse(text);
  entry[slot] = { key, rows };
  return rows;
}
const loadPages = (entry) => loadTruthCsv(entry, 'pages', S.PAGES_CSV, S.parsePagesCsv);
const loadFigures = (entry) => loadTruthCsv(entry, 'figures', S.FIGURES_CSV, S.parseFiguresCsv);
const loadSummaries = (entry) => loadTruthCsv(entry, 'summaries', S.SUMMARIES_CSV, S.parseSummariesCsv);

const fullFile = (volume, row) => `${volume.path}/${S.sectionRelPath(row.file)}`;

const pagesOfRow = (row) => (row.pageStart === null || row.pageStart === undefined || row.pageStart === ''
  ? null
  : [Number(row.pageStart), row.pageEnd === null || row.pageEnd === undefined || row.pageEnd === '' ? Number(row.pageStart) : Number(row.pageEnd)]);
const printedPagesOfRow = (row) => [row.printedStart, row.printedEnd].filter((v) => v !== null && v !== undefined && v !== '').map(String);

// Node shape of contract §5 (get_library_outline / get_library_section).
function rowToNode(volume, row) {
  return {
    id: row.id,
    title: row.title,
    level: row.level,
    parent: row.parent || null,
    order: row.order,
    pages: pagesOfRow(row),
    printedPages: printedPagesOfRow(row),
    words: row.words,
    childCount: row.childCount,
    figureCount: row.figureCount,
    file: fullFile(volume, row),
    ...(row.retired ? { retired: true } : {}),
    ...(row.edited ? { edited: true } : {}),
  };
}

// Payload briefs (contract §5 envelopes).
const workspaceBrief = (ws) => ({ id: ws.id, name: ws.name, path: ws.path });
const libraryFull = (lib, summaryMax) => ({
  id: lib.id, title: lib.title, path: lib.path, card: lib.card, emoji: lib.emoji, language: lib.language,
  stats: lib.stats, summary: truncate(lib.summary, summaryMax), status: lib.status, updatedAt: lib.updatedAt,
});
const libraryShort = (lib) => ({ id: lib.id, title: lib.title, path: lib.path, card: lib.card, emoji: lib.emoji });
const libraryMedium = (lib) => ({ id: lib.id, title: lib.title, path: lib.path, card: lib.card, emoji: lib.emoji, language: lib.language });
const volumeFields = (vol) => ({
  id: vol.id, title: vol.title, path: vol.path, folder: vol.folder, sourceKind: vol.sourceKind, pages: vol.pages,
  sections: vol.sections, words: vol.words, figures: vol.figures, status: vol.status, synced: vol.synced, updatedAt: vol.updatedAt,
});
const volumeForSection = (vol) => ({
  id: vol.id, title: vol.title, path: vol.path, folder: vol.folder, sourceKind: vol.sourceKind, sourceFile: vol.sourceFile,
  pages: vol.pages, sections: vol.sections, figures: vol.figures, status: vol.status, synced: vol.synced,
});

function citationFor(library, volume, row) {
  return S.buildCitation({
    libraryPath: library.path,
    volumeFolder: volume.folder,
    volumeTitle: volume.title,
    section: { ...row, file: path.posix.basename(S.sectionRelPath(row.file)) },
    sourceFile: volume.sourceFile,
  });
}

// ============================================================================
// Keyword tier (inverted map over titles + keywords)
// ============================================================================

const TITLE_WEIGHT = 3;
const KEYWORD_WEIGHT = 1;
const PREFIX_FACTOR = 0.5;
const WHOLE_QUERY_TITLE_BONUS = 5;

function invertedFor(entry) {
  if (entry.inverted) return entry.inverted;
  const map = new Map();
  const add = (token, ix, weight) => {
    let list = map.get(token);
    if (!list) { list = []; map.set(token, list); }
    const last = list[list.length - 1];
    if (last && last.ix === ix) last.w = Math.max(last.w, weight);
    else list.push({ ix, w: weight });
  };
  entry.rows.forEach((row, ix) => {
    for (const t of new Set(S.tokenize(row.title, entry.volume.language))) add(t, ix, TITLE_WEIGHT);
    const kws = String(row.keywords || '').split(';').map((s) => s.trim().toLowerCase()).filter(Boolean);
    for (const k of new Set(kws)) add(k, ix, KEYWORD_WEIGHT);
  });
  entry.inverted = map;
  return map;
}

/** Query → { raw, lower, tokens, phrases } (phrases = user-quoted). */
function parseQuery(query) {
  const raw = String(query ?? '').trim();
  const phrases = [];
  const rest = raw.replace(/"([^"]*)"|“([^”]*)”/g, (m, a, b) => {
    const inner = String(a !== undefined ? a : b).trim();
    if (inner) phrases.push(inner.toLowerCase());
    return ' ';
  });
  let tokens = Array.from(new Set(S.tokenize(`${rest} ${phrases.join(' ')}`)));
  if (!tokens.length) {
    tokens = Array.from(new Set((raw.toLowerCase().match(/[\p{L}\p{N}_][\p{L}\p{N}_'’-]*/gu) || []).filter((t) => t.length >= 2)));
  }
  return { raw, lower: raw.toLowerCase(), tokens, phrases };
}

/** Tier-1 scores for one volume: [{ ix, score, matched }] for rows scoring > 0. */
function keywordScores(entry, q) {
  const map = invertedFor(entry);
  const scores = new Map(); // ix → { score, matched:Set }
  const bump = (ix, w, token) => {
    let s = scores.get(ix);
    if (!s) { s = { score: 0, matched: new Set() }; scores.set(ix, s); }
    s.score += w;
    s.matched.add(token);
  };
  for (const token of q.tokens) {
    const exact = map.get(token);
    if (exact) {
      for (const { ix, w } of exact) bump(ix, w, token);
    } else if (token.length >= 3) {
      for (const [key, list] of map) {
        if (key.length > token.length && key.startsWith(token)) {
          for (const { ix, w } of list) bump(ix, w * PREFIX_FACTOR, token);
        }
      }
    }
  }
  // Whole-query / phrase presence in the title outranks scattered term hits.
  const needles = q.phrases.length ? q.phrases : (q.lower ? [q.lower] : []);
  if (needles.length) {
    entry.rows.forEach((row, ix) => {
      const title = String(row.title || '').toLowerCase();
      for (const n of needles) if (n.length >= 2 && title.includes(n)) bump(ix, WHOLE_QUERY_TITLE_BONUS, n);
    });
  }
  const out = [];
  for (const [ix, s] of scores) {
    // Coverage bonus: matching more distinct query terms ranks higher.
    out.push({ ix, score: s.score + (s.matched.size - 1) * 1, matched: s.matched });
  }
  return out;
}

// ============================================================================
// Grep tier (bounded body reads)
// ============================================================================

function countOccurrences(lowerBody, needle, max = 50) {
  if (!needle) return 0;
  let n = 0;
  let at = lowerBody.indexOf(needle);
  while (at !== -1 && n < max) {
    n++;
    at = lowerBody.indexOf(needle, at + needle.length);
  }
  return n;
}

// Snippet around the first hit, matched terms wrapped in ** like the in-app engine.
function bodySnippet(body, lowerBody, q, snippetChars) {
  if (!snippetChars || !body) return '';
  const needles = [...q.phrases, q.lower, ...q.tokens].filter((n) => n && n.length >= 2);
  let hit = -1;
  let hitLen = 0;
  for (const n of needles) {
    const at = lowerBody.indexOf(n);
    if (at !== -1) { hit = at; hitLen = n.length; break; }
  }
  if (hit === -1) return truncate(body, snippetChars);
  const half = Math.max(20, Math.floor(snippetChars / 2));
  const start = Math.max(0, hit - half);
  const end = Math.min(body.length, hit + hitLen + half);
  let text = body.slice(start, end).replace(/\s+/g, ' ').trim();
  const marks = Array.from(new Set(needles.filter((n) => n.length >= 2))).sort((a, b) => b.length - a.length).slice(0, 8);
  if (marks.length) {
    const re = new RegExp(`(${marks.map(escapeRegExp).join('|')})`, 'gi');
    text = text.replace(re, '**$1**');
  }
  return `${start > 0 ? '…' : ''}${text}${end < body.length ? '…' : ''}`;
}

/**
 * Read up to GREP_MAX_FILES candidate section files within the wall-clock
 * budget; returns { hits: Map(candidateKey → { bodyScore, snippet, pendingUserReview }), partial }.
 */
async function grepCandidates(workspacePath, candidates, q, snippetChars) {
  const deadline = Date.now() + GREP_BUDGET_MS;
  const hits = new Map();
  let partial = false;
  let next = 0;
  const worker = async () => {
    while (next < candidates.length) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) { partial = true; return; }
      const cand = candidates[next++];
      const abs = resolveInsideWorkspace(workspacePath, cand.file, 'section file');
      let text = null;
      try {
        text = await Promise.race([
          readFileCapped(abs, MAX_SECTION_BYTES),
          new Promise((resolve) => setTimeout(() => resolve(null), remaining)),
        ]);
      } catch { text = null; }
      if (text === null) { partial = true; continue; }
      if (text.startsWith(ENCRYPTED_HEADER)) continue;
      const parsed = S.parseSectionFile(text);
      const stripped = S.stripConflictMarkers(parsed.body);
      const body = stripped.text;
      const lower = body.toLowerCase();
      let bodyScore = 0;
      let matchedAny = false;
      for (const phrase of q.phrases) {
        const n = countOccurrences(lower, phrase);
        if (n) { bodyScore += 2 + Math.min(n, 10) * 0.5; matchedAny = true; }
      }
      if (!q.phrases.length && q.tokens.length > 1 && q.lower && countOccurrences(lower, q.lower, 1)) {
        bodyScore += 2;
        matchedAny = true;
      }
      for (const token of q.tokens) {
        const n = countOccurrences(lower, token);
        if (n) { bodyScore += Math.min(n, 10) * 0.5; matchedAny = true; }
      }
      hits.set(cand.key, {
        bodyScore,
        matched: matchedAny,
        snippet: matchedAny ? bodySnippet(body, lower, q, snippetChars) : '',
        pendingUserReview: stripped.pendingUserReview,
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(GREP_CONCURRENCY, candidates.length) }, worker));
  return { hits, partial };
}

// ============================================================================
// Section resolution (contract §5: id → path → title, with alternatives)
// ============================================================================

function candidateScope(libraries, { library, volume }, workspaceName) {
  if (library) {
    const lib = resolveLibraryRef(libraries, library, workspaceName);
    const vols = volume ? [resolveVolumeRef(lib, volume, libraries)] : lib.volumes;
    return { scope: vols.map((v) => ({ library: lib, volume: v })), library: lib, volume: volume ? vols[0] : null };
  }
  if (volume) {
    const hit = resolveVolumeAnywhere(libraries, volume, workspaceName);
    return { scope: [hit], library: hit.library, volume: hit.volume };
  }
  const scope = [];
  for (const lib of libraries) for (const v of lib.volumes) scope.push({ library: lib, volume: v });
  return { scope, library: null, volume: null };
}

// Rank title matches: non-retired first → volume (scope order) → reading order.
const rankMatches = (list) => list.sort((a, b) => (Number(!!a.row.retired) - Number(!!b.row.retired)) || (a.volIx - b.volIx) || (a.row.order - b.row.order));

/**
 * Resolve a section: `s-…` id (an `#s-…` fragment wins) → file path (`doc:`
 * prefix accepted; workspace-relative or basename) → title (case-insensitive
 * exact, then prefix, then substring; `library`/`volume` narrow it). Returns
 * `{ library, volume, entry, row, alternatives }`.
 */
export async function resolveSectionRef(workspacePath, libraries, { section, library, volume } = {}, workspaceName = '') {
  const raw = String(section ?? '').trim();
  if (!raw) throw new Error('section parameter is required (section id s-…, section file path, or title)');
  const scoped = candidateScope(libraries, { library, volume }, workspaceName);
  const scope = scoped.scope;

  let pathPart = normRel(raw.replace(/^doc:/, ''));
  let fragment = null;
  const hash = pathPart.indexOf('#');
  if (hash !== -1) { fragment = pathPart.slice(hash + 1); pathPart = pathPart.slice(0, hash); }
  const id = fragment && S.SECTION_ID_RE.test(fragment) ? fragment : (S.SECTION_ID_RE.test(raw) ? raw : null);
  const basename = pathPart.includes('/') ? path.posix.basename(pathPart) : (pathPart.toLowerCase().endsWith('.md') ? pathPart : null);
  const isPathLike = !!basename;

  // A path narrows the candidate volumes to the one it sits in.
  let ordered = scope;
  if (pathPart.includes('/')) {
    const lower = pathPart.toLowerCase();
    const inPath = scope.filter((c) => lower.startsWith(`${c.volume.path.toLowerCase()}/`));
    if (inPath.length) ordered = [...inPath, ...scope.filter((c) => !inPath.includes(c))];
  }

  const notFoundHint = 'Pass a section id (s-…) or a section file path (documents/<Library>/<Volume>/sections/<file>.md) from search_library / get_library_outline.';

  if (id || isPathLike) {
    // Ids are unique per workspace, so an unscoped lookup may have to scan
    // every volume's manifest — try the ones already cached (one stat each;
    // the normal case right after search_library / get_library_outline)
    // before parsing the rest.
    const isCached = (c) => { try { return csvCache.has(volumeDir(workspacePath, c.volume)); } catch { return false; } };
    const cachedFirst = [...ordered.filter(isCached), ...ordered.filter((c) => !isCached(c))];
    for (const cand of cachedFirst) {
      const entry = await loadManifest(workspacePath, cand.volume, { optional: true });
      if (!entry) continue;
      if (id && entry.byId.has(id)) return { ...cand, entry, row: entry.byId.get(id), alternatives: [] };
      if (basename && entry.byFile.has(basename)) return { ...cand, entry, row: entry.byFile.get(basename), alternatives: [] };
    }
    // Scoped miss: say which library the id really belongs to.
    if (id && (scoped.library || scoped.volume)) {
      for (const lib of libraries) {
        for (const v of lib.volumes) {
          if (scope.some((c) => c.volume.id === v.id)) continue;
          const entry = await loadManifest(workspacePath, v, { optional: true });
          if (entry && entry.byId.has(id)) {
            const target = scoped.volume ? `volume "${scoped.volume.title}"` : `"${scoped.library.title}"`;
            throw new Error(`Section ${id} belongs to library ${lib.id} ("${lib.title}"), volume "${v.title}", not to ${target}. Omit library/volume or pass the right one.`);
          }
        }
      }
    }
    throw new Error(`Section not found: '${raw}' in workspace '${workspaceName}'. ${notFoundHint}`);
  }

  // Title lookup: exact → prefix → substring, each over the whole scope.
  const needle = raw.toLowerCase();
  const normNeedle = S.normalizeTitle(raw);
  const tiers = [
    (t, n) => t === needle || (normNeedle && n === normNeedle),
    (t, n) => t.startsWith(needle) || (normNeedle && n.startsWith(normNeedle)),
    (t) => t.includes(needle),
  ];
  const entries = await withConcurrency(ordered, 8, (c) => loadManifest(workspacePath, c.volume, { optional: true }));
  for (const tier of tiers) {
    const matches = [];
    ordered.forEach((cand, volIx) => {
      const entry = entries[volIx];
      if (!entry) return;
      for (const row of entry.rows) {
        const t = String(row.title || '').toLowerCase();
        if (tier(t, S.normalizeTitle(row.title))) matches.push({ ...cand, entry, row, volIx });
      }
    });
    if (matches.length) {
      rankMatches(matches);
      const [best, ...rest] = matches;
      return {
        library: best.library,
        volume: best.volume,
        entry: best.entry,
        row: best.row,
        alternatives: rest.slice(0, MAX_ALTERNATIVES).map((m) => ({
          id: m.row.id, title: m.row.title, volume: m.volume.id, file: fullFile(m.volume, m.row), ...(m.row.retired ? { retired: true } : {}),
        })),
      };
    }
  }
  const where = scoped.volume ? `volume "${scoped.volume.title}"` : scoped.library ? `library "${scoped.library.title}"` : `workspace '${workspaceName}'`;
  throw new Error(`No section titled '${raw}' in ${where}. ${notFoundHint}`);
}

// ============================================================================
// Handlers
// ============================================================================

async function listLibraries({ workspace, query, limit, offset }) {
  if (!workspace) throw new Error('workspace parameter is required. Call list_workspaces to see them.');
  const ws = await resolveWorkspace(workspace);
  const all = await discoverLibraries(ws.path);
  const q = String(query ?? '').trim().toLowerCase();
  const filtered = q
    ? all.filter((l) => l.id.toLowerCase().includes(q) || l.title.toLowerCase().includes(q) || l.path.toLowerCase().includes(q)
      || l.volumes.some((v) => v.title.toLowerCase().includes(q) || v.folder.toLowerCase().includes(q)))
    : all;
  const lim = clampInt(limit, LIST_DEFAULT_LIMIT, 1, LIST_MAX_LIMIT);
  const off = clampInt(offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const page = filtered.slice(off, off + lim);
  const pending = all.flatMap((l) => l.volumes.filter((v) => v.status && v.status !== 'done').map((v) => `"${v.title}" (${v.status})`));
  return {
    workspace: workspaceBrief(ws),
    libraries: page.map((l) => ({
      ...libraryFull(l, LIST_SUMMARY_MAX),
      volumes: l.volumes.map(volumeFields),
      ...(l.remote ? { remote: l.remote } : {}),
    })),
    count: page.length,
    total: filtered.length,
    offset: off,
    hasMore: off + page.length < filtered.length,
    ...(listNotes(all, pending)),
    _hint: LIST_HINT,
  };
}

function listNotes(all, pending) {
  if (!all.length) return { note: 'This workspace has no libraries yet. Libraries are created in Hillnote (sidebar → Data → Library) and filled with Import on their landing page.' };
  const notes = [];
  if (pending.length) notes.push(`Volumes still importing or incomplete: ${pending.join(', ')} — their sections may be partial until the import finishes (Resume/Reindex on the landing page).`);
  const remote = all.filter((l) => l.remote);
  if (remote.length) notes.push(`Connected cloud libraries (read-only, answered by Hillnote Cloud through the running Hillnote app): ${remoteNames(remote)}. Query them like any other library.`);
  return notes.length ? { note: notes.join(' ') } : {};
}

/**
 * A compact map of what a library or volume contains — the orientation step
 * before search. Sections come from the same sections.csv manifests the outline
 * serves; summaries from summaries.csv when enrichment has written them, since
 * a map of bare titles is much the weaker thing.
 */
async function getLibraryMap({ workspace, library, volume, depth, maxChars }) {
  if (!workspace) throw new Error('workspace parameter is required. Call list_workspaces to see them.');
  const ws = await resolveWorkspace(workspace);
  const libraries = await discoverLibraries(ws.path);
  const { local, remote } = splitLibraries(libraries);
  const hasLibrary = library !== undefined && library !== null && String(library).trim() !== '';
  const hasVolume = volume !== undefined && volume !== null && String(volume).trim() !== '';
  const libs = hasLibrary ? [resolveLibraryRef(libraries, library, ws.name)] : local;
  // A connected cloud library is mapped by the app (§1.11).
  if (hasLibrary && libs[0].remote) return bridgeLibraryTool(ws, 'get_library_map', { library: libs[0].path, volume, depth, maxChars }, libs[0]);
  if (!libs.length) {
    throw new Error(remote.length
      ? `The only libraries here are connected cloud libraries: ${remoteNames(remote)}. Pass one of them as library to map it.`
      : 'No libraries in this workspace. Call list_libraries to check.');
  }
  if (hasVolume && !hasLibrary) throw new Error('library is required when volume is given. Call list_libraries to see them.');
  const wanted = hasVolume ? resolveVolumeRef(libs[0], volume, libraries) : null;

  const maxDepth = clampInt(depth, 2, 1, OUTLINE_MAX_DEPTH);
  const cap = clampInt(maxChars, 4000, 200, 20000);

  const volumes = [];
  for (const lib of libs) {
    const list = wanted ? [wanted] : lib.volumes;
    const built = await withConcurrency(list, 8, async (v) => {
      const entry = await loadManifest(ws.path, v, { optional: true });
      if (!entry) return null;
      const rows = entry.rows.filter((r) => !r.retired && (r.level || 1) <= maxDepth);
      if (!rows.length) return null;
      let byId = null;
      try {
        byId = new Map((await loadSummaries(entry)).map((s) => [s.id, s.summary]));
      } catch {
        byId = null; // no summaries.csv yet — titles alone still orient a model
      }
      return {
        title: v.title || v.folder,
        sections: rows.map((r) => {
          const node = rowToNode(v, r);
          const summary = byId && byId.get(r.id);
          return summary ? { ...node, summary } : node;
        }),
      };
    });
    for (const b of built) if (b) volumes.push(b);
  }

  const rendered = S.renderLibraryMap({
    title: libs.length === 1 ? libs[0].title : null,
    volumes,
    maxChars: cap,
  });
  return {
    ...rendered,
    libraries: libs.map((l) => ({ id: l.id, title: l.title })),
    volumes: volumes.map((v) => ({ title: v.title, sections: v.sections.length })),
    depth: maxDepth,
    ...(!hasLibrary && remote.length ? { note: `Connected cloud libraries are not included in an unscoped map: ${remoteNames(remote)}. Pass one as library to map it.` } : {}),
    _hint: MAP_HINT,
  };
}

async function getLibraryOutline({ workspace, library, volume, parent, depth, includeSummaries, offset, limit }) {
  if (!workspace) throw new Error('workspace parameter is required. Call list_workspaces to see them.');
  const ws = await resolveWorkspace(workspace);
  const libraries = await discoverLibraries(ws.path);
  const lib = resolveLibraryRef(libraries, library, ws.name);
  if (lib.remote) return bridgeLibraryTool(ws, 'get_library_outline', { library: lib.path, volume, parent, depth, includeSummaries, offset, limit }, lib);

  if (volume === undefined || volume === null || String(volume).trim() === '') {
    // One-call orientation: library summary + every volume with its top-level nodes.
    const volumes = await withConcurrency(lib.volumes, 8, async (v) => {
      const entry = await loadManifest(ws.path, v, { optional: true });
      const roots = entry ? entry.tree.roots.filter((r) => !r.retired) : [];
      return {
        ...volumeFields(v),
        outlineSource: v.outlineSource,
        topLevel: roots.slice(0, TOP_LEVEL_MAX).map((r) => rowToNode(v, r)),
        ...(roots.length > TOP_LEVEL_MAX ? { topLevelHasMore: true } : {}),
        ...(entry ? {} : { note: `No ${S.SECTIONS_CSV} yet — the volume is still importing or needs Reindex.` }),
      };
    });
    const list = volumes.filter(Boolean);
    return {
      library: libraryFull(lib, OUTLINE_SUMMARY_MAX),
      volumes: list,
      count: list.length,
      total: list.length,
      offset: 0,
      hasMore: false,
      _hint: OUTLINE_LIBRARY_HINT,
    };
  }

  const vol = resolveVolumeRef(lib, volume, libraries);
  const entry = await loadManifest(ws.path, vol);
  const maxDepth = clampInt(depth, 2, 0, OUTLINE_MAX_DEPTH);
  const lim = clampInt(limit, OUTLINE_DEFAULT_LIMIT, 1, OUTLINE_MAX_LIMIT);
  const off = clampInt(offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const parentId = parent === undefined || parent === null || String(parent).trim() === '' ? null : String(parent).trim();
  if (parentId && !S.SECTION_ID_RE.test(parentId)) {
    throw new Error(`parent must be a section id (s-…), got '${parentId}'. Use the ids returned by this tool.`);
  }
  if (parentId && !entry.byId.has(parentId)) {
    throw new Error(`parent section ${parentId} is not in volume "${vol.title}" (${vol.id}). Use the ids returned by this tool.`);
  }
  // Depth-limited pre-order walk under `parent` (null = roots); depth 0 = all.
  const out = [];
  const walk = (nodes, level) => {
    for (const n of nodes) {
      out.push(n);
      if (maxDepth === 0 || level < maxDepth) walk(n.children, level + 1);
    }
  };
  walk(parentId ? entry.tree.byId[parentId].children : entry.tree.roots, 1);
  const total = out.length;
  const page = out.slice(off, off + lim).map((r) => rowToNode(vol, r));
  if (includeSummaries && page.length) {
    const summaries = await loadSummaries(entry);
    const byId = new Map(summaries.map((s) => [s.id, s.summary]));
    for (const node of page) {
      const s = byId.get(node.id);
      if (s) node.summary = s;
    }
  }
  return {
    library: libraryShort(lib),
    volume: { ...volumeFields(vol), outlineSource: vol.outlineSource, converter: vol.converter, hasTextLayer: vol.hasTextLayer },
    parent: parentId,
    depth: maxDepth,
    nodes: page,
    count: page.length,
    total,
    offset: off,
    hasMore: off + page.length < total,
    _hint: OUTLINE_VOLUME_HINT,
  };
}

async function searchLibrary({ workspace, query, library, volume, mode, kinds, limit, offset, snippetChars }) {
  if (!workspace) throw new Error('workspace parameter is required. Call list_workspaces to see them.');
  const q = parseQuery(query);
  if (!q.raw) throw new Error('query parameter is required');
  const requestedMode = mode === undefined || mode === null || mode === '' ? 'keyword' : String(mode);
  if (!MODES.includes(requestedMode)) throw new Error(`mode must be one of keyword, semantic, hybrid (got '${mode}')`);
  const kindList = listParam(kinds, 'kinds', KINDS, ['section']);
  const ws = await resolveWorkspace(workspace);
  const libraries = await discoverLibraries(ws.path);
  const lim = clampInt(limit, SEARCH_DEFAULT_LIMIT, 1, SEARCH_MAX_LIMIT);
  const off = clampInt(offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const snip = clampInt(snippetChars, SNIPPET_DEFAULT_CHARS, SNIPPET_MIN_CHARS, SNIPPET_MAX_CHARS);
  const wantSections = kindList.includes('section');
  const wantFigures = kindList.includes('figure');

  // Cloud libraries (§1.11): a query scoped to one is answered by the app; an
  // unscoped query fans out to every connected library while the local tiers
  // run, and the lists are merged by reciprocal rank below.
  const { local, remote } = splitLibraries(libraries);
  const cloudArgs = { query, mode, kinds, snippetChars };
  if (library) {
    const lib = resolveLibraryRef(libraries, library, ws.name);
    if (lib.remote) return bridgeLibraryTool(ws, 'search_library', { ...cloudArgs, library: lib.path, volume, limit, offset }, lib);
  } else if (volume) {
    const r = remoteForVolume(remote, volume);
    if (r) return bridgeLibraryTool(ws, 'search_library', { ...cloudArgs, library: r.path, volume, limit, offset }, r);
  }
  const cloudPromise = (!library && !volume && remote.length)
    ? Promise.all(remote.map((r) => bridgeLibraryTool(ws, 'search_library', { ...cloudArgs, library: r.path, limit: off + lim, offset: 0 }, r)
      .then((res) => ({ lib: r, res }), (err) => ({ lib: r, err }))))
    : Promise.resolve([]);

  const scoped = candidateScope(library || volume ? libraries : local, { library, volume }, ws.name);
  const scope = scoped.scope;
  const scopeOut = {
    library: scoped.library ? { id: scoped.library.id, title: scoped.library.title } : null,
    volume: scoped.volume ? { id: scoped.volume.id, title: scoped.volume.title } : null,
    kinds: kindList,
  };
  const modeExtras = requestedMode !== 'keyword'
    ? { semanticUnavailable: SEMANTIC_UNAVAILABLE, note: `Semantic search is not available on this surface (mode '${requestedMode}' requested); results are keyword-ranked over titles, keywords and section bodies.` }
    : {};

  const empty = (extra = {}) => ({
    query: q.raw, mode: 'keyword', engine: 'csv-keywords', scope: scopeOut, results: [], count: 0, total: 0, offset: off, hasMore: false,
    ...modeExtras, ...extra, _hint: SEARCH_HINT,
  });
  if (!scope.length && !remote.length) return empty({ note: libraries.length ? 'The selected library has no volumes yet — import a document on its landing page.' : 'This workspace has no libraries yet.' });
  if (!q.tokens.length && !q.phrases.length) return empty();

  // Tier 1 — titles + keywords from the cached manifests.
  const entries = await withConcurrency(scope, 8, (c) => loadManifest(ws.path, c.volume, { optional: true }));
  const candidates = []; // { key, cand, row, score, matched, file, bodyScore, snippet, pendingUserReview }
  if (wantSections) {
    scope.forEach((cand, i) => {
      const entry = entries[i];
      if (!entry) return;
      for (const s of keywordScores(entry, q)) {
        const row = entry.rows[s.ix];
        if (row.retired) continue;
        candidates.push({ key: `${cand.volume.id}:${row.id}`, cand, row, score: s.score, matched: s.matched, file: fullFile(cand.volume, row), bodyScore: 0, snippet: '', pendingUserReview: false });
      }
    });
  }
  candidates.sort((a, b) => (b.score - a.score) || String(a.cand.volume.path).localeCompare(String(b.cand.volume.path)) || (a.row.order - b.row.order));

  // Tier 2 — grep the top keyword-scored files for body matches + snippets,
  // skipped when the keyword tier already fills the requested page.
  let engine = 'csv-keywords';
  let contentSearchPartial = false;
  if (wantSections && scope.length && candidates.length < off + lim) {
    const grepList = candidates.slice(0, GREP_MAX_FILES);
    if (grepList.length < GREP_MAX_FILES) {
      // Fill the remaining slots round-robin across the scoped volumes (row
      // j of every volume, then row j+1, …) so an unscoped search still
      // samples each volume instead of only the first one in folder order.
      const seen = new Set(grepList.map((c) => c.key));
      const maxRows = Math.max(0, ...entries.map((e) => (e ? e.rows.length : 0)));
      for (let j = 0; j < maxRows && grepList.length < GREP_MAX_FILES; j++) {
        for (let i = 0; i < scope.length && grepList.length < GREP_MAX_FILES; i++) {
          const entry = entries[i];
          const row = entry ? entry.rows[j] : null;
          if (!row || row.retired) continue;
          const key = `${scope[i].volume.id}:${row.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const c = { key, cand: scope[i], row, score: 0, matched: new Set(), file: fullFile(scope[i].volume, row), bodyScore: 0, snippet: '', pendingUserReview: false };
          candidates.push(c);
          grepList.push(c);
        }
      }
    }
    const { hits, partial } = await grepCandidates(ws.path, grepList, q, snip);
    engine = 'csv-keywords+grep';
    contentSearchPartial = partial;
    for (const c of grepList) {
      const h = hits.get(c.key);
      if (!h) continue;
      c.bodyScore = h.bodyScore;
      c.snippet = h.snippet;
      c.pendingUserReview = h.pendingUserReview;
    }
  }

  const sectionResults = candidates
    .map((c) => ({ ...c, final: c.score + c.bodyScore }))
    .filter((c) => c.final > 0)
    .sort((a, b) => (b.final - a.final) || String(a.cand.volume.path).localeCompare(String(b.cand.volume.path)) || (a.row.order - b.row.order))
    .map((c) => ({
      library: { id: c.cand.library.id, title: c.cand.library.title },
      volume: { id: c.cand.volume.id, title: c.cand.volume.title },
      kind: 'section',
      section: { id: c.row.id, title: c.row.title, level: c.row.level, parent: c.row.parent || null, pages: pagesOfRow(c.row), file: c.file },
      score: Math.round(c.final * 1000) / 1000,
      snippet: c.snippet || truncate(`${c.row.title}${c.matched.size ? ` — keywords: ${Array.from(c.matched).join(', ')}` : ''}`, snip),
      citation: citationFor(c.cand.library, c.cand.volume, c.row),
      ...(c.pendingUserReview ? { pendingUserReview: true } : {}),
    }));

  // Figures — caption + OCR text from figures.csv.
  const figureResults = [];
  if (wantFigures) {
    await withConcurrency(scope, 8, async (cand, i) => {
      const entry = entries[i];
      if (!entry) return;
      const figures = await loadFigures(entry);
      for (const fig of figures) {
        const text = `${fig.caption || ''} ${fig.ocrText || ''}`;
        const lower = text.toLowerCase();
        const tokens = new Set(S.tokenize(text, cand.volume.language));
        let score = 0;
        for (const t of q.tokens) if (tokens.has(t) || (t.length >= 3 && lower.includes(t))) score += 1;
        for (const p of q.phrases) if (lower.includes(p)) score += 3;
        if (!q.phrases.length && q.tokens.length > 1 && lower.includes(q.lower)) score += 2;
        if (score <= 0) continue;
        const row = fig.section ? entry.byId.get(fig.section) : null;
        figureResults.push({
          library: { id: cand.library.id, title: cand.library.title },
          volume: { id: cand.volume.id, title: cand.volume.title },
          kind: 'figure',
          section: row ? { id: row.id, title: row.title, level: row.level, parent: row.parent || null, pages: pagesOfRow(row), file: fullFile(cand.volume, row) } : null,
          figure: { id: fig.id },
          score: Math.round(score * 1000) / 1000,
          snippet: bodySnippet(text, lower, q, snip),
          citation: row ? citationFor(cand.library, cand.volume, row) : null,
        });
      }
    });
    figureResults.sort((a, b) => b.score - a.score);
  }

  const localMerged = [...sectionResults, ...figureResults].sort((a, b) => b.score - a.score);
  const cloud = await cloudPromise;
  const cloudLists = cloud.filter((c) => c.res && Array.isArray(c.res.results) && c.res.results.length).map((c) => c.res.results);
  const cloudFailed = cloud.filter((c) => c.err).map((c) => `"${c.lib.title}": ${c.err.message}`);
  const merged = cloudLists.length ? rrfMerge([localMerged, ...cloudLists]) : localMerged;
  if (cloudLists.length) engine = `${engine}+cloud`;
  const page = merged.slice(off, off + lim);
  const notes = [];
  if (!merged.length) notes.push('No matching titles, keywords or bodies in the scanned sections. Try other terms, quote an exact phrase, or narrow with library/volume.');
  if (cloudFailed.length) notes.push(`Connected cloud libraries were not searched — ${cloudFailed.join('; ')}`);
  return {
    query: q.raw,
    mode: 'keyword',
    engine,
    scope: scopeOut,
    results: page,
    count: page.length,
    total: merged.length,
    offset: off,
    hasMore: off + page.length < merged.length,
    ...(contentSearchPartial ? { contentSearchPartial: true } : {}),
    ...modeExtras,
    ...(notes.length ? { note: notes.join(' ') } : {}),
    _hint: SEARCH_HINT,
  };
}

// Insert `[p. N]` marker lines at the page breaks inside the served slice
// (offsets are line starts, so each marker becomes its own line).
function insertPageMarkers(slice, sliceOffset, pageBreaks) {
  const marks = pageBreaks
    .filter((b) => b.offset !== null && b.offset >= sliceOffset && b.offset < sliceOffset + slice.length)
    .sort((a, b) => b.offset - a.offset);
  let text = slice;
  for (const b of marks) {
    const at = b.offset - sliceOffset;
    const label = b.printed !== null && b.printed !== undefined && b.printed !== '' ? String(b.printed) : String(b.page);
    text = `${text.slice(0, at)}[p. ${label}]\n${text.slice(at)}`;
  }
  return text;
}

async function getLibrarySection({ workspace, section, library, volume, include, maxChars, offset, inlinePageMarkers }) {
  if (!workspace) throw new Error('workspace parameter is required. Call list_workspaces to see them.');
  const ws = await resolveWorkspace(workspace);
  const libraries = await discoverLibraries(ws.path);
  const { local, remote } = splitLibraries(libraries);
  // Cloud libraries (§1.11): a section named by a cloud library, a cloud
  // volume, or a file path under a connected stub is read by the app.
  if (remote.length) {
    const cloudArgs = { section, include, maxChars, offset, inlinePageMarkers };
    if (library) {
      const lib = resolveLibraryRef(libraries, library, ws.name);
      if (lib.remote) return bridgeLibraryTool(ws, 'get_library_section', { ...cloudArgs, library: lib.path, volume }, lib);
    } else if (volume) {
      const r = remoteForVolume(remote, volume);
      if (r) return bridgeLibraryTool(ws, 'get_library_section', { ...cloudArgs, library: r.path, volume }, r);
    }
    const rel = normRel(String(section ?? '').replace(/^doc:/, '').replace(/#.*$/, ''));
    const under = rel.includes('/') ? pathUnderRemote(remote, rel) : null;
    if (under) return bridgeLibraryTool(ws, 'get_library_section', { ...cloudArgs, library: under.path }, under);
  }
  let resolved;
  try {
    resolved = await resolveSectionRef(ws.path, local, { section, library, volume }, ws.name);
  } catch (err) {
    // A bare id or title that is not local may live in a connected library.
    if (!remote.length || library || volume) throw err;
    try {
      return await bridgeLibraryTool(ws, 'get_library_section', { section, include, maxChars, offset, inlinePageMarkers });
    } catch (err2) {
      throw new Error(`${err.message} Also looked in the connected cloud libraries: ${err2.message}`);
    }
  }
  const { library: lib, volume: vol, entry, row, alternatives } = resolved;
  const incList = listParam(Array.isArray(include) ? include.map((v) => (String(v) === 'neighbours' ? 'neighbors' : v)) : include, 'include', INCLUDES, ['body', 'neighbors', 'pages']);
  const inc = new Set(incList);

  const relFile = fullFile(vol, row);
  const abs = resolveInsideWorkspace(ws.path, relFile, 'section file');
  let text;
  try {
    text = await readFileCapped(abs, MAX_SECTION_BYTES);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error(`Section file is missing on disk (${relFile}). The manifest row is stale — Reindex the library from its landing page.`);
    }
    throw new Error(`Could not read section file ${relFile}: ${err.message}`);
  }
  const encrypted = text.startsWith(ENCRYPTED_HEADER);
  const parsed = encrypted ? { meta: null, body: '' } : S.parseSectionFile(text);
  const stripped = S.stripConflictMarkers(parsed.body);
  const body = stripped.text;

  const metadataOnly = Number(maxChars) === 0;
  const wantBody = inc.has('body') && !metadataOnly;
  const off = clampInt(offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const max = metadataOnly ? 0 : Math.max(SECTION_MIN_MAX_CHARS, clampInt(maxChars, SECTION_DEFAULT_MAX_CHARS, 1, SECTION_MAX_MAX_CHARS));
  const sliced = wantBody
    ? S.sliceBody(body, { offset: off, maxChars: max })
    : { slice: '', offset: 0, end: 0, total: body.length, hasMore: body.length > 0 && metadataOnly };

  let pageBreaks = [];
  if (inc.has('pages') && body && pagesOfRow(row)) {
    const pages = await loadPages(entry);
    const prefixes = pages.filter((p) => p.section === row.id).sort((a, b) => Number(a.page) - Number(b.page))
      .map((p) => ({ page: p.page, printed: p.printed, prefix: p.prefix }));
    if (prefixes.length) {
      try { pageBreaks = S.pageBreaksFor(body, prefixes); } catch { pageBreaks = []; }
    }
  }
  const node = rowToNode(vol, row);
  const citation = citationFor(lib, vol, row);
  const markers = !!inlinePageMarkers && wantBody && pageBreaks.length > 0;
  const out = {
    workspace: workspaceBrief(ws),
    library: libraryMedium(lib),
    volume: volumeForSection(vol),
    section: node,
    body: markers ? insertPageMarkers(sliced.slice, sliced.offset, pageBreaks) : sliced.slice,
    bodyRange: { offset: sliced.offset, end: sliced.end, total: sliced.total },
    hasMore: !!sliced.hasMore,
    pageBreaks,
    pageRange: node.pages,
    pageConfidence: pageBreaks.length ? 'exact' : 'section',
    pendingUserReview: stripped.pendingUserReview,
    ...(encrypted ? { encrypted: true } : {}),
    citation,
  };
  if (inc.has('summary')) {
    const summaries = await loadSummaries(entry);
    const s = summaries.find((x) => x.id === row.id);
    if (s && s.summary) out.summary = s.summary;
  }
  if (inc.has('children')) out.children = (entry.tree.byId[row.id] ? entry.tree.byId[row.id].children : []).map((r) => rowToNode(vol, r));
  if (inc.has('neighbors')) {
    let n = null;
    try { n = S.neighborsFor(entry.rows, row.id); } catch { n = null; }
    const pick = (r) => (r ? rowToNode(vol, r) : null);
    out.neighbors = n ? { prev: pick(n.prev), next: pick(n.next), parent: pick(n.parent), firstChild: pick(n.firstChild) } : { prev: null, next: null, parent: null, firstChild: null };
  }
  if (inc.has('neighbors') || inc.has('children')) {
    const ancestors = [];
    let cur = row.parent ? entry.byId.get(row.parent) : null;
    while (cur && ancestors.length < 8) {
      ancestors.unshift(rowToNode(vol, cur));
      cur = cur.parent ? entry.byId.get(cur.parent) : null;
    }
    out.ancestors = ancestors;
  }
  if (inc.has('figures')) {
    const figures = await loadFigures(entry);
    out.figures = figures.filter((f) => f.section === row.id).map((f) => ({ id: f.id, page: f.page, file: f.file, caption: f.caption || '', ocrText: f.ocrText || '' }));
  }
  if (alternatives && alternatives.length) out.alternatives = alternatives;
  if (markers) out.inlinePageMarkers = true;
  out._hint = stripped.pendingUserReview ? SECTION_HINT_REVIEW : SECTION_HINT;
  return out;
}

// ============================================================================
// Playbooks (reference/LIBRARY.md §1.10)
//
// Saved instructions living as markdown under `<Library>/playbooks/`. This
// surface has no SQLite index, so a pinned reference is resolved from files:
// its path first, then — if the volume was renamed or the section re-slugged —
// by scanning the library's sections.csv manifests for the `s-` id the href
// carries. Same fallback the app's index does, different lookup.
// ============================================================================

const PLAYBOOK_RESOLVE_CHARS = 24000;
const PLAYBOOK_MAX_WHEN = 400;

async function playbooksIn(workspacePath, library) {
  const dirRel = `${library.path}/${S.PLAYBOOKS_DIR}`;
  let names;
  try {
    names = (await fs.readdir(path.join(workspacePath, ...dirRel.split('/'))))
      .filter((n) => n.endsWith('.md') && !n.startsWith('.'))
      .sort();
  } catch {
    return [];
  }
  const rows = await withConcurrency(names, 8, async (name) => {
    const rel = `${dirRel}/${name}`;
    const text = await readTextOrNull(resolveInsideWorkspace(workspacePath, rel, 'playbook path'), 1024 * 1024);
    if (text === null) return null;
    const { meta, body } = S.parsePlaybookFile(text);
    return {
      id: (meta && meta.id) || null,
      title: (meta && meta.title) || name.slice(0, -3),
      when: (meta && meta.when) || '',
      references: (meta && meta.references) || [],
      tools: (meta && meta.tools) || [],
      created: (meta && meta.created) || null,
      updated: (meta && meta.updated) || null,
      origin: (meta && meta.origin) || 'user',
      library: { id: library.id, title: library.title, path: library.path },
      path: rel,
      file: name,
      body,
      meta: meta || null,
    };
  });
  return rows.filter(Boolean);
}

async function allPlaybooks(workspacePath, libraries) {
  const per = await withConcurrency(libraries, 4, (lib) => playbooksIn(workspacePath, lib));
  return per.flat();
}

function matchPlaybookRow(rows, needle) {
  const raw = String(needle ?? '').trim();
  if (!raw) throw new Error('playbook parameter is required (playbook id, title or path). Call list_playbooks to see them.');
  const norm = normRel(raw);
  const lower = raw.toLowerCase();
  const slug = `${S.slugify(raw, 'playbook')}.md`;
  const found = rows.find((r) => r.id && r.id === raw)
    || rows.find((r) => r.path === norm)
    || rows.find((r) => r.file === norm || r.file === `${norm}.md`)
    || rows.find((r) => r.title.toLowerCase() === lower)
    || rows.find((r) => r.file === slug);
  if (!found) {
    const known = quoteList(rows.map((r) => `"${r.title}" (${r.id}, ${r.path})`));
    throw new Error(`Playbook '${raw}' not found. Known playbooks: ${known || '(none)'}. Call list_playbooks.`);
  }
  return found;
}

/** Section id → workspace-relative file, by scanning the library's manifests. */
async function sectionFileById(workspacePath, library, sectionId) {
  for (const volume of library.volumes || []) {
    let entry;
    try { entry = await loadManifest(workspacePath, volume, { optional: true }); } catch { entry = null; }
    const row = entry && entry.rows ? entry.rows.find((r) => r.id === sectionId) : null;
    if (row) return fullFile(volume, row);
  }
  return null;
}

async function resolvePlaybookRef(workspacePath, library, href, budget) {
  const ref = S.parsePlaybookHref(href);
  if (!ref) return null;
  const out = { href: ref.href, kind: ref.kind, path: ref.docPath, title: null, body: null };
  let rel = ref.docPath;
  let text = null;
  try {
    text = await readTextOrNull(resolveInsideWorkspace(workspacePath, rel, 'reference path'), MAX_SECTION_BYTES);
  } catch {
    text = null;
  }
  if (text === null && ref.sectionId) {
    const moved = await sectionFileById(workspacePath, library, ref.sectionId);
    if (moved && moved !== rel) {
      try {
        text = await readTextOrNull(resolveInsideWorkspace(workspacePath, moved, 'reference path'), MAX_SECTION_BYTES);
        if (text !== null) { rel = moved; out.path = moved; out.moved = true; }
      } catch { text = null; }
    }
  }
  if (text === null) { out.error = 'missing'; return out; }

  const { meta, body } = S.parseSectionFile(text);
  out.title = (meta && meta.title) || path.posix.basename(rel).replace(/\.md$/, '');
  if (meta && meta.volume) out.volume = meta.volume;
  if (ref.kind === 'section') out.citation = out.href;
  const room = Math.max(0, budget.remaining);
  out.body = body.length > room ? `${body.slice(0, room)}\n…` : body;
  if (body.length > room) out.truncated = true;
  budget.remaining -= Math.min(body.length, room);
  return out;
}

async function listPlaybooks({ workspace, library, limit }) {
  if (!workspace) throw new Error('workspace parameter is required. Call list_workspaces to see them.');
  const ws = await resolveWorkspace(workspace);
  const libraries = await discoverLibraries(ws.path);
  const { local, remote } = splitLibraries(libraries);
  const lim = clampInt(limit, LIST_MAX_LIMIT, 1, LIST_MAX_LIMIT);
  // A connected library's playbooks are the owner's, served by the cloud (§1.11).
  if (library) {
    const lib = resolveLibraryRef(libraries, library, ws.name);
    if (lib.remote) return bridgeLibraryTool(ws, 'list_playbooks', { library: lib.path, limit }, lib);
  }
  const scope = library ? [resolveLibraryRef(libraries, library, ws.name)] : local;
  const rows = (await allPlaybooks(ws.path, scope)).sort((a, b) => a.title.localeCompare(b.title));
  const cloud = !library && remote.length
    ? await Promise.all(remote.map((r) => bridgeLibraryTool(ws, 'list_playbooks', { library: r.path, limit }, r).then((res) => ({ res }), (err) => ({ err, lib: r }))))
    : [];
  const cloudRows = cloud.flatMap((c) => (c.res && Array.isArray(c.res.playbooks) ? c.res.playbooks : []));
  const cloudFailed = cloud.filter((c) => c.err).map((c) => `"${c.lib.title}": ${c.err.message}`);
  const page = rows.slice(0, lim);
  return {
    success: true,
    workspace: workspaceBrief(ws),
    playbooks: page.map((r) => ({
      id: r.id, title: r.title, when: r.when, origin: r.origin, library: r.library,
      references: r.references.length, tools: r.tools, path: r.path, updated: r.updated,
    })),
    ...(cloudRows.length ? { cloudPlaybooks: cloudRows.slice(0, Math.max(0, lim - page.length)) } : {}),
    count: page.length,
    total: rows.length,
    ...(cloudFailed.length ? { note: `Playbooks of the connected cloud libraries could not be listed — ${cloudFailed.join('; ')}` } : {}),
    _hint: page.length || cloudRows.length
      ? 'Each entry says WHEN it applies. If one fits the request, call read_playbook — it returns the instructions and the text of every source they name, so no search is needed.'
      : 'This workspace has no playbooks yet. Answer normally; create_playbook saves a repeatable approach once one is worth keeping.',
  };
}

async function readPlaybook({ workspace, library, playbook, resolve, maxChars }) {
  if (!workspace) throw new Error('workspace parameter is required. Call list_workspaces to see them.');
  const ws = await resolveWorkspace(workspace);
  const libraries = await discoverLibraries(ws.path);
  const { local, remote } = splitLibraries(libraries);
  if (library) {
    const lib = resolveLibraryRef(libraries, library, ws.name);
    if (lib.remote) return bridgeLibraryTool(ws, 'read_playbook', { library: lib.path, playbook, resolve, maxChars }, lib);
  }
  const scope = library ? [resolveLibraryRef(libraries, library, ws.name)] : local;
  const rows = await allPlaybooks(ws.path, scope);
  let row;
  try {
    row = matchPlaybookRow(rows, playbook);
  } catch (err) {
    // Not a local playbook: try each connected cloud library through the app.
    if (library || !remote.length) throw err;
    const failures = [];
    for (const r of remote) {
      try {
        return await bridgeLibraryTool(ws, 'read_playbook', { library: r.path, playbook, resolve, maxChars }, r);
      } catch (err2) { failures.push(err2.message); }
    }
    throw new Error(`${err.message} Also looked in the connected cloud libraries: ${failures.join(' | ')}`);
  }
  const out = {
    success: true,
    workspace: workspaceBrief(ws),
    playbook: {
      id: row.id, title: row.title, when: row.when, origin: row.origin, tools: row.tools, library: row.library,
      path: row.path, references: row.references, created: row.created, updated: row.updated, body: row.body,
    },
  };
  if (resolve === false) return out;
  const owner = scope.find((l) => l.path === row.library.path) || scope[0];
  const budget = { remaining: clampInt(maxChars, PLAYBOOK_RESOLVE_CHARS, 500, 120000) };
  const refs = [];
  for (const href of row.references) {
    const r = await resolvePlaybookRef(ws.path, owner, href, budget);
    if (r) refs.push(r);
  }
  out.references = refs;
  out.truncated = refs.some((r) => r.truncated);
  const missing = refs.filter((r) => r.error);
  out._hint = missing.length
    ? `${missing.length} pinned source(s) could not be read — say so rather than answering as though you had them, and use search_library to look for replacements.`
    : 'Follow the instructions. Cite from the reference bodies above; search_library only for what they do not cover.';
  return out;
}

async function createPlaybook({ workspace, library, title, when, instructions, references, tools }) {
  if (!workspace) throw new Error('workspace parameter is required. Call list_workspaces to see them.');
  const cleanTitle = String(title ?? '').trim();
  if (!cleanTitle) throw new Error('title parameter is required');
  const ws = await resolveWorkspace(workspace);
  const libraries = await discoverLibraries(ws.path);
  const lib = resolveLibraryRef(libraries, library, ws.name);
  if (lib.remote) throw readOnlyCloud(lib);

  const dirRel = `${lib.path}/${S.PLAYBOOKS_DIR}`;
  const dirAbs = resolveInsideWorkspace(ws.path, dirRel, 'playbooks path');
  await fs.mkdir(dirAbs, { recursive: true });

  let taken = [];
  try { taken = (await fs.readdir(dirAbs)).map((n) => n.toLowerCase()); } catch { taken = []; }
  const base = S.playbookFileName(cleanTitle).slice(0, -3);
  let name = `${base}.md`;
  for (let n = 2; taken.includes(name.toLowerCase()); n++) name = `${base} (${n}).md`;

  const meta = S.defaultPlaybookConfig({
    library: lib.id,
    title: cleanTitle,
    when: String(when ?? '').trim().slice(0, PLAYBOOK_MAX_WHEN),
    // Everything created through this tool is assistant-authored by
    // construction — never taken from the model's own say-so.
    origin: 'assistant',
    references,
    tools,
  });
  const body = typeof instructions === 'string' && instructions.trim()
    ? instructions
    : S.renderPlaybookStarter({ title: cleanTitle });
  await fs.writeFile(path.join(dirAbs, name), S.serializePlaybookFile(meta, body), 'utf-8');
  return { success: true, workspace: workspaceBrief(ws), id: meta.id, title: cleanTitle, origin: meta.origin, path: `${dirRel}/${name}`, library: { id: lib.id, title: lib.title, path: lib.path }, created: true };
}

async function updatePlaybook({ workspace, library, playbook, title, when, instructions, references, tools }) {
  if (!workspace) throw new Error('workspace parameter is required. Call list_workspaces to see them.');
  const ws = await resolveWorkspace(workspace);
  const libraries = await discoverLibraries(ws.path);
  const scope = library ? [resolveLibraryRef(libraries, library, ws.name)] : libraries.filter((l) => !l.remote);
  if (scope[0] && scope[0].remote) throw readOnlyCloud(scope[0]);
  const row = matchPlaybookRow(await allPlaybooks(ws.path, scope), playbook);
  if (!row.meta) throw new Error(`${row.path} has no playbook frontmatter`);

  const changed = [];
  const next = { ...row.meta };
  if (title !== undefined && title !== null && String(title).trim() && String(title).trim() !== row.meta.title) {
    next.title = String(title).trim();
    changed.push('title');
  }
  if (when !== undefined && when !== null && String(when) !== row.meta.when) {
    next.when = String(when).trim().slice(0, PLAYBOOK_MAX_WHEN);
    changed.push('when');
  }
  if (references !== undefined && references !== null) {
    const list = S.normalizePlaybookReferences(references);
    if (list.join('\n') !== (row.meta.references || []).join('\n')) { next.references = list; changed.push('references'); }
  }
  if (tools !== undefined && tools !== null) {
    const list = (Array.isArray(tools) ? tools : [tools]).map(String).filter(Boolean);
    if (list.join('\n') !== (row.meta.tools || []).join('\n')) { next.tools = list; changed.push('tools'); }
  }
  const body = instructions !== undefined && instructions !== null ? String(instructions) : row.body;
  if (body !== row.body) changed.push('instructions');

  if (!changed.length) {
    return { success: true, workspace: workspaceBrief(ws), id: row.id, title: row.title, path: row.path, updated: [], note: 'Nothing changed — every field given already had that value.' };
  }
  next.updated = new Date().toISOString();
  // The filename never changes, so links and open editor tabs survive a retitle.
  await fs.writeFile(resolveInsideWorkspace(ws.path, row.path, 'playbook path'), S.serializePlaybookFile(next, body), 'utf-8');
  return { success: true, workspace: workspaceBrief(ws), id: next.id, title: next.title, path: row.path, updated: changed, library: row.library };
}

// ============================================================================
// Tool definitions (contract §5.x — verbatim on every surface)
// ============================================================================

export const libraryTools = [
  {
    name: 'list_libraries',
    description: 'List the libraries (collections of long documents — books, manuals, standards, reports — split into searchable, citeable sections) in a workspace, with their volumes and counts. Use it for questions about a book or long document; get_library_outline, search_library and get_library_section then read it a section at a time, where read_document would load the whole book. Includes cloud libraries connected to this workspace (rows with a `remote` block): read-only, hosted on Hillnote Cloud, queried exactly like the others.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace path/name' },
        query: { type: 'string', description: 'Optional case-insensitive filter on library and volume titles' },
        limit: { type: 'number', description: 'Max libraries to return (default 50, max 200)' },
        offset: { type: 'number', description: 'Pagination offset (default 0)' },
      },
      required: ['workspace'],
    },
  },
  {
    name: 'get_library_map',
    description: 'A compact map of what a library or volume actually contains: every section with its page range and AI summary, capped to fit in a prompt. search_library ranks passages that look like a query; only the map shows the whole shape. Use it for questions about a library: to pick what to read, to answer structural questions ("how does this build up to X", "where should I start"), and to check whether the library covers a topic at all, which a search that found nothing cannot show. Works on cloud libraries connected to the workspace too: pass the library\'s id, title or path as `library` — they are read-only and answered from Hillnote Cloud.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace path/name' },
        library: { type: 'string', description: 'Library id (lib-…), folder path (documents/<Library>) or title. Omit for every library in the workspace.' },
        volume: { type: 'string', description: 'Volume id (vol-…), folder name or title. Omit for the whole library.' },
        depth: { type: 'number', description: 'Section levels to include (1-6, default 2 — chapters and their immediate children)' },
        maxChars: { type: 'number', description: 'Cap on the rendered map (200-20000, default 4000). Entries past the cap are counted and reported, never silently dropped.' },
      },
      required: ['workspace'],
    },
  },
  {
    name: 'get_library_outline',
    description: 'Get a library\'s structure. Without `volume`: the library plus every volume with its top-level chapters (one-call orientation). With `volume`: the paginated outline tree of that volume — section ids, titles, levels, page ranges, word counts. Works on cloud libraries connected to the workspace too: pass the library\'s id, title or path as `library` — they are read-only and answered from Hillnote Cloud.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace path/name' },
        library: { type: 'string', description: 'Library id (lib-…), folder path (documents/<Library>) or title' },
        volume: { type: 'string', description: 'Volume id (vol-…), folder name or title. Omit for the library overview.' },
        parent: { type: 'string', description: 'Section id (s-…) whose subtree to list (volume outlines only; default: the top level)' },
        depth: { type: 'number', description: 'Levels below the parent to include, 0–6 (default 2; 0 = all levels)' },
        includeSummaries: { type: 'boolean', description: 'Include per-section AI summaries when the library has them' },
        offset: { type: 'number', description: 'Node pagination offset (default 0)' },
        limit: { type: 'number', description: 'Max nodes to return (default 100, max 300)' },
      },
      required: ['workspace', 'library'],
    },
  },
  {
    name: 'search_library',
    description: 'Search library sections (and figures) by keyword — or semantically when the library has embeddings. Returns ranked hits with snippets, section ids and ready-to-paste citations. Scope with `library` and/or `volume`; then call get_library_section with a hit\'s section.id for the full text. Works on cloud libraries connected to the workspace too: pass the library\'s id, title or path as `library` — they are read-only and answered from Hillnote Cloud.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace path/name' },
        query: { type: 'string', description: 'Search terms; quote phrases ("carbon dioxide")' },
        library: { type: 'string', description: 'Restrict to one library (id, folder path or title)' },
        volume: { type: 'string', description: 'Restrict to one volume (id, folder name or title)' },
        mode: { type: 'string', enum: ['keyword', 'semantic', 'hybrid'], description: 'Ranking mode (default keyword; semantic/hybrid need embeddings and fall back to keyword)' },
        kinds: { type: 'array', items: { type: 'string', enum: ['section', 'figure'] }, description: 'What to match (default ["section"])' },
        limit: { type: 'number', description: 'Max results (default 20, max 100)' },
        offset: { type: 'number', description: 'Pagination offset (default 0)' },
        snippetChars: { type: 'number', description: 'Approximate snippet length in characters (default 240)' },
      },
      required: ['workspace', 'query'],
    },
  },
  {
    name: 'get_library_section',
    description: 'Read one library section: its body (paged with offset/maxChars), page breaks, neighbours/children/figures on request, and a citation to paste (citation.markdown). Section ids are unique per workspace, so `library`/`volume` are only needed to narrow a title lookup. Works on cloud libraries connected to the workspace too: pass the library\'s id, title or path as `library` — they are read-only and answered from Hillnote Cloud.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace path/name' },
        section: { type: 'string', description: 'Section id (s-…), section file path (documents/<Library>/<Volume>/sections/<file>.md) or exact title' },
        library: { type: 'string', description: 'Library id/path/title — narrows a title lookup' },
        volume: { type: 'string', description: 'Volume id/folder/title — narrows a title lookup' },
        include: { type: 'array', items: { type: 'string', enum: ['body', 'summary', 'children', 'neighbors', 'figures', 'pages'] }, description: 'Parts to return (default ["body", "neighbors", "pages"])' },
        maxChars: { type: 'number', description: 'Max body characters per call (default 6000; 0 = metadata only)' },
        offset: { type: 'number', description: 'Body character offset for paging (use bodyRange.end from the previous call while hasMore)' },
        inlinePageMarkers: { type: 'boolean', description: 'Insert [p. N] markers into the body at page breaks' },
      },
      required: ['workspace', 'section'],
    },
  },
  {
    name: 'list_playbooks',
    description: 'List the saved playbooks in a workspace. A playbook is the user\'s own written answer to "when someone asks this kind of question, read these exact sources and answer this way". Each entry gives its title and a one-line "when to use". Use when a question sounds routine or repeated, to check whether the user has saved an approach for it. Cheap: titles and triggers only, no bodies. Works on cloud libraries connected to the workspace too: pass the library\'s id, title or path as `library` — they are read-only and answered from Hillnote Cloud.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace path/name' },
        library: { type: 'string', description: 'Optional library id, title or path — omit to list playbooks from every library' },
        limit: { type: 'number', description: 'Max playbooks to return (default 200, max 200)' },
      },
      required: ['workspace'],
    },
  },
  {
    name: 'read_playbook',
    description: 'Read one playbook: the user\'s saved approach for a kind of question, plus, by default, the full text of every source it pins, so the exact sections it names need no separate search. search_library covers anything the pinned sources do not. A pinned source that cannot be found is reported as missing in the result. Works on cloud libraries connected to the workspace too: pass the library\'s id, title or path as `library` — they are read-only and answered from Hillnote Cloud.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace path/name' },
        playbook: { type: 'string', description: 'Playbook id, title or path (from list_playbooks)' },
        library: { type: 'string', description: 'Optional library id, title or path to disambiguate a repeated title' },
        resolve: { type: 'boolean', description: 'Include the text of each pinned reference (default true)' },
        maxChars: { type: 'number', description: 'Total character budget across all reference bodies (default 24000)' },
      },
      required: ['workspace', 'playbook'],
    },
  },
  {
    name: 'create_playbook',
    description: 'Save a repeatable approach as a playbook, so the next question of the same kind gets answered the same way. Use when the user asks to save an approach, or accepts an offer to save one: typically after they state a standing preference ("always quote the statute", "from now on…") or correct an approach in a way that generalises beyond one answer. Not for a one-off lookup, or when an existing playbook nearly covers the case: list_playbooks shows those and update_playbook changes one. Keep `when` narrow and concrete: a vague trigger makes every later question match it. Put the exact sources in `references` as doc: links, ideally the citations just used.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace path/name' },
        library: { type: 'string', description: 'Library id, title or path the playbook belongs to (call list_libraries first)' },
        title: { type: 'string', description: 'Short name, e.g. "Case summary"' },
        when: { type: 'string', description: 'One line describing when this applies, e.g. "A user asks for a summary of a single case." This is what a model reads to choose it.' },
        instructions: { type: 'string', description: 'Markdown body: the steps to follow and the shape of the output' },
        references: { type: 'array', description: 'Sources to read every time, as doc: links (a library section citation, or doc:<path> for a workspace document)', items: { type: 'string' } },
        tools: { type: 'array', description: 'Optional names of the tools this playbook expects to be used', items: { type: 'string' } },
      },
      required: ['workspace', 'library', 'title', 'when'],
    },
  },
  {
    name: 'update_playbook',
    description: 'Change fields of an existing playbook. Prefer this over create_playbook whenever one already nearly covers the case — two overlapping playbooks are worse than one good one. Use it to pin a source that turned out to matter, to fold in a correction the user just made, or to sharpen a `when` line that was matching too broadly. Only the fields you pass are touched, so hand edits the user made in the editor survive. `references` and `tools` REPLACE the existing list, so send the full list you want.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace path/name' },
        playbook: { type: 'string', description: 'Playbook id, title or path (from list_playbooks)' },
        library: { type: 'string', description: 'Optional library id, title or path to disambiguate a repeated title' },
        title: { type: 'string', description: 'New title (the filename deliberately does not change)' },
        when: { type: 'string', description: 'New one-line trigger' },
        instructions: { type: 'string', description: 'New markdown body (replaces the whole body)' },
        references: { type: 'array', description: 'Full replacement list of doc: links', items: { type: 'string' } },
        tools: { type: 'array', description: 'Full replacement list of tool names', items: { type: 'string' } },
      },
      required: ['workspace', 'playbook'],
    },
  },
];

export const libraryHandlers = {
  list_libraries: (args) => run('list_libraries', () => listLibraries(args || {})),
  get_library_map: (args) => run('get_library_map', () => getLibraryMap(args || {})),
  get_library_outline: (args) => run('get_library_outline', () => getLibraryOutline(args || {})),
  search_library: (args) => run('search_library', () => searchLibrary(args || {})),
  get_library_section: (args) => run('get_library_section', () => getLibrarySection(args || {})),
  list_playbooks: (args) => run('list_playbooks', () => listPlaybooks(args || {})),
  read_playbook: (args) => run('read_playbook', () => readPlaybook(args || {})),
  create_playbook: (args) => run('create_playbook', () => createPlaybook(args || {})),
  update_playbook: (args) => run('update_playbook', () => updatePlaybook(args || {})),
};
