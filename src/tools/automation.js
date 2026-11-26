/**
 * Board automation — what a Kanban board does by itself when a card lands
 * in a status, and moves scheduled for later. LOCAL ONLY: agents run in the
 * Hillnote app on this machine, and the schedule / project-folder files are
 * machine-specific (Hillnote's own sync never carries `.hillnote/`).
 *
 * Where it lives (the app reads exactly these shapes):
 *   database.json / sheet.json
 *     status column `optionAgents`    { <status>: { toolId, instructions,
 *                                        permissions: 'ask'|'auto', finishTo } }
 *     status column `optionAutoMoves` { <status>: { to, afterMin } }
 *     top-level `agents`              { permissions, closeAfterMin, notifyOnInput }
 *   .hillnote/project.json            { version: 2, machines: { <machineId>:
 *                                        { projectPath, boards: { <documents/…>: path } } } }
 *   .hillnote/scheduled-moves.json    { version: 1, moves: [ { id, kind, sourcePath,
 *                                        rowRef, rowTitle, columnId, toValue, runAt,
 *                                        createdAt, machineId, auto?, fromValue? } ] }
 *
 * The key rule agents must know: editing a card's status in the FILE
 * (update_rows / update_sheet_rows) sets off nothing — only moves Hillnote
 * makes do (a drag in the app, or a scheduled move the app applies). So to
 * hand a card to a status's agent from outside, schedule the move.
 */

import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { resolveWorkspace, resolveInsideWorkspace, getMachineId } from '../utils/helpers.js';
import { loadSheet } from './sheet.js';

// The agent CLIs Hillnote can launch (the app's MENTION_CLIS ids).
const AGENT_CLIS = ['claude', 'cursor', 'codex', 'antigravity', 'copilot'];
const CLOSE_AFTER_CHOICES = [1, 2, 5, 15];
const MAX_AUTO_MOVE_MIN = 525600; // a year
const SCHEDULE_FILE = '.hillnote/scheduled-moves.json';
const PROJECT_FILE = '.hillnote/project.json';

const bad = (message) => new McpError(ErrorCode.InvalidParams, message);
const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

async function readJsonFile(file) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { missing: true };
    throw new McpError(ErrorCode.InternalError, `Could not read ${path.basename(file)}: ${error.message}`);
  }
  try {
    return { value: JSON.parse(text) };
  } catch {
    return { corrupt: true };
  }
}

// tmp + rename: the app watches some of these files and must never read half
// a write.
async function writeJsonAtomic(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
  await fs.rename(tmp, file);
}

// ---- boards -----------------------------------------------------------------

async function openBoard(workspacePath, { databasePath, sheetPath }) {
  if (!databasePath === !sheetPath) {
    throw bad('Pass exactly one of databasePath or sheetPath (relative to documents/, as list_databases / list_sheets print it).');
  }
  const kind = databasePath ? 'database' : 'sheet';
  const rel = norm(String(databasePath || sheetPath).replace(/^\/+/, '').replace(/^documents\//, ''));
  const full = resolveInsideWorkspace(path.join(workspacePath, 'documents'), rel, kind === 'database' ? 'databasePath' : 'sheetPath');
  const configFile = path.join(full, kind === 'database' ? 'database.json' : 'sheet.json');
  const read = await readJsonFile(configFile);
  if (read.missing) {
    throw bad(`${kind === 'database' ? 'Database' : 'Sheet'} not found at "${rel}". Use ${kind === 'database' ? 'list_databases' : 'list_sheets'} to see what exists.`);
  }
  if (read.corrupt) throw new McpError(ErrorCode.InternalError, `${path.basename(configFile)} in "${rel}" is not valid JSON.`);
  const config = read.value || {};
  return {
    kind,
    rel,
    sourcePath: `documents/${rel}`,
    full,
    configFile,
    config,
    name: config.name || path.basename(full),
  };
}

const statusColumnOf = (config) => (config.columns || []).find((c) => c?.type === 'status') || null;

function findOption(column, value, label) {
  const options = column?.options || [];
  if (options.includes(value)) return value;
  const ci = options.find((o) => o.toLowerCase() === String(value).toLowerCase());
  if (ci) return ci;
  throw bad(`"${value}" is not a ${label}. Options: ${options.map((o) => `"${o}"`).join(', ') || '(none)'}.`);
}

function describeStatuses(column) {
  if (!column) return [];
  return (column.options || []).map((status) => {
    const agent = column.optionAgents?.[status];
    const auto = column.optionAutoMoves?.[status];
    return {
      status,
      agent: agent?.toolId ? {
        cli: agent.toolId,
        instructions: agent.instructions || '',
        permissions: agent.permissions === 'auto' ? 'auto' : 'ask',
        whenDoneMoveTo: agent.finishTo || null,
      } : null,
      autoMove: auto?.to ? { to: auto.to, afterMinutes: Number(auto.afterMin) || 0 } : null,
    };
  });
}

function describeDefaults(config) {
  const raw = config.agents || {};
  return {
    permissions: raw.permissions === 'auto' ? 'auto' : 'ask',
    closeAfterMinutes: CLOSE_AFTER_CHOICES.includes(Number(raw.closeAfterMin)) ? Number(raw.closeAfterMin) : 5,
    notifyOnInput: raw.notifyOnInput !== false,
  };
}

// Zero-delay auto-moves that lead back to where they started would bounce a
// card forever — refuse to save one.
function instantCycle(column) {
  const rules = column?.optionAutoMoves || {};
  for (const start of Object.keys(rules)) {
    const seen = new Set([start]);
    let at = start;
    for (;;) {
      const rule = rules[at];
      if (!rule?.to || Number(rule.afterMin) > 0) break;
      if (rule.to === start) return [...seen];
      if (seen.has(rule.to)) break;
      seen.add(rule.to);
      at = rule.to;
    }
  }
  return null;
}

// ---- project folder (per machine) ------------------------------------------

async function readProjectStore(workspacePath) {
  const read = await readJsonFile(path.join(workspacePath, PROJECT_FILE));
  if (read.missing || read.corrupt) return { machines: {} };
  const value = read.value || {};
  if (isPlainObject(value.machines)) return { machines: value.machines };
  // v1 (unkeyed) was written by the app on this machine
  return { machines: { [await getMachineId()]: { projectPath: value.projectPath || null, boards: value.boards || {} } } };
}

async function describeProjectFolder(workspacePath, sourcePath) {
  const { machines } = await readProjectStore(workspacePath);
  const entry = machines[await getMachineId()] || {};
  const thisBoard = entry.boards?.[sourcePath] || null;
  const allBoards = entry.projectPath || null;
  return { thisBoard, allBoards, effective: thisBoard || allBoards || workspacePath };
}

async function checkFolder(value, label) {
  if (value === null) return null;
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw bad(`${label} must be an absolute folder path (or null to clear it).`);
  let stat;
  try { stat = await fs.stat(value); } catch { stat = null; }
  if (!stat?.isDirectory()) throw bad(`${label}: "${value}" is not a folder on this machine.`);
  return value;
}

// ---- scheduled moves ---------------------------------------------------------

async function readMoves(workspacePath) {
  const read = await readJsonFile(path.join(workspacePath, SCHEDULE_FILE));
  if (read.missing) return [];
  if (read.corrupt) {
    throw new McpError(ErrorCode.InternalError, `${SCHEDULE_FILE} is not valid JSON — open the workspace in Hillnote to repair it before scheduling.`);
  }
  return Array.isArray(read.value?.moves) ? read.value.moves : [];
}

const writeMoves = (workspacePath, moves) =>
  writeJsonAtomic(path.join(workspacePath, SCHEDULE_FILE), { version: 1, moves });

function describeMove(move, machineId) {
  return {
    id: move.id,
    board: move.sourcePath,
    row: move.rowTitle || move.rowRef,
    column: move.columnId,
    to: move.toValue,
    at: move.runAt,
    auto: !!move.auto,
    thisMachine: !move.machineId || move.machineId === machineId,
  };
}

// "now" / ISO 8601 / "YYYY-MM-DD HH:MM" (local time)
function parseWhen(at) {
  if (at === undefined || at === null || String(at).trim() === '' || String(at).trim().toLowerCase() === 'now') return new Date();
  const text = String(at).trim();
  const local = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}:\d{2})(:\d{2})?$/.exec(text);
  const date = local ? new Date(`${local[1]}T${local[2].padStart(5, '0')}${local[3] || ''}`) : new Date(text);
  if (Number.isNaN(date.getTime())) throw bad(`Can't read the time "${at}". Use "now", ISO 8601 (2026-10-23T09:00:00+05:30) or "YYYY-MM-DD HH:MM" in local time.`);
  if (date.getTime() < Date.now() - 60000) throw bad(`"${at}" is in the past. Use "now" to move it right away.`);
  return date;
}

async function resolveRow(board, workspacePath, rowRef) {
  const ref = String(rowRef ?? '').trim();
  if (!ref) throw bad('row is required (database: the row title or file name; sheet: the row id r_… or its title).');
  if (board.kind === 'database') {
    let names;
    try {
      names = (await fs.readdir(board.full, { withFileTypes: true }))
        .filter((e) => e.isFile() && e.name.endsWith('.md'))
        .map((e) => e.name);
    } catch (error) {
      throw new McpError(ErrorCode.InternalError, `Could not list "${board.rel}": ${error.message}`);
    }
    const base = ref.replace(/\.md$/i, '');
    const exact = names.find((n) => n === ref || n === `${ref}.md` || n.replace(/\.md$/, '') === base);
    const matches = exact ? [exact] : names.filter((n) => n.replace(/\.md$/, '').toLowerCase() === base.toLowerCase());
    if (matches.length !== 1) {
      throw bad(matches.length > 1
        ? `"${ref}" matches ${matches.length} rows: ${matches.join(', ')}. Pass the exact file name.`
        : `No row "${ref}" in "${board.rel}". Use read_database to list rows (the title is the file name).`);
    }
    return { rowRef: `${board.sourcePath}/${matches[0]}`, rowTitle: matches[0].replace(/\.md$/, '') };
  }
  const sheet = await loadSheet(workspacePath, board.rel);
  const byId = sheet.rows.find((r) => r.id === ref);
  if (byId) return { rowRef: byId.id, rowTitle: String(byId.data?.title ?? '') };
  const byTitle = sheet.rows.filter((r) => String(r.data?.title ?? '').toLowerCase() === ref.toLowerCase());
  if (byTitle.length === 1 && byTitle[0].id) return { rowRef: byTitle[0].id, rowTitle: String(byTitle[0].data?.title ?? '') };
  throw bad(byTitle.length > 1
    ? `"${ref}" matches ${byTitle.length} sheet rows. Pass the row id (r_…) from read_sheet.`
    : `No row "${ref}" in sheet "${board.rel}". Pass a row id (r_…) from read_sheet.`);
}

// ---- tool implementations -----------------------------------------------------

async function summarize(board, workspacePath) {
  const machineId = await getMachineId();
  const column = statusColumnOf(board.config);
  const moves = (await readMoves(workspacePath)).filter((m) => m.kind === board.kind && norm(m.sourcePath) === board.sourcePath);
  const notes = [];
  if (!column) notes.push('This board has no status column — add one (add_column with type "status") before configuring statuses.');
  return {
    board: { kind: board.kind, path: board.rel, name: board.name },
    statusColumn: column ? { id: column.id, name: column.name, options: column.options || [] } : null,
    statuses: describeStatuses(column),
    defaults: describeDefaults(board.config),
    projectFolder: await describeProjectFolder(workspacePath, board.sourcePath),
    scheduledMoves: moves.map((m) => describeMove(m, machineId)),
    agentClis: AGENT_CLIS,
    notes,
  };
}

export async function getBoardAutomation({ workspace, databasePath, sheetPath }) {
  const ws = await resolveWorkspace(workspace);
  if (!databasePath && !sheetPath) {
    const machineId = await getMachineId();
    const moves = await readMoves(ws.path);
    return {
      scheduledMoves: moves.map((m) => describeMove(m, machineId)),
      hint: 'Pass databasePath or sheetPath to see one board\'s statuses, agents, auto-moves and project folder.',
    };
  }
  return summarize(await openBoard(ws.path, { databasePath, sheetPath }), ws.path);
}

export async function configureBoardAutomation({ workspace, databasePath, sheetPath, statuses, defaults, projectFolder }) {
  const ws = await resolveWorkspace(workspace);
  const board = await openBoard(ws.path, { databasePath, sheetPath });
  const config = board.config;
  let configChanged = false;

  if (statuses !== undefined) {
    if (!isPlainObject(statuses)) throw bad('statuses must be an object keyed by status option.');
    const index = (config.columns || []).findIndex((c) => c?.type === 'status');
    if (index === -1) throw bad('This board has no status column — add one (add_column with type "status") first.');
    const column = { ...config.columns[index] };
    const agents = { ...(column.optionAgents || {}) };
    const autoMoves = { ...(column.optionAutoMoves || {}) };

    for (const [rawStatus, spec] of Object.entries(statuses)) {
      const status = findOption(column, rawStatus, `status in "${column.name}"`);
      if (!isPlainObject(spec)) throw bad(`statuses["${rawStatus}"] must be an object with agent and/or autoMove.`);

      if (spec.agent === null) delete agents[status];
      else if (spec.agent !== undefined) {
        if (!isPlainObject(spec.agent)) throw bad(`statuses["${rawStatus}"].agent must be an object or null.`);
        const current = agents[status] || {};
        const cli = spec.agent.cli ?? current.toolId;
        if (!AGENT_CLIS.includes(cli)) throw bad(`agent.cli must be one of: ${AGENT_CLIS.join(', ')}.`);
        const permissions = spec.agent.permissions ?? current.permissions ?? 'ask';
        if (!['ask', 'auto'].includes(permissions)) throw bad('agent.permissions must be "ask" or "auto".');
        let finishTo = spec.agent.whenDoneMoveTo !== undefined ? spec.agent.whenDoneMoveTo : (current.finishTo ?? null);
        if (finishTo !== null) {
          finishTo = findOption(column, finishTo, `status for whenDoneMoveTo`);
          if (finishTo === status) throw bad('agent.whenDoneMoveTo must be a different status.');
        }
        agents[status] = {
          toolId: cli,
          instructions: typeof spec.agent.instructions === 'string' ? spec.agent.instructions : (current.instructions || ''),
          permissions,
          finishTo,
        };
      }

      if (spec.autoMove === null) delete autoMoves[status];
      else if (spec.autoMove !== undefined) {
        if (!isPlainObject(spec.autoMove)) throw bad(`statuses["${rawStatus}"].autoMove must be an object or null.`);
        const to = findOption(column, spec.autoMove.to, 'status for autoMove.to');
        if (to === status) throw bad('autoMove.to must be a different status.');
        const afterMin = Number(spec.autoMove.afterMinutes ?? 0);
        if (!Number.isInteger(afterMin) || afterMin < 0 || afterMin > MAX_AUTO_MOVE_MIN) {
          throw bad(`autoMove.afterMinutes must be a whole number from 0 (as soon as it lands) to ${MAX_AUTO_MOVE_MIN}.`);
        }
        autoMoves[status] = { to, afterMin };
      }
    }

    if (Object.keys(agents).length) column.optionAgents = agents;
    else delete column.optionAgents;
    if (Object.keys(autoMoves).length) column.optionAutoMoves = autoMoves;
    else delete column.optionAutoMoves;
    const cycle = instantCycle(column);
    if (cycle) throw bad(`Those auto-moves bounce cards between ${cycle.map((s) => `"${s}"`).join(' → ')} with no delay. Give one of them afterMinutes > 0.`);
    config.columns = config.columns.map((c, i) => (i === index ? column : c));
    configChanged = true;
  }

  if (defaults !== undefined) {
    if (!isPlainObject(defaults)) throw bad('defaults must be an object.');
    const next = { ...describeDefaults(config) };
    if (defaults.permissions !== undefined) {
      if (!['ask', 'auto'].includes(defaults.permissions)) throw bad('defaults.permissions must be "ask" or "auto".');
      next.permissions = defaults.permissions;
    }
    if (defaults.closeAfterMinutes !== undefined) {
      if (!CLOSE_AFTER_CHOICES.includes(Number(defaults.closeAfterMinutes))) throw bad(`defaults.closeAfterMinutes must be one of ${CLOSE_AFTER_CHOICES.join(', ')}.`);
      next.closeAfterMinutes = Number(defaults.closeAfterMinutes);
    }
    if (defaults.notifyOnInput !== undefined) next.notifyOnInput = !!defaults.notifyOnInput;
    config.agents = { permissions: next.permissions, closeAfterMin: next.closeAfterMinutes, notifyOnInput: next.notifyOnInput };
    configChanged = true;
  }

  if (projectFolder !== undefined) {
    if (!isPlainObject(projectFolder)) throw bad('projectFolder must be an object with thisBoard and/or allBoards.');
    const thisBoard = projectFolder.thisBoard !== undefined ? await checkFolder(projectFolder.thisBoard, 'projectFolder.thisBoard') : undefined;
    const allBoards = projectFolder.allBoards !== undefined ? await checkFolder(projectFolder.allBoards, 'projectFolder.allBoards') : undefined;
    const store = await readProjectStore(ws.path);
    const id = await getMachineId();
    const entry = { projectPath: null, boards: {}, ...(store.machines[id] || {}) };
    entry.boards = { ...(entry.boards || {}) };
    if (allBoards !== undefined) entry.projectPath = allBoards;
    if (thisBoard !== undefined) {
      if (thisBoard) entry.boards[board.sourcePath] = thisBoard;
      else delete entry.boards[board.sourcePath];
    }
    await writeJsonAtomic(path.join(ws.path, PROJECT_FILE), { version: 2, machines: { ...store.machines, [id]: entry } });
  }

  if (configChanged) await writeJsonAtomic(board.configFile, config);
  return { success: true, ...(await summarize(board, ws.path)) };
}

export async function scheduleCardMove({ workspace, databasePath, sheetPath, row, to, at, column: columnRef }) {
  const ws = await resolveWorkspace(workspace);
  const board = await openBoard(ws.path, { databasePath, sheetPath });
  const columns = board.config.columns || [];
  const column = columnRef
    ? columns.find((c) => c.id === columnRef) || columns.find((c) => String(c.name || '').toLowerCase() === String(columnRef).toLowerCase())
    : statusColumnOf(board.config);
  if (!column) {
    throw bad(columnRef ? `No column "${columnRef}" on this board.` : 'This board has no status column — pass `column` (a select column) to move cards between its options.');
  }
  if (column.type !== 'status' && column.type !== 'select') throw bad(`"${column.name}" is a ${column.type} column — cards move between the options of a status or select column.`);
  const toValue = findOption(column, to, `option of "${column.name}"`);
  const runAt = parseWhen(at);
  const { rowRef, rowTitle } = await resolveRow(board, ws.path, row);

  const machineId = await getMachineId();
  const move = {
    id: `sm_${crypto.randomUUID()}`,
    kind: board.kind,
    sourcePath: board.sourcePath,
    rowRef,
    rowTitle,
    columnId: column.id,
    toValue,
    runAt: runAt.toISOString(),
    createdAt: new Date().toISOString(),
    machineId,
  };
  // One schedule per card: this replaces any earlier one for the same row.
  const key = (m) => `${m.kind}:${norm(m.sourcePath)}#${m.rowRef}`;
  const moves = (await readMoves(ws.path)).filter((m) => key(m) !== key(move));
  await writeMoves(ws.path, [...moves, move]);

  const agent = column.type === 'status' ? column.optionAgents?.[toValue] : null;
  const auto = column.type === 'status' ? column.optionAutoMoves?.[toValue] : null;
  return {
    success: true,
    scheduled: describeMove(move, machineId),
    whenItLands: {
      startsAgent: agent?.toolId || null,
      thenAutoMovesTo: auto?.to ? { to: auto.to, afterMinutes: Number(auto.afterMin) || 0 } : null,
    },
    note: 'Hillnote applies it (on this machine) within seconds of the time if the app is open, otherwise when it next opens.',
  };
}

export async function cancelScheduledMove({ workspace, id }) {
  const ws = await resolveWorkspace(workspace);
  if (!id) throw bad('id is required (from get_board_automation).');
  const moves = await readMoves(ws.path);
  const remaining = moves.filter((m) => m.id !== id);
  if (remaining.length === moves.length) throw bad(`No scheduled move with id "${id}". Use get_board_automation to list them.`);
  await writeMoves(ws.path, remaining);
  return { success: true, cancelled: id };
}

// ---- tool definitions ------------------------------------------------------------

const BOARD_PROPS = {
  workspace: { type: 'string', description: 'Workspace name, id or path' },
  databasePath: { type: 'string', description: 'Database folder relative to documents/ (as list_databases prints it). Pass this OR sheetPath.' },
  sheetPath: { type: 'string', description: 'Sheet folder relative to documents/ (as list_sheets prints it). Pass this OR databasePath.' },
};

export const automationTools = [
  {
    name: 'get_board_automation',
    description: 'Show what a Kanban board (database or sheet) does automatically: per status, the agent CLI it starts and the auto-move it schedules; the defaults for delegated agents; this machine\'s project folder (where agents run); and pending scheduled moves. Omit databasePath/sheetPath to list every scheduled move in the workspace.',
    inputSchema: {
      type: 'object',
      properties: BOARD_PROPS,
      required: ['workspace'],
    },
  },
  {
    name: 'configure_board_automation',
    description: 'Configure a Kanban board\'s automation. Per status (an option of the board\'s status column): `agent` — an agent CLI the app starts on a card that lands there (in the project folder, with the task as its prompt), or null to remove; `autoMove` — move every card that lands there on to another status after N minutes (0 = as soon as it lands), or null to remove. Also board `defaults` for delegated agents and this machine\'s `projectFolder`. Only the keys you pass change. Agents only start for moves Hillnote makes (a drag in the app, or a scheduled move) — editing a status with update_rows / update_sheet_rows starts nothing; use schedule_card_move.',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOARD_PROPS,
        statuses: {
          type: 'object',
          description: 'Keyed by status option, e.g. { "In progress": { "agent": { "cli": "claude", "instructions": "Implement the task", "permissions": "ask", "whenDoneMoveTo": "Review" } }, "Done": { "autoMove": { "to": "Archived", "afterMinutes": 1440 } } }',
          additionalProperties: {
            type: 'object',
            properties: {
              agent: {
                type: ['object', 'null'],
                description: 'null removes it',
                properties: {
                  cli: { type: 'string', enum: AGENT_CLIS },
                  instructions: { type: 'string', description: 'Added to every task brief for this status' },
                  permissions: { type: 'string', enum: ['ask', 'auto'], description: 'ask (default) = the CLI asks before acting and the user gets a notification; auto = skip all permission prompts' },
                  whenDoneMoveTo: { type: ['string', 'null'], description: 'Status the agent moves the card to as its last step' },
                },
              },
              autoMove: {
                type: ['object', 'null'],
                description: 'null removes it',
                properties: {
                  to: { type: 'string' },
                  afterMinutes: { type: 'integer', minimum: 0, description: '0 = as soon as it lands' },
                },
                required: ['to'],
              },
            },
          },
        },
        defaults: {
          type: 'object',
          properties: {
            permissions: { type: 'string', enum: ['ask', 'auto'], description: 'For "Delegate to agent" from a card menu' },
            closeAfterMinutes: { type: 'integer', enum: CLOSE_AFTER_CHOICES, description: 'Close an agent\'s terminal this long after it finishes (default 5) — never while it is working or waiting for input' },
            notifyOnInput: { type: 'boolean', description: 'Notify the user when an agent waits for input' },
          },
        },
        projectFolder: {
          type: 'object',
          description: 'Where delegated agents run on THIS machine (absolute paths; null clears). The workspace stays available to them.',
          properties: {
            thisBoard: { type: ['string', 'null'] },
            allBoards: { type: ['string', 'null'] },
          },
        },
      },
      required: ['workspace'],
    },
  },
  {
    name: 'schedule_card_move',
    description: 'Schedule a Kanban card to move to a status at a time ("now" by default). Hillnote makes the move itself, so the status\'s agent and auto-move run — this is how to hand a card to an agent, or to move it on when you finish your own task. One schedule per card (a new one replaces the old). Example: create a task with add_rows, then schedule_card_move { row: "<title>", to: "In progress", at: "2026-10-23 09:00" }.',
    inputSchema: {
      type: 'object',
      properties: {
        ...BOARD_PROPS,
        row: { type: 'string', description: 'Database: the row title (= its file name). Sheet: the row id (r_…) or a unique title.' },
        to: { type: 'string', description: 'Target status (an option of the status column, or of `column`)' },
        at: { type: 'string', description: '"now" (default), ISO 8601, or "YYYY-MM-DD HH:MM" in local time' },
        column: { type: 'string', description: 'Column id or name to move along — defaults to the status column; must be a status or select column' },
      },
      required: ['workspace', 'row', 'to'],
    },
  },
  {
    name: 'cancel_scheduled_move',
    description: 'Cancel a pending scheduled move (ids come from get_board_automation).',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace name, id or path' },
        id: { type: 'string', description: 'Scheduled move id (sm_…)' },
      },
      required: ['workspace', 'id'],
    },
  },
];

export const automationHandlers = {
  get_board_automation: async (args) => getBoardAutomation(args),
  configure_board_automation: async (args) => configureBoardAutomation(args),
  schedule_card_move: async (args) => scheduleCardMove(args),
  cancel_scheduled_move: async (args) => cancelScheduledMove(args),
};
