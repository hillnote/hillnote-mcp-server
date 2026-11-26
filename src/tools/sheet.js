import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import Papa from 'papaparse';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { resolveWorkspace, resolveInsideWorkspace, ensureDirectory, readFileCapped, compareAsDates } from '../utils/helpers.js';
import {
  SHEET_CONFIG_FILENAME,
  SHEET_DATA_FILENAME,
  ROW_ID_REGEX,
  sanitizeColumnId,
  rowsToCsv,
  csvRowsToData,
  splitHnidColumn,
  reconcileCsvColumns,
  columnConfigFromSpec,
  coerceRowValues,
  withExtendedOptions,
} from '../utils/sheetSchema.mjs';

/**
 * Sheet Tools for Hillnote MCP Server
 *
 * A Sheet is a folder containing sheet.json (config) + data.csv — a single
 * CSV-backed dataset with NO per-row markdown files (that's what separates it
 * from a database). data.csv carries a hidden trailing `_hnid` column of row
 * ids; every rewrite here preserves those ids, which is what lets the running
 * app 3-way-merge our edits (live within ~2s if the sheet is open, otherwise
 * on its next open) instead of clobbering.
 */

// ============================================================================
// Utility Functions
// ============================================================================

function normalizePath(filePath) {
  if (!filePath) return filePath;
  return filePath.replace(/\\/g, '/');
}

const mintRowId = () => `r_${crypto.randomUUID()}`;

/**
 * Resolve a sheet folder inside the workspace's documents/ tree.
 * Tolerates a leading "documents/" prefix (agents copy paths around).
 */
function resolveSheetDir(workspacePath, sheetPath) {
  const rel = String(sheetPath || '').replace(/^\/+/, '').replace(/^documents\//, '');
  const fullPath = resolveInsideWorkspace(path.join(workspacePath, 'documents'), rel, 'sheetPath');
  return { fullPath, relPath: normalizePath(path.join('documents', rel)) };
}

export async function getSheetConfig(workspacePath, sheetPath) {
  const { fullPath, relPath } = resolveSheetDir(workspacePath, sheetPath);
  const configPath = path.join(fullPath, SHEET_CONFIG_FILENAME);
  try {
    const content = await fs.readFile(configPath, 'utf-8');
    return { config: JSON.parse(content), fullPath: normalizePath(fullPath), relPath };
  } catch (error) {
    throw new McpError(ErrorCode.InvalidRequest, `Sheet not found at path: ${sheetPath}. Use list_sheets to see available sheets.`);
  }
}

/**
 * Read + parse a sheet's data.csv into { columns, rows, ids, text }.
 * Columns are reconciled against sheet.json (external editors may have
 * added/renamed headers); the hidden _hnid column becomes the ids array.
 */
export async function loadSheet(workspacePath, sheetPath) {
  const { config, fullPath, relPath } = await getSheetConfig(workspacePath, sheetPath);
  const csvPath = path.join(fullPath, SHEET_DATA_FILENAME);

  let text = '';
  try {
    text = await readFileCapped(csvPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw new McpError(ErrorCode.InternalError,
        `Could not read data.csv for "${sheetPath}": ${error.message}. Very large sheets must be edited in Hillnote itself.`);
    }
  }
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);

  const matrix = text.trim()
    ? (Papa.parse(text, { header: false, skipEmptyLines: 'greedy', dynamicTyping: false }).data || [])
    : [];
  const split = splitHnidColumn(
    matrix.length ? matrix[0].map(h => String(h ?? '')) : [],
    matrix.slice(1)
  );
  const reconciled = reconcileCsvColumns(split.headers, config.columns || [], split.matrixRows);
  const data = csvRowsToData(reconciled.orderedColumns, split.matrixRows);
  const ids = data.map((_, i) => (split.rowIds ? split.rowIds[i] : null));

  return {
    config,
    fullPath,
    relPath,
    csvPath,
    text,
    columns: reconciled.columns,
    rows: data.map((rowData, i) => ({ id: ids[i], data: rowData })),
  };
}

// --- filtering / sorting (mirrors the in-app sheet query semantics) ---------

const str = (v) => (v === undefined || v === null ? '' : String(v));

function rowMatchesFilter(rowData, f, columnIds) {
  const col = typeof f?.column === 'string' && columnIds.has(f.column) ? f.column : null;
  if (!col || !f.operator) return true; // skip malformed filters
  const v = rowData[col];
  const val = f.value;
  switch (f.operator) {
    case 'equals':
      if (typeof val === 'boolean') return (v === true || v === 'true') === val;
      if (Array.isArray(v)) return v.some(x => str(x).toLowerCase() === str(val).toLowerCase());
      return str(v).toLowerCase() === str(val).toLowerCase();
    case 'notEquals':
      if (typeof val === 'boolean') return (v === true || v === 'true') !== val;
      if (Array.isArray(v)) return !v.some(x => str(x).toLowerCase() === str(val).toLowerCase());
      return str(v).toLowerCase() !== str(val).toLowerCase();
    case 'contains':
      if (Array.isArray(v)) return v.some(x => str(x).toLowerCase().includes(str(val).toLowerCase()));
      return str(v).toLowerCase().includes(str(val).toLowerCase());
    // A date filter value ("2026-10-01") compares as dates — as numbers both
    // sides coerced to 0 and the filter silently matched nothing (or, for the
    // …OrEqual forms, everything).
    case 'greaterThan': { const d = compareAsDates(v, val); return d === null ? (Number(v) || 0) > (Number(val) || 0) : d > 0; }
    case 'greaterThanOrEqual': { const d = compareAsDates(v, val); return d === null ? (Number(v) || 0) >= (Number(val) || 0) : d >= 0; }
    case 'lessThan': { const d = compareAsDates(v, val); return d === null ? (Number(v) || 0) < (Number(val) || 0) : d < 0; }
    case 'lessThanOrEqual': { const d = compareAsDates(v, val); return d === null ? (Number(v) || 0) <= (Number(val) || 0) : d <= 0; }
    case 'isEmpty': return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
    case 'isNotEmpty': return !(v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0));
    default: return true;
  }
}

function applySheetQuery(rows, columns, { search, filters, sort, limit = 50, offset = 0 }) {
  const columnIds = new Set(columns.map(c => c.id));
  let result = rows;

  if (Array.isArray(filters) && filters.length > 0) {
    result = result.filter(r => filters.every(f => rowMatchesFilter(r.data, f, columnIds)));
  }
  if (search && String(search).trim()) {
    const needle = String(search).trim().toLowerCase();
    result = result.filter(r =>
      columns.some(c => {
        const v = r.data[c.id];
        if (v === undefined || v === null || v === '') return false;
        if (Array.isArray(v)) return v.some(x => str(typeof x === 'object' ? x?.title : x).toLowerCase().includes(needle));
        return str(v).toLowerCase().includes(needle);
      })
    );
  }
  if (sort && typeof sort.column === 'string' && columnIds.has(sort.column)) {
    const col = sort.column;
    const dir = sort.direction === 'desc' ? -1 : 1;
    result = [...result].sort((a, b) => {
      const av = a.data[col];
      const bv = b.data[col];
      const an = Number(av);
      const bn = Number(bv);
      if (Number.isFinite(an) && Number.isFinite(bn)) return (an - bn) * dir;
      return str(av).localeCompare(str(bv)) * dir;
    });
  }

  const totalRows = result.length;
  const clampedLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
  const clampedOffset = Math.max(0, Number(offset) || 0);
  const page = result.slice(clampedOffset, clampedOffset + clampedLimit);
  return { page, totalRows, limit: clampedLimit, offset: clampedOffset };
}

// --- writing -----------------------------------------------------------------

const MAX_WRITE_ATTEMPTS = 3;

/**
 * Read-modify-write data.csv with a concurrent-change guard.
 * mutateFn(rows, sheet) receives [{id, data}] and returns { rows, result }.
 * Before the atomic write we re-read the file: if it changed since our read
 * (the running app flushed, Drive synced), we re-load and re-apply the
 * mutation instead of clobbering. Missing/invalid ids are healed with fresh
 * ones — the trailing _hnid column is always written back.
 */
/**
 * Coerce incoming rows to typed cell values (numbers, booleans, multiselect
 * arrays, ISO dates) and collect option values the sheet's option columns
 * don't have yet (rewriteSheetCsv adds them to sheet.json).
 */
function coerceRowsForSheet(rowObjects, columns) {
  let cols = columns;
  const newOptions = new Map();
  const typed = rowObjects.map((rowObject) => {
    const { row, newOptions: found } = coerceRowValues(rowObject, cols);
    cols = withExtendedOptions(cols, found).columns;
    for (const [key, values] of found) {
      const list = newOptions.get(key) || [];
      for (const value of values) if (!list.includes(value)) list.push(value);
      newOptions.set(key, list);
    }
    return row;
  });
  return { typed, newOptions };
}

async function rewriteSheetCsv(workspacePath, sheetPath, mutateFn) {
  let lastError = null;
  for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
    const sheet = await loadSheet(workspacePath, sheetPath);
    const { rows, result, noop, newOptions } = mutateFn(sheet.rows.map(r => ({ id: r.id, data: { ...r.data } })), sheet);
    if (noop) return { ...result, totalRows: rows.length }; // nothing matched — don't churn the file

    const usedIds = new Set();
    const ids = rows.map(r => {
      const valid = typeof r.id === 'string' && ROW_ID_REGEX.test(r.id) && !usedIds.has(r.id) ? r.id : mintRowId();
      usedIds.add(valid);
      return valid;
    });
    const csv = rowsToCsv(sheet.columns, rows.map(r => r.data), Papa, ids);

    // Concurrent-change guard: bail to a fresh attempt if the file moved
    // underneath us between our read and this write.
    let current = null;
    try {
      current = await fs.readFile(sheet.csvPath, 'utf-8');
      if (current.charCodeAt(0) === 0xFEFF) current = current.slice(1);
    } catch { current = null; }
    if (current !== null && current !== sheet.text) {
      lastError = new McpError(ErrorCode.InternalError,
        'data.csv is being modified concurrently (the app or Drive is writing it). Nothing was written — try again in a few seconds.');
      continue;
    }

    const tempPath = sheet.csvPath + '.tmp.' + Date.now();
    try {
      await fs.writeFile(tempPath, csv, 'utf-8');
      await fs.rename(tempPath, sheet.csvPath);
    } catch (writeError) {
      try { await fs.unlink(tempPath); } catch { /* already gone */ }
      throw new McpError(ErrorCode.InternalError, `Failed to write data.csv: ${writeError.message}. Nothing was saved.`);
    }

    // New option values join their columns (coloured) so the cells render as
    // proper select/multiselect/status chips. Best-effort: the rows are saved.
    if (newOptions && newOptions.size) {
      const ext = withExtendedOptions(sheet.config.columns || [], newOptions);
      if (ext.changed) {
        const configPath = path.join(sheet.fullPath, SHEET_CONFIG_FILENAME);
        const configTemp = configPath + '.tmp.' + Date.now();
        try {
          await fs.writeFile(configTemp, JSON.stringify({ ...sheet.config, columns: ext.columns }, null, 2), 'utf-8');
          await fs.rename(configTemp, configPath);
        } catch {
          try { await fs.unlink(configTemp); } catch { /* already gone */ }
        }
      }
    }
    return { ...result, totalRows: rows.length };
  }
  throw lastError;
}

/** Whitelist row-object keys against the sheet's configured column ids. */
function validateRowKeys(rowObjects, columns, label) {
  const columnIds = new Set(columns.map(c => c.id));
  for (const row of rowObjects) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new McpError(ErrorCode.InvalidRequest, `Each entry in ${label} must be an object keyed by column id.`);
    }
    for (const key of Object.keys(row)) {
      if (!columnIds.has(key)) {
        throw new McpError(ErrorCode.InvalidRequest,
          `Unknown column "${key}" in ${label}. Valid column ids: ${[...columnIds].join(', ')}. Nothing was written.`);
      }
    }
  }
}

// ============================================================================
// Sheet Functions
// ============================================================================

/**
 * The folder name a sheet called `name` is created under — create_sheet and
 * the HTML-tool sheet declarations (html-tool.js) must agree on it.
 */
export function sheetFolderName(name) {
  return String(name ?? '').trim().replace(/[/\\:*?"<>|]/g, '-');
}

/**
 * List every sheet under documents/. `countRows: false` skips reading each
 * data.csv — callers that only need names/paths/columns (the HTML-tool sheet
 * lookup) shouldn't pull every CSV off a cloud-streamed drive.
 * `includeOwner: true` adds `ownerTool` (sheet.json owner.tool) when a sheet
 * has one — the HTML-tool connect path uses it; list_sheets' output is unchanged.
 */
export async function listSheets(workspaceIdOrPath, { countRows = true, includeOwner = false } = {}) {
  const workspace = await resolveWorkspace(workspaceIdOrPath);
  const documentsPath = path.join(workspace.path, 'documents');
  const sheets = [];

  async function scanDirectory(dirPath) {
    let items;
    try {
      items = await fs.readdir(dirPath, { withFileTypes: true });
    } catch { return; }

    // Never descend into a library: a volume keeps the originals it was built
    // from under <Volume>/source/, and an archived sheet there is reference
    // material, not a live workspace sheet.
    if (items.some(i => i.isFile() && i.name === 'library.json')) return;

    const isSheet = items.some(i => i.isFile() && i.name === SHEET_CONFIG_FILENAME);
    if (isSheet) {
      let config = {};
      try {
        config = JSON.parse(await fs.readFile(path.join(dirPath, SHEET_CONFIG_FILENAME), 'utf-8'));
      } catch { /* unreadable config — still list the folder */ }
      let rowCount = null;
      if (countRows) {
        try {
          let text = await readFileCapped(path.join(dirPath, SHEET_DATA_FILENAME));
          if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
          const matrix = text.trim() ? (Papa.parse(text, { header: false, skipEmptyLines: 'greedy' }).data || []) : [];
          rowCount = Math.max(0, matrix.length - 1);
        } catch { /* missing or oversized data.csv */ }
      }
      sheets.push({
        name: config.name || path.basename(dirPath),
        path: normalizePath(path.relative(path.join(workspace.path, 'documents'), dirPath)),
        columns: (config.columns || []).map(c => ({ id: c.id, name: c.name, type: c.type })),
        rowCount,
        ...(includeOwner && typeof config?.owner?.tool === 'string' ? { ownerTool: config.owner.tool } : {}),
      });
      return; // sheets are leaf folders
    }
    for (const item of items) {
      if (item.isDirectory() && !item.name.startsWith('.')) {
        await scanDirectory(path.join(dirPath, item.name));
      }
    }
  }

  await scanDirectory(documentsPath);
  return { sheets, count: sheets.length };
}

async function readSheet(workspaceIdOrPath, sheetPath, options = {}) {
  const workspace = await resolveWorkspace(workspaceIdOrPath);
  const sheet = await loadSheet(workspace.path, sheetPath);
  const { page, totalRows, limit, offset } = applySheetQuery(sheet.rows, sheet.columns, options);

  return {
    sheet: {
      name: sheet.config.name || path.basename(sheet.fullPath),
      path: sheet.relPath,
      columns: sheet.columns,
      views: (sheet.config.views || []).map(v => ({ id: v.id, name: v.name, type: v.type })),
    },
    // id spread LAST so a user column that sanitized to the id "id" (e.g. an
    // imported "ID" header) can never mask the row id
    rows: page.map(r => ({ ...r.data, id: r.id })),
    count: page.length,
    totalRows,
    limit,
    offset,
    hasMore: offset + page.length < totalRows,
  };
}

async function addSheetRows(workspaceIdOrPath, sheetPath, rowObjects) {
  if (!Array.isArray(rowObjects) || rowObjects.length === 0) {
    throw new McpError(ErrorCode.InvalidRequest, 'rows must be a non-empty array of objects keyed by column id.');
  }
  const workspace = await resolveWorkspace(workspaceIdOrPath);

  return rewriteSheetCsv(workspace.path, sheetPath, (rows, sheet) => {
    validateRowKeys(rowObjects, sheet.columns, 'rows');
    const { typed, newOptions } = coerceRowsForSheet(rowObjects, sheet.columns);
    const addedIds = typed.map(() => mintRowId());
    const next = [
      ...rows,
      ...typed.map((data, i) => ({ id: addedIds[i], data })),
    ];
    return {
      rows: next,
      newOptions,
      result: {
        success: true,
        added: rowObjects.length,
        ids: addedIds,
        message: `Added ${rowObjects.length} row(s). If the sheet is open in Hillnote, the change appears within a couple of seconds.`,
      },
    };
  });
}

async function updateSheetRows(workspaceIdOrPath, sheetPath, updates, options = {}) {
  if (!updates || typeof updates !== 'object' || Array.isArray(updates) || Object.keys(updates).length === 0) {
    throw new McpError(ErrorCode.InvalidRequest, 'updates must be an object of { columnId: newValue } pairs.');
  }
  const workspace = await resolveWorkspace(workspaceIdOrPath);

  return rewriteSheetCsv(workspace.path, sheetPath, (rows, sheet) => {
    validateRowKeys([updates], sheet.columns, 'updates');

    let matches;
    if (Array.isArray(options.ids) && options.ids.length > 0) {
      const idSet = new Set(options.ids);
      matches = rows.filter(r => r.id && idSet.has(r.id));
    } else if (options.where && typeof options.where.column === 'string') {
      const columnIds = new Set(sheet.columns.map(c => c.id));
      if (!columnIds.has(options.where.column)) {
        throw new McpError(ErrorCode.InvalidRequest, `Unknown where column: ${options.where.column}. Nothing was written.`);
      }
      const wcol = options.where.column;
      const wval = str(options.where.value).toLowerCase();
      matches = rows.filter(r => {
        const v = r.data[wcol];
        if (Array.isArray(v)) return v.some(x => str(x).toLowerCase() === wval);
        return str(v).toLowerCase() === wval;
      });
    } else {
      throw new McpError(ErrorCode.InvalidRequest, 'Provide options.ids (row ids from read_sheet) or options.where ({ column, value }).');
    }

    const { typed: [typedUpdates], newOptions } = coerceRowsForSheet([updates], sheet.columns);
    for (const row of matches) {
      for (const [key, value] of Object.entries(typedUpdates)) row.data[key] = value;
    }
    return {
      rows,
      newOptions: matches.length ? newOptions : null,
      noop: matches.length === 0,
      result: {
        success: true,
        count: matches.length,
        updatedIds: matches.map(r => r.id),
        message: matches.length === 0
          ? 'No rows matched — nothing was changed.'
          : `Updated ${matches.length} row(s). If the sheet is open in Hillnote, the change appears within a couple of seconds.`,
      },
    };
  });
}

async function deleteSheetRows(workspaceIdOrPath, sheetPath, ids, confirm) {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new McpError(ErrorCode.InvalidRequest, 'ids must be a non-empty array of row ids (from read_sheet).');
  }
  if (confirm !== true) {
    throw new McpError(ErrorCode.InvalidRequest,
      `Deleting ${ids.length} row(s) is permanent. Set confirm: true to proceed. Nothing was deleted.`);
  }
  const workspace = await resolveWorkspace(workspaceIdOrPath);

  return rewriteSheetCsv(workspace.path, sheetPath, (rows) => {
    const idSet = new Set(ids);
    const remaining = rows.filter(r => !(r.id && idSet.has(r.id)));
    const deleted = rows.length - remaining.length;
    const foundIds = new Set(rows.map(r => r.id));
    const notFound = ids.filter(id => !foundIds.has(id));
    return {
      rows: remaining,
      noop: deleted === 0,
      result: {
        success: true,
        deleted,
        ...(notFound.length ? { notFound } : {}),
        message: `Deleted ${deleted} row(s).${notFound.length ? ` ${notFound.length} id(s) were not found.` : ''}`,
      },
    };
  });
}

/**
 * Create a sheet folder (sheet.json + data.csv). `ownerTool` — the
 * workspace-relative folder of the HTML tool that owns this sheet
 * ("resources/html/expense-tracker") — is written into sheet.json as
 * `owner: { tool }`, which lets that tool use the sheet without the
 * user's access prompt. Only add_html_tool / attach_tool_sheet pass it.
 */
export async function createSheet(workspaceIdOrPath, name, columnSpecs = [], rowObjects = [], folderPath = null, ownerTool = null) {
  if (!name || typeof name !== 'string' || !name.trim()) {
    throw new McpError(ErrorCode.InvalidRequest, 'name is required.');
  }
  if (!Array.isArray(columnSpecs) || columnSpecs.length === 0) {
    throw new McpError(ErrorCode.InvalidRequest,
      'columns is required — an array like [{ name: "Customer" }, { name: "MRR", type: "number" }]. The first column is always the title column.');
  }

  const workspace = await resolveWorkspace(workspaceIdOrPath);
  const safeName = sheetFolderName(name);
  const rel = folderPath
    ? `${String(folderPath).replace(/^\/+|\/+$/g, '').replace(/^documents\//, '')}/${safeName}`
    : safeName;
  const fullPath = resolveInsideWorkspace(path.join(workspace.path, 'documents'), rel, 'sheet folder');

  // Overwrite failsafe — never clobber an existing folder
  let exists = false;
  try {
    await fs.access(fullPath);
    exists = true;
  } catch { /* ENOENT — free to create */ }
  if (exists) {
    throw new McpError(ErrorCode.InvalidRequest, `A folder already exists at documents/${rel}. Nothing was created.`);
  }

  // Normalize columns: first is always the title column; ids sanitized + unique
  const usedIds = new Set(['title']);
  const columns = columnSpecs.map((spec, idx) => {
    const colName = String(spec?.name || '').trim() || `Column ${idx + 1}`;
    if (idx === 0) return { id: 'title', name: colName, type: 'title' };
    // Validated type (aliases → supported types) + coloured options, the
    // same shape the app's column editor saves.
    return { id: sanitizeColumnId(colName, usedIds), name: colName, ...columnConfigFromSpec(spec) };
  });

  // Rows may be keyed by column id or name
  const keyToId = new Map();
  for (const c of columns) {
    keyToId.set(c.id.toLowerCase(), c.id);
    keyToId.set(String(c.name).trim().toLowerCase(), c.id);
  }
  const data = (Array.isArray(rowObjects) ? rowObjects : []).map(row => {
    const out = {};
    for (const [key, value] of Object.entries(row || {})) {
      const id = keyToId.get(String(key).trim().toLowerCase());
      if (!id) {
        throw new McpError(ErrorCode.InvalidRequest,
          `Row key "${key}" matches no column. Columns: ${columns.map(c => `${c.id} (${c.name})`).join(', ')}. Nothing was created.`);
      }
      out[id] = value;
    }
    return out;
  });
  // Typed cells; seed values missing from an option column join its options.
  const { typed: typedData, newOptions: seedOptions } = coerceRowsForSheet(data, columns);
  const typedColumns = withExtendedOptions(columns, seedOptions).columns;

  const config = {
    version: 1,
    name: name.trim(),
    columns: typedColumns,
    views: [{ id: 'default', name: 'Table', type: 'table', filters: [], sorts: [] }],
    defaultView: 'default',
    created: new Date().toISOString(),
    ...(ownerTool ? { owner: { tool: normalizePath(String(ownerTool)).replace(/^\/+|\/+$/g, '') } } : {}),
  };
  const ids = typedData.map(() => mintRowId());
  const csv = rowsToCsv(typedColumns, typedData, Papa, ids);

  // The sheet folder itself is made with a NON-recursive mkdir: it fails with
  // EEXIST when a parallel call created it after the check above, so two
  // creates can never both write into one folder.
  await ensureDirectory(path.dirname(fullPath));
  try {
    await fs.mkdir(fullPath);
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw new McpError(ErrorCode.InvalidRequest, `A folder already exists at documents/${rel}. Nothing was created.`);
    }
    throw error;
  }
  // The folder was created exclusively by this call — on a write failure,
  // remove it again so a retry isn't blocked by a half-written sheet.
  try {
    await fs.writeFile(path.join(fullPath, SHEET_CONFIG_FILENAME), JSON.stringify(config, null, 2), 'utf-8');
    await fs.writeFile(path.join(fullPath, SHEET_DATA_FILENAME), csv, 'utf-8');
  } catch (error) {
    await fs.rm(fullPath, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  // Report the folder actually created — resolveInsideWorkspace may have
  // dropped characters from `rel` — so a recorded path always resolves.
  const sheetPath = normalizePath(path.relative(path.join(path.resolve(workspace.path), 'documents'), fullPath));
  return {
    success: true,
    sheetPath,
    name: config.name,
    columns: typedColumns,
    rowCount: data.length,
    message: `Created sheet "${config.name}" with ${data.length} row(s) at documents/${sheetPath}.`,
  };
}

// ============================================================================
// Tool Definitions
// ============================================================================

export const sheetTools = [
  {
    name: 'list_sheets',
    description: 'List all sheets in a workspace. A sheet is a CSV-backed dataset (folder with sheet.json + data.csv) — unlike a database, rows are pure data with no per-row documents. Returns each sheet\'s name, path, columns and row count.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace path or name' }
      },
      required: ['workspace']
    }
  },
  {
    name: 'read_sheet',
    description: 'Read a sheet with optional filtering, sorting and searching. Returns the sheet config (columns with types) and a page of rows, each with a stable "id". Sheets can be LARGE (tens of thousands of rows) — always filter/search and paginate rather than reading everything.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace path or name' },
        sheetPath: { type: 'string', description: 'Path to the sheet folder (relative to documents folder, from list_sheets)' },
        search: { type: 'string', description: 'Search query matched across all columns' },
        filters: {
          type: 'array',
          description: 'Column filters to apply (all must match)',
          items: {
            type: 'object',
            properties: {
              column: { type: 'string', description: 'Column ID to filter on' },
              operator: {
                type: 'string',
                enum: ['equals', 'notEquals', 'contains', 'greaterThan', 'greaterThanOrEqual', 'lessThan', 'lessThanOrEqual', 'isEmpty', 'isNotEmpty'],
                description: 'Filter operator'
              },
              value: { description: 'Filter value' }
            },
            required: ['column', 'operator']
          }
        },
        sort: {
          type: 'object',
          description: 'Sorting configuration',
          properties: {
            column: { type: 'string', description: 'Column ID to sort by' },
            direction: { type: 'string', enum: ['asc', 'desc'], description: 'Sort direction' }
          },
          required: ['column']
        },
        limit: { type: 'number', description: 'Max rows to return (default 50, max 200)' },
        offset: { type: 'number', description: 'Row offset for pagination (default 0)' }
      },
      required: ['workspace', 'sheetPath']
    }
  },
  {
    name: 'add_sheet_rows',
    description: 'Append rows to a sheet. Each row is an object keyed by column id (from read_sheet/list_sheets). Row ids are generated automatically. If the sheet is open in Hillnote the new rows appear within a couple of seconds. Row values: number → a number, checkbox → true/false, date → "YYYY-MM-DD", datetime → ISO 8601, multiselect → an array of strings, select/status → one option (values not yet in the options are added automatically, with a colour).',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace path or name' },
        sheetPath: { type: 'string', description: 'Path to the sheet folder (relative to documents folder)' },
        rows: {
          type: 'array',
          description: 'Rows to add — objects keyed by column id, e.g. [{ "title": "Acme", "mrr": 99 }]',
          items: { type: 'object' }
        }
      },
      required: ['workspace', 'sheetPath', 'rows']
    }
  },
  {
    name: 'update_sheet_rows',
    description: 'Update cells on existing sheet rows. Target rows by id (options.ids, from read_sheet) or by equality match (options.where). updates is an object of { columnId: newValue } applied to every matched row. Row values: number → a number, checkbox → true/false, date → "YYYY-MM-DD", datetime → ISO 8601, multiselect → an array of strings, select/status → one option (values not yet in the options are added automatically, with a colour).',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace path or name' },
        sheetPath: { type: 'string', description: 'Path to the sheet folder (relative to documents folder)' },
        updates: { type: 'object', description: 'Column values to set, keyed by column id, e.g. { "plan": "Pro" }' },
        options: {
          type: 'object',
          description: 'Row targeting — provide ids OR where',
          properties: {
            ids: { type: 'array', items: { type: 'string' }, description: 'Row ids from read_sheet' },
            where: {
              type: 'object',
              properties: {
                column: { type: 'string', description: 'Column ID to match' },
                value: { description: 'Value to match (case-insensitive equality)' }
              },
              required: ['column']
            }
          }
        }
      },
      required: ['workspace', 'sheetPath', 'updates', 'options']
    }
  },
  {
    name: 'delete_sheet_rows',
    description: 'Permanently delete sheet rows by id. Requires confirm: true — deletion cannot be undone (though the app keeps conflict backups of externally-changed CSVs).',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace path or name' },
        sheetPath: { type: 'string', description: 'Path to the sheet folder (relative to documents folder)' },
        ids: { type: 'array', items: { type: 'string' }, description: 'Row ids to delete (from read_sheet)' },
        confirm: { type: 'boolean', description: 'Must be true to actually delete' }
      },
      required: ['workspace', 'sheetPath', 'ids', 'confirm']
    }
  },
  {
    name: 'create_sheet',
    description: 'Create a new sheet (CSV-backed dataset). Provide columns — the FIRST column is always the title column; others take a type: text, number, checkbox, date, datetime, email, url, select, multiselect, status, location, image. Optionally seed initial rows (keyed by column id or name). Fails if the folder already exists. For datasets where each row needs its own notes/page, create a database instead. Row values: number → a number, checkbox → true/false, date → "YYYY-MM-DD", datetime → ISO 8601, multiselect → an array of strings, select/status → one option (values not yet in the options are added automatically, with a colour).',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace path or name' },
        name: { type: 'string', description: 'Sheet name (also the folder name)' },
        columns: {
          type: 'array',
          description: 'Column definitions in order; first is the title column. e.g. [{ "name": "Customer" }, { "name": "MRR", "type": "number" }, { "name": "Plan", "type": "select", "options": ["Free", "Pro"] }]',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Column display name' },
              type: { type: 'string', description: 'Column type (default text); ignored for the first (title) column' },
              options: { type: 'array', items: { type: 'string' }, description: 'Options for select/multiselect/status columns — strings, each shown as a coloured chip (values used later are added automatically)' }
            },
            required: ['name']
          }
        },
        rows: { type: 'array', description: 'Optional initial rows — objects keyed by column id or name', items: { type: 'object' } },
        folderPath: { type: 'string', description: 'Optional parent folder (relative to documents folder)' }
      },
      required: ['workspace', 'name', 'columns']
    }
  }
];

// ============================================================================
// Tool Handlers
// ============================================================================

export const sheetHandlers = {
  // countRows:false is an internal fast path (not in the schema) for the CLI's
  // `tool create/attach-sheet --dry-run`, which only needs names and paths.
  list_sheets: async (args) => listSheets(args.workspace, { countRows: args.countRows !== false }),

  read_sheet: async (args) => readSheet(args.workspace, args.sheetPath, {
    search: args.search,
    filters: args.filters,
    sort: args.sort,
    limit: args.limit,
    offset: args.offset,
  }),

  add_sheet_rows: async (args) => addSheetRows(args.workspace, args.sheetPath, args.rows),

  update_sheet_rows: async (args) => updateSheetRows(args.workspace, args.sheetPath, args.updates, args.options || {}),

  delete_sheet_rows: async (args) => deleteSheetRows(args.workspace, args.sheetPath, args.ids, args.confirm),

  create_sheet: async (args) => createSheet(args.workspace, args.name, args.columns, args.rows || [], args.folderPath || null),
};
