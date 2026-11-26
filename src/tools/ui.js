/**
 * UI tools — control the running Hillnote app's interface through the Agent
 * Bridge (a localhost control plane the app exposes while running). These are
 * the tools that let an agent visibly show its work to the user: open the
 * document it just wrote, switch workspaces, check what's on screen, and post
 * progress into the in-app activity feed.
 *
 * LOCAL-ONLY: these tools require a live app on the same machine and must
 * never be ported to the remote/backend MCP server.
 */
import path from 'path';
import { promises as fs } from 'fs';
import { resolveWorkspace, getDocumentPath } from '../utils/helpers.js';
import { callBridge } from '../utils/bridge.js';
import { databaseHandlers } from './database.js';
import { sheetHandlers } from './sheet.js';
import { discoverLibraries, resolveLibraryRef, resolveVolumeRef, resolveSectionRef } from './library.js';

// `[text]{#id}` section-anchor ids and library section ids both start with a
// letter (TipTap coerces digit-only attribute strings to Numbers).
const ANCHOR_ID_RE = /^[A-Za-z][\w-]{0,127}$/;

// The spot in a document a call points at, or null when it names none.
function revealTarget(args) {
  const heading = typeof args.heading === 'string' ? args.heading.trim() : '';
  const text = typeof args.text === 'string' ? args.text.trim() : '';
  const anchorId = typeof args.anchorId === 'string' ? args.anchorId.trim().replace(/^#/, '') : '';
  if (!heading && !text && !anchorId) return null;
  if (anchorId && !ANCHOR_ID_RE.test(anchorId)) {
    throw new Error(`anchorId "${anchorId}" is not a valid anchor id (letters, digits, "_" and "-", starting with a letter)`);
  }
  return { heading: heading || undefined, text: text || undefined, anchorId: anchorId || undefined };
}

// Resolve a document reference to a workspace-relative registry path
// (e.g. "documents/note.md" — the form the app's navigation expects).
// One retry after a short delay covers registry lag right after
// add_document on cloud-streamed drives.
async function resolveWorkspaceRelativeDocPath(workspace, documentRef) {
  let absPath;
  try {
    absPath = await getDocumentPath(workspace.path, documentRef);
  } catch (firstError) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    try {
      absPath = await getDocumentPath(workspace.path, documentRef);
    } catch {
      throw firstError; // the original error carries the available-docs listing
    }
  }
  return path.relative(workspace.path, absPath).split(path.sep).join('/');
}

// Resolve a database reference (folder path relative to documents/, with or
// without the "documents/" prefix, or a database name) to the documents/-
// relative folder path the MCP database tools use. Falls back to scanning
// all databases so agents get an available-databases listing on a miss.
async function resolveDatabaseRelPath(workspace, databaseRef) {
  const raw = String(databaseRef || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/^documents\//, '').replace(/\/+$/, '');
  if (raw) {
    try {
      await fs.access(path.join(workspace.path, 'documents', raw, 'database.json'));
      return raw;
    } catch { /* not a direct path — try matching by name below */ }
  }
  const listing = await databaseHandlers.list_databases({ workspace: workspace.path });
  const databases = listing?.databases || [];
  const needle = raw.toLowerCase() || String(databaseRef || '').trim().toLowerCase();
  const match = databases.find((db) => String(db.path || '').toLowerCase() === needle)
    || databases.find((db) => String(db.name || '').toLowerCase() === needle)
    || databases.find((db) => String(db.path || '').split('/').pop().toLowerCase() === needle);
  if (!match) {
    const available = databases.map((db) => `- "${db.name}" (path: ${db.path})`).join('\n');
    throw new Error(`Database "${databaseRef}" not found in workspace.\n\nAvailable databases:\n${available || 'None found.'}\n\nTip: use list_databases to see all databases.`);
  }
  return String(match.path).replace(/\\/g, '/');
}

// Resolve a sheet reference (folder path relative to documents/, with or
// without the "documents/" prefix, or a sheet name) to the documents/-
// relative folder path the MCP sheet tools use. Mirrors resolveDatabaseRelPath.
async function resolveSheetRelPath(workspace, sheetRef) {
  const raw = String(sheetRef || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/^documents\//, '').replace(/\/+$/, '');
  if (raw) {
    try {
      await fs.access(path.join(workspace.path, 'documents', raw, 'sheet.json'));
      return raw;
    } catch { /* not a direct path — try matching by name below */ }
  }
  const listing = await sheetHandlers.list_sheets({ workspace: workspace.path });
  const sheets = listing?.sheets || [];
  const needle = raw.toLowerCase() || String(sheetRef || '').trim().toLowerCase();
  const match = sheets.find((s) => String(s.path || '').toLowerCase() === needle)
    || sheets.find((s) => String(s.name || '').toLowerCase() === needle)
    || sheets.find((s) => String(s.path || '').split('/').pop().toLowerCase() === needle);
  if (!match) {
    const available = sheets.map((s) => `- "${s.name}" (path: ${s.path})`).join('\n');
    throw new Error(`Sheet "${sheetRef}" not found in workspace.\n\nAvailable sheets:\n${available || 'None found.'}\n\nTip: use list_sheets to see all sheets.`);
  }
  return String(match.path).replace(/\\/g, '/');
}

export const uiTools = [
  {
    name: 'get_app_state',
    description: 'Get what the running Hillnote app is currently showing: the open workspace, the open document (with isDirty — true means the user has unsaved edits in that document. Editing it is still safe — Hillnote merges external edits into the open editor and edits to different parts combine silently — but use targeted insert_content/replace_content on the lines you mean to change, never a whole-document rewrite, and avoid the paragraph the user is typing in), and any QuickView panel document. Requires the Hillnote app to be running; the first UI call asks the user for approval inside the app.',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'open_document',
    description: 'Open an existing document in the running Hillnote app so the user can see it. To take the user to one part of it ("show me the Risks section", "where does it say…"), pass heading (or text / anchorId): the document opens, scrolls there and the spot is highlighted — never say you cannot show a section. Accepts the same document identifiers as read_document (id, title, fileName, or registry path). Does NOT create documents — call add_document first, then open it. If you plan to modify the currently open document, re-read it right before each edit (other agents or the user may be editing it too) and make targeted edits rather than rewriting the whole document.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        document: {
          type: 'string',
          description: 'Document ID, title, fileName, or registry path'
        },
        target: {
          type: 'string',
          enum: ['main', 'quickview'],
          description: 'Where to open it. "main" (default) shows it in the main editor. "quickview" opens a read-only side panel and leaves the user\'s current document in place. heading, text and anchorId need "main".'
        },
        heading: {
          type: 'string',
          description: 'Scroll to this heading and highlight it (exact or partial match).'
        },
        text: {
          type: 'string',
          description: 'Scroll to this exact text and highlight it (first occurrence).'
        },
        anchorId: {
          type: 'string',
          description: 'Scroll to this section anchor ([text]{#id} marks, or the fragment of a doc:…#id link) and highlight it.'
        },
        focusWindow: {
          type: 'boolean',
          description: 'Bring the Hillnote window to the front (default true)'
        }
      },
      required: ['workspace', 'document']
    }
  },
  {
    name: 'open_workspace',
    description: 'Switch the running Hillnote app to a workspace (shows its landing page). Prefer open_document when you want a specific file on screen.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        focusWindow: {
          type: 'boolean',
          description: 'Bring the Hillnote window to the front (default true)'
        }
      },
      required: ['workspace']
    }
  },
  {
    name: 'scroll_to',
    description: 'Take the user to a part of a document: scroll it in the running Hillnote app to a heading or text so they can see it — opens the document in the main editor first if needed. Use this whenever they ask to see, find or go to a section ("show me the Risks section", "where does it say…"), rather than only quoting it. By default the target gets a pulsing highlight that stays until the user clicks anywhere in the editor. Matching is case-insensitive; use exact text from the document (read_document first if unsure). Fails with a clear error if the heading/text is not found.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        document: {
          type: 'string',
          description: 'Document ID, title, fileName, or registry path'
        },
        heading: {
          type: 'string',
          description: 'A heading to scroll to (exact or partial match). Provide heading, text, or anchorId.'
        },
        text: {
          type: 'string',
          description: 'Exact text to scroll to (first occurrence). Provide heading, text, or anchorId.'
        },
        anchorId: {
          type: 'string',
          description: 'A section-anchor id in the document ([text]{#id} marks, or the fragment of a doc:…#id link) to scroll to. Provide heading, text, or anchorId.'
        },
        highlight: {
          type: 'boolean',
          description: 'Pulse-highlight the target until the user clicks (default true)'
        }
      },
      required: ['workspace', 'document']
    }
  },
  {
    name: 'highlight_text',
    description: 'Flash a pulsing highlight on text in a document in the running Hillnote app, to point the user at something ("look at this part"). Opens the document and scrolls the first match into view; highlights stay until the user clicks anywhere in the editor. Purely visual — nothing is written to the document. Use exact text from the document; matching is case-insensitive.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        document: {
          type: 'string',
          description: 'Document ID, title, fileName, or registry path'
        },
        text: {
          type: 'string',
          description: 'Exact text to highlight'
        },
        all: {
          type: 'boolean',
          description: 'Highlight every occurrence (up to 20) instead of just the first (default false)'
        }
      },
      required: ['workspace', 'document', 'text']
    }
  },
  {
    name: 'open_database',
    description: 'Open a database (kanban/table/calendar board) in the running Hillnote app so the user can see it. Optionally switch views, apply filters, scroll a kanban column into view, set the calendar to month/week/day or a date, and/or flash a row to point the user at it (pulsing highlight until they click). Databases are folders, not documents — use this instead of open_document for them. Use after add_rows/update_rows to show the user what you built.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        database: {
          type: 'string',
          description: 'Database folder path relative to documents/ (as used by the database tools, e.g. "tasks" or "projects/roadmap") or the database name'
        },
        view: {
          type: 'string',
          description: 'Optional view to switch to: a view name, view id, or view type ("table", "kanban", "gallery", "calendar", "chart", "gantt", "dashboard", "map", "tool" — a Custom view rendering an HTML tool). Switching loads that view\'s saved filters.'
        },
        filters: {
          type: 'array',
          maxItems: 10,
          description: 'Optional ad-hoc filters to apply on top of the view (shown in the filter bar so the user can see and clear them). Each: { column: column name or id, operator, value }.',
          items: {
            type: 'object',
            properties: {
              column: { type: 'string', description: 'Column name or id' },
              operator: {
                type: 'string',
                enum: ['contains', 'notContains', 'equals', 'notEquals', 'greaterThan', 'lessThan', 'isEmpty', 'isNotEmpty'],
                description: 'Filter operator (default "contains"). isEmpty/isNotEmpty ignore value.'
              },
              value: { type: ['string', 'number'], description: 'Value to compare against' }
            },
            required: ['column']
          }
        },
        scrollToColumn: {
          type: 'string',
          description: 'Kanban only: horizontally scroll a column into view, matched by its header value (e.g. a status option like "In Progress")'
        },
        calendarMode: {
          type: 'string',
          enum: ['month', 'week', 'day'],
          description: 'Calendar views only: switch the calendar to month, week, or day mode (combine with view: "calendar" if not already on one)'
        },
        calendarDate: {
          type: 'string',
          description: 'Calendar views only: navigate the calendar to this date (ISO, e.g. "2026-07-15")'
        },
        highlightRow: {
          type: 'string',
          description: 'Optional row to point the user at — a row id or (partial) row title. The matching row/card is scrolled into view and flashed until the user clicks.'
        },
        focusWindow: {
          type: 'boolean',
          description: 'Bring the Hillnote window to the front (default true)'
        }
      },
      required: ['workspace', 'database']
    }
  },
  {
    name: 'open_sheet',
    description: 'Open a sheet (CSV-backed dataset) in the running Hillnote app so the user can see it. Optionally switch views, apply filters, scroll a kanban column into view, set the calendar to month/week/day or a date, and/or flash a row to point the user at it (pulsing highlight until they click). Sheets are folders, not documents — use this instead of open_document for them. Use after add_sheet_rows/update_sheet_rows to show the user what you built.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        sheet: {
          type: 'string',
          description: 'Sheet folder path relative to documents/ (as used by the sheet tools, e.g. "expenses" or "data/customers") or the sheet name'
        },
        view: {
          type: 'string',
          description: 'Optional view to switch to: a view name, view id, or view type ("table", "kanban", "gallery", "calendar", "chart", "gantt", "dashboard", "map", "tool" — a Custom view rendering an HTML tool). Switching loads that view\'s saved filters.'
        },
        filters: {
          type: 'array',
          maxItems: 10,
          description: 'Optional ad-hoc filters to apply on top of the view (shown in the filter bar so the user can see and clear them). Each: { column: column name or id, operator, value }.',
          items: {
            type: 'object',
            properties: {
              column: { type: 'string', description: 'Column name or id' },
              operator: {
                type: 'string',
                enum: ['contains', 'notContains', 'equals', 'notEquals', 'greaterThan', 'lessThan', 'isEmpty', 'isNotEmpty'],
                description: 'Filter operator (default "contains"). isEmpty/isNotEmpty ignore value.'
              },
              value: { type: ['string', 'number'], description: 'Value to compare against' }
            },
            required: ['column']
          }
        },
        scrollToColumn: {
          type: 'string',
          description: 'Kanban only: horizontally scroll a column into view, matched by its header value (e.g. a status option like "In Progress")'
        },
        calendarMode: {
          type: 'string',
          enum: ['month', 'week', 'day'],
          description: 'Calendar views only: switch the calendar to month, week, or day mode (combine with view: "calendar" if not already on one)'
        },
        calendarDate: {
          type: 'string',
          description: 'Calendar views only: navigate the calendar to this date (ISO, e.g. "2026-07-15")'
        },
        highlightRow: {
          type: 'string',
          description: 'Optional row to point the user at — a row id (from read_sheet) or (partial) row title. The matching row/card is scrolled into view and flashed until the user clicks.'
        },
        focusWindow: {
          type: 'boolean',
          description: 'Bring the Hillnote window to the front (default true)'
        }
      },
      required: ['workspace', 'sheet']
    }
  },
  {
    name: 'open_library',
    description: 'Open a library (📚 folder of sectioned volumes) in the running Hillnote app so the user can see it: its landing page (volumes, outlines, search, Import/Reindex/Share), or one section document when `section` is given. Libraries are folders, not documents — use this instead of open_document for them. Accepts the same library/volume/section references as the library tools (ids, paths, titles). Use after search_library/get_library_section to show the user the passage you cited.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        library: {
          type: 'string',
          description: 'Library id (lib-…), path (documents/<Library>) or title (from list_libraries)'
        },
        volume: {
          type: 'string',
          description: 'Optional volume id, folder or title (used to disambiguate `section`; the landing page opens either way)'
        },
        section: {
          type: 'string',
          description: 'Optional section id (s-…), section file path or exact title — opens that section document instead of the landing page'
        },
        focusWindow: {
          type: 'boolean',
          description: 'Bring the Hillnote window to the front (default true)'
        }
      },
      required: ['workspace', 'library']
    }
  },
  {
    name: 'show_slide',
    description: 'Jump a slides document (.slides.md) in the running Hillnote app to a specific slide so the user sees it — opens the deck in presentation view first if needed. Use get_slides tools or read_document to know the slide order. Returns the slide shown and the total count.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        document: {
          type: 'string',
          description: 'Slides document ID, title, fileName, or registry path (a .slides.md file)'
        },
        slideNumber: {
          type: 'integer',
          minimum: 1,
          description: 'Slide to show, 1-based (slide 1 is the first slide)'
        }
      },
      required: ['workspace', 'document', 'slideNumber']
    }
  },
  {
    name: 'open_view',
    description: 'Show Chat, Terminal, Files or the Browser filling the main area of the running Hillnote app (instead of its side panel), or go back to the workspace with view "workspace". If a tab already shows that view the app switches to it; otherwise the view opens in a new tab, so the user\'s current document stays open. Requires the Hillnote app to be running; the first UI call asks the user for approval inside the app.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name (optional — default: the workspace the app is showing; a different one is switched to first)'
        },
        view: {
          type: 'string',
          enum: ['chat', 'terminal', 'files', 'browser', 'workspace'],
          description: 'chat, terminal, files or browser to show that view; workspace to leave it'
        },
        path: {
          type: 'string',
          description: 'files only: a workspace-relative file to show in the Files view (e.g. "resources/report.pdf")'
        },
        focusWindow: {
          type: 'boolean',
          description: 'Bring the Hillnote window to the front (default true)'
        }
      },
      required: ['view']
    }
  },
  {
    name: 'notepad',
    description: 'The Notepad in the running Hillnote app: one scratchpad per workspace, in the side panel, for anything transient. When the user asks for something throwaway — a quick draft, a list for now, a number or snippet to hold on to, "jot this down", "just put it somewhere" — write it here instead of creating a document. What should last belongs in a document. Actions: read; append (add markdown at the end, leaving everything already there alone: the normal way to write); replace (swap the whole page) and clear. The page also holds the user\'s own notes, so use replace or clear only when the user asked for that or the text is yours; they run in the open panel so the user can undo them. By default a write opens the panel, unless Chat or the terminal is showing there. Desktop app must be running.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name (optional — default: the workspace the app is showing; a different one is switched to first)'
        },
        action: {
          type: 'string',
          enum: ['read', 'append', 'replace', 'clear']
        },
        text: {
          type: 'string',
          description: 'append / replace: markdown, about 30 KB at most per call'
        },
        show: {
          type: 'boolean',
          description: 'true: open the Notepad panel even over Chat or the terminal (when the user asked to see it). false: leave it closed. Default: open it unless that would hide Chat or the terminal.'
        },
        focusWindow: {
          type: 'boolean',
          description: 'Bring the Hillnote window to the front (default false)'
        }
      },
      required: ['action']
    }
  },
  {
    name: 'build_mode',
    description: 'Drive Build mode in the running Hillnote app — its coding side, with the workspace\'s coding projects and a code editor. Actions: enter (switch to Build mode; with project, open that project in the code editor), exit (back to the documents side), open_project, open_file (a file of a project in the code editor, optionally at a line — use it to show the user code you wrote or are talking about), send_to_terminal (type an instruction at the project\'s coding agent, or a shell command at a prompt in the project folder). send_to_terminal only TYPES: nothing is sent or run until the user presses Enter (with no agent open, the app\'s "Ask agent" dialog opens holding the request). Views open in the tab already showing them, otherwise in a new tab. Desktop app only; requires it to be running.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name (optional — default: the workspace the app is showing; a different one is switched to first)'
        },
        action: {
          type: 'string',
          enum: ['enter', 'exit', 'open_project', 'open_file', 'send_to_terminal']
        },
        project: {
          type: 'string',
          description: 'Project name, folder or id. Default: the project open in the code editor. A miss lists the projects.'
        },
        file: {
          type: 'string',
          description: 'open_file: path inside the project (e.g. "src/App.jsx") or an absolute path inside it'
        },
        line: {
          type: 'integer',
          minimum: 1,
          description: 'open_file: 1-based line to show'
        },
        text: {
          type: 'string',
          maxLength: 2000,
          description: 'send_to_terminal: the instruction for the agent, or the shell command'
        },
        to: {
          type: 'string',
          enum: ['agent', 'shell'],
          description: 'send_to_terminal: agent (default) = the project\'s coding agent; shell = a shell prompt in the project folder'
        },
        agent: {
          type: 'string',
          description: 'send_to_terminal: which coding agent (e.g. "claude", "codex"). Default: the one open in the project, else the one used last.'
        },
        focusWindow: {
          type: 'boolean',
          description: 'Bring the Hillnote window to the front (default true)'
        }
      },
      required: ['action']
    }
  },
  {
    name: 'post_activity',
    description: 'Post a short human-readable status line (e.g. "Drafting section 2…") to Hillnote\'s in-app agent activity feed so the user can follow your progress. Use at the start of each major step of a longer task. Optionally reference the workspace/document you are working on.',
    inputSchema: {
      type: 'object',
      properties: {
        message: {
          type: 'string',
          maxLength: 200,
          description: 'Status line shown to the user (max 200 chars)'
        },
        workspace: {
          type: 'string',
          description: 'Workspace path or name this status relates to (optional)'
        },
        document: {
          type: 'string',
          description: 'Document this status relates to (optional)'
        }
      },
      required: ['message']
    }
  },
  {
    name: 'check_preview',
    description: 'Check a page of the app you are building (a Hillnote Builds project) the way the user would see it: Hillnote loads it in a hidden browser window and reports console errors and warnings, uncaught exceptions and failed requests, with a screenshot (returned as an image, and saved as a PNG). Use it after a change to see whether the page works. Pages of this computer\'s own servers only (localhost). Without url: the app Hillnote is running for the open project; a path such as "/settings" is a page of that app. Each check starts like a new visitor (no cookies or storage). Requires the Hillnote app to be running.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'A page of this computer\'s own servers (http://localhost:5173/settings), or a path on the app Hillnote is running ("/settings"). Default: that app\'s address.'
        },
        click: {
          type: 'string',
          description: 'A CSS selector to click once the page has loaded (optional), e.g. "button[type=submit]"'
        },
        width: {
          type: 'integer',
          minimum: 320,
          maximum: 2560,
          description: 'Window width in pixels (default 1280; 390 for a phone)'
        }
      }
    }
  }
];

export const uiHandlers = {
  get_app_state: async () => {
    const state = await callBridge('getAppState');
    return { success: true, appState: state };
  },

  open_document: async (args) => {
    if (!args.workspace || !args.document) {
      throw new Error('workspace and document are required');
    }
    const reveal = revealTarget(args);
    if (reveal && args.target === 'quickview') {
      throw new Error('heading, text and anchorId scroll the main editor, and QuickView cannot be scrolled. Leave out target to open the document in the main editor.');
    }
    // Resolve locally FIRST so agents get the rich not-found errors
    // (with available-document listings) before we touch the bridge.
    const workspace = await resolveWorkspace(args.workspace);
    const documentPath = await resolveWorkspaceRelativeDocPath(workspace, args.document);

    if (reveal) {
      const revealed = await callBridge('revealInDocument', {
        workspacePath: workspace.path,
        workspaceName: workspace.name,
        workspaceId: workspace.id,
        documentPath,
        ...reveal,
        highlight: true,
        focusWindow: args.focusWindow !== false
      }, { timeoutMs: 45000 });
      return { success: true, ...revealed };
    }

    const result = await callBridge('openDocument', {
      workspacePath: workspace.path,
      workspaceName: workspace.name,
      workspaceId: workspace.id,
      documentPath,
      documentName: documentPath.split('/').pop(),
      target: args.target === 'quickview' ? 'quickview' : 'main',
      focusWindow: args.focusWindow !== false
    });

    return { success: true, ...result };
  },

  open_workspace: async (args) => {
    if (!args.workspace) {
      throw new Error('workspace is required');
    }
    const workspace = await resolveWorkspace(args.workspace);
    const result = await callBridge('openWorkspace', {
      workspacePath: workspace.path,
      workspaceName: workspace.name,
      workspaceId: workspace.id,
      focusWindow: args.focusWindow !== false
    });
    return { success: true, ...result };
  },

  scroll_to: async (args) => {
    if (!args.workspace || !args.document) {
      throw new Error('workspace and document are required');
    }
    const reveal = revealTarget(args);
    if (!reveal) {
      throw new Error('Provide heading, text, or anchorId to scroll to');
    }
    const workspace = await resolveWorkspace(args.workspace);
    const documentPath = await resolveWorkspaceRelativeDocPath(workspace, args.document);

    // Opening + loading the document can be slow on cloud-streamed drives —
    // give the app time to complete before giving up.
    const result = await callBridge('revealInDocument', {
      workspacePath: workspace.path,
      workspaceName: workspace.name,
      workspaceId: workspace.id,
      documentPath,
      ...reveal,
      highlight: args.highlight !== false
    }, { timeoutMs: 45000 });

    return { success: true, ...result };
  },

  highlight_text: async (args) => {
    if (!args.workspace || !args.document || !args.text) {
      throw new Error('workspace, document, and text are required');
    }
    const workspace = await resolveWorkspace(args.workspace);
    const documentPath = await resolveWorkspaceRelativeDocPath(workspace, args.document);

    const result = await callBridge('revealInDocument', {
      workspacePath: workspace.path,
      workspaceName: workspace.name,
      workspaceId: workspace.id,
      documentPath,
      text: String(args.text).trim(),
      highlight: true,
      all: args.all === true
    }, { timeoutMs: 45000 });

    return { success: true, ...result };
  },

  open_database: async (args) => {
    if (!args.workspace || !args.database) {
      throw new Error('workspace and database are required');
    }
    const workspace = await resolveWorkspace(args.workspace);
    const relPath = await resolveDatabaseRelPath(workspace, args.database);

    const result = await callBridge('showDatabase', {
      workspacePath: workspace.path,
      workspaceName: workspace.name,
      workspaceId: workspace.id,
      databasePath: `documents/${relPath}`,
      view: typeof args.view === 'string' ? args.view : undefined,
      filters: Array.isArray(args.filters) ? args.filters : undefined,
      scrollToColumn: typeof args.scrollToColumn === 'string' ? args.scrollToColumn : undefined,
      calendarMode: typeof args.calendarMode === 'string' ? args.calendarMode : undefined,
      calendarDate: typeof args.calendarDate === 'string' ? args.calendarDate : undefined,
      highlightRow: typeof args.highlightRow === 'string' ? args.highlightRow : undefined,
      focusWindow: args.focusWindow !== false
    }, { timeoutMs: 45000 });

    return { success: true, database: relPath, ...result };
  },

  open_sheet: async (args) => {
    if (!args.workspace || !args.sheet) {
      throw new Error('workspace and sheet are required');
    }
    const workspace = await resolveWorkspace(args.workspace);
    const relPath = await resolveSheetRelPath(workspace, args.sheet);

    const result = await callBridge('showSheet', {
      workspacePath: workspace.path,
      workspaceName: workspace.name,
      workspaceId: workspace.id,
      sheetPath: `documents/${relPath}`,
      view: typeof args.view === 'string' ? args.view : undefined,
      filters: Array.isArray(args.filters) ? args.filters : undefined,
      scrollToColumn: typeof args.scrollToColumn === 'string' ? args.scrollToColumn : undefined,
      calendarMode: typeof args.calendarMode === 'string' ? args.calendarMode : undefined,
      calendarDate: typeof args.calendarDate === 'string' ? args.calendarDate : undefined,
      highlightRow: typeof args.highlightRow === 'string' ? args.highlightRow : undefined,
      focusWindow: args.focusWindow !== false
    }, { timeoutMs: 45000 });

    return { success: true, sheet: relPath, ...result };
  },

  open_library: async (args) => {
    if (!args.workspace || !args.library) {
      throw new Error('workspace and library are required');
    }
    // Resolve locally FIRST so agents get the rich not-found errors (with
    // available-library listings) before we touch the bridge.
    const workspace = await resolveWorkspace(args.workspace);
    const libraries = await discoverLibraries(workspace.path);
    const library = resolveLibraryRef(libraries, args.library, workspace.name);
    const volume = typeof args.volume === 'string' && args.volume.trim() ? resolveVolumeRef(library, args.volume, libraries) : null;
    let section = null;
    if (typeof args.section === 'string' && args.section.trim()) {
      const hit = await resolveSectionRef(workspace.path, libraries, {
        section: args.section,
        library: library.id,
        volume: volume ? volume.id : undefined
      }, workspace.name);
      section = { id: hit.row.id, title: hit.row.title, file: `${hit.volume.path}/sections/${hit.row.file.replace(/^sections\//, '')}`, volume: hit.volume };
    }

    const result = await callBridge('showLibrary', {
      workspacePath: workspace.path,
      workspaceName: workspace.name,
      workspaceId: workspace.id,
      libraryPath: library.path,
      volumeFolder: section ? section.volume.folder : (volume ? volume.folder : undefined),
      sectionFile: section ? section.file : undefined,
      focusWindow: args.focusWindow !== false
    }, { timeoutMs: 45000 });

    return {
      success: true,
      library: { id: library.id, title: library.title, path: library.path },
      ...(volume ? { volume: { id: volume.id, title: volume.title, folder: volume.folder } } : {}),
      ...(section ? { section: { id: section.id, title: section.title, file: section.file } } : {}),
      ...result
    };
  },

  show_slide: async (args) => {
    if (!args.workspace || !args.document) {
      throw new Error('workspace and document are required');
    }
    const slideNumber = Number(args.slideNumber);
    if (!Number.isInteger(slideNumber) || slideNumber < 1) {
      throw new Error('slideNumber must be an integer >= 1 (1-based)');
    }
    const workspace = await resolveWorkspace(args.workspace);
    const documentPath = await resolveWorkspaceRelativeDocPath(workspace, args.document);
    if (!documentPath.endsWith('.slides.md')) {
      throw new Error(`"${args.document}" is not a slides document (${documentPath}). show_slide only works on .slides.md files; use scroll_to for regular documents.`);
    }

    const result = await callBridge('showSlide', {
      workspacePath: workspace.path,
      workspaceName: workspace.name,
      workspaceId: workspace.id,
      documentPath,
      slideIndex: slideNumber - 1
    }, { timeoutMs: 45000 });

    return { success: true, ...result };
  },

  check_preview: async (args) => {
    const width = args.width === undefined || args.width === null || args.width === '' ? undefined : Number(args.width);
    if (width !== undefined && !(Number.isInteger(width) && width >= 320 && width <= 2560)) {
      throw new Error('width must be a whole number of pixels from 320 to 2560');
    }
    const report = await callBridge('checkPreview', {
      url: typeof args.url === 'string' ? args.url : undefined,
      click: typeof args.click === 'string' && args.click.trim() ? args.click : undefined,
      width
    }, { timeoutMs: 90000 });
    // The MCP server sends the screenshot as an image (index.js reads _images).
    return { success: true, ...report, ...(report?.screenshot ? { _images: [report.screenshot] } : {}) };
  },

  // Main-area views + Build mode: the app runs the same executor its own
  // Chat uses (lib/viewTools.js) and reports what really happened.
  open_view: async (args) => {
    const view = typeof args.view === 'string' ? args.view.trim().toLowerCase() : '';
    if (!['chat', 'terminal', 'files', 'browser', 'workspace'].includes(view)) {
      throw new Error('view must be one of chat, terminal, files, browser, workspace');
    }
    const workspace = args.workspace ? await resolveWorkspace(args.workspace) : null;
    const result = await callBridge('appControl', {
      tool: 'show_user_view',
      args: { view, ...(typeof args.path === 'string' && args.path.trim() ? { path: args.path.trim() } : {}) },
      ...(workspace ? { workspacePath: workspace.path } : {}),
      focusWindow: args.focusWindow !== false
    }, { timeoutMs: 45000 });
    return { success: true, ...result };
  },

  build_mode: async (args) => {
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
    if (!['enter', 'exit', 'open_project', 'open_file', 'send_to_terminal'].includes(action)) {
      throw new Error('action must be one of enter, exit, open_project, open_file, send_to_terminal');
    }
    if (action === 'open_file' && !(typeof args.file === 'string' && args.file.trim())) {
      throw new Error('file is required for open_file');
    }
    if (action === 'send_to_terminal' && !(typeof args.text === 'string' && args.text.trim())) {
      throw new Error('text is required for send_to_terminal');
    }
    const line = args.line === undefined || args.line === null || args.line === '' ? undefined : Number(args.line);
    if (line !== undefined && !(Number.isInteger(line) && line >= 1)) {
      throw new Error('line must be a whole number from 1');
    }
    const workspace = args.workspace ? await resolveWorkspace(args.workspace) : null;
    const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    const result = await callBridge('appControl', {
      tool: 'build_mode',
      args: {
        action,
        project: pick(args.project),
        file: pick(args.file),
        line,
        text: pick(args.text),
        to: args.to === 'shell' ? 'shell' : undefined,
        agent: pick(args.agent)
      },
      ...(workspace ? { workspacePath: workspace.path } : {}),
      focusWindow: args.focusWindow !== false
    }, { timeoutMs: 45000 });
    return { success: true, ...result };
  },

  // The Notepad, the models' scratchpad: same executor as the app's own Chat.
  notepad: async (args) => {
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
    if (!['read', 'append', 'replace', 'clear'].includes(action)) {
      throw new Error('action must be one of read, append, replace, clear');
    }
    const text = typeof args.text === 'string' ? args.text : '';
    if ((action === 'append' || action === 'replace') && !text.trim()) {
      throw new Error(`text is required for ${action}`);
    }
    // The bridge takes 32 kB per call, escapes included.
    if (Buffer.byteLength(JSON.stringify(text), 'utf8') > 30000) {
      throw new Error('text is too long for one call (about 30 KB at most): send it in parts with append, or put it in a document');
    }
    const workspace = args.workspace ? await resolveWorkspace(args.workspace) : null;
    const result = await callBridge('appControl', {
      tool: 'notepad',
      args: {
        action,
        ...(text ? { text } : {}),
        ...(typeof args.show === 'boolean' ? { show: args.show } : {})
      },
      ...(workspace ? { workspacePath: workspace.path } : {}),
      // Jotting something down is no reason to pull the window forward.
      focusWindow: args.focusWindow === true
    }, { timeoutMs: 45000 });
    return { success: true, ...result };
  },

  post_activity: async (args) => {
    if (!args.message || typeof args.message !== 'string') {
      throw new Error('message is required');
    }
    const result = await callBridge('postActivity', {
      kind: 'status',
      message: args.message,
      workspace: typeof args.workspace === 'string' ? args.workspace : undefined,
      document: typeof args.document === 'string' ? args.document : undefined
    });
    return { success: true, ...result };
  }
};
