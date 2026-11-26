/**
 * Agent Bridge client — talks to the running Hillnote app's localhost
 * control plane so MCP tools can drive the interface (open documents,
 * switch workspaces, read what's on screen, post activity).
 *
 * Discovery: the app writes `<userData>/agent-bridge.json` next to
 * `workspaces.json` with { port, token } on every launch. No file means the
 * app isn't running (or the user disabled the bridge) — UI tools then fail
 * with a clear, actionable error while all file-based tools keep working.
 *
 * Uses Node 18+ built-in fetch: zero new dependencies in the published package.
 */
import path from 'path';
import { promises as fs } from 'fs';
import { getWorkspacesJsonPath, resolveWorkspace, getDocumentPath } from './helpers.js';

const DEFAULT_TIMEOUT_MS = 2500;
const ACTIVITY_TIMEOUT_MS = 1500;

const APP_NOT_RUNNING_MESSAGE =
  'Hillnote app is not running (or its Agent Bridge is disabled). ' +
  'Ask the user to open the Hillnote app — and check Settings → Connections → Agent interface control — then retry. ' +
  'File-based tools still work without the app.';

const CONSENT_DENIED_MESSAGE =
  'The user declined interface control for this client in Hillnote. ' +
  'File-based tools still work. The user can change this in Hillnote Settings → Connections.';

// Identity sent with every bridge call; set once from the MCP initialize
// handshake so Hillnote's consent dialog can name the connecting client.
let bridgeClient = { id: 'unknown-mcp-client', name: 'Unknown MCP client' };

export function setBridgeClient(info) {
  const name = (info && typeof info.name === 'string' && info.name.trim()) || 'Unknown MCP client';
  const id = name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
    || 'unknown-mcp-client';
  bridgeClient = { id, name: name.slice(0, 80) };
}

// Identity of THIS running agent, for the shared-document ledger
// (utils/docActivity.js). bridgeClient names the product ("Claude Code"); two
// sessions of the same product are still two agents, so the id is made unique
// per process — or per Hillnote terminal session when the app launched us
// (HILLNOTE_SESSION_LABEL is that session's tab title).
//
// oneShot: the `hillnote` CLI is a new process per command, so its pid can't
// tie two commands to one agent. Without a session id it has no stable
// identity — return null (no ledger, no notices) rather than have the agent
// be warned about its own previous command.
export function getAgentIdentity({ oneShot = false } = {}) {
  const session = process.env.HILLNOTE_SESSION_ID;
  if (oneShot && !session) return null;
  const label = (process.env.HILLNOTE_SESSION_LABEL || '').trim().slice(0, 40);
  return {
    id: `${bridgeClient.id}#${session || process.pid}`,
    name: label ? `${bridgeClient.name} ("${label}")` : bridgeClient.name,
  };
}

export function getBridgeInfoPath() {
  return path.join(path.dirname(getWorkspacesJsonPath()), 'agent-bridge.json');
}

export async function readBridgeInfo() {
  try {
    const raw = await fs.readFile(getBridgeInfoPath(), 'utf-8');
    const info = JSON.parse(raw);
    if (info && Number.isInteger(info.port) && typeof info.token === 'string') return info;
  } catch { /* missing or unreadable — app not running */ }
  return null;
}

/**
 * Call a bridge RPC method on the running app. Throws an agent-actionable
 * Error when the app isn't running, consent was denied, or the call fails.
 */
// Errors carry a machine-readable `code` next to the unchanged agent-facing
// message, so callers (the `hillnote` CLI) can branch without parsing text.
function bridgeError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// route: '/rpc', or a method with its own route and body limit ('/plan': a
// plan runs past /rpc's 32 kB).
export async function callBridge(method, params = {}, { timeoutMs = DEFAULT_TIMEOUT_MS, route = '/rpc' } = {}) {
  const info = await readBridgeInfo();
  if (!info) {
    throw bridgeError(APP_NOT_RUNNING_MESSAGE, 'app_not_running');
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${info.port}${route}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${info.token}`,
        'X-Hillnote-Client-Id': bridgeClient.id,
        'X-Hillnote-Client-Name': bridgeClient.name,
      },
      body: JSON.stringify({ method, params }),
      signal: controller.signal,
    });
  } catch {
    // Connection refused (stale discovery file after a crash) or timeout — a
    // timeout usually means the app is showing its approval dialog.
    throw bridgeError(APP_NOT_RUNNING_MESSAGE, timedOut ? 'timeout' : 'app_not_running');
  } finally {
    clearTimeout(timer);
  }

  let body;
  try {
    body = await response.json();
  } catch {
    throw bridgeError(`Hillnote Agent Bridge returned an invalid response (HTTP ${response.status}).`, 'invalid_response');
  }

  if (body && body.ok) return body.result;

  const code = body?.error?.code;
  if (code === 'consent_denied' || code === 'consent_required') {
    throw bridgeError(CONSENT_DENIED_MESSAGE, code);
  }
  throw bridgeError(
    body?.error?.message || `Hillnote Agent Bridge call failed (HTTP ${response.status}).`,
    typeof code === 'string' && code ? code : 'bridge_error'
  );
}

// Tools that modify document content — the app's follow mode auto-opens the
// document these touch. Structural ops (rename/delete/db config) still show
// in the activity feed but don't yank the user's editor around.
const WRITE_TOOLS = new Set([
  'add_document',
  'insert_content',
  'delete_content',
  'replace_content',
  'add_rows',
  'update_rows',
  'add_sheet_rows',
  'update_sheet_rows',
  'delete_sheet_rows',
  'create_sheet',
  'attach_tool_sheet',
  'add_tool_view',
  'add_moodboard_items',
  'update_moodboard_items',
  'remove_moodboard_items',
  'clear_moodboard',
  'draw_on_moodboard',
]);

// Best-effort argument sniffing: tools name their target document/workspace
// differently; grab whichever is present.
function deriveDocRef(args) {
  if (!args || typeof args !== 'object') return undefined;
  if (typeof args.sheetPath === 'string' && args.sheetPath) {
    // Sheets open via their sentinel file, mirroring how the app itself
    // navigates to them.
    const rel = args.sheetPath.replace(/^\/+/, '').replace(/^documents\//, '');
    return `documents/${rel}/sheet.json`;
  }
  if (typeof args.moodboardPath === 'string' && args.moodboardPath) return args.moodboardPath;
  return args.document ?? args.documentId ?? args.path ?? args.title ?? undefined;
}

// A short plain-text snippet of what a write tool just put in the document,
// so the app's follow mode can scroll/spotlight the changed section. Strips
// markdown syntax because the rendered editor text won't contain it; a
// truncated snippet is still a valid prefix search.
function deriveRevealText(toolName, args) {
  if (!args || typeof args !== 'object') return undefined;
  // Database rows: the row title is already plain text — follow mode flashes
  // the matching row/card instead of running a document text search.
  if (toolName === 'add_rows') {
    const title = args.rows?.[0]?.title;
    return typeof title === 'string' && title.trim().length >= 2 ? title.trim().slice(0, 120) : undefined;
  }
  if (toolName === 'update_rows') {
    const title = args.updates?.title;
    return typeof title === 'string' && title.trim().length >= 2 ? title.trim().slice(0, 120) : undefined;
  }
  // Sheet rows: same flash-the-row treatment as database rows.
  if (toolName === 'add_sheet_rows') {
    const title = args.rows?.[0]?.title;
    return typeof title === 'string' && title.trim().length >= 2 ? title.trim().slice(0, 120) : undefined;
  }
  if (toolName === 'update_sheet_rows') {
    const title = args.updates?.title;
    return typeof title === 'string' && title.trim().length >= 2 ? title.trim().slice(0, 120) : undefined;
  }
  const source =
    toolName === 'replace_content' ? args.replaceText
    : toolName === 'insert_content' ? args.text
    : toolName === 'add_document' ? args.content
    : undefined;
  if (typeof source !== 'string') return undefined;
  const line = source.split('\n').map((l) => l.trim()).find((l) => l.length > 0);
  if (!line) return undefined;
  const plain = line
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*+]\s+(\[[ xX]\]\s+)?/, '')
    .replace(/^\d+\.\s+/, '')
    .replace(/^>\s*/, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/~~(.*?)~~/g, '$1')
    .trim();
  if (plain.length < 6) return undefined; // too short to search reliably
  return plain.slice(0, 120);
}

/**
 * A ping hint derived from a tool's RESULT, for tools whose arguments don't
 * name the document they changed. attach_tool_sheet / add_html_tool create
 * (or connect) sheets — and add_tool_view edits a database/sheet config —
 * whose paths only the result knows — follow mode and the
 * sidebar refresh need them as documents/<path>/sheet.json. Returns undefined
 * when there is nothing to add.
 */
export function activityHintFromResult(toolName, result) {
  if (!result || typeof result !== 'object' || result.success === false) return undefined;
  // add_tool_view rewrote a database.json / sheet.json: point follow mode and
  // the open view's refresh at it (the app reloads the config on the ping).
  if (toolName === 'add_tool_view' && typeof result.source?.path === 'string') {
    const rel = result.source.path.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^documents\//, '').replace(/\/+$/, '');
    if (!rel) return undefined;
    return { documentPath: `documents/${rel}/${result.source.kind === 'database' ? 'database.json' : 'sheet.json'}` };
  }
  let sheetPath;
  if (toolName === 'attach_tool_sheet') {
    sheetPath = result.sheet?.path;
  } else if (toolName === 'add_html_tool' && Array.isArray(result.sheets)) {
    sheetPath = result.sheets.find((s) => s && s.owned)?.path;
  }
  if (typeof sheetPath !== 'string' || !sheetPath.trim()) return undefined;
  const rel = sheetPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^documents\//, '').replace(/\/+$/, '');
  return rel ? { documentPath: `documents/${rel}/sheet.json` } : undefined;
}

/**
 * Fire-and-forget activity ping for the in-app feed. Passive: never triggers
 * a consent prompt, never throws, never delays the tool response.
 *
 * The document reference is resolved to a workspace-relative registry path
 * HERE, in the MCP process — the app's main process must not do bounded
 * registry reads on cloud-streamed drives, and an unresolved reference means
 * follow mode silently can't open the file.
 *
 * Returns a promise that always resolves (never rejects). The MCP server
 * ignores it; a one-shot process such as the `hillnote` CLI awaits it briefly
 * so the ping lands before the process exits. `hint.documentPath` is an
 * already-resolved workspace-relative path — it skips the registry lookup and
 * is the only way to name a document whose file name differs from its title
 * (add_document slugifies the title).
 */
export function postToolActivityBestEffort(toolName, args, ok, hint) {
  return (async () => {
    const docRef = deriveDocRef(args);
    // HTML tools name their workspace `workspacePath`; everything else `workspace`.
    const workspaceRef = !args ? undefined
      : typeof args.workspace === 'string' && args.workspace ? args.workspace
      : typeof args.workspacePath === 'string' && args.workspacePath ? args.workspacePath
      : undefined;
    let documentPath;
    if (hint && typeof hint.documentPath === 'string' && hint.documentPath.trim()) {
      documentPath = hint.documentPath.replace(/\\/g, '/');
    } else if (args && typeof args.databasePath === 'string' && args.databasePath.trim()) {
      // Database tools: the target is a folder, not a registry document —
      // its database.json is what the app opens as the database view.
      const rel = args.databasePath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^documents\//, '').replace(/\/+$/, '');
      if (rel) documentPath = `documents/${rel}/database.json`;
    } else if (typeof docRef === 'string' && workspaceRef) {
      try {
        const workspace = await resolveWorkspace(workspaceRef);
        const absPath = await getDocumentPath(workspace.path, docRef);
        documentPath = path.relative(workspace.path, absPath).split(path.sep).join('/');
      } catch { /* fall back to the raw ref; main has its own bounded lookup */ }
    }
    await callBridge('postActivity', {
      passive: true,
      kind: 'tool',
      toolName,
      ok: ok !== false,
      isWrite: WRITE_TOOLS.has(toolName),
      workspace: workspaceRef,
      document: documentPath ?? (typeof docRef === 'string' ? docRef : undefined),
      revealText: ok !== false ? deriveRevealText(toolName, args) : undefined,
    }, { timeoutMs: ACTIVITY_TIMEOUT_MS });
  })().catch(() => { /* never let telemetry break a tool call */ });
}
