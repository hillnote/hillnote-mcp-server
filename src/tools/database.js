import fs from 'fs/promises';
import path from 'path';
import matter from 'gray-matter';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { resolveWorkspace, ensureDirectory, resolveInsideWorkspace, moveToTrash, makeTrashStamp, sanitizeFileNameBase, isSameFile, compareAsDates, isEncryptedContent } from '../utils/helpers.js';

/**
 * Database Tools for Hillnote MCP Server
 *
 * Provides CRUD operations for databases, rows, columns, and views.
 * Databases are folders containing markdown files (rows) and a database.json config file.
 */

// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Normalize path separators to forward slashes
 */
function normalizePath(filePath) {
  if (!filePath) return filePath;
  return filePath.replace(/\\/g, '/');
}

/**
 * A row's file name. The file name IS the row's title — in the app and here —
 * so it keeps the title as given (only characters a filesystem cannot hold are
 * dropped), exactly as the app's database view names the rows it creates. It
 * used to be a lowercase slug: a row added as "Beta announcement email" came
 * back, and showed on the user's board, as "beta-announcement-email".
 */
function generateSafeFileName(title) {
  return `${sanitizeFileNameBase(title)}.md`;
}

/**
 * Parse YAML frontmatter from markdown content
 */
function parseMarkdownWithFrontmatter(content) {
  // A password-protected row: no readable properties or body, and never
  // rewritten (frontmatter above the envelope would break the encryption).
  if (isEncryptedContent(content)) return { frontmatter: {}, content: '', encrypted: true };
  try {
    const { data: frontmatter, content: body } = matter(content);
    return { frontmatter, content: body };
  } catch (error) {
    return { frontmatter: {}, content: content || '' };
  }
}

/**
 * Stringify markdown with YAML frontmatter
 */
function stringifyMarkdownWithFrontmatter(frontmatter, content) {
  if (!frontmatter || Object.keys(frontmatter).length === 0) {
    return content;
  }
  return matter.stringify(content, frontmatter);
}

/**
 * Find all databases in a workspace
 */
async function findDatabases(workspacePath) {
  const databases = [];
  const documentsPath = path.join(workspacePath, 'documents');

  async function scanDirectory(dirPath, relativePath = '') {
    try {
      const items = await fs.readdir(dirPath, { withFileTypes: true });

      for (const item of items) {
        // Dot-folders are hidden everywhere in Hillnote (the app's own listings
        // and the sheet scan skip them): a backup such as
        // `.stray-documents-backup/` is not a live database, and listing it
        // sends an agent to edit the backup.
        if (item.isDirectory() && !item.name.startsWith('.')) {
          const subDirPath = path.join(dirPath, item.name);
          const configPath = path.join(subDirPath, 'database.json');

          try {
            await fs.access(configPath);
            // This is a database folder
            const configContent = await fs.readFile(configPath, 'utf-8');
            const config = JSON.parse(configContent);

            databases.push({
              name: config.name || item.name,
              path: normalizePath(path.join(relativePath, item.name)),
              fullPath: normalizePath(subDirPath),
              columns: config.columns || [],
              views: config.views || [],
              defaultView: config.defaultView || 'default'
            });
          } catch {
            // Not a database folder — recurse, but never into a library: a
            // volume keeps the originals it was built from under
            // <Volume>/source/, and an archived database there is reference
            // material, not a live workspace database.
            let isLibrary = false;
            try { await fs.access(path.join(subDirPath, 'library.json')); isLibrary = true; } catch { /* not a library */ }
            if (!isLibrary) await scanDirectory(subDirPath, path.join(relativePath, item.name));
          }
        }
      }
    } catch (error) {
      // Directory doesn't exist or can't be read
    }
  }

  await scanDirectory(documentsPath);
  return databases;
}

/**
 * Get database config by path
 */
async function getDatabaseConfig(workspacePath, databasePath) {
  // Confine to the workspace's documents/ tree — never honor absolute paths or
  // `..` escapes from the AI-supplied databasePath.
  const rel = String(databasePath || '').replace(/^\/+/, '');
  const fullPath = resolveInsideWorkspace(path.join(workspacePath, 'documents'), rel, 'databasePath');

  const configPath = path.join(fullPath, 'database.json');

  try {
    const content = await fs.readFile(configPath, 'utf-8');
    return { config: JSON.parse(content), fullPath: normalizePath(fullPath) };
  } catch (error) {
    throw new McpError(ErrorCode.InvalidRequest, `Database not found at path: ${databasePath}`);
  }
}

/**
 * Save database config
 */
async function saveDatabaseConfig(databaseFullPath, config) {
  const configPath = path.join(databaseFullPath, 'database.json');
  await fs.writeFile(configPath, JSON.stringify(config, null, 2));
}

/**
 * Get all rows from a database
 */
async function getDatabaseRows(databaseFullPath, { includeContent = false } = {}) {
  const rows = [];

  try {
    const items = await fs.readdir(databaseFullPath, { withFileTypes: true });

    for (const item of items) {
      if (item.isFile() && item.name.endsWith('.md') && item.name !== 'database.json') {
        const filePath = path.join(databaseFullPath, item.name);
        const content = await fs.readFile(filePath, 'utf-8');
        const { frontmatter, content: bodyContent, encrypted } = parseMarkdownWithFrontmatter(content);

        // Use filename (without .md) as the title
        const title = item.name.replace('.md', '');

        rows.push({
          id: normalizePath(filePath),
          filePath: normalizePath(filePath),
          fileName: item.name,
          ...frontmatter,
          // After the spread on purpose: the app writes a `title:` key when it
          // creates a row and does not update it on rename, so a YAML title can
          // be stale. The file name is the title everywhere in the app.
          title,
          _contentPreview: bodyContent.substring(0, 200),
          // The whole body, on request. Row files created by add_rows are not
          // in the document registry until the app rescans, so read_document
          // cannot reach them — this is how a caller reads a fresh row in full.
          ...(includeContent ? { _content: bodyContent } : {}),
          ...(encrypted ? { _encrypted: true, _note: 'Password-protected: its properties and content are encrypted. Only the Hillnote app can open it, with the password.' } : {})
        });
      }
    }
  } catch (error) {
    throw new McpError(ErrorCode.InternalError, `Failed to read database rows: ${error.message}`);
  }

  return rows;
}

/**
 * Count a database's rows from the directory listing alone — the same number
 * getDatabaseRows().length yields (every `.md` file is a row) without reading
 * and parsing each file, which matters on cloud-streamed workspaces.
 */
async function countDatabaseRows(databaseFullPath) {
  try {
    const items = await fs.readdir(databaseFullPath, { withFileTypes: true });
    return items.filter(item => item.isFile() && item.name.endsWith('.md')).length;
  } catch (error) {
    throw new McpError(ErrorCode.InternalError, `Failed to read database rows: ${error.message}`);
  }
}

// ============================================================================
// Database Management Functions
// ============================================================================

/**
 * Create a new database
 */
export async function createDatabase(workspaceIdOrPath, name, columns = [], folderPath = null, views = null, defaultView = null) {
  try {
    const workspace = await resolveWorkspace(workspaceIdOrPath);

    // Determine the database path — confine folderPath + name to documents/.
    const docsRoot = path.join(workspace.path, 'documents');
    const basePath = folderPath
      ? resolveInsideWorkspace(docsRoot, `${String(folderPath).replace(/^\/+/, '')}/${name}`, 'database path')
      : resolveInsideWorkspace(docsRoot, String(name), 'database name');

    // Check if database already exists
    try {
      await fs.access(path.join(basePath, 'database.json'));
      throw new McpError(ErrorCode.InvalidRequest, `Database "${name}" already exists at this path`);
    } catch (error) {
      if (error instanceof McpError) throw error;
      // Database doesn't exist, proceed
    }

    // Adoption failsafe: a database.json dropped into a folder that already
    // holds documents silently turns every one of them into a row — a later
    // add_column default rewrites their frontmatter, and delete_database takes
    // them all with it. Only an absent or empty folder may become a database.
    let existingEntries = [];
    try {
      existingEntries = (await fs.readdir(basePath)).filter(entry => !entry.startsWith('.'));
    } catch { /* no such folder — free to create */ }
    if (existingEntries.length > 0) {
      throw new McpError(ErrorCode.InvalidRequest, `A folder named "${name}" already exists at this path and holds ${existingEntries.length} item(s). Creating a database there would turn its documents into rows. Nothing was created. Pick a different name or folderPath.`);
    }

    // Create database directory
    await ensureDirectory(basePath);

    // Create default columns if none provided
    const defaultColumns = columns.length > 0 ? columns : [
      { id: 'title', name: 'Title', type: 'title' },
      { id: 'status', name: 'Status', type: 'select', options: ['Todo', 'In Progress', 'Done'] },
      { id: 'tags', name: 'Tags', type: 'multiselect', options: [] }
    ];

    // Create default config
    const configViews = views && views.length > 0 ? views : [
      { id: 'default', name: 'All Items', type: 'table', filters: [], sorts: [] }
    ];

    const config = {
      name,
      columns: defaultColumns,
      views: configViews,
      defaultView: defaultView || configViews[0].id,
      created: new Date().toISOString()
    };

    // Write config file
    await saveDatabaseConfig(basePath, config);

    return {
      success: true,
      database: {
        name,
        path: normalizePath(folderPath ? path.join(folderPath, name) : name),
        fullPath: normalizePath(basePath),
        columns: defaultColumns,
        views: config.views
      },
      message: `Database "${name}" created successfully`
    };
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw new McpError(ErrorCode.InternalError, `Failed to create database: ${error.message}`);
  }
}

/**
 * Read a database with optional filtering, sorting, and searching
 */
export async function readDatabase(workspaceIdOrPath, databasePath, options = {}) {
  try {
    const workspace = await resolveWorkspace(workspaceIdOrPath);
    const { config, fullPath } = await getDatabaseConfig(workspace.path, databasePath);

    // Schema-only read: columns, views and a row count, without reading any
    // row file. Callers that only need the schema (validating a write, showing
    // the columns) should not pay for every row.
    if (options.includeRows === false) {
      return {
        database: {
          name: config.name,
          path: databasePath,
          columns: config.columns,
          views: config.views
        },
        rows: [],
        totalCount: await countDatabaseRows(fullPath),
        rowsOmitted: true
      };
    }

    let rows = await getDatabaseRows(fullPath, { includeContent: options.includeContent === true });

    // Apply search filter
    if (options.search) {
      const query = options.search.toLowerCase();
      rows = rows.filter(row =>
        row.title?.toLowerCase().includes(query) ||
        Object.values(row).some(v =>
          typeof v === 'string' && v.toLowerCase().includes(query)
        )
      );
    }

    // Apply column filters
    if (options.filters && Array.isArray(options.filters)) {
      for (const filter of options.filters) {
        rows = rows.filter(row => {
          const value = row[filter.column];
          const filterValue = filter.value;

          // A multiselect cell is an array: "tags equals beta" means "has the
          // tag beta". Compared as one joined string it only ever matched rows
          // with exactly one tag.
          const wanted = String(filterValue || '').toLowerCase();
          const hasItem = Array.isArray(value) ? value.some(item => String(item ?? '').toLowerCase() === wanted) : null;
          // A date filter value ("2026-10-01") compares as dates; as numbers it
          // was NaN on both sides and silently matched nothing.
          const byDate = compareAsDates(value, filterValue);

          switch (filter.operator) {
            case 'equals':
              if (typeof value === 'boolean') return value === filterValue;
              if (hasItem !== null) return hasItem;
              return String(value || '').toLowerCase() === wanted;
            case 'notEquals':
              if (typeof value === 'boolean') return value !== filterValue;
              if (hasItem !== null) return !hasItem;
              return String(value || '').toLowerCase() !== wanted;
            case 'contains':
              return String(value || '').toLowerCase().includes(wanted);
            case 'notContains':
              return !String(value || '').toLowerCase().includes(wanted);
            case 'greaterThan':
              return byDate === null ? Number(value) > Number(filterValue) : byDate > 0;
            case 'lessThan':
              return byDate === null ? Number(value) < Number(filterValue) : byDate < 0;
            case 'isEmpty':
              return value === null || value === undefined || value === '';
            case 'isNotEmpty':
              return value !== null && value !== undefined && value !== '';
            default:
              return true;
          }
        });
      }
    }

    // Apply sorting
    if (options.sort) {
      const { column, direction = 'asc' } = options.sort;
      rows.sort((a, b) => {
        const aVal = a[column] ?? '';
        const bVal = b[column] ?? '';

        if (typeof aVal === 'number' && typeof bVal === 'number') {
          return direction === 'asc' ? aVal - bVal : bVal - aVal;
        }

        const comparison = String(aVal).localeCompare(String(bVal));
        return direction === 'asc' ? comparison : -comparison;
      });
    }

    // Apply view if specified
    if (options.viewId && config.views) {
      const view = config.views.find(v => v.id === options.viewId);
      if (view) {
        // Apply view filters (if not already filtered)
        if (!options.filters && view.filters?.length > 0) {
          for (const filter of view.filters) {
            rows = rows.filter(row => {
              const value = row[filter.column];
              const filterValue = filter.value;

              switch (filter.operator) {
                case 'equals':
                  return String(value || '').toLowerCase() === String(filterValue || '').toLowerCase();
                case 'contains':
                  return String(value || '').toLowerCase().includes(String(filterValue || '').toLowerCase());
                default:
                  return true;
              }
            });
          }
        }

        // Apply view sorts (if not already sorted)
        if (!options.sort && view.sorts?.length > 0) {
          const sort = view.sorts[0];
          rows.sort((a, b) => {
            const aVal = a[sort.column] ?? '';
            const bVal = b[sort.column] ?? '';
            const comparison = String(aVal).localeCompare(String(bVal));
            return sort.direction === 'asc' ? comparison : -comparison;
          });
        }
      }
    }

    // Apply limit
    if (options.limit && typeof options.limit === 'number') {
      rows = rows.slice(0, options.limit);
    }

    return {
      database: {
        name: config.name,
        path: databasePath,
        columns: config.columns,
        views: config.views
      },
      rows,
      totalCount: rows.length
    };
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw new McpError(ErrorCode.InternalError, `Failed to read database: ${error.message}`);
  }
}

/**
 * List all databases in a workspace
 */
export async function listDatabases(workspaceIdOrPath) {
  try {
    const workspace = await resolveWorkspace(workspaceIdOrPath);
    const databases = await findDatabases(workspace.path);

    // Get row counts for each database — from the directory listing, not by
    // reading and parsing every row file of every database.
    const databasesWithCounts = await Promise.all(
      databases.map(async (db) => ({
        ...db,
        rowCount: await countDatabaseRows(db.fullPath)
      }))
    );

    return {
      workspace: workspace.name,
      databases: databasesWithCounts,
      count: databasesWithCounts.length
    };
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw new McpError(ErrorCode.InternalError, `Failed to list databases: ${error.message}`);
  }
}

/**
 * Delete a database
 */
export async function deleteDatabase(workspaceIdOrPath, databasePath, confirm = false, { permanent = false } = {}) {
  try {
    const workspace = await resolveWorkspace(workspaceIdOrPath);
    const { config, fullPath } = await getDatabaseConfig(workspace.path, databasePath);

    // Blast-radius failsafe: this removes the whole folder — config, views,
    // and every row. Require an explicit opt-in.
    if (confirm !== true) {
      const rowCount = (await getDatabaseRows(fullPath)).length;
      throw new McpError(ErrorCode.InvalidParams, `This deletes the database "${config?.name || databasePath}" including all ${rowCount} row(s) and its views${permanent === true ? ' PERMANENTLY' : ' (moved to the workspace trash)'}. Nothing was deleted. If this is really intended, retry with confirm: true.`);
    }

    // Recoverable by default: move the whole folder to the workspace trash.
    let trashPath = null;
    if (permanent === true) {
      await fs.rm(fullPath, { recursive: true, force: true });
    } else {
      trashPath = await moveToTrash(workspace.path, fullPath, { kind: 'database' });
    }

    return {
      success: true,
      ...(trashPath ? { trashPath } : {}),
      message: trashPath
        ? `Database at "${databasePath}" moved to the workspace trash at "${trashPath}". Restore it with restore_from_trash (path: "documents/${normalizePath(databasePath).replace(/^documents\//, '')}").`
        : `Database at "${databasePath}" permanently deleted`
    };
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw new McpError(ErrorCode.InternalError, `Failed to delete database: ${error.message}`);
  }
}

// ============================================================================
// Row Operations
// ============================================================================

// ============================================================================
// Write guards — agents send malformed row commands; block them BEFORE any
// file is touched and reply with mediation (what was wrong, what's valid,
// how to retry) instead of silently doing the wrong thing.
// ============================================================================

// Fields that are not columns but are always legal on a row payload
const ROW_RESERVED_FIELDS = new Set(['title', '_content']);

/**
 * Validate field keys/values against the database's column config.
 * Returns human-readable problems (empty array = valid).
 */
function validateRowFields(config, obj, label) {
  const problems = [];
  const columns = config?.columns || [];
  const byId = new Map(columns.map(c => [c.id, c]));
  const byName = new Map(columns.map(c => [String(c.name || '').toLowerCase(), c]));
  const validIds = columns.map(c => `"${c.id}" (${c.name})`).join(', ') || 'none';

  for (const [key, value] of Object.entries(obj || {})) {
    // title/_content are always legal; underscore keys are internal metadata
    // (e.g. _emoji) that agents legitimately echo back from read_database.
    if (ROW_RESERVED_FIELDS.has(key) || key.startsWith('_')) continue;
    const col = byId.get(key);
    if (!col) {
      const named = byName.get(key.toLowerCase());
      problems.push(named
        ? `${label} key "${key}" looks like a column NAME — use the column id "${named.id}" instead.`
        : `${label} key "${key}" is not a column in this database. Valid column ids: ${validIds}.`);
      continue;
    }
    // Option-constrained columns: an out-of-list value strands the row in a
    // phantom kanban column / unfilterable state.
    const hasOptions = Array.isArray(col.options) && col.options.length > 0;
    if (hasOptions && (col.type === 'select' || col.type === 'status')) {
      if (value !== '' && value !== null && value !== undefined && !col.options.includes(value)) {
        problems.push(`${label} value ${JSON.stringify(value)} is not a valid option for column "${col.id}". Valid options: ${col.options.map(o => JSON.stringify(o)).join(', ')}.`);
      }
    }
    if (hasOptions && col.type === 'multiselect' && Array.isArray(value)) {
      for (const v of value) {
        if (!col.options.includes(v)) {
          problems.push(`${label} value ${JSON.stringify(v)} is not a valid option for column "${col.id}". Valid options: ${col.options.map(o => JSON.stringify(o)).join(', ')}.`);
        }
      }
    }
  }
  return problems;
}

function describeRows(rows, max = 10) {
  const sample = rows.slice(0, max).map(r => `- "${r.title}" (id: ${r.id})`).join('\n');
  return rows.length > max ? `${sample}\n… and ${rows.length - max} more` : sample;
}

/**
 * Resolve which rows an update/delete targets, with failsafes:
 * - ids must be a non-empty array and EVERY id must match (all-or-nothing)
 * - where must be a non-empty object (an empty where would match every row)
 *   with keys validated against columns
 * - zero matches is an error carrying the row listing, not a silent no-op
 */
function resolveTargetRows(rows, options, config, action) {
  if (options.ids !== undefined) {
    if (!Array.isArray(options.ids) || options.ids.length === 0) {
      throw new McpError(ErrorCode.InvalidParams, `"ids" must be a non-empty array of row ids (file paths). Use read_database to list rows and their ids. Nothing was ${action}.`);
    }
    const matched = rows.filter(r => options.ids.includes(r.id) || options.ids.includes(r.filePath));
    const matchedKeys = new Set();
    for (const r of matched) { matchedKeys.add(r.id); matchedKeys.add(r.filePath); }
    const missing = options.ids.filter(id => !matchedKeys.has(id));
    if (missing.length > 0) {
      throw new McpError(ErrorCode.InvalidParams, `${missing.length} of the provided ids matched no row: ${missing.map(m => `"${m}"`).join(', ')}. Nothing was ${action} (all-or-nothing). Rows in this database:\n${describeRows(rows)}`);
    }
    return matched;
  }
  if (options.where !== undefined) {
    if (typeof options.where !== 'object' || options.where === null || Array.isArray(options.where) || Object.keys(options.where).length === 0) {
      throw new McpError(ErrorCode.InvalidParams, `"where" must be a non-empty object of {columnId: value}. An empty where would match EVERY row, so it is blocked — pass ids for specific rows. Nothing was ${action}.`);
    }
    const whereProblems = validateRowFields(config, options.where, 'where');
    if (whereProblems.length > 0) {
      throw new McpError(ErrorCode.InvalidParams, `Blocked before any change: ${whereProblems.join(' ')} Nothing was ${action}.`);
    }
    const matched = rows.filter(row => Object.entries(options.where).every(([key, value]) => row[key] === value));
    if (matched.length === 0) {
      throw new McpError(ErrorCode.InvalidParams, `No rows matched where ${JSON.stringify(options.where)} — check the exact value (matching is case-sensitive). Nothing was ${action}. Rows in this database:\n${describeRows(rows)}`);
    }
    return matched;
  }
  throw new McpError(ErrorCode.InvalidParams, `Must provide either "ids" or "where" criteria. Nothing was ${action}.`);
}

/**
 * Add one or more rows to a database
 */
export async function addRows(workspaceIdOrPath, databasePath, rows) {
  try {
    const workspace = await resolveWorkspace(workspaceIdOrPath);
    const { config, fullPath } = await getDatabaseConfig(workspace.path, databasePath);

    const rowsArray = Array.isArray(rows) ? rows : [rows];
    if (rowsArray.length === 0) {
      throw new McpError(ErrorCode.InvalidParams, '"rows" must contain at least one row object. No rows were added.');
    }
    // Validate every row BEFORE writing anything — all-or-nothing.
    const addProblems = [];
    rowsArray.forEach((rowData, idx) => {
      if (!rowData || typeof rowData !== 'object' || Array.isArray(rowData)) {
        addProblems.push(`rows[${idx}] must be an object of {columnId: value}.`);
        return;
      }
      addProblems.push(...validateRowFields(config, rowData, `rows[${idx}]`));
    });
    if (addProblems.length > 0) {
      throw new McpError(ErrorCode.InvalidParams, `Blocked before any change: ${addProblems.join(' ')} No rows were added.`);
    }

    const addedRows = [];

    for (const rowData of rowsArray) {
      const title = rowData.title || 'Untitled';
      const fileName = generateSafeFileName(title);

      // Check if file already exists
      let uniqueFileName = fileName;
      let counter = 2;
      while (true) {
        try {
          await fs.access(path.join(fullPath, uniqueFileName));
          // File exists, generate a new name — "Foo 2", "Foo 3", as the app does
          const baseName = fileName.replace(/\.md$/, '');
          uniqueFileName = `${baseName} ${counter}.md`;
          counter++;
        } catch {
          // File doesn't exist, use this name
          break;
        }
      }

      const filePath = path.join(fullPath, uniqueFileName);

      // Prepare frontmatter (exclude title, it's the filename)
      const frontmatter = { ...rowData };
      delete frontmatter.title;

      // Create content with frontmatter
      const bodyContent = rowData._content || `# ${title}\n\n`;
      delete frontmatter._content;

      const content = stringifyMarkdownWithFrontmatter(frontmatter, bodyContent);

      // Write the file
      await fs.writeFile(filePath, content);

      addedRows.push({
        id: normalizePath(filePath),
        filePath: normalizePath(filePath),
        fileName: uniqueFileName,
        ...frontmatter,
        // What the row is called now: its file name (a duplicate title gets " 2").
        title: uniqueFileName.replace(/\.md$/, '')
      });
    }

    return {
      success: true,
      addedRows,
      count: addedRows.length,
      message: `Added ${addedRows.length} row(s) to database`
    };
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw new McpError(ErrorCode.InternalError, `Failed to add rows: ${error.message}`);
  }
}

/**
 * Update rows by ID or matching criteria
 */
export async function updateRows(workspaceIdOrPath, databasePath, updates, options = {}) {
  try {
    const workspace = await resolveWorkspace(workspaceIdOrPath);
    const { config, fullPath } = await getDatabaseConfig(workspace.path, databasePath);

    // Validate the payload before touching anything.
    if (!updates || typeof updates !== 'object' || Array.isArray(updates) || Object.keys(updates).length === 0) {
      throw new McpError(ErrorCode.InvalidParams, '"updates" must be a non-empty object of {columnId: value}. Nothing was updated.');
    }
    if (updates.title !== undefined && (typeof updates.title !== 'string' || !updates.title.trim())) {
      throw new McpError(ErrorCode.InvalidParams, '"updates.title" must be a non-empty string. Nothing was updated.');
    }
    const updateProblems = validateRowFields(config, updates, 'updates');
    if (updateProblems.length > 0) {
      throw new McpError(ErrorCode.InvalidParams, `Blocked before any change: ${updateProblems.join(' ')} Nothing was updated.`);
    }

    const rows = await getDatabaseRows(fullPath);
    const updatedRows = [];

    const rowsToUpdate = resolveTargetRows(rows, options, config, 'updated');

    // Multi-row failsafes: renames must target exactly one row (several rows
    // renamed to the same title would overwrite each other's files), and any
    // other multi-row change needs an explicit allowMultiple opt-in so one
    // loose `where` can't silently move a stack of cards.
    if (rowsToUpdate.length > 1) {
      if (updates.title !== undefined) {
        throw new McpError(ErrorCode.InvalidParams, `Refusing to rename ${rowsToUpdate.length} rows to the same title "${updates.title}" — they would overwrite each other. Nothing was updated. Matched rows:\n${describeRows(rowsToUpdate)}\nRetry with ids containing exactly one row id.`);
      }
      if (options.allowMultiple !== true) {
        throw new McpError(ErrorCode.InvalidParams, `This would update ${rowsToUpdate.length} rows at once. Nothing was updated. Matched rows:\n${describeRows(rowsToUpdate)}\nTo change ONE row, retry with its id in ids. If updating all of these is intentional, retry with allowMultiple: true.`);
      }
    }

    // Password-protected rows can't be rewritten without breaking their
    // encryption — refuse before touching any row.
    const lockedRows = rowsToUpdate.filter(r => r._encrypted);
    if (lockedRows.length > 0) {
      throw new McpError(ErrorCode.InvalidRequest, `${lockedRows.length === 1 ? 'This row is' : `${lockedRows.length} of these rows are`} password-protected, so ${lockedRows.length === 1 ? 'it' : 'they'} can't be edited here. Nothing was updated. Ask the user to unlock ${lockedRows.length === 1 ? 'it' : 'them'} in the Hillnote app and make the change there:\n${describeRows(lockedRows)}`);
    }

    for (const row of rowsToUpdate) {
      // Read current file content
      const content = await fs.readFile(row.filePath, 'utf-8');
      const { frontmatter, content: bodyContent } = parseMarkdownWithFrontmatter(content);

      // `title` and `_content` are not frontmatter: the title is the file
      // name, the content is the body.
      const { title: requestedTitle, _content: newBody, ...fieldUpdates } = updates;
      const newFrontmatter = { ...frontmatter, ...fieldUpdates };
      delete newFrontmatter._content;
      // The app writes a `title:` key when it creates a row. Keep one that is
      // there in step with a rename; never add one, never drop one.
      if (requestedTitle !== undefined && 'title' in newFrontmatter) newFrontmatter.title = requestedTitle;
      const newContent = stringifyMarkdownWithFrontmatter(newFrontmatter, newBody || bodyContent);

      // A title change is a file rename.
      let finalPath = row.filePath;
      if (requestedTitle && requestedTitle !== row.title) {
        const newFilePath = normalizePath(path.join(fullPath, generateSafeFileName(requestedTitle)));
        if (newFilePath !== normalizePath(row.filePath)) {
          // Collision failsafe: renaming onto an existing file would silently
          // destroy that other row. A change of letter case only finds this
          // row's OWN file on a case-insensitive disk — not a collision.
          let targetExists = false;
          try { await fs.access(newFilePath); targetExists = true; } catch { /* free */ }
          if (targetExists && !(await isSameFile(newFilePath, row.filePath))) {
            throw new McpError(ErrorCode.InvalidParams, `Cannot rename "${row.title}" to "${requestedTitle}" — another row already uses that file name (${newFilePath}). Nothing was updated. Pick a different title or update the other row instead.`);
          }
          finalPath = newFilePath;
        }
        // else: the new title names the file this row already has (only
        // characters a file name cannot hold differ) — a plain update. This
        // used to write the file and then unlink "the old one", which was the
        // same file: the row was destroyed and the call reported success.
      }

      // Write in place, then rename: nothing is ever deleted, so no failure
      // between the two steps can lose the row.
      await fs.writeFile(row.filePath, newContent);
      if (finalPath !== row.filePath) await fs.rename(row.filePath, finalPath);

      updatedRows.push({
        id: normalizePath(finalPath),
        filePath: normalizePath(finalPath),
        ...newFrontmatter,
        title: path.basename(finalPath).replace(/\.md$/, '')
      });
    }

    return {
      success: true,
      updatedRows,
      count: updatedRows.length,
      message: `Updated ${updatedRows.length} row(s)`
    };
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw new McpError(ErrorCode.InternalError, `Failed to update rows: ${error.message}`);
  }
}

/**
 * Delete rows by ID or matching criteria
 */
export async function deleteRows(workspaceIdOrPath, databasePath, options = {}) {
  try {
    const workspace = await resolveWorkspace(workspaceIdOrPath);
    const { config, fullPath } = await getDatabaseConfig(workspace.path, databasePath);

    const rows = await getDatabaseRows(fullPath);
    const deletedRows = [];

    const rowsToDelete = resolveTargetRows(rows, options, config, 'deleted');

    // Deleting several rows from one command needs an explicit opt-in —
    // a loose `where` must never silently clear half a board.
    if (rowsToDelete.length > 1 && options.allowMultiple !== true) {
      throw new McpError(ErrorCode.InvalidParams, `This would delete ${rowsToDelete.length} rows at once. Nothing was deleted. Matched rows:\n${describeRows(rowsToDelete)}\nTo delete ONE row, retry with its id in ids. If deleting all of these is intentional, retry with allowMultiple: true.`);
    }

    // Recoverable by default: rows go to the workspace trash under ONE
    // timestamp, so restoring a multi-row delete is moving one folder back.
    const stamp = makeTrashStamp();
    for (const row of rowsToDelete) {
      let trashPath = null;
      if (options.permanent === true) {
        await fs.unlink(row.filePath);
      } else {
        trashPath = await moveToTrash(workspace.path, row.filePath, { stamp, kind: 'row' });
      }
      deletedRows.push({
        id: row.id,
        title: row.title,
        ...(trashPath ? { trashPath } : {})
      });
    }

    return {
      success: true,
      deletedRows,
      count: deletedRows.length,
      message: options.permanent === true
        ? `Permanently deleted ${deletedRows.length} row(s)`
        : `Moved ${deletedRows.length} row(s) to the workspace trash (.hillnote/trash/${stamp}/). Restore a row with restore_from_trash (path: the row's original path, or its title).`
    };
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw new McpError(ErrorCode.InternalError, `Failed to delete rows: ${error.message}`);
  }
}

// ============================================================================
// Column Operations
// ============================================================================

/**
 * Add a column to a database
 */
export async function addColumn(workspaceIdOrPath, databasePath, column, defaultValue = null) {
  try {
    const workspace = await resolveWorkspace(workspaceIdOrPath);
    const { config, fullPath } = await getDatabaseConfig(workspace.path, databasePath);

    // Check if column already exists
    if (config.columns.some(c => c.id === column.id)) {
      throw new McpError(ErrorCode.InvalidRequest, `Column "${column.id}" already exists`);
    }

    // Add column to config
    config.columns.push(column);
    await saveDatabaseConfig(fullPath, config);

    // If defaultValue is provided, update all existing rows
    if (defaultValue !== null && defaultValue !== undefined) {
      const rows = await getDatabaseRows(fullPath);

      for (const row of rows) {
        const content = await fs.readFile(row.filePath, 'utf-8');
        const { frontmatter, content: bodyContent, encrypted } = parseMarkdownWithFrontmatter(content);
        if (encrypted) continue; // password-protected: left as it is

        // Add the default value to frontmatter
        frontmatter[column.id] = defaultValue;

        const newContent = stringifyMarkdownWithFrontmatter(frontmatter, bodyContent);
        await fs.writeFile(row.filePath, newContent);
      }
    }

    return {
      success: true,
      column,
      message: `Column "${column.name}" added successfully`
    };
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw new McpError(ErrorCode.InternalError, `Failed to add column: ${error.message}`);
  }
}

/**
 * Update column properties
 */
export async function updateColumn(workspaceIdOrPath, databasePath, columnId, updates) {
  try {
    const workspace = await resolveWorkspace(workspaceIdOrPath);
    const { config, fullPath } = await getDatabaseConfig(workspace.path, databasePath);

    const columnIndex = config.columns.findIndex(c => c.id === columnId);
    if (columnIndex === -1) {
      throw new McpError(ErrorCode.InvalidRequest, `Column "${columnId}" not found. Valid column ids: ${config.columns.map(c => `"${c.id}"`).join(', ')}`);
    }

    // Id-collision failsafe: renaming a column id onto an existing one would
    // create duplicate columns and clobber that field across every row.
    if (updates && updates.id && updates.id !== columnId) {
      if (typeof updates.id !== 'string' || !updates.id.trim()) {
        throw new McpError(ErrorCode.InvalidParams, 'updates.id must be a non-empty string. Nothing was changed.');
      }
      if (config.columns.some(c => c.id === updates.id)) {
        throw new McpError(ErrorCode.InvalidRequest, `Cannot rename column "${columnId}" to "${updates.id}" — a column with that id already exists. Nothing was changed.`);
      }
    }

    // Update column properties
    config.columns[columnIndex] = {
      ...config.columns[columnIndex],
      ...updates
    };

    await saveDatabaseConfig(fullPath, config);

    // If column ID is being changed, update all rows
    if (updates.id && updates.id !== columnId) {
      const rows = await getDatabaseRows(fullPath);

      for (const row of rows) {
        const content = await fs.readFile(row.filePath, 'utf-8');
        const { frontmatter, content: bodyContent } = parseMarkdownWithFrontmatter(content);

        // Rename the key in frontmatter
        if (columnId in frontmatter) {
          frontmatter[updates.id] = frontmatter[columnId];
          delete frontmatter[columnId];

          const newContent = stringifyMarkdownWithFrontmatter(frontmatter, bodyContent);
          await fs.writeFile(row.filePath, newContent);
        }
      }
    }

    return {
      success: true,
      column: config.columns[columnIndex],
      message: `Column "${columnId}" updated successfully`
    };
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw new McpError(ErrorCode.InternalError, `Failed to update column: ${error.message}`);
  }
}

/**
 * Delete a column from a database
 */
export async function deleteColumn(workspaceIdOrPath, databasePath, columnId, confirm = false) {
  try {
    const workspace = await resolveWorkspace(workspaceIdOrPath);
    const { config, fullPath } = await getDatabaseConfig(workspace.path, databasePath);

    // Don't allow deleting title column
    if (columnId === 'title') {
      throw new McpError(ErrorCode.InvalidRequest, 'Cannot delete the title column');
    }

    const columnIndex = config.columns.findIndex(c => c.id === columnId);
    if (columnIndex === -1) {
      throw new McpError(ErrorCode.InvalidRequest, `Column "${columnId}" not found. Valid column ids: ${config.columns.map(c => `"${c.id}"`).join(', ')}`);
    }

    // Blast-radius failsafe: deleting a column erases that field's value
    // from EVERY row permanently. Require an explicit opt-in.
    if (confirm !== true) {
      const rowCount = (await getDatabaseRows(fullPath)).length;
      throw new McpError(ErrorCode.InvalidParams, `This permanently deletes column "${columnId}" AND erases its values from all ${rowCount} row(s). Nothing was deleted. If this is really intended, retry with confirm: true.`);
    }

    // Remove column from config
    const deletedColumn = config.columns.splice(columnIndex, 1)[0];

    // Remove column from filters in views
    config.views = config.views.map(view => ({
      ...view,
      filters: (view.filters || []).filter(f => f.column !== columnId),
      sorts: (view.sorts || []).filter(s => s.column !== columnId)
    }));

    await saveDatabaseConfig(fullPath, config);

    // Remove the column from all rows
    const rows = await getDatabaseRows(fullPath);

    for (const row of rows) {
      const content = await fs.readFile(row.filePath, 'utf-8');
      const { frontmatter, content: bodyContent } = parseMarkdownWithFrontmatter(content);

      if (columnId in frontmatter) {
        delete frontmatter[columnId];
        const newContent = stringifyMarkdownWithFrontmatter(frontmatter, bodyContent);
        await fs.writeFile(row.filePath, newContent);
      }
    }

    return {
      success: true,
      deletedColumn,
      message: `Column "${deletedColumn.name}" deleted successfully`
    };
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw new McpError(ErrorCode.InternalError, `Failed to delete column: ${error.message}`);
  }
}

// ============================================================================
// View Operations
// ============================================================================

/**
 * Create a new view for a database
 */
export async function createView(workspaceIdOrPath, databasePath, view) {
  try {
    const workspace = await resolveWorkspace(workspaceIdOrPath);
    const { config, fullPath } = await getDatabaseConfig(workspace.path, databasePath);

    // Generate ID from name if not provided
    const viewId = view.id || view.name.toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, '');

    // Check if view already exists
    if (config.views.some(v => v.id === viewId)) {
      throw new McpError(ErrorCode.InvalidRequest, `View "${viewId}" already exists`);
    }

    const newView = {
      id: viewId,
      name: view.name,
      type: view.type || 'table',
      filters: view.filters || [],
      sorts: view.sorts || [],
      ...(view.groupBy && { groupBy: view.groupBy }),
      ...(view.rowGroupBy && { rowGroupBy: view.rowGroupBy })
    };

    config.views.push(newView);
    await saveDatabaseConfig(fullPath, config);

    return {
      success: true,
      view: newView,
      message: `View "${view.name}" created successfully`
    };
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw new McpError(ErrorCode.InternalError, `Failed to create view: ${error.message}`);
  }
}

/**
 * List all views for a database
 */
export async function listViews(workspaceIdOrPath, databasePath) {
  try {
    const workspace = await resolveWorkspace(workspaceIdOrPath);
    const { config } = await getDatabaseConfig(workspace.path, databasePath);

    return {
      database: config.name,
      views: config.views,
      defaultView: config.defaultView,
      count: config.views.length
    };
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw new McpError(ErrorCode.InternalError, `Failed to list views: ${error.message}`);
  }
}

// ============================================================================
// Tool Definitions
// ============================================================================

export const databaseTools = [
  // Database Management
  {
    name: 'create_database',
    description: 'Create a new database in a workspace. A database is a folder containing markdown files (rows) with a database.json configuration file. Databases can be used as task boards by adding a "status" column type with options like "To Do", "In Progress", "Done", "Archived" and setting up a kanban view grouped by status. Status options support "done" (strikethrough) and "archive" (dimmed) states. Add a "recurring" column for auto-resetting tasks on daily/weekly/monthly/yearly schedules.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        name: {
          type: 'string',
          description: 'Name for the new database'
        },
        columns: {
          type: 'array',
          description: 'Column definitions. If not provided, default columns (title, status, tags) will be created. Use "status" type for kanban-compatible status columns with done/archive states. Use "recurring" type for auto-resetting task schedules.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Column identifier (snake_case recommended)' },
              name: { type: 'string', description: 'Display name for the column' },
              type: {
                type: 'string',
                enum: ['title', 'text', 'number', 'select', 'multiselect', 'status', 'checkbox', 'date', 'url', 'email', 'recurring', 'location', 'image'],
                description: 'Column type. Use "status" for task status columns (supports kanban board view with done/archive states). Use "select" for regular single-choice dropdowns. Use "recurring" for auto-resetting tasks on a schedule (daily/weekly/monthly/yearly, with optional every-N intervals and monthly nth-weekday patterns like "first Monday"). Use "location" for places — values can be a city/address name, "lat, lng" coordinates, or a Google Maps link (plotted by map views). Use "image" for a picture — the value is a workspace-relative resource path (resources/images/<folder>/<file>) or an https URL, shown as a cover on gallery and board cards.'
              },
              options: {
                type: 'array',
                items: { type: 'string' },
                description: 'Options for select/multiselect/status columns (e.g., ["To Do", "In Progress", "Done", "Archived"])'
              },
              optionColors: {
                type: 'object',
                description: 'Color mapping for each option (e.g., {"To Do": "gray", "In Progress": "amber", "Done": "emerald", "Archived": "purple"}). Available colors: gray, red, amber, emerald, blue, purple, pink, cyan, orange, etc.',
                additionalProperties: { type: 'string' }
              },
              optionStates: {
                type: 'object',
                description: 'State mapping for status columns. Each option maps to "normal", "done", or "archive" (e.g., {"To Do": "normal", "In Progress": "normal", "Done": "done", "Archived": "archive"}). Rows with "done" status appear completed with strikethrough. Rows with "archive" status appear dimmed.',
                additionalProperties: { type: 'string', enum: ['normal', 'done', 'archive'] }
              }
            },
            required: ['id', 'name', 'type']
          }
        },
        views: {
          type: 'array',
          description: 'View definitions. If not provided, a default table view is created. Add a kanban view with groupBy set to a status/select column ID for a board layout.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'View ID' },
              name: { type: 'string', description: 'View display name' },
              type: { type: 'string', enum: ['table', 'kanban', 'gallery', 'calendar', 'chart', 'gantt', 'dashboard', 'map'], description: 'View type. A Custom view (an HTML tool rendering the rows) is added afterwards with add_tool_view.' },
              groupBy: { type: 'string', description: 'Column ID to group by (required for kanban view)' },
              mapLocationColumn: { type: 'string', description: 'Column ID holding locations (map views; defaults to the first location/text/url column). Rows render as pins, or as boundary areas automatically when the place has a city-scale outline.' },
              mapStyle: { type: 'string', enum: ['minimal', 'colorful', 'detailed', 'nolabels'], description: 'Map views: base tile style — "colorful" (default — low-clutter with solid colors), "minimal" (low-clutter grayscale), "detailed" (classic OpenStreetMap), or "nolabels" (plain geography)' },
              filters: { type: 'array', items: { type: 'object' } },
              sorts: { type: 'array', items: { type: 'object' } },
              widgets: { type: 'array', items: { type: 'object' }, description: 'Dashboard widgets (dashboard views only): { id, kind: chart|stat|recent-docs|upcoming, title, size: single|double|full, height: 1-3, filters, config }' }
            },
            required: ['id', 'name', 'type']
          }
        },
        defaultView: {
          type: 'string',
          description: 'ID of the default view to show when opening the database (e.g., "kanban" for board view)'
        },
        folderPath: {
          type: 'string',
          description: 'Optional folder path within documents where to create the database'
        }
      },
      required: ['workspace', 'name']
    }
  },
  {
    name: 'read_database',
    description: 'Read a database with optional filtering, sorting, and searching. Returns database config (columns with types/options/colors/states) and rows. Databases with status columns can be used as task boards — filter by status to see tasks in specific states (normal/done/archive). Recurring columns show task reset schedules.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        databasePath: {
          type: 'string',
          description: 'Path to the database folder (relative to documents folder)'
        },
        search: {
          type: 'string',
          description: 'Search query to filter rows'
        },
        filters: {
          type: 'array',
          description: 'Column filters to apply',
          items: {
            type: 'object',
            properties: {
              column: { type: 'string', description: 'Column ID to filter on' },
              operator: {
                type: 'string',
                enum: ['equals', 'notEquals', 'contains', 'notContains', 'greaterThan', 'lessThan', 'isEmpty', 'isNotEmpty'],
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
        viewId: {
          type: 'string',
          description: 'View ID to use for pre-configured filters/sorts'
        },
        limit: {
          type: 'number',
          description: 'Maximum number of rows to return'
        }
      },
      required: ['workspace', 'databasePath']
    }
  },
  {
    name: 'list_databases',
    description: 'List all databases in a workspace with their metadata and row counts.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        }
      },
      required: ['workspace']
    }
  },
  {
    name: 'delete_database',
    description: 'Delete a database and all its rows. Blocked unless confirm is true (the error reports how many rows would be lost). Recoverable: the folder is moved to the workspace trash and the result reports trashPath (.hillnote/trash/<timestamp>/…, kept 30 days) — restore_from_trash puts it back.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        databasePath: {
          type: 'string',
          description: 'Path to the database folder (relative to documents folder)'
        },
        confirm: {
          type: 'boolean',
          description: 'Must be true to actually delete — this removes the database folder, its config, views, and every row (to the workspace trash)'
        }
      },
      required: ['workspace', 'databasePath']
    }
  },

  // Row Operations
  {
    name: 'add_rows',
    description: 'Add one or more rows to a database. Each row is a markdown file with YAML frontmatter properties, keyed by column ID (not column name) — unknown keys and invalid select/status option values are rejected before anything is written. For status/select columns, use the option name as the value (e.g., "To Do", "In Progress", "Done", "Archived"). For recurring columns, set value as an object with frequency (daily/weekly/monthly/yearly), resetStatus, and nextReset (YYYY-MM-DD) fields. Optional recurring fields: interval (repeat every N units, e.g. 2 = every 2 weeks), byDays (array of day indices 0=Sun..6=Sat, daily only), and for patterns like "first Monday": monthlyMode "nthWeekday" with nthWeek (1-4, or -1 for last) and nthWeekday (0-6).',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        databasePath: {
          type: 'string',
          description: 'Path to the database folder'
        },
        rows: {
          description: 'Row data or array of row data. Include "title" for the filename, other properties become frontmatter. Use "_content" for the markdown body.',
          oneOf: [
            {
              type: 'object',
              properties: {
                title: { type: 'string', description: 'Row title (becomes filename)' },
                _content: { type: 'string', description: 'Markdown body content' }
              },
              required: ['title'],
              additionalProperties: true
            },
            {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  title: { type: 'string', description: 'Row title (becomes filename)' },
                  _content: { type: 'string', description: 'Markdown body content' }
                },
                required: ['title'],
                additionalProperties: true
              }
            }
          ]
        }
      },
      required: ['workspace', 'databasePath', 'rows']
    }
  },
  {
    name: 'update_rows',
    description: 'Update rows by ID (file path) or matching criteria. Can update frontmatter properties and content. Failsafes: update keys must be column IDs (not names) and select/status values must be valid options; a "where" that matches several rows is blocked unless allowMultiple is true — prefer ids for single-row changes (a status "where" can move multiple kanban cards at once); title renames must target exactly one row.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        databasePath: {
          type: 'string',
          description: 'Path to the database folder'
        },
        updates: {
          type: 'object',
          description: 'Properties to update, keyed by column ID. Use "title" to rename (single row only), "_content" to update body. Select/status values must match the column\'s options exactly.',
          additionalProperties: true
        },
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Row IDs (file paths) to update — the precise way to target rows. Preferred over "where".'
        },
        where: {
          type: 'object',
          description: 'Criteria to match rows for update (e.g., {"status": "Todo"}), keyed by column ID. Matching more than one row is blocked unless allowMultiple is true.',
          additionalProperties: true
        },
        allowMultiple: {
          type: 'boolean',
          description: 'Explicitly allow this update to change MORE than one row at once (default false — multi-row matches are blocked with a list of what matched)'
        }
      },
      required: ['workspace', 'databasePath', 'updates']
    }
  },
  {
    name: 'delete_rows',
    description: 'Delete rows by ID (file path) or matching criteria. Failsafe: a "where" that matches several rows is blocked unless allowMultiple is true — prefer ids for single-row deletes. Recoverable: deleted row files are moved to the workspace trash (.hillnote/trash/<timestamp>/…, kept 30 days) and each deleted row reports its trashPath — restore_from_trash puts a row back.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        databasePath: {
          type: 'string',
          description: 'Path to the database folder'
        },
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Row IDs (file paths) to delete — the precise way to target rows. Preferred over "where".'
        },
        where: {
          type: 'object',
          description: 'Criteria to match rows for deletion (e.g., {"status": "Archived"}), keyed by column ID. Matching more than one row is blocked unless allowMultiple is true.',
          additionalProperties: true
        },
        allowMultiple: {
          type: 'boolean',
          description: 'Explicitly allow this command to delete MORE than one row at once (default false — multi-row matches are blocked with a list of what matched)'
        }
      },
      required: ['workspace', 'databasePath']
    }
  },

  // Column Operations
  {
    name: 'add_column',
    description: 'Add a new column to a database. Optionally set a default value for existing rows.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        databasePath: {
          type: 'string',
          description: 'Path to the database folder'
        },
        column: {
          type: 'object',
          description: 'Column definition',
          properties: {
            id: { type: 'string', description: 'Column identifier (snake_case recommended)' },
            name: { type: 'string', description: 'Display name' },
            type: {
              type: 'string',
              enum: ['title', 'text', 'number', 'select', 'multiselect', 'status', 'checkbox', 'date', 'url', 'email', 'recurring', 'location', 'image'],
              description: 'Column type. Use "status" for task status columns (supports kanban views with done/archive states). Use "recurring" for auto-resetting task schedules. Use "location" for places (city/address, "lat, lng" coordinates, or a Google Maps link). Use "image" for a picture — the value is a workspace-relative resource path (resources/images/<folder>/<file>) or an https URL, shown as a cover on gallery and board cards.'
            },
            options: {
              type: 'array',
              items: { type: 'string' },
              description: 'Options for select/multiselect/status columns'
            },
            optionColors: {
              type: 'object',
              description: 'Color mapping for each option',
              additionalProperties: { type: 'string' }
            },
            optionStates: {
              type: 'object',
              description: 'State mapping for status columns ("normal", "done", or "archive")',
              additionalProperties: { type: 'string', enum: ['normal', 'done', 'archive'] }
            }
          },
          required: ['id', 'name', 'type']
        },
        defaultValue: {
          description: 'Default value to set for existing rows'
        }
      },
      required: ['workspace', 'databasePath', 'column']
    }
  },
  {
    name: 'update_column',
    description: 'Update column properties (name, type, options). If changing column ID, all rows will be updated.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        databasePath: {
          type: 'string',
          description: 'Path to the database folder'
        },
        columnId: {
          type: 'string',
          description: 'ID of the column to update'
        },
        updates: {
          type: 'object',
          description: 'Properties to update',
          properties: {
            id: { type: 'string', description: 'New column ID' },
            name: { type: 'string', description: 'New display name' },
            type: {
              type: 'string',
              enum: ['title', 'text', 'number', 'select', 'multiselect', 'status', 'checkbox', 'date', 'url', 'email', 'recurring', 'location', 'image']
            },
            options: {
              type: 'array',
              items: { type: 'string' }
            },
            optionColors: {
              type: 'object',
              description: 'Color mapping for each option',
              additionalProperties: { type: 'string' }
            },
            optionStates: {
              type: 'object',
              description: 'State mapping for status columns ("normal", "done", or "archive")',
              additionalProperties: { type: 'string', enum: ['normal', 'done', 'archive'] }
            }
          }
        }
      },
      required: ['workspace', 'databasePath', 'columnId', 'updates']
    }
  },
  {
    name: 'delete_column',
    description: 'Remove a column from a database. The column data will be permanently removed from all rows — blocked unless confirm is true.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        databasePath: {
          type: 'string',
          description: 'Path to the database folder'
        },
        columnId: {
          type: 'string',
          description: 'ID of the column to delete'
        },
        confirm: {
          type: 'boolean',
          description: 'Must be true to actually delete — this erases the column and its values from every row'
        }
      },
      required: ['workspace', 'databasePath', 'columnId']
    }
  },

  // View Operations
  {
    name: 'create_view',
    description: 'Create a saved view with filters, sorts, and display options. Use type "kanban" with groupBy set to a status/select column ID to create a board view.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        databasePath: {
          type: 'string',
          description: 'Path to the database folder'
        },
        view: {
          type: 'object',
          description: 'View configuration',
          properties: {
            id: { type: 'string', description: 'View ID (auto-generated from name if not provided)' },
            name: { type: 'string', description: 'View display name' },
            type: {
              type: 'string',
              enum: ['table', 'kanban', 'gallery', 'calendar', 'chart', 'gantt', 'dashboard', 'map'],
              description: 'View type. Defaults to "table" if not specified. Map views plot rows with a location column on a world map. For a Custom view (an HTML tool rendering the rows — cards, charts…) use add_tool_view instead.',
              default: 'table'
            },
            filters: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  column: { type: 'string' },
                  operator: { type: 'string', enum: ['equals', 'notEquals', 'contains', 'notContains', 'greaterThan', 'lessThan', 'isEmpty', 'isNotEmpty'] },
                  value: {}
                },
                required: ['column', 'operator']
              }
            },
            sorts: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  column: { type: 'string' },
                  direction: { type: 'string', enum: ['asc', 'desc'] }
                },
                required: ['column', 'direction']
              }
            },
            groupBy: { type: 'string', description: 'Column ID to group by (for kanban view)' },
            rowGroupBy: { type: 'string', description: 'Column ID for row grouping (for kanban view)' },
            mapLocationColumn: { type: 'string', description: 'Column ID holding locations (map views; defaults to the first location/text/url column). Values can be city/address names, "lat, lng" coordinates, or Google Maps links. Rows render as pins, or as boundary areas automatically when the place has a city-scale outline.' },
            mapStyle: { type: 'string', enum: ['minimal', 'colorful', 'detailed', 'nolabels'], description: 'Map views: base tile style — "colorful" (default — low-clutter with solid colors), "minimal" (low-clutter grayscale), "detailed" (classic OpenStreetMap), or "nolabels" (plain geography)' },
            widgets: { type: 'array', items: { type: 'object' }, description: 'Dashboard widgets (dashboard views only): { id, kind: chart|stat|recent-docs|upcoming, title, size: single|double|full, height: 1-3, filters, config }' }
          },
          required: ['name']
        }
      },
      required: ['workspace', 'databasePath', 'view']
    }
  },
  {
    name: 'list_views',
    description: 'List all saved views for a database.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        databasePath: {
          type: 'string',
          description: 'Path to the database folder'
        }
      },
      required: ['workspace', 'databasePath']
    }
  }
];

// ============================================================================
// Tool Handlers
// ============================================================================

export const databaseHandlers = {
  // Database Management
  create_database: async (args) =>
    createDatabase(args.workspace, args.name, args.columns, args.folderPath, args.views, args.defaultView),

  read_database: async (args) =>
    readDatabase(args.workspace, args.databasePath, {
      search: args.search,
      filters: args.filters,
      sort: args.sort,
      viewId: args.viewId,
      limit: args.limit,
      includeRows: args.includeRows,
      includeContent: args.includeContent
    }),

  list_databases: async (args) =>
    listDatabases(args.workspace),

  delete_database: async (args) =>
    deleteDatabase(args.workspace, args.databasePath, args.confirm === true, { permanent: args.permanent === true }),

  // Row Operations
  add_rows: async (args) =>
    addRows(args.workspace, args.databasePath, args.rows),

  update_rows: async (args) =>
    updateRows(args.workspace, args.databasePath, args.updates, {
      ids: args.ids,
      where: args.where,
      allowMultiple: args.allowMultiple === true
    }),

  delete_rows: async (args) =>
    deleteRows(args.workspace, args.databasePath, {
      ids: args.ids,
      where: args.where,
      allowMultiple: args.allowMultiple === true,
      permanent: args.permanent === true
    }),

  // Column Operations
  add_column: async (args) =>
    addColumn(args.workspace, args.databasePath, args.column, args.defaultValue),

  update_column: async (args) =>
    updateColumn(args.workspace, args.databasePath, args.columnId, args.updates),

  delete_column: async (args) =>
    deleteColumn(args.workspace, args.databasePath, args.columnId, args.confirm === true),

  // View Operations
  create_view: async (args) =>
    createView(args.workspace, args.databasePath, args.view),

  list_views: async (args) =>
    listViews(args.workspace, args.databasePath)
};
