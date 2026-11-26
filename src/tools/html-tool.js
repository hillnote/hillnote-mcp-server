/**
 * HTML tool management for MCP server
 * Handles creation and integration of HTML-based tools in workspaces
 */

import { promises as fs } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  injectBaseline,
  stripBaseline,
  validateToolHtml,
  hashColor,
  sanitizeRelPath,
  assertHtmlPath,
  shouldInjectPath
} from '../utils/htmlToolBaseline.mjs';
import { resolveInsideWorkspace, isEncryptedContent, encryptedEditMessage } from '../utils/helpers.js';
import { SHEET_CONFIG_FILENAME, SHEET_DATA_FILENAME, CREATABLE_COLUMN_TYPES, resolveColumnType } from '../utils/sheetSchema.mjs';
import { createSheet, listSheets, sheetFolderName } from './sheet.js';
import { listDatabases } from './database.js';
import { withDocumentLock } from './content.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Guide locations, in resolution order:
//  1. App/dev layout — HillnoteApp/src/lib (also present in the packaged renderer copy)
//  2. Package-local copy shipped with the npm install
const GUIDE_CANDIDATES = [
  path.join(__dirname, '..', '..', '..', 'src', 'lib', 'htmlToolGuide.md'),
  path.join(__dirname, '..', 'guides', 'htmlToolGuide.md')
];

const HTML_GUIDE_FALLBACK = `# Building HTML Tools for Hillnote
Single-file, self-contained index.html mini-apps for a ~350-450px sidebar iframe (vertical layout). A design-system baseline is auto-injected on save: shadcn-style tokens (--background --foreground --card --muted --muted-foreground --primary --destructive --border --input --ring --radius, auto light/dark), pre-styled bare elements (h1-h4, button, input, select, textarea, table, dialog), and classes .btn .btn-primary .btn-ghost .btn-destructive .btn-sm .card .toolbar .row .stack .field .list .list-item .badge .muted .empty-state.
Rules: never hardcode colors (use var(--token)); never write resets/dark-mode/form CSS; one .btn-primary per view; real placeholder content; empty/error states; vanilla JS inline in one index.html (sibling files in the tool folder load too).
Data: persist records in a Sheet — declare it in add_html_tool sheets (created in documents/Tools, or connect an existing sheet by name) and use await hillnote.sheet('Name') -> rows()/add()/update()/remove()/onChange(); to give an existing tool a sheet, use attach_tool_sheet. Existing databases: databases: [{ name }] -> await hillnote.database('Name') (row ids = row filenames; setting title renames). Mark the main source primary: true and read it with await hillnote.data(); add_tool_view shows the tool as a Custom view tab of a database/sheet, where data() is that view's rows (its filters/search/sort applied). Small state goes in hillnote.settings.get/set. Never use localStorage/sessionStorage/IndexedDB/cookies — they don't persist in the tool sandbox.
Every write returns a validation summary — if issues is empty, do not read the file back; fix listed issues with replace_in_html_file.`;

// Tool/category names are single path segments — restrict to safe characters
// so they can never traverse out of resources/html/ via path.join.
const NAME_RE = /^[a-zA-Z0-9_-]+$/;
function invalidCategory(category) {
  if (category && !NAME_RE.test(category)) {
    return { success: false, error: 'Category must contain only letters, numbers, underscores, and hyphens' };
  }
  return null;
}
function invalidToolName(toolName) {
  if (typeof toolName !== 'string' || !NAME_RE.test(toolName)) {
    return { success: false, error: 'Tool name must contain only letters, numbers, underscores, and hyphens' };
  }
  return null;
}

// Sanitize a tool-relative filename and confirm it stays inside the tool folder.
function resolveToolFile(toolDir, filename) {
  const safe = sanitizeRelPath(filename);
  const resolved = path.resolve(toolDir, safe);
  if (resolved !== toolDir && !resolved.startsWith(toolDir + path.sep)) {
    throw new Error(`Invalid filename: ${filename}`);
  }
  return { safe, resolved };
}

// A tool's path as reported to callers: workspace-relative, forward slashes on
// every platform (a plain string replace left "\resources\html\x" on Windows).
function workspaceRelative(workspacePath, absPath) {
  return path.relative(workspacePath, absPath).split(path.sep).join('/');
}

// Reserved files under resources/html/ that the AI file tools must never
// touch. The registry is server-managed (a model that overwrites it would
// corrupt every tile). tool.meta.json is tool metadata AND the tool's sheet
// declarations, which the app's tool runtime trusts to decide which sheets a
// tool may reach — so only add_html_tool / attach_tool_sheet / edit_html_tool
// write it. tool.settings.json (a loose tool's <name>.settings.json) is the
// tool's own saved state, written through hillnote.settings. Compared on
// foldHtmlPath, the way the filesystem compares names — see below.
//
// How a filesystem compares one path segment: NTFS drops an alternate-stream
// suffix ("tool.meta.json::$DATA") and trailing dots/spaces; APFS and NTFS
// fold case, and APFS also folds compatibility forms — "tool.meta.jſon"
// (U+017F) opens tool.meta.json, which toLowerCase alone misses; NFKC maps
// U+017F to "s" and U+212A (Kelvin) to "k". HFS+ also ignores a few invisible
// code points (U+200C…), so those are dropped too.
function foldPathSegment(segment) {
  return String(segment)
    .replace(/:.*$/, '')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
    .replace(/[. ]+$/, '')
    .normalize('NFKC')
    .replace(/[. ]+$/, '') // NFKC can surface a trailing dot/space (U+FF0E, U+3000)
    .toLowerCase();
}

function foldHtmlPath(relPath) {
  return String(relPath).replace(/\\/g, '/').split('/').map(foldPathSegment).join('/');
}

// Names a filesystem can alias onto a different file are refused outright
// under resources/html/: an NTFS stream (':'), an 8.3 short name
// ("TOOLME~1.JSO"), and a trailing dot or space (Win32 strips them).
function aliasingHtmlPathError(relPath) {
  const bad = String(relPath).replace(/\\/g, '/').split('/')
    .find(s => s.includes(':') || /~\d/.test(s) || /[. ]$/.test(s));
  if (bad === undefined) return null;
  return `"${bad}" can't be used in a path under resources/html/: a name containing ':' or '~<digit>', or ending in '.' or a space, can alias another file on Windows. Nothing was written — use a plain name such as "index.html".`;
}

// The one check every write under resources/html/ runs: aliasing names first,
// then the reserved files. Returns an error string or null.
function htmlWriteTargetError(relPath) {
  return aliasingHtmlPathError(relPath) || reservedHtmlFileError(relPath);
}

function reservedHtmlFileKind(relPath) {
  const p = foldHtmlPath(relPath);
  if (p === 'resources/html/tool_registry.json') return 'registry';
  if (p === 'tool.meta.json' || p.endsWith('/tool.meta.json')) return 'meta';
  if (p === 'tool.settings.json' || p.endsWith('/tool.settings.json')) return 'settings';
  if (/^resources\/html\/[^/]+\.settings\.json$/.test(p)) return 'settings';
  return null;
}

function reservedHtmlFileError(relPath) {
  switch (reservedHtmlFileKind(relPath)) {
    case 'registry':
      return `${relPath} is managed automatically and cannot be written directly. add_html_tool / edit_html_tool keep the tool registry up to date.`;
    case 'meta':
      return `${relPath} is managed automatically and cannot be written directly. Declare sheets with add_html_tool (sheets) or attach_tool_sheet; change the description or entry point with edit_html_tool.`;
    case 'settings':
      return `${relPath} is the tool's saved state and cannot be written directly — the tool reads and writes it with hillnote.settings.get/set.`;
    default:
      return null;
  }
}

// Deterministic per-tool --primary hex from a resources/html/[cat/]tool/file
// path — always the TOOL segment, never the category, so the accent color is
// stable across create and later edits.
function toolPrimaryFromPath(relPath) {
  const parts = relPath.replace(/\\/g, '/').split('/'); // resources html [cat] tool file
  const tool = parts.length >= 5 ? parts[3] : parts[2];
  return hashColor(tool || relPath).hex;
}

// Best-effort upsert into resources/html/tool_registry.json so tools built
// via MCP appear in the app's ToolForge tiles with glyph/color metadata.
// `toolBase` is the tool's folder (resources/html/[cat/]tool); any prior entry
// for the same tool is replaced, so changing the entry point does not leave a
// stale duplicate tile.
async function upsertRegistryEntry(workspacePath, entry, toolBase) {
  const registryPath = path.join(workspacePath, 'resources', 'html', 'tool_registry.json');
  let registry = { tools: [] };
  try {
    const parsed = JSON.parse(await fs.readFile(registryPath, 'utf-8'));
    if (parsed && Array.isArray(parsed.tools)) registry = parsed;
  } catch {
    // Missing or corrupt registry — start fresh
  }
  const basePrefix = toolBase ? `${toolBase.replace(/\/+$/, '')}/` : null;
  registry.tools = registry.tools.filter(t => {
    if (!t || t.entryPath === entry.entryPath) return false;
    if (basePrefix && typeof t.entryPath === 'string' && t.entryPath.startsWith(basePrefix)) return false;
    return true;
  });
  registry.tools.push(entry);
  await fs.writeFile(registryPath, JSON.stringify(registry, null, 2), 'utf-8');
}

// ============================================================================
// Tool sheets
// ============================================================================
//
// A tool persists its records in Sheets declared in tool.meta.json `sheets`:
// [{ name, path, columns: [{ id, name, type }], owned }], path relative to
// documents/ (the list_sheets / create_sheet format). The app's tool runtime
// (src/lib/toolHost.js) resolves hillnote.sheet(name) ONLY against these
// declarations and pins every path from them. A spec WITH columns creates a
// new sheet at documents/Tools/<name>, owner-marked for the tool in its
// sheet.json (no access prompt); a name-only spec connects an existing sheet
// (the user approves access once, in the app — unless that sheet.json is
// already owner-marked for this tool). The same contract is
// implemented by the in-app ToolForge tools and the remote MCP server.
//
// Existing databases are declared the same way in `databases`
// ([{ name, path, columns }] — connect-only: tools never create databases),
// read with hillnote.database(name). One sheet/database entry may be
// `primary: true` — hillnote.data() resolves to it outside a Custom view.
// add_tool_view appends a Custom view ({ type: 'tool', toolPath }) to a
// database.json / sheet.json; the view's source is what data() reads there.

const MAX_TOOL_SHEETS = 20;
const TOOL_SHEETS_FOLDER = 'Tools';
const MAX_SHEET_NAME_LENGTH = 120;
const MAX_SHEET_COLUMNS = 200;
// Column types a tool sheet may use (the shared sheetSchema list; aliases like
// "boolean" or "tags" are accepted too). 'title' is the first column's own
// type and is never chosen for another column.
const SHEET_COLUMN_TYPES = CREATABLE_COLUMN_TYPES.filter((type) => type !== 'doclink');
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const TOOL_META_FILE = 'tool.meta.json';
const META_READ_TIMEOUT_MS = 20000;

// The { id, name, type } shape recorded in tool.meta.json and returned to the model.
const sheetEntryColumns = (columns) => (Array.isArray(columns) ? columns : [])
  .filter(c => c && typeof c.id === 'string')
  .map(c => ({ id: c.id, name: typeof c.name === 'string' ? c.name : c.id, type: typeof c.type === 'string' ? c.type : 'text' }));
// Databases address the title-type column as 'title' (row.title), whatever
// database.json calls it.
const databaseEntryColumns = (columns) => sheetEntryColumns(columns).map(c => (c.type === 'title' ? { ...c, id: 'title' } : c));

// Drop the `primary` mark from every declaration (a new primary replaces it).
function withoutPrimary(list) {
  return (Array.isArray(list) ? list : []).map((e) => {
    if (!e || typeof e !== 'object' || !('primary' in e)) return e;
    const { primary: _primary, ...rest } = e;
    return rest;
  });
}

async function pathExists(absPath) {
  try {
    await fs.access(absPath);
    return true;
  } catch {
    return false;
  }
}

// A tool folder as a comparable key: owner markers and tool paths match
// case-insensitively (a case-insensitive disk has one folder for both spellings).
const toolFolderKey = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();

// Serialize tool.meta.json read-modify-writes per tool folder (parallel
// attach_tool_sheet calls, or an attach landing inside an edit, otherwise
// lose updates). Same lock as document edits: an in-process promise chain
// plus a fail-open lockfile across MCP/CLI processes; the key is the
// lower-cased absolute tool folder, so both spellings of it share one lock.
function withToolMetaLock(toolDir, operation) {
  return withDocumentLock(`tool-meta:${path.resolve(toolDir).toLowerCase()}`, operation);
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(`timed out after ${Math.round(ms / 1000)}s`), { code: 'ETIMEDOUT' })), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

/**
 * Read a tool's tool.meta.json for a read-modify-write. Returns { meta } (a
 * plain object), { absent: true } ONLY when the file does not exist (a fresh
 * one may be written), or { error, reason } when it exists but can't be read,
 * timed out (cloud-streamed drives), isn't JSON or isn't an object — the
 * caller must then write nothing, or it would replace the tool's sheets and
 * fields.
 */
async function readToolMeta(toolDir, toolBase) {
  const unreadable = (reason) => ({
    reason,
    error: `${toolBase}/${TOOL_META_FILE} exists but could not be read (${reason}). Nothing was written — retry.`
  });
  let raw;
  try {
    raw = await withTimeout(fs.readFile(path.join(toolDir, TOOL_META_FILE), 'utf-8'), META_READ_TIMEOUT_MS);
  } catch (error) {
    if (error?.code === 'ENOENT') return { absent: true };
    return unreadable(error?.message || 'read failed');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return unreadable('it is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return unreadable('it is not a JSON object');
  return { meta: parsed };
}

// Shape-check one { name, columns? } spec (no IO). Returns an error string or null.
function sheetSpecError(spec, label) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    return `${label} must be an object like { name: "Expenses", columns: [{ name: "Item" }, { name: "Amount", type: "number" }] }.`;
  }
  if (typeof spec.name !== 'string' || !spec.name.trim()) return `${label}.name is required.`;
  const name = spec.name.trim();
  if (name.length > MAX_SHEET_NAME_LENGTH) return `${label}.name is longer than ${MAX_SHEET_NAME_LENGTH} characters.`;
  if (CONTROL_CHAR_RE.test(name)) return `${label}.name contains a control character (tab, newline, NUL…) — use plain text.`;
  if (spec.columns === undefined || spec.columns === null) return null;
  if (!Array.isArray(spec.columns) || spec.columns.length === 0) {
    return `${label}.columns must be a non-empty array (the first column is the row title) — or omit columns to connect an existing sheet named "${name}".`;
  }
  if (spec.columns.length > MAX_SHEET_COLUMNS) return `${label} has more than ${MAX_SHEET_COLUMNS} columns.`;
  const seenColumns = new Set();
  for (let i = 0; i < spec.columns.length; i++) {
    const col = spec.columns[i];
    const colLabel = `${label}.columns[${i}]`;
    if (!col || typeof col !== 'object' || Array.isArray(col)) return `${colLabel} must be an object like { name: "Amount", type: "number" }.`;
    if (typeof col.name !== 'string' || !col.name.trim()) return `${colLabel}.name is required.`;
    const colName = col.name.trim();
    if (CONTROL_CHAR_RE.test(colName)) return `${colLabel}.name contains a control character (tab, newline, NUL…) — use plain text.`;
    const colKey = colName.toLowerCase();
    if (seenColumns.has(colKey)) {
      return `${colLabel}.name "${colName}" is listed more than once — column names must be distinct (ignoring case). Nothing was written.`;
    }
    seenColumns.add(colKey);
    // The first column is always the row title — its type is ignored.
    const hasType = i > 0 && col.type !== undefined && col.type !== null && col.type !== '';
    if (hasType) {
      if (col.type === 'title') {
        return `${colLabel}.type "title" belongs to the first column only (the row title) — pick another type: ${SHEET_COLUMN_TYPES.join(', ')}.`;
      }
      if (typeof col.type !== 'string' || !resolveColumnType(col.type)) {
        return `${colLabel}.type ${JSON.stringify(col.type)} is not a column type. Use one of: ${SHEET_COLUMN_TYPES.join(', ')}.`;
      }
    }
    if (col.options !== undefined && (!Array.isArray(col.options) || !col.options.every((o) => typeof o === 'string' || (o !== null && typeof o === 'object' && typeof (o.value ?? o.name ?? o.label) === 'string')))) {
      return `${colLabel}.options must be an array of strings.`;
    }
  }
  return null;
}

// Columns as create_sheet takes them: names trimmed, the first column's type
// dropped (it is always the title), an empty type meaning the default.
function cleanSheetColumns(columns) {
  return columns.map((col, i) => ({
    name: col.name.trim(),
    ...(i > 0 && typeof col.type === 'string' && col.type ? { type: col.type } : {}),
    ...(Array.isArray(col.options) && col.options.length ? { options: col.options } : {})
  }));
}

/**
 * Resolve every sheet spec to a plan BEFORE anything is written — there is no
 * transaction. A spec with columns must not collide with an existing
 * documents/Tools/<name> folder; a name-only spec must match exactly one
 * existing sheet by its configured name or folder name (case-insensitive).
 * `toolBase` is the tool folder the sheets are for: a connected sheet whose
 * sheet.json owner.tool is that folder needs no access prompt.
 * Returns { plans } or { error }.
 */
async function planToolSheets(workspacePath, specs, { labelFor = (i) => `sheets[${i}]`, toolBase = null } = {}) {
  const documentsDir = path.join(path.resolve(workspacePath), 'documents');
  const plans = [];
  const seenNames = new Set();
  const seenFolders = new Set();
  let existingSheets = null; // listed once, and only when a spec connects
  let toolsFolder = null; // documents/Tools as spelled on disk, resolved once

  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    const label = labelFor(i);
    const shapeError = sheetSpecError(spec, label);
    if (shapeError) return { error: shapeError };
    const name = spec.name.trim();
    const key = name.toLowerCase();
    if (seenNames.has(key)) {
      return { error: `Two sheets are named "${name}" — each sheet a tool uses needs its own name (hillnote.sheet() finds it by name). Nothing was written.` };
    }
    seenNames.add(key);

    if (Array.isArray(spec.columns)) {
      const folder = sheetFolderName(name);
      // A dot folder is hidden from the sidebar (and from folder listings);
      // Windows strips a trailing dot or space, so "Expenses." IS "Expenses".
      if (folder.startsWith('.') || /[. ]$/.test(folder)) {
        return { error: `${label}.name can't start or end with a dot (it becomes the folder documents/${TOOL_SHEETS_FOLDER}/<name>). Nothing was written.` };
      }
      if (toolsFolder === null) {
        // An existing documents/tools (any case) is used as spelled, so the
        // recorded path matches the folder the app and sidebar see.
        const entry = await findDirEntry(documentsDir, TOOL_SHEETS_FOLDER);
        toolsFolder = entry?.isDirectory() ? entry.name : TOOL_SHEETS_FOLDER;
      }
      const rel = `${toolsFolder}/${folder}`;
      if (seenFolders.has(folder.toLowerCase())) {
        return { error: `Two new sheets would both be created at documents/${rel} — give them distinct names. Nothing was written.` };
      }
      seenFolders.add(folder.toLowerCase());
      let fullPath;
      try {
        fullPath = resolveInsideWorkspace(documentsDir, rel, 'sheet folder');
      } catch (error) {
        return { error: `${label}.name: ${error.message}` };
      }
      if (await pathExists(fullPath)) {
        return {
          error: `documents/${rel} already exists. Nothing was written. If it is the sheet you want, connect it by name without columns ({ name: "${name}" }); otherwise choose a different name.`
        };
      }
      plans.push({ mode: 'create', name, columns: cleanSheetColumns(spec.columns), folder: toolsFolder, primary: spec.primary === true });
    } else {
      if (!existingSheets) {
        existingSheets = (await listSheets(path.resolve(workspacePath), { countRows: false, includeOwner: true })).sheets;
      }
      const matches = existingSheets.filter(s =>
        String(s.name ?? '').trim().toLowerCase() === key ||
        path.posix.basename(String(s.path ?? '')).toLowerCase() === key
      );
      if (matches.length === 0) {
        return {
          error: `No sheet named "${name}" in this workspace. Nothing was written. To create it in documents/${TOOL_SHEETS_FOLDER}/, pass columns; to find an existing sheet's name, use list_sheets.`
        };
      }
      if (matches.length > 1) {
        return {
          error: `"${name}" matches ${matches.length} sheets: ${matches.map(s => `documents/${s.path}`).join(', ')}. Nothing was written. A connected sheet must have a unique name — ask the user which one they mean and rename the other.`
        };
      }
      const match = matches[0];
      const ownerMatches = Boolean(toolBase) && typeof match.ownerTool === 'string' &&
        toolFolderKey(match.ownerTool) === toolFolderKey(toolBase);
      plans.push({ mode: 'connect', name, path: match.path, columns: sheetEntryColumns(match.columns), ownerMatches, primary: spec.primary === true });
    }
  }
  return { plans };
}

// Undo sheets created by a call whose later step failed, so a retry starts
// clean. Removes only the two files create_sheet wrote, then the folder if it
// is empty — anything else that appeared there is kept.
async function removeCreatedSheets(workspacePath, sheetPaths) {
  const documentsDir = path.join(path.resolve(workspacePath), 'documents');
  for (const rel of sheetPaths) {
    try {
      const dir = resolveInsideWorkspace(documentsDir, rel, 'sheet folder');
      for (const file of [SHEET_CONFIG_FILENAME, SHEET_DATA_FILENAME]) {
        try { await fs.unlink(path.join(dir, file)); } catch { /* already gone */ }
      }
      await fs.rmdir(dir).catch(() => { /* not empty — keep it */ });
    } catch {
      // Best-effort cleanup
    }
  }
}

// Undo a failed add_html_tool. The tool folder did not exist before the call
// (checked under the tool lock), so remove the files the call wrote, then each
// folder it made — deepest first, only when empty — and the category folder it
// created. A retry then starts clean instead of failing on "already exists".
async function removePartialTool(toolDir, writtenPaths, createdCategoryDir) {
  const dirs = new Set();
  for (const file of writtenPaths) {
    try { await fs.unlink(file); } catch { /* never written, or a folder */ }
    for (let dir = path.dirname(file); dir.startsWith(toolDir + path.sep); dir = path.dirname(dir)) dirs.add(dir);
  }
  // A failed write can name a folder the call made (a file "x" beside "x/a.html").
  for (const file of writtenPaths) {
    if (file.startsWith(toolDir + path.sep)) dirs.add(file);
  }
  const ordered = [...dirs].sort((a, b) => b.length - a.length);
  for (const dir of [...ordered, toolDir, ...(createdCategoryDir ? [createdCategoryDir] : [])]) {
    await fs.rmdir(dir).catch(() => { /* not empty, or not a folder — keep it */ });
  }
}

/**
 * Carry out planned sheets: create the new ones (owner-marked for the tool
 * folder `toolBase`) and return the entries to record in tool.meta.json, the
 * same entries as reported to the model (a connected sheet the tool already
 * owns says so), and the paths created. If a create fails, the ones already
 * made are removed. The owner marker is part of sheet.json, written with it —
 * it can't fail on its own, so there is no "created but not owner-marked" case.
 */
async function applyToolSheetPlans(workspacePath, plans, toolBase) {
  const entries = [];
  const reported = [];
  const created = [];
  try {
    for (const plan of plans) {
      if (plan.mode === 'create') {
        const result = await createSheet(path.resolve(workspacePath), plan.name, plan.columns, [], plan.folder || TOOL_SHEETS_FOLDER, toolBase);
        created.push(result.sheetPath);
        const entry = { name: plan.name, path: result.sheetPath, columns: sheetEntryColumns(result.columns), owned: true, ...(plan.primary ? { primary: true } : {}) };
        entries.push(entry);
        reported.push(entry);
      } else {
        const entry = { name: plan.name, path: plan.path, columns: plan.columns, owned: false, ...(plan.primary ? { primary: true } : {}) };
        entries.push(entry);
        reported.push(plan.ownerMatches ? { ...entry, alreadyOwned: true } : entry);
      }
    }
  } catch (error) {
    await removeCreatedSheets(workspacePath, created);
    throw error;
  }
  return { entries, reported, created };
}

/**
 * Resolve `databases` specs ([{ name, primary? }]) — connect-only, each must
 * match exactly one existing database by its configured name or folder name.
 * Returns { plans: [{ name, path, columns, primary }] } (path relative to
 * documents/) or { error }. Reads only.
 */
async function planToolDatabases(workspacePath, specs, { labelFor = (i) => `databases[${i}]` } = {}) {
  const plans = [];
  const seen = new Set();
  let existing = null;
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    const label = labelFor(i);
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return { error: `${label} must be an object like { name: "Tasks" }.` };
    if (typeof spec.name !== 'string' || !spec.name.trim()) return { error: `${label}.name is required.` };
    const name = spec.name.trim();
    if (spec.columns !== undefined && spec.columns !== null) {
      return { error: `${label}: tools connect existing databases only — omit columns. To store new records, declare a sheet with columns instead. Nothing was written.` };
    }
    const key = name.toLowerCase();
    if (seen.has(key)) return { error: `Two databases are named "${name}". Nothing was written.` };
    seen.add(key);
    if (!existing) existing = (await listDatabases(path.resolve(workspacePath))).databases || [];
    const matches = existing.filter(d =>
      String(d.name ?? '').trim().toLowerCase() === key ||
      path.posix.basename(String(d.path ?? '')).toLowerCase() === key
    );
    if (matches.length === 0) {
      return { error: `No database named "${name}" in this workspace. Nothing was written. Use list_databases for the exact name.` };
    }
    if (matches.length > 1) {
      return { error: `"${name}" matches ${matches.length} databases: ${matches.map(d => `documents/${d.path}`).join(', ')}. Nothing was written. Ask the user which one they mean.` };
    }
    plans.push({ name, path: matches[0].path, columns: databaseEntryColumns(matches[0].columns), primary: spec.primary === true });
  }
  return { plans };
}

// A database declaration as recorded in tool.meta.json / returned to the model.
const databaseEntry = (plan) => ({ name: plan.name, path: plan.path, columns: plan.columns, ...(plan.primary ? { primary: true } : {}) });

function databaseUsageHint(name, primary) {
  return `In the tool: const db = await hillnote.database(${JSON.stringify(String(name))})${primary ? ' (or hillnote.data(), it is the primary source)' : ''}; then await db.rows(), db.add({...}), db.update(id, {...}), db.remove(id), db.onChange(cb). Row keys are the column ids listed here; row ids are the row documents' filenames and setting title renames the row.`;
}

// Replace same-named entries in place (dropping duplicates); otherwise append.
function mergeNamedEntries(existing, entry) {
  const key = entry.name.toLowerCase();
  const sameName = (e) => typeof e?.name === 'string' && e.name.trim().toLowerCase() === key;
  const out = [];
  let placed = false;
  for (const e of Array.isArray(existing) ? existing : []) {
    if (!sameName(e)) out.push(e);
    else if (!placed) {
      out.push(entry);
      placed = true;
    }
  }
  if (!placed) out.push(entry);
  return { list: out, replaced: placed };
}

// Custom view ids follow each host's rule: databases derive them from the
// name (like the app's New View dialog), sheets use view-<ts>.
function makeToolViewId(kind, name, existingIds) {
  if (kind === 'sheet') {
    let id = `view-${Date.now()}`;
    while (existingIds.has(id)) id = `view-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    return id;
  }
  const base = name.toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, '') || `custom_${Date.now().toString(36)}`;
  let id = base;
  for (let n = 2; existingIds.has(id) || id === 'default'; n++) id = `${base}_${n}`;
  return id;
}

// How the tool's code reaches a declared sheet — returned with every sheet
// write so the model keys rows by the column ids it was just given.
function sheetUsageHint(name) {
  return `In the tool: const s = await hillnote.sheet(${JSON.stringify(String(name))}); then await s.rows(), s.add({...}), s.update(id, {...}), s.remove(id), s.onChange(cb). Row keys are the column ids listed here.`;
}

// What the user is asked, per connected sheet, for the result message.
const connectAccessNote = (entry) => (entry.alreadyOwned
  ? 'It is already owned by this tool — no access prompt.'
  : 'The user approves access the first time the tool opens it.');

// One path segment's on-disk entry: an exact match first, then a unique
// case-insensitive one — so a recorded tool path (owner markers, registry
// entries) carries the folder's real spelling.
async function findDirEntry(dirAbs, name) {
  let entries;
  try {
    entries = await fs.readdir(dirAbs, { withFileTypes: true });
  } catch {
    return null;
  }
  const exact = entries.find(e => e.name === name);
  if (exact) return exact;
  const lower = name.toLowerCase();
  const loose = entries.filter(e => e.name.toLowerCase() === lower);
  return loose.length === 1 ? loose[0] : null;
}

// Does a folder listing make it a tool (an .html file or a tool.meta.json
// directly inside)? The same rule list_html_tools uses; a folder that is not
// a tool is a category.
const isToolListing = (names) => names.some(f => /\.html?$/i.test(f) || f.toLowerCase() === TOOL_META_FILE);

async function listNames(dirAbs) {
  try {
    return await fs.readdir(dirAbs);
  } catch {
    return [];
  }
}

/**
 * Resolve [category/]tool below resources/html/ to its on-disk spelling.
 * Returns { names: [..actual], dir } or null when a segment is missing.
 */
async function resolveToolSegments(htmlBase, segments) {
  let dir = htmlBase;
  const names = [];
  for (const segment of segments) {
    const entry = await findDirEntry(dir, segment);
    if (!entry || !entry.isDirectory()) return null;
    names.push(entry.name);
    dir = path.join(dir, entry.name);
  }
  return { names, dir };
}

/**
 * Find an existing tool folder for attach_tool_sheet: toolPath (the folder or
 * its entry file, workspace-relative) or toolName (+ category; without one,
 * category folders are searched). Tools live ONLY at resources/html/<tool> or
 * resources/html/<category>/<tool> — deeper folders (a tool's own subfolders)
 * are not tools. Loose tools — a bare .html directly in resources/html/ — have
 * no folder to hold a tool.meta.json and are refused.
 * Returns { toolDir, toolBase, children } or { error }.
 */
async function locateExistingTool(workspacePath, { toolName, category, toolPath }) {
  const htmlBase = path.join(workspacePath, 'resources', 'html');
  const looseError = (file) => `${file} is a loose tool (a single .html file directly in resources/html/), which has no folder to hold a tool.meta.json. Move it into its own folder first — e.g. recreate it with add_html_tool, which can declare sheets directly.`;
  const depthError = 'toolPath must name a tool folder — resources/html/<tool> or resources/html/<category>/<tool> — or its entry file (e.g. "resources/html/expense-tracker/index.html").';
  let segments; // below resources/html/

  if (typeof toolPath === 'string' && toolPath.trim()) {
    let rel;
    try {
      rel = assertHtmlPath(toolPath, 'attach_tool_sheet');
    } catch (error) {
      return { error: error.message };
    }
    segments = rel.split('/').slice(2);
    if (segments.length && /\.html?$/i.test(segments[segments.length - 1])) {
      if (segments.length === 1) return { error: looseError(rel) };
      segments = segments.slice(0, -1);
    }
    if (segments.length === 0 || segments.length > 2) return { error: depthError };
  } else if (typeof toolName === 'string' && toolName) {
    const nameError = invalidToolName(toolName);
    if (nameError) return { error: nameError.error };
    const categoryError = invalidCategory(category);
    if (categoryError) return { error: categoryError.error };
    if (category) {
      segments = [category, toolName];
    } else {
      const direct = await findDirEntry(htmlBase, toolName);
      if (direct?.isDirectory()) {
        segments = [direct.name];
      } else {
        const loose = (await findDirEntry(htmlBase, `${toolName}.html`)) || (await findDirEntry(htmlBase, `${toolName}.htm`));
        if (loose?.isFile()) return { error: looseError(`resources/html/${loose.name}`) };
        // Not at the root — look one level down, in category folders (a
        // tool's own subfolder of the same name is not a match).
        let entries = [];
        try {
          entries = await fs.readdir(htmlBase, { withFileTypes: true });
        } catch {
          // No tools folder yet
        }
        const found = [];
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
          const categoryDir = path.join(htmlBase, entry.name);
          if (isToolListing(await listNames(categoryDir))) continue;
          const inner = await findDirEntry(categoryDir, toolName);
          if (inner?.isDirectory()) found.push([entry.name, inner.name]);
        }
        if (found.length > 1) {
          return { error: `HTML tool '${toolName}' exists in several categories (${found.map(f => f[0]).join(', ')}). Pass category or toolPath.` };
        }
        if (found.length === 0) {
          return { error: `HTML tool '${toolName}' not found. Use list_html_tools to see the tools in this workspace.` };
        }
        segments = found[0];
      }
    }
  } else {
    return { error: 'Pass toolName (the tool\'s folder name under resources/html/) or toolPath (e.g. "resources/html/expense-tracker").' };
  }

  // Walk the segments, keeping each folder's on-disk spelling.
  const resolved = await resolveToolSegments(htmlBase, segments);
  if (!resolved) {
    return { error: `No HTML tool folder at resources/html/${segments.join('/')}. Use list_html_tools to see the tools in this workspace.` };
  }
  const { names: actual, dir: toolDir } = resolved;
  if (actual.length === 2 && isToolListing(await listNames(path.join(htmlBase, actual[0])))) {
    return {
      error: `resources/html/${actual.join('/')} is a folder inside the tool resources/html/${actual[0]}, not a tool of its own. Attach the sheet to resources/html/${actual[0]} (toolPath "resources/html/${actual[0]}").`
    };
  }
  const children = await listNames(toolDir);
  if (!isToolListing(children)) {
    return { error: `resources/html/${actual.join('/')} is not an HTML tool (no .html file or tool.meta.json) — if it is a category folder, name the tool inside it.` };
  }
  return { toolDir, toolBase: ['resources', 'html', ...actual].join('/'), children };
}

// Column list accepted by add_html_tool `sheets[].columns` and attach_tool_sheet `sheet.columns`.
const SHEET_COLUMNS_SCHEMA = {
  type: 'array',
  maxItems: MAX_SHEET_COLUMNS,
  description: 'Columns for a NEW sheet, in order — the first is the row title. e.g. [{ "name": "Item" }, { "name": "Amount", "type": "number" }, { "name": "Date", "type": "date" }]. Column names must be distinct. Omit to connect an existing sheet by name.',
  items: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Column display name' },
      type: { type: 'string', description: `${SHEET_COLUMN_TYPES.join(', ')} (default text) — ignored for the first (title) column` },
      options: { type: 'array', items: { type: 'string' }, description: 'Options for select/multiselect/status columns — strings, each shown as a coloured chip (values used later are added automatically)' }
    },
    required: ['name']
  }
};

// A sheet spec's name, shared by add_html_tool `sheets[]` and attach_tool_sheet `sheet`.
const PRIMARY_SCHEMA = {
  type: 'boolean',
  description: 'The tool\'s main data source — hillnote.data() reads it (at most one sheet or database; replaces an earlier primary).'
};

const SHEET_NAME_SCHEMA = {
  type: 'string',
  maxLength: MAX_SHEET_NAME_LENGTH,
  description: 'Sheet name — also the name the tool passes to hillnote.sheet()'
};

/**
 * HTML tool definitions for MCP
 */
export const htmlToolTools = [
  {
    name: 'get_html_tool_guide',
    description: 'IMPORTANT: Call this tool FIRST whenever building or substantially editing an HTML tool. Returns the authoring guide: the injected design system (tokens and classes you must use instead of writing base CSS), component recipes, data persistence (Sheets via hillnote.sheet, small state via hillnote.settings), the single-file rule, and the token-efficient edit workflow.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: []
    }
  },
  {
    name: 'add_html_tool',
    description: 'Create a new HTML tool in the workspace resources/html directory. Call get_html_tool_guide first. A design-system baseline (tokens, dark mode, form/button styles) is auto-injected into HTML files at save — do not include CSS resets or base styles. Persist records in a Sheet: declare it in sheets (created in documents/Tools, or connect an existing sheet by name) and use await hillnote.sheet(\'Name\') -> rows()/add()/update()/remove()/onChange(). Existing databases go in databases -> await hillnote.database(\'Name\'). Mark the main source primary: true and read it with await hillnote.data() (add_tool_view then shows the tool as a Custom view tab of a database/sheet, where data() is that view\'s rows). Small state goes in hillnote.settings.get/set. Never use localStorage/sessionStorage/IndexedDB/cookies — they don\'t persist in the tool sandbox. The result includes a validation summary (if validation.issues is empty, do not read files back) and each sheet\'s column ids — key rows by column id.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: {
          type: 'string',
          description: 'Absolute path to the workspace directory'
        },
        toolName: {
          type: 'string',
          description: 'Name of the HTML tool (will be used as folder name)'
        },
        description: {
          type: 'string',
          description: 'Brief description of what this HTML tool does'
        },
        glyph: {
          type: 'string',
          description: 'Emoji glyph for the tool tile (e.g. "📊", "🎨")'
        },
        files: {
          type: 'array',
          description: 'Files to create. Prefer a single self-contained index.html (all CSS/JS inline); sibling files (style.css, app.js, modules, extra pages) in the tool folder also load.',
          items: {
            type: 'object',
            properties: {
              filename: {
                type: 'string',
                description: 'Name of the file (e.g., index.html)'
              },
              content: {
                type: 'string',
                description: 'File content — tool-specific markup, CSS, and JS only; the design-system baseline is injected automatically'
              },
              isEntryPoint: {
                type: 'boolean',
                description: 'Whether this is the main entry point file (default: false, true for index.html)'
              }
            },
            required: ['filename', 'content']
          }
        },
        category: {
          type: 'string',
          description: 'Optional category for organizing tools (e.g., "games", "utilities", "visualizations")'
        },
        sheets: {
          type: 'array',
          maxItems: MAX_TOOL_SHEETS,
          description: 'Sheets the tool stores its records in (max 20). With columns: creates a NEW sheet at documents/Tools/<name>, owned by this tool. Name only: connects an EXISTING sheet found by its name or folder name — the user approves access once. The tool code reaches each one with await hillnote.sheet(name). Everything is validated before anything is written.',
          items: {
            type: 'object',
            properties: {
              name: SHEET_NAME_SCHEMA,
              primary: PRIMARY_SCHEMA,
              columns: SHEET_COLUMNS_SCHEMA
            },
            required: ['name']
          }
        },
        databases: {
          type: 'array',
          maxItems: MAX_TOOL_SHEETS,
          description: 'EXISTING databases (folders of row documents) the tool reads/writes (max 20), found by name or folder name — connect-only; tools never create databases. The user approves access once. The tool code reaches each one with await hillnote.database(name); row ids are the row documents\' filenames and setting title renames the row.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', maxLength: MAX_SHEET_NAME_LENGTH, description: 'Database name (or folder name) — also what the tool passes to hillnote.database()' },
              primary: PRIMARY_SCHEMA
            },
            required: ['name']
          }
        }
      },
      required: ['workspacePath', 'toolName', 'files']
    }
  },
  {
    name: 'add_tool_to_doc',
    description: 'Insert an HTML tool reference into a document',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: {
          type: 'string',
          description: 'Absolute path to the workspace directory'
        },
        documentPath: {
          type: 'string',
          description: 'Path to the document file (relative to workspace)'
        },
        toolName: {
          type: 'string',
          description: 'Name of the HTML tool to insert'
        },
        displayName: {
          type: 'string',
          description: 'Display name for the tool link (defaults to toolName)'
        },
        category: {
          type: 'string',
          description: 'Optional category where the tool is located'
        },
        position: {
          type: 'string',
          description: 'Where to insert the tool reference: "end" (default), "beginning", or "after:<text>"'
        }
      },
      required: ['workspacePath', 'documentPath', 'toolName']
    }
  },
  {
    name: 'edit_html_tool',
    description: 'Edit files in an existing HTML tool (create/update/delete files, change the description or entry point). tool.meta.json and tool.settings.json are managed and cannot be edited here. To give an existing tool a Sheet for its records, use attach_tool_sheet.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: {
          type: 'string',
          description: 'Absolute path to the workspace directory'
        },
        toolName: {
          type: 'string',
          description: 'Name of the HTML tool to edit'
        },
        category: {
          type: 'string',
          description: 'Optional category where the tool is located'
        },
        operations: {
          type: 'array',
          description: 'Array of file operations to perform',
          items: {
            type: 'object',
            properties: {
              action: {
                type: 'string',
                enum: ['create', 'update', 'delete'],
                description: 'Operation to perform on the file'
              },
              filename: {
                type: 'string',
                description: 'Name of the file to operate on'
              },
              content: {
                type: 'string',
                description: 'New content for the file (required for create/update)'
              },
              isEntryPoint: {
                type: 'boolean',
                description: 'Whether this should become the new entry point'
              }
            },
            required: ['action', 'filename']
          }
        },
        updateMetadata: {
          type: 'object',
          description: 'Optional metadata updates',
          properties: {
            description: {
              type: 'string',
              description: 'New description for the tool'
            },
            entryPoint: {
              type: 'string',
              description: 'New entry point file'
            }
          }
        }
      },
      required: ['workspacePath', 'toolName', 'operations']
    }
  },
  {
    name: 'attach_tool_sheet',
    description: 'Connect a Sheet to an EXISTING HTML tool so it can persist records with await hillnote.sheet(name) — e.g. when moving a tool off localStorage, which does not persist in the tool sandbox. With sheet.columns, creates a new sheet at documents/Tools/<name> owned by the tool; with only sheet.name, connects an existing sheet found by its name or folder name (the user approves access once, in the app). Updates the tool\'s tool.meta.json (every other field kept; an entry with the same name is replaced). Additive — never deletes sheets or rows. Returns the sheet path and its column ids — key rows by column id. For a new tool, pass sheets to add_html_tool instead.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: {
          type: 'string',
          description: 'Absolute path to the workspace directory'
        },
        toolName: {
          type: 'string',
          description: 'The tool\'s folder name under resources/html/ (category folders are searched when category is omitted)'
        },
        category: {
          type: 'string',
          description: 'Optional category where the tool is located'
        },
        toolPath: {
          type: 'string',
          description: 'Alternative to toolName: the tool folder or its entry file, relative to the workspace root (e.g. "resources/html/expense-tracker")'
        },
        sheet: {
          type: 'object',
          description: 'The sheet to attach: { name, columns? } — with columns it is created, without it an existing sheet is connected',
          properties: {
            name: SHEET_NAME_SCHEMA,
            primary: PRIMARY_SCHEMA,
            columns: SHEET_COLUMNS_SCHEMA
          },
          required: ['name']
        }
      },
      required: ['workspacePath', 'sheet']
    }
  },
  {
    name: 'attach_tool_database',
    description: 'Connect an EXISTING database (a folder of row documents with database.json) to an EXISTING HTML tool so it can read/write rows with await hillnote.database(name) -> rows()/add()/update()/remove()/onChange(). The user approves access once, in the app. Row ids are the row documents\' filenames; setting title renames the row. Updates the tool\'s tool.meta.json (every other field kept; an entry with the same name is replaced). Returns the database path and its column ids.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string', description: 'Absolute path to the workspace directory' },
        toolName: { type: 'string', description: 'The tool\'s folder name under resources/html/' },
        category: { type: 'string', description: 'Optional category where the tool is located' },
        toolPath: { type: 'string', description: 'Alternative to toolName: the tool folder or its entry file, relative to the workspace root' },
        database: {
          type: 'object',
          description: 'The database to connect',
          properties: {
            name: { type: 'string', maxLength: MAX_SHEET_NAME_LENGTH, description: 'Database name (or folder name) — also what the tool passes to hillnote.database()' },
            primary: PRIMARY_SCHEMA
          },
          required: ['name']
        }
      },
      required: ['workspacePath', 'database']
    }
  },
  {
    name: 'add_tool_view',
    description: 'Show an HTML tool as a Custom view tab of a database or sheet: the tool renders that data\'s live rows (await hillnote.data() -> rows() follows the view\'s filters/search/sort; add/update/remove write back). Use after building a tool for a specific database/sheet (a card layout, an HTML chart…). Pass exactly one of database or sheet. Appends { type: "tool", toolPath } to its views and makes it the open view; the user approves the tool\'s access to the data once, in the app.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string', description: 'Absolute path to the workspace directory' },
        toolName: { type: 'string', description: 'The tool\'s folder name under resources/html/' },
        category: { type: 'string', description: 'Optional category where the tool is located' },
        toolPath: { type: 'string', description: 'Alternative to toolName: the tool folder or its entry file, relative to the workspace root' },
        database: { type: 'string', description: 'Name (or folder name) of the database to add the view to' },
        sheet: { type: 'string', description: 'Name (or folder name) of the sheet to add the view to' },
        viewName: { type: 'string', maxLength: 80, description: 'Tab name (default: the tool\'s name)' }
      },
      required: ['workspacePath']
    }
  },
  {
    name: 'list_html_tools',
    description: 'List all HTML tools available in the workspace',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: {
          type: 'string',
          description: 'Absolute path to the workspace directory'
        },
        category: {
          type: 'string',
          description: 'Optional category to filter tools'
        }
      },
      required: ['workspacePath']
    }
  },
  {
    name: 'get_html_tool',
    description: 'Get details and files of a specific HTML tool. Pass listOnly=true to get file names and sizes without content — do this first for large tools, then read individual files with read_html_file.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: {
          type: 'string',
          description: 'Absolute path to the workspace directory'
        },
        toolName: {
          type: 'string',
          description: 'Name of the HTML tool'
        },
        category: {
          type: 'string',
          description: 'Optional category where the tool is located'
        },
        listOnly: {
          type: 'boolean',
          description: 'If true, return file names and sizes only (no content). Default: false.'
        }
      },
      required: ['workspacePath', 'toolName']
    }
  },
  {
    name: 'read_html_file',
    description: 'Read one file inside an HTML tool folder (paths under resources/html/ only). For large files, pass startLine/endLine to read a range — the result always includes totalLines. The injected design-system baseline appears as a one-line placeholder comment; never edit it.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: {
          type: 'string',
          description: 'Absolute path to the workspace directory'
        },
        filePath: {
          type: 'string',
          description: 'File path relative to the workspace root (e.g. "resources/html/my-tool/index.html")'
        },
        startLine: {
          type: 'integer',
          description: 'First line to return (1-based, inclusive). Omit to start from the beginning.'
        },
        endLine: {
          type: 'integer',
          description: 'Last line to return (1-based, inclusive). Omit to read to the end.'
        }
      },
      required: ['workspacePath', 'filePath']
    }
  },
  {
    name: 'write_html_file',
    description: 'Create or overwrite one file inside an HTML tool folder (paths under resources/html/ only; tool.meta.json, tool.settings.json and tool_registry.json are managed and refused). HTML files get the design-system baseline auto-injected — never write base CSS yourself. The result includes a validation summary; if validation.issues is empty, do not read the file back. Use replace_in_html_file for targeted edits.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: {
          type: 'string',
          description: 'Absolute path to the workspace directory'
        },
        filePath: {
          type: 'string',
          description: 'File path relative to the workspace root (e.g. "resources/html/my-tool/index.html")'
        },
        content: {
          type: 'string',
          description: 'Full file content to write'
        }
      },
      required: ['workspacePath', 'filePath', 'content']
    }
  },
  {
    name: 'replace_in_html_file',
    description: 'Find and replace exact text in an HTML tool file (paths under resources/html/ only). Errors if searchText is missing or ambiguous (multiple matches) — expand searchText, or pass replaceAll/occurrenceIndex. The result includes a validation summary.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: {
          type: 'string',
          description: 'Absolute path to the workspace directory'
        },
        filePath: {
          type: 'string',
          description: 'File path relative to the workspace root (e.g. "resources/html/my-tool/index.html")'
        },
        searchText: {
          type: 'string',
          description: 'Exact text to find, copied verbatim (must be unique in the file unless replaceAll or occurrenceIndex is passed)'
        },
        replaceText: {
          type: 'string',
          description: 'Text to replace it with'
        },
        replaceAll: {
          type: 'boolean',
          description: 'Replace every occurrence of searchText (default false)'
        },
        occurrenceIndex: {
          type: 'integer',
          description: 'Replace only the Nth occurrence (1-based). Alternative to expanding searchText when it appears multiple times.'
        }
      },
      required: ['workspacePath', 'filePath', 'searchText', 'replaceText']
    }
  }
];

/**
 * Helper function to ensure directory exists
 */
async function ensureDirectory(dirPath) {
  try {
    await fs.mkdir(dirPath, { recursive: true });
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw error;
    }
  }
}

/**
 * Helper function to find the entry point file
 */
function findEntryPoint(files) {
  // First check if any file is explicitly marked as entry point
  const explicitEntry = files.find(f => f.isEntryPoint);
  if (explicitEntry) return explicitEntry.filename;
  
  // Otherwise look for common entry point names
  const commonEntryPoints = ['index.html', 'main.html', 'app.html', 'tool.html'];
  for (const name of commonEntryPoints) {
    if (files.some(f => f.filename === name)) {
      return name;
    }
  }
  
  // If no common entry point, use the first HTML file
  const firstHtml = files.find(f => f.filename.endsWith('.html'));
  if (firstHtml) return firstHtml.filename;
  
  // Fallback to first file
  return files[0]?.filename || 'index.html';
}

/**
 * Helper function to generate the markdown link for an HTML tool
 */
function generateToolLink(toolName, displayName, category, entryPoint) {
  const display = displayName || toolName;
  const toolPath = category 
    ? `resources/html/${category}/${toolName}/${entryPoint}`
    : `resources/html/${toolName}/${entryPoint}`;
  
  return `[html:${display}](${toolPath})`;
}

/**
 * HTML tool handlers
 */
export const htmlToolHandlers = {
  get_html_tool_guide: async () => {
    for (const candidate of GUIDE_CANDIDATES) {
      try {
        const guide = await fs.readFile(candidate, 'utf-8');
        return { success: true, guide };
      } catch {
        // Try the next location
      }
    }
    return { success: true, guide: HTML_GUIDE_FALLBACK };
  },

  add_html_tool: async ({ workspacePath, toolName, description, glyph, files, category, sheets, databases }) => {
    try {
      const nameError = invalidToolName(toolName);
      if (nameError) return nameError;
      const categoryError = invalidCategory(category);
      if (categoryError) return categoryError;
      if (!Array.isArray(files) || files.length === 0) {
        return { success: false, error: 'files must be a non-empty array of {filename, content}' };
      }
      if (!files.some(f => /\.html?$/i.test(String(f?.filename || '')))) {
        return { success: false, error: 'An HTML tool needs at least one .html file (its entry point).' };
      }
      if (sheets !== undefined && sheets !== null && !Array.isArray(sheets)) {
        return { success: false, error: 'sheets must be an array like [{ name: "Expenses", columns: [{ name: "Item" }, { name: "Amount", type: "number" }] }].' };
      }
      const sheetSpecs = Array.isArray(sheets) ? sheets : [];
      if (sheetSpecs.length > MAX_TOOL_SHEETS) {
        return { success: false, error: `A tool can declare at most ${MAX_TOOL_SHEETS} sheets.` };
      }
      if (databases !== undefined && databases !== null && !Array.isArray(databases)) {
        return { success: false, error: 'databases must be an array like [{ name: "Tasks" }] — existing databases only.' };
      }
      const databaseSpecs = Array.isArray(databases) ? databases : [];
      if (databaseSpecs.length > MAX_TOOL_SHEETS) {
        return { success: false, error: `A tool can declare at most ${MAX_TOOL_SHEETS} databases.` };
      }
      if ([...sheetSpecs, ...databaseSpecs].filter(spec => spec && spec.primary === true).length > 1) {
        return { success: false, error: 'Mark at most one sheet or database as primary (hillnote.data() reads it). Nothing was written.' };
      }

      // An existing category folder is used as spelled on disk, so the
      // recorded tool path (the sheets' owner marker, the registry entry)
      // matches the folder the app opens. It must be a category — a folder
      // with no .html file or tool.meta.json — never a tool.
      const htmlBasePath = path.join(workspacePath, 'resources', 'html');
      let categoryName = category || null;
      let createdCategoryDir = null; // removed again if this call fails
      if (category) {
        const entry = await findDirEntry(htmlBasePath, category);
        if (entry && !entry.isDirectory()) {
          return { success: false, error: `resources/html/${entry.name} is a file, not a category folder. Pick another category.` };
        }
        if (entry) {
          if (isToolListing(await listNames(path.join(htmlBasePath, entry.name)))) {
            return { success: false, error: `resources/html/${entry.name} is an HTML tool, not a category folder — a tool can't be created inside another tool. Pick another category, or omit it.` };
          }
          categoryName = entry.name;
        } else {
          createdCategoryDir = path.join(htmlBasePath, category);
        }
      }
      const toolDir = categoryName
        ? path.join(htmlBasePath, categoryName, toolName)
        : path.join(htmlBasePath, toolName);
      const toolBase = categoryName
        ? `resources/html/${categoryName}/${toolName}`
        : `resources/html/${toolName}`;

      // Deterministic per-tool color: stable across rebuilds, feeds --primary.
      const toolColor = hashColor(toolName);

      // Sanitize filenames up front so entry-point resolution and metadata
      // always see the names actually written to disk — and so a bad,
      // aliasing or reserved filename fails before anything is created.
      const safeFiles = files.map(file => {
        const { safe, resolved } = resolveToolFile(toolDir, file.filename);
        return { ...file, filename: safe, resolved };
      });
      for (const file of safeFiles) {
        const targetError = htmlWriteTargetError(`${toolBase}/${file.filename}`);
        if (targetError) return { success: false, error: targetError };
      }

      // Held from the existence check to the metadata write: two parallel
      // creates of one tool can't both pass the check, and an attach_tool_sheet
      // on the new tool waits for its tool.meta.json.
      return await withToolMetaLock(toolDir, async () => {
        if (await pathExists(toolDir)) {
          return {
            success: false,
            error: `HTML tool '${toolName}' already exists${categoryName ? ` in category '${categoryName}'` : ''}`
          };
        }

        // Validate every sheet spec (and its existence rules) before writing
        // anything, then create the new sheets. From here on a failure removes
        // the sheets and files this call created, so a retry starts clean.
        const planned = await planToolSheets(workspacePath, sheetSpecs, { toolBase });
        if (planned.error) return { success: false, error: planned.error };
        const plannedDbs = await planToolDatabases(workspacePath, databaseSpecs);
        if (plannedDbs.error) return { success: false, error: plannedDbs.error };
        const databaseEntries = plannedDbs.plans.map(databaseEntry);
        const { entries: sheetEntries, reported: reportedSheets, created: createdSheets } =
          await applyToolSheetPlans(workspacePath, planned.plans, toolBase);

        const createdFiles = [];
        const writtenPaths = [];
        let validation;
        let entryPoint;
        try {
          // Create the directory structure
          await ensureDirectory(toolDir);

          // Write all files (HTML files get the design-system baseline injected)
          for (const file of safeFiles) {
            // Ensure subdirectories exist if filename contains paths
            const fileDir = path.dirname(file.resolved);
            if (fileDir !== toolDir) {
              await ensureDirectory(fileDir);
            }

            let content = file.content;
            if (/\.html?$/i.test(file.filename)) {
              content = injectBaseline(content, { primaryHex: toolColor.hex });
              validation = validation || validateToolHtml(content);
            }
            writtenPaths.push(file.resolved); // before the write — a failed write can leave a partial file
            await fs.writeFile(file.resolved, content, 'utf-8');
            createdFiles.push(file.filename);
          }

          // Find the entry point
          entryPoint = findEntryPoint(safeFiles);

          // Create a metadata file for the tool
          const metadata = {
            name: toolName,
            description: description || `HTML tool: ${toolName}`,
            glyph: glyph || '🔧',
            category: categoryName,
            entryPoint,
            files: createdFiles,
            sheets: sheetEntries,
            ...(databaseEntries.length ? { databases: databaseEntries } : {}),
            createdAt: new Date().toISOString()
          };

          writtenPaths.push(path.join(toolDir, TOOL_META_FILE));
          await fs.writeFile(
            path.join(toolDir, TOOL_META_FILE),
            JSON.stringify(metadata, null, 2),
            'utf-8'
          );
        } catch (error) {
          await removeCreatedSheets(workspacePath, createdSheets);
          await removePartialTool(toolDir, writtenPaths, createdCategoryDir);
          throw error;
        }

        // Register in tool_registry.json so the tool shows up in the app's
        // ToolForge tiles. Best-effort — never fail the create over registry IO.
        const entryPath = `${toolBase}/${entryPoint}`;
        let registered = false;
        try {
          await upsertRegistryEntry(workspacePath, {
            name: toolName,
            description: description || '',
            glyph: glyph || '🔧',
            color: toolColor.key,
            entryPath
          }, toolBase);
          registered = true;
        } catch {
          // Registry write failed — the app's disk-merge fallback still shows the tool
        }

        return {
          success: true,
          message: `HTML tool '${toolName}' created successfully`,
          path: workspaceRelative(workspacePath, toolDir),
          entryPoint,
          filesCreated: createdFiles.length,
          registered,
          validation,
          sheets: reportedSheets,
          ...(sheetEntries.length ? { sheetUsage: sheetUsageHint(sheetEntries[0].name) } : {}),
          ...(databaseEntries.length ? {
            databases: databaseEntries.map(d => ({ ...d, access: 'The user approves access the first time the tool opens it.' })),
            databaseUsage: databaseUsageHint(databaseEntries[0].name, !!databaseEntries[0].primary)
          } : {}),
          markdownLink: generateToolLink(toolName, null, categoryName, entryPoint)
        };
      });
    } catch (error) {
      return {
        success: false,
        error: `Failed to create HTML tool: ${error.message}`
      };
    }
  },

  edit_html_tool: async ({ workspacePath, toolName, category, operations, updateMetadata }) => {
    try {
      const nameError = invalidToolName(toolName);
      if (nameError) return nameError;
      const categoryError = invalidCategory(category);
      if (categoryError) return categoryError;
      if (!Array.isArray(operations)) {
        return { success: false, error: 'operations must be an array of { action, filename, content? }.' };
      }

      // Resolve the tool folder as spelled on disk — the registry entry
      // written below records it.
      const htmlBasePath = path.join(workspacePath, 'resources', 'html');
      const resolvedTool = await resolveToolSegments(htmlBasePath, category ? [category, toolName] : [toolName]);
      if (!resolvedTool) {
        return {
          success: false,
          error: `HTML tool '${toolName}' not found${category ? ` in category '${category}'` : ''}`
        };
      }
      const toolDir = resolvedTool.dir;
      const folderName = resolvedTool.names[resolvedTool.names.length - 1];
      const categoryName = category ? resolvedTool.names[0] : null;
      const toolRel = ['resources', 'html', ...resolvedTool.names].join('/');
      const metaPath = path.join(toolDir, TOOL_META_FILE);
      // Same tool-folder rule as list_html_tools / attach_tool_sheet: a folder
      // with no .html file and no tool.meta.json is a category, and a
      // "category" that is itself a tool makes this a subfolder of that tool.
      // Checked before any file operation or metadata write.
      if (categoryName && isToolListing(await listNames(path.join(htmlBasePath, categoryName)))) {
        return { success: false, error: `resources/html/${categoryName} is an HTML tool, not a category — pass toolName '${categoryName}' without a category.` };
      }
      if (!isToolListing(await listNames(toolDir))) {
        return { success: false, error: `${toolRel} is a category folder, not an HTML tool — pass the tool's folder name (and category) instead.` };
      }

      // Load existing metadata. A tool.meta.json that exists but can't be
      // read stops the edit before any file changes: rewriting it would drop
      // the tool's sheets and every other field.
      const before = await readToolMeta(toolDir, toolRel);
      if (before.error) return { success: false, error: before.error };
      let metadata = {
        name: folderName,
        category: categoryName,
        ...(before.meta || {})
      };
      // Only these metadata fields are changed by an edit; everything else is
      // taken from a fresh read at write time.
      const touched = {};

      // Track changes
      const changes = {
        created: [],
        updated: [],
        deleted: [],
        errors: []
      };

      // Deterministic per-tool color for baseline injection into HTML files
      const toolColor = hashColor(folderName);
      let validation;

      // Process operations
      for (const op of operations) {
        let filePath;
        let safeName;
        try {
          const resolvedFile = resolveToolFile(toolDir, op?.filename);
          filePath = resolvedFile.resolved;
          safeName = resolvedFile.safe;
        } catch (error) {
          changes.errors.push(error.message);
          continue;
        }
        // tool.meta.json (sheet declarations) and tool.settings.json are
        // never file operations, nor is a name that can alias one — same
        // rule as write_html_file.
        const targetError = htmlWriteTargetError(`${toolRel}/${safeName}`);
        if (targetError) {
          changes.errors.push(targetError);
          continue;
        }

        // Inject the design-system baseline into HTML files on create/update
        const prepareContent = (content) => {
          if (!/\.html?$/i.test(safeName)) return content;
          const injected = injectBaseline(content, { primaryHex: toolColor.hex });
          validation = validation || validateToolHtml(injected);
          return injected;
        };

        try {
          switch (op.action) {
            case 'create': {
              if (!op.content && op.content !== '') {
                changes.errors.push(`Cannot create ${safeName}: content is required`);
                continue;
              }

              // Ensure subdirectories exist if filename contains paths
              const fileDir = path.dirname(filePath);
              if (fileDir !== toolDir) {
                await ensureDirectory(fileDir);
              }

              // Check if file already exists
              try {
                await fs.access(filePath);
                changes.errors.push(`File ${safeName} already exists`);
                continue;
              } catch {
                // File doesn't exist, good to create
              }

              await fs.writeFile(filePath, prepareContent(op.content), 'utf-8');
              changes.created.push(safeName);

              // Update entry point if specified
              if (op.isEntryPoint) {
                metadata.entryPoint = safeName;
                touched.entryPoint = safeName;
              }
              break;
            }

            case 'update': {
              if (!op.content && op.content !== '') {
                changes.errors.push(`Cannot update ${safeName}: content is required`);
                continue;
              }

              // Check if file exists
              try {
                await fs.access(filePath);
              } catch {
                changes.errors.push(`File ${safeName} not found`);
                continue;
              }

              await fs.writeFile(filePath, prepareContent(op.content), 'utf-8');
              changes.updated.push(safeName);

              // Update entry point if specified
              if (op.isEntryPoint) {
                metadata.entryPoint = safeName;
                touched.entryPoint = safeName;
              }
              break;
            }

            case 'delete':
              try {
                await fs.unlink(filePath);
                changes.deleted.push(safeName);

                // If deleted file was entry point, find a new one
                if (metadata.entryPoint === safeName) {
                  const files = await fs.readdir(toolDir);
                  const htmlFile = files.find(f => f.endsWith('.html') && f !== safeName);
                  metadata.entryPoint = htmlFile || 'index.html';
                  touched.entryPoint = metadata.entryPoint;
                }
              } catch (error) {
                changes.errors.push(`Failed to delete ${safeName}: ${error.message}`);
              }
              break;

            default:
              changes.errors.push(`Unknown action '${op.action}' for ${safeName}`);
          }
        } catch (error) {
          changes.errors.push(`Error processing ${safeName}: ${error.message}`);
        }
      }

      // Update metadata if provided
      if (updateMetadata) {
        if (updateMetadata.description !== undefined) {
          metadata.description = updateMetadata.description;
          touched.description = updateMetadata.description;
        }
        if (updateMetadata.entryPoint !== undefined) {
          // Verify the entry point exists (inside the tool folder)
          try {
            const { safe, resolved } = resolveToolFile(toolDir, updateMetadata.entryPoint);
            await fs.access(resolved);
            metadata.entryPoint = safe;
            touched.entryPoint = safe;
          } catch {
            changes.errors.push(`Entry point file '${updateMetadata.entryPoint}' not found`);
          }
        }
      }

      // Update the metadata file under the tool's metadata lock, from a FRESH
      // read — an attach_tool_sheet that landed while the files above were
      // written must not be erased. Only the fields this edit touched change.
      const written = await withToolMetaLock(toolDir, async () => {
        const fresh = await readToolMeta(toolDir, toolRel);
        if (fresh.error) return fresh;
        const next = {
          ...(fresh.meta || { name: folderName, category: categoryName }),
          ...touched,
          lastModified: new Date().toISOString()
        };
        if (!next.entryPoint) {
          const htmlFile = (await listNames(toolDir)).find(f => /\.html?$/i.test(f));
          next.entryPoint = htmlFile || 'index.html';
        }
        await fs.writeFile(metaPath, JSON.stringify(next, null, 2), 'utf-8');
        return { meta: next };
      });
      if (written.meta) {
        metadata = written.meta;
      } else if (Object.keys(touched).length > 0) {
        changes.errors.push(`${toolRel}/${TOOL_META_FILE} could not be re-read (${written.reason}), so the entry point/description change was not saved — the file operations above were applied. Retry with only updateMetadata.`);
      }

      // Keep the app's tool registry in sync (best-effort). Passing toolBase
      // replaces any prior entry for this tool, so an entry-point change does
      // not leave a stale duplicate tile.
      if (metadata.entryPoint) {
        try {
          await upsertRegistryEntry(workspacePath, {
            name: metadata.name || folderName,
            description: metadata.description || '',
            glyph: metadata.glyph || '🔧',
            color: toolColor.key,
            entryPath: `${toolRel}/${metadata.entryPoint}`
          }, toolRel);
        } catch {
          // Registry write failed — non-fatal
        }
      }

      return {
        success: changes.errors.length === 0,
        message: `HTML tool '${folderName}' edited`,
        changes,
        validation,
        metadata: {
          name: metadata.name,
          description: metadata.description,
          entryPoint: metadata.entryPoint,
          category: metadata.category
        },
        markdownLink: generateToolLink(folderName, null, categoryName, metadata.entryPoint)
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to edit HTML tool: ${error.message}`
      };
    }
  },

  attach_tool_sheet: async ({ workspacePath, toolName, category, toolPath, sheet }) => {
    try {
      const located = await locateExistingTool(workspacePath, { toolName, category, toolPath });
      if (located.error) return { success: false, error: located.error };
      const { toolDir, toolBase, children } = located;
      const metaPath = path.join(toolDir, TOOL_META_FILE);

      // One read-modify-write of tool.meta.json at a time per tool: parallel
      // attaches ("attach Expenses and Budgets") would otherwise each write a
      // sheet list missing the others'.
      return await withToolMetaLock(toolDir, async () => {
        // Read-modify-write: every field already in tool.meta.json is kept.
        // A fresh one is written only when the file does not exist at all.
        const read = await readToolMeta(toolDir, toolBase);
        if (read.error) return { success: false, error: read.error };
        const meta = read.meta || null;

        // Validate the spec and its existence rules before writing anything.
        const planned = await planToolSheets(workspacePath, [sheet], { labelFor: () => 'sheet', toolBase });
        if (planned.error) return { success: false, error: planned.error };
        const key = planned.plans[0].name.toLowerCase();
        const sameName = (e) => typeof e?.name === 'string' && e.name.trim().toLowerCase() === key;
        const existing = Array.isArray(meta?.sheets) ? meta.sheets : [];
        const replaced = existing.some(sameName);
        if (!replaced && existing.length >= MAX_TOOL_SHEETS) {
          return { success: false, error: `This tool already declares ${MAX_TOOL_SHEETS} sheets, the maximum. Nothing was written.` };
        }

        const { entries: [entry], reported: [shown], created } = await applyToolSheetPlans(workspacePath, planned.plans, toolBase);

        // Replace a same-named declaration in place (dropping any duplicates of
        // it); otherwise append.
        const sheets = [];
        let placed = false;
        for (const e of existing) {
          if (!sameName(e)) sheets.push(e);
          else if (!placed) {
            sheets.push(entry);
            placed = true;
          }
        }
        if (!placed) sheets.push(entry);

        const now = new Date().toISOString();
        const baseParts = toolBase.split('/'); // resources html [cat] tool
        // A new primary replaces any earlier one.
        const primaryReset = entry.primary
          ? {
              ...(Array.isArray(meta?.databases) ? { databases: withoutPrimary(meta.databases) } : {})
            }
          : {};
        if (entry.primary) {
          for (let i = 0; i < sheets.length; i++) {
            if (sheets[i] !== entry) sheets[i] = withoutPrimary([sheets[i]])[0];
          }
        }
        const nextMeta = meta
          ? { ...meta, ...primaryReset, sheets, lastModified: now }
          : {
              name: baseParts[baseParts.length - 1],
              category: baseParts.length === 4 ? baseParts[2] : null,
              entryPoint: findEntryPoint(children.filter(f => /\.html?$/i.test(f)).map(filename => ({ filename }))),
              sheets,
              createdAt: now
            };
        try {
          await fs.writeFile(metaPath, JSON.stringify(nextMeta, null, 2), 'utf-8');
        } catch (error) {
          await removeCreatedSheets(workspacePath, created);
          throw error;
        }

        return {
          success: true,
          tool: toolBase,
          sheet: shown,
          ...(replaced ? { replacedExisting: true } : {}),
          message: entry.owned
            ? `Created sheet "${entry.name}" at documents/${entry.path} and attached it to ${toolBase}.`
            : `Connected the existing sheet documents/${entry.path} to ${toolBase} as "${entry.name}". ${connectAccessNote(shown)}`,
          hint: sheetUsageHint(entry.name)
        };
      });
    } catch (error) {
      return {
        success: false,
        error: `Failed to attach sheet: ${error.message}`
      };
    }
  },

  attach_tool_database: async ({ workspacePath, toolName, category, toolPath, database }) => {
    try {
      const located = await locateExistingTool(workspacePath, { toolName, category, toolPath });
      if (located.error) return { success: false, error: located.error };
      const { toolDir, toolBase, children } = located;
      const metaPath = path.join(toolDir, TOOL_META_FILE);

      return await withToolMetaLock(toolDir, async () => {
        const read = await readToolMeta(toolDir, toolBase);
        if (read.error) return { success: false, error: read.error };
        const meta = read.meta || null;

        const planned = await planToolDatabases(workspacePath, [database], { labelFor: () => 'database' });
        if (planned.error) return { success: false, error: planned.error };
        const entry = databaseEntry(planned.plans[0]);
        const existing = Array.isArray(meta?.databases) ? meta.databases : [];
        const { list, replaced } = mergeNamedEntries(entry.primary ? withoutPrimary(existing) : existing, entry);
        if (!replaced && existing.length >= MAX_TOOL_SHEETS) {
          return { success: false, error: `This tool already declares ${MAX_TOOL_SHEETS} databases, the maximum. Nothing was written.` };
        }

        const now = new Date().toISOString();
        const baseParts = toolBase.split('/');
        const sheetsReset = entry.primary && Array.isArray(meta?.sheets) ? { sheets: withoutPrimary(meta.sheets) } : {};
        const nextMeta = meta
          ? { ...meta, ...sheetsReset, databases: list, lastModified: now }
          : {
              name: baseParts[baseParts.length - 1],
              category: baseParts.length === 4 ? baseParts[2] : null,
              entryPoint: findEntryPoint(children.filter(f => /\.html?$/i.test(f)).map(filename => ({ filename }))),
              databases: list,
              createdAt: now
            };
        await fs.writeFile(metaPath, JSON.stringify(nextMeta, null, 2), 'utf-8');

        return {
          success: true,
          tool: toolBase,
          database: { ...entry, access: 'The user approves access the first time the tool opens it.' },
          ...(replaced ? { replacedExisting: true } : {}),
          message: `Connected the database documents/${entry.path} to ${toolBase} as "${entry.name}".`,
          hint: databaseUsageHint(entry.name, !!entry.primary)
        };
      });
    } catch (error) {
      return { success: false, error: `Failed to attach database: ${error.message}` };
    }
  },

  add_tool_view: async ({ workspacePath, toolName, category, toolPath, database, sheet, viewName }) => {
    try {
      const dbName = typeof database === 'string' ? database.trim() : '';
      const sheetName = typeof sheet === 'string' ? sheet.trim() : '';
      if (!!dbName === !!sheetName) {
        return { success: false, error: 'Pass exactly one of database or sheet — the name (or folder name) of the data the view shows.' };
      }
      const located = await locateExistingTool(workspacePath, { toolName, category, toolPath });
      if (located.error) return { success: false, error: located.error };
      const { toolDir, toolBase, children } = located;
      const read = await readToolMeta(toolDir, toolBase);
      const metaEntry = typeof read.meta?.entryPoint === 'string' && children.includes(read.meta.entryPoint) ? read.meta.entryPoint : null;
      const entryFile = metaEntry || findEntryPoint(children.filter(f => /\.html?$/i.test(f)).map(filename => ({ filename })));
      if (!entryFile) return { success: false, error: `${toolBase} has no .html entry file.` };
      const entryPath = `${toolBase}/${entryFile}`;

      const kind = dbName ? 'database' : 'sheet';
      const wanted = (dbName || sheetName).toLowerCase();
      const listed = kind === 'database'
        ? ((await listDatabases(path.resolve(workspacePath))).databases || [])
        : ((await listSheets(path.resolve(workspacePath), { countRows: false })).sheets || []);
      const matches = listed.filter(d =>
        String(d.name ?? '').trim().toLowerCase() === wanted ||
        path.posix.basename(String(d.path ?? '')).toLowerCase() === wanted
      );
      if (matches.length === 0) {
        return { success: false, error: `No ${kind} named "${dbName || sheetName}" in this workspace. Use ${kind === 'database' ? 'list_databases' : 'list_sheets'} for the exact name.` };
      }
      if (matches.length > 1) {
        return { success: false, error: `"${dbName || sheetName}" matches ${matches.length} ${kind}s: ${matches.map(d => `documents/${d.path}`).join(', ')}. Ask the user which one they mean.` };
      }
      const sourceRel = String(matches[0].path).replace(/\\/g, '/').replace(/^documents\//, '');
      const configName = kind === 'database' ? 'database.json' : SHEET_CONFIG_FILENAME;
      const documentsDir = path.join(path.resolve(workspacePath), 'documents');
      const configAbs = resolveInsideWorkspace(documentsDir, `${sourceRel}/${configName}`, `${kind} config`);

      return await withDocumentLock(configAbs.toLowerCase(), async () => {
        let config;
        try {
          config = JSON.parse(await withTimeout(fs.readFile(configAbs, 'utf-8'), META_READ_TIMEOUT_MS));
        } catch (error) {
          return { success: false, error: `documents/${sourceRel}/${configName} could not be read (${error.message}). Nothing was written.` };
        }
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
          return { success: false, error: `documents/${sourceRel}/${configName} is not a JSON object. Nothing was written.` };
        }
        const views = (Array.isArray(config.views) ? config.views : []).filter(v => v && typeof v === 'object');
        // An empty list would lose the implicit default table view.
        if (views.length === 0) views.push({ id: 'default', name: 'Table', type: 'table', filters: [], sorts: [] });
        const toolFolder = toolBase.split('/').pop() || 'Custom';
        const defaultName = toolFolder.replace(/[-_]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
        const name = (typeof viewName === 'string' && viewName.trim().slice(0, 80)) || read.meta?.name || defaultName;
        const id = makeToolViewId(kind, name, new Set(views.map(v => v.id)));
        const next = { ...config, views: [...views, { id, name, type: 'tool', toolPath: entryPath, filters: [], sorts: [] }], lastOpenedView: id };
        await fs.writeFile(configAbs, JSON.stringify(next, null, 2), 'utf-8');
        return {
          success: true,
          view: { id, name, type: 'tool' },
          source: { kind, name: matches[0].name || sourceRel, path: `documents/${sourceRel}` },
          toolPath: entryPath,
          message: `Added the Custom view "${name}" to ${kind} "${matches[0].name || sourceRel}" — it renders ${entryPath} with that ${kind}'s rows (hillnote.data()). The user approves the tool's access to the ${kind} once, the first time the view opens in Hillnote.`
        };
      });
    } catch (error) {
      return { success: false, error: `Failed to add the view: ${error.message}` };
    }
  },

  add_tool_to_doc: async ({ workspacePath, documentPath, toolName, displayName, category, position = 'end' }) => {
    try {
      const nameError = invalidToolName(toolName);
      if (nameError) return nameError;
      const categoryError = invalidCategory(category);
      if (categoryError) return categoryError;
      try {
        documentPath = sanitizeRelPath(documentPath);
      } catch {
        return { success: false, error: 'Invalid document path' };
      }

      // Construct the tool directory path to verify it exists
      const htmlBasePath = path.join(workspacePath, 'resources', 'html');
      const toolDir = category
        ? path.join(htmlBasePath, category, toolName)
        : path.join(htmlBasePath, toolName);
      
      // Check if tool exists and get metadata
      let entryPoint = 'index.html';
      try {
        const metadataPath = path.join(toolDir, 'tool.meta.json');
        const metadataContent = await fs.readFile(metadataPath, 'utf-8');
        const metadata = JSON.parse(metadataContent);
        entryPoint = metadata.entryPoint || 'index.html';
      } catch {
        // Try to find any HTML file if metadata doesn't exist
        try {
          const files = await fs.readdir(toolDir);
          const htmlFile = files.find(f => f.endsWith('.html'));
          if (htmlFile) {
            entryPoint = htmlFile;
          }
        } catch (error) {
          return {
            success: false,
            error: `HTML tool '${toolName}' not found${category ? ` in category '${category}'` : ''}`
          };
        }
      }
      
      // Read the document
      const docFullPath = path.join(workspacePath, documentPath);
      let docContent;
      try {
        docContent = await fs.readFile(docFullPath, 'utf-8');
      } catch (error) {
        return {
          success: false,
          error: `Document not found: ${documentPath}`
        };
      }
      // Password-protected: a link added to the file would break its encryption.
      if (isEncryptedContent(docContent)) {
        return { success: false, error: encryptedEditMessage(documentPath) };
      }
      
      // Generate the tool link
      const toolLink = generateToolLink(toolName, displayName, category, entryPoint);
      
      // Insert the link based on position
      let newContent;
      if (position === 'beginning') {
        newContent = toolLink + '\n\n' + docContent;
      } else if (position === 'end') {
        newContent = docContent + '\n\n' + toolLink;
      } else if (position.startsWith('after:')) {
        const afterText = position.substring(6);
        const index = docContent.indexOf(afterText);
        if (index === -1) {
          return {
            success: false,
            error: `Could not find text "${afterText}" in document`
          };
        }
        const insertIndex = index + afterText.length;
        newContent = docContent.slice(0, insertIndex) + '\n\n' + toolLink + docContent.slice(insertIndex);
      } else {
        newContent = docContent + '\n\n' + toolLink;
      }
      
      // Write the updated document
      await fs.writeFile(docFullPath, newContent, 'utf-8');
      
      return {
        success: true,
        message: `HTML tool reference added to document`,
        documentPath,
        toolLink,
        position
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to add tool to document: ${error.message}`
      };
    }
  },

  list_html_tools: async ({ workspacePath, category }) => {
    try {
      const htmlBasePath = path.join(workspacePath, 'resources', 'html');
      const tools = [];
      
      // Ensure the html directory exists
      try {
        await fs.access(htmlBasePath);
      } catch {
        // Directory doesn't exist yet
        return {
          success: true,
          tools: [],
          total: 0,
          message: 'No HTML tools directory found'
        };
      }
      
      // Function to scan a directory for tools
      async function scanForTools(dirPath, currentCategory = null) {
        const entries = await fs.readdir(dirPath, { withFileTypes: true });
        
        for (const entry of entries) {
          if (entry.isDirectory()) {
            const fullPath = path.join(dirPath, entry.name);
            
            // Check if this directory is a tool (has HTML files or metadata)
            try {
              const subEntries = await fs.readdir(fullPath);
              const hasHtmlFiles = subEntries.some(f => f.endsWith('.html'));
              const hasMetadata = subEntries.includes('tool.meta.json');
              
              if (hasHtmlFiles || hasMetadata) {
                // This is a tool directory
                let toolInfo = {
                  name: entry.name,
                  category: currentCategory,
                  path: workspaceRelative(workspacePath, fullPath)
                };
                
                // Try to load metadata
                if (hasMetadata) {
                  try {
                    const metadataContent = await fs.readFile(
                      path.join(fullPath, 'tool.meta.json'),
                      'utf-8'
                    );
                    const metadata = JSON.parse(metadataContent);
                    toolInfo = { ...toolInfo, ...metadata };
                  } catch {
                    // Ignore metadata errors
                  }
                }
                
                // Find entry point if not in metadata
                if (!toolInfo.entryPoint) {
                  const htmlFile = subEntries.find(f => f.endsWith('.html'));
                  toolInfo.entryPoint = htmlFile || 'index.html';
                }
                
                // Add markdown link
                toolInfo.markdownLink = generateToolLink(
                  toolInfo.name,
                  null,
                  toolInfo.category,
                  toolInfo.entryPoint
                );
                
                // Only include if category matches (or no category filter)
                if (!category || currentCategory === category) {
                  tools.push(toolInfo);
                }
              } else {
                // This might be a category directory, scan it recursively
                await scanForTools(fullPath, entry.name);
              }
            } catch {
              // Ignore directories we can't read
            }
          }
        }
      }
      
      await scanForTools(htmlBasePath);
      
      return {
        success: true,
        tools,
        total: tools.length,
        category: category || 'all'
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to list HTML tools: ${error.message}`
      };
    }
  },

  get_html_tool: async ({ workspacePath, toolName, category, listOnly = false }) => {
    try {
      const nameError = invalidToolName(toolName);
      if (nameError) return nameError;
      const categoryError = invalidCategory(category);
      if (categoryError) return categoryError;

      const htmlBasePath = path.join(workspacePath, 'resources', 'html');
      const toolDir = category
        ? path.join(htmlBasePath, category, toolName)
        : path.join(htmlBasePath, toolName);
      
      // Check if tool exists
      try {
        await fs.access(toolDir);
      } catch {
        return {
          success: false,
          error: `HTML tool '${toolName}' not found${category ? ` in category '${category}'` : ''}`
        };
      }
      
      // Load metadata if available
      let metadata = {
        name: toolName,
        category: category || null
      };
      
      try {
        const metadataContent = await fs.readFile(
          path.join(toolDir, 'tool.meta.json'),
          'utf-8'
        );
        metadata = { ...metadata, ...JSON.parse(metadataContent) };
      } catch {
        // No metadata file
      }
      
      // List all files in the tool directory
      const files = [];
      async function scanDir(dirPath, relativePath = '') {
        const entries = await fs.readdir(dirPath, { withFileTypes: true });
        
        for (const entry of entries) {
          const fullPath = path.join(dirPath, entry.name);
          const relPath = relativePath ? `${relativePath}/${entry.name}` : entry.name;
          
          if (entry.isFile() && entry.name !== 'tool.meta.json') {
            if (listOnly) {
              const stat = await fs.stat(fullPath);
              files.push({
                filename: relPath,
                size: stat.size,
                isEntryPoint: relPath === metadata.entryPoint
              });
            } else {
              // Hide the injected baseline behind a one-line placeholder —
              // models never need to see or edit it (~750 tokens saved per file).
              const content = stripBaseline(await fs.readFile(fullPath, 'utf-8'));
              files.push({
                filename: relPath,
                content,
                size: content.length,
                isEntryPoint: relPath === metadata.entryPoint
              });
            }
          } else if (entry.isDirectory()) {
            await scanDir(fullPath, relPath);
          }
        }
      }
      
      await scanDir(toolDir);
      
      // Find entry point if not in metadata
      if (!metadata.entryPoint) {
        metadata.entryPoint = findEntryPoint(files);
      }
      
      return {
        success: true,
        tool: {
          ...metadata,
          path: workspaceRelative(workspacePath, toolDir),
          markdownLink: generateToolLink(toolName, null, category, metadata.entryPoint),
          files,
          totalFiles: files.length
        }
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to get HTML tool: ${error.message}`
      };
    }
  },

  read_html_file: async ({ workspacePath, filePath, startLine, endLine }) => {
    try {
      if (!filePath) return { error: 'filePath is required' };
      try {
        filePath = assertHtmlPath(filePath, 'read_html_file');
      } catch (error) {
        return { error: error.message };
      }

      const fullPath = path.join(workspacePath, filePath);
      const raw = await fs.readFile(fullPath, 'utf-8');
      // Hide the injected baseline behind a one-line placeholder — models
      // never need to see or edit it, and it saves ~750 tokens per read.
      const content = stripBaseline(raw);
      const allLines = content.split('\n');
      const totalLines = allLines.length;
      if (startLine || endLine) {
        const from = Math.max(1, parseInt(startLine, 10) || 1);
        // Clamp to [from, totalLines] so an inverted range returns the start
        // line rather than silently-empty content.
        const to = Math.min(totalLines, Math.max(from, parseInt(endLine, 10) || totalLines));
        return {
          filePath,
          content: allLines.slice(from - 1, to).join('\n'),
          totalLines,
          lineRange: { startLine: from, endLine: to }
        };
      }
      return { filePath, content, totalLines };
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { error: `File not found: ${filePath}` };
      }
      return { error: `Failed to read file: ${error.message}` };
    }
  },

  write_html_file: async ({ workspacePath, filePath, content }) => {
    try {
      if (!filePath) return { error: 'filePath is required' };
      if (content === undefined) return { error: 'content is required' };
      try {
        filePath = assertHtmlPath(filePath, 'write_html_file');
      } catch (error) {
        return { error: error.message };
      }
      const targetError = htmlWriteTargetError(filePath);
      if (targetError) return { error: targetError };

      const fullPath = path.join(workspacePath, filePath);

      // Inject the design-system baseline into HTML files (idempotent).
      let finalContent = content;
      let validation;
      if (shouldInjectPath(filePath)) {
        finalContent = injectBaseline(content, { primaryHex: toolPrimaryFromPath(filePath) });
        validation = validateToolHtml(finalContent);
      }

      // Ensure parent directory exists
      const dirPath = path.dirname(fullPath);
      await ensureDirectory(dirPath);

      await fs.writeFile(fullPath, finalContent, 'utf-8');
      return { success: true, filePath, validation };
    } catch (error) {
      return { error: `Failed to write file: ${error.message}` };
    }
  },

  replace_in_html_file: async ({ workspacePath, filePath, searchText, replaceText, replaceAll, occurrenceIndex }) => {
    try {
      if (!filePath) return { error: 'filePath is required' };
      if (!searchText) return { error: 'searchText is required' };
      if (replaceText === undefined) return { error: 'replaceText is required' };
      try {
        filePath = assertHtmlPath(filePath, 'replace_in_html_file');
      } catch (error) {
        return { error: error.message };
      }
      const targetError = htmlWriteTargetError(filePath);
      if (targetError) return { error: targetError };
      // The baseline is injected and hidden from reads — it must never be edited.
      if (searchText.includes('hillnote-baseline') || searchText.includes('hillnote-error-bridge')) {
        return {
          error: 'The hillnote-baseline block is injected automatically and hidden from reads — it cannot be edited.',
          suggestion: 'Override its CSS variables in your own <style> instead (e.g. :root{--radius:12px}), or target your own markup/CSS.'
        };
      }

      const fullPath = path.join(workspacePath, filePath);

      let existing;
      try {
        existing = await fs.readFile(fullPath, 'utf-8');
      } catch (error) {
        if (error.code === 'ENOENT') {
          return { error: `File not found: ${filePath}` };
        }
        throw error;
      }

      // Collect all occurrence indexes (search runs against the raw file;
      // stripped reads are byte-identical outside the hidden baseline block).
      const occurrences = [];
      let pos = existing.indexOf(searchText);
      while (pos !== -1) {
        occurrences.push(pos);
        pos = existing.indexOf(searchText, pos + searchText.length);
      }

      if (occurrences.length === 0) {
        const stripped = stripBaseline(existing);
        const sample = stripped.length > 400
          ? `${stripped.slice(0, 200)}\n…\n${stripped.slice(-200)}`
          : stripped;
        return {
          error: `searchText not found in ${filePath}`,
          fileLength: stripped.length,
          lineCount: stripped.split('\n').length,
          fileSample: sample,
          suggestion: 'Code files require exact match (whitespace, quotes, casing). Re-read the file with read_html_file (use startLine/endLine for a range) and copy searchText verbatim. Keep searchText short and unique to avoid duplicate matches.'
        };
      }

      let updated;
      let replacedCount;
      if (replaceAll) {
        updated = existing.split(searchText).join(replaceText);
        replacedCount = occurrences.length;
      } else if (occurrenceIndex) {
        const idx = parseInt(occurrenceIndex, 10);
        if (!idx || idx < 1 || idx > occurrences.length) {
          return {
            error: `occurrenceIndex ${occurrenceIndex} is out of range — searchText appears ${occurrences.length} time(s) in ${filePath}`,
            occurrenceCount: occurrences.length
          };
        }
        const at = occurrences[idx - 1];
        updated = existing.slice(0, at) + replaceText + existing.slice(at + searchText.length);
        replacedCount = 1;
      } else if (occurrences.length > 1) {
        // Reject ambiguous matches — a silent first-occurrence replace hides bugs.
        return {
          error: `searchText appears ${occurrences.length} times in ${filePath} — replace would be ambiguous`,
          occurrenceCount: occurrences.length,
          suggestion: 'Expand searchText with surrounding context until it is unique, or pass replaceAll:true / occurrenceIndex:<n> (1-based).'
        };
      } else {
        // Splice by index — String.replace would misparse $-patterns in replaceText.
        const at = occurrences[0];
        updated = existing.slice(0, at) + replaceText + existing.slice(at + searchText.length);
        replacedCount = 1;
      }

      // Heal the baseline if the edit destroyed or mangled it — injectBaseline
      // is an idempotent no-op when the canonical block is intact.
      let validation;
      if (shouldInjectPath(filePath)) {
        updated = injectBaseline(updated, { primaryHex: toolPrimaryFromPath(filePath) });
        validation = validateToolHtml(updated);
      }

      await fs.writeFile(fullPath, updated, 'utf-8');
      return { success: true, filePath, replacedCount, validation };
    } catch (error) {
      return { error: `Failed to replace in file: ${error.message}` };
    }
  }
};