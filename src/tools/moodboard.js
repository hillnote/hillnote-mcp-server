/**
 * Moodboard tools for MCP server
 * File-level read/add/update/remove/clear for `.moodboard.md` boards, plus the agent
 * guide. Every mutating tool writes the board file on disk directly; an open
 * board in the app re-parses the file automatically.
 *
 * Schema + validation live in ../utils/moodboardParser.mjs (byte-identical
 * copy of HillnoteApp/src/lib/moodboardParser.mjs — edit the canonical
 * source, then re-copy).
 */

import { promises as fs } from 'fs';
import path from 'path';
import { resolveWorkspace, resolveInsideWorkspace, readFileCapped, isEncryptedContent, encryptedEditMessage } from '../utils/helpers.js';
import { withDocumentLock } from './content.js';
import { callBridge } from '../utils/bridge.js';
import {
  parseMoodboard,
  serializeMoodboard,
  normalizeItem,
  normalizeConnector,
  applyItemPatch,
  describeInvalidItem,
  summarizeMoodboard,
  emptyBoard,
  ITEM_TYPES,
} from '../utils/moodboardParser.mjs';
import { fitPatchHeight, fitSpecHeight } from '../utils/moodboard/textFit.mjs';
import { checkConnectorSpec, checkItemSpec, lintFields } from '../utils/moodboard/boardLint.mjs';
import { MOODBOARD_GUIDE } from '../utils/moodboard/agentGuide.mjs';
import { applyConnectorPatch, resolveItemRefs, selectForRead } from '../utils/moodboard/agentEdits.mjs';
import {
  DRAW_INPUT_PROPERTIES,
  DRAW_TOOL_DESCRIPTION,
  DRAW_TOOL_NAME,
  compileDrawing,
  connectorsSurvivingRedraw,
  findDrawing,
  reuseDrawingIds,
} from '../utils/moodboard/compileDrawing.mjs';

// Bound the number of items / connectors a single add_moodboard_items call may
// add (and update_moodboard_items may patch), so a model can't allocate a
// giant serialized file in one go.
const MAX_ITEMS_PER_CALL = 500;
const MAX_CONNECTORS_PER_CALL = 1000;
// Bound remove_moodboard_items id lists (each is a Set lookup, but keep the
// argument size sane).
const MAX_IDS_PER_CALL = 5000;
// Items + connectors a read may return, leaving room under the response cap.
const READ_CHAR_BUDGET = 80_000;
// View-only lock (board.locked, set by the user in the app). Every mutating
// tool refuses to write while it is on: the lock is the user's explicit
// "nothing moves" guarantee, so an agent must not edit around it.
const LOCKED_ERROR = 'This moodboard is locked (view-only). Ask the user to unlock it (lock button in the board\'s right rail) before adding, updating, removing or clearing items.';
const lockedError = (data) => (data?.board?.locked ? { error: LOCKED_ERROR } : null);

const MOODBOARD_EXT = '.moodboard.md';


const ITEM_TYPE_LIST = ITEM_TYPES.join(', ');

// Item fields shared by add_moodboard_items (after `type`) and
// update_moodboard_items (after `id`) — one block so the two schemas never drift.
const ITEM_FIELD_PROPS = {
  x: { type: 'number', description: 'X position in world px (default: 0)' },
  y: { type: 'number', description: 'Y position in world px (default: 0)' },
  w: { type: 'number', description: 'Width (default per type: image 320, doc 260, video 320, text 220, link 280, swatch 120, frame 600, shape 160, sticky 200)' },
  h: { type: 'number', description: 'Height (default per type: image 240, doc 56, video 180, link 96, swatch 120, frame 400, shape 120). Omit on text and sticky notes and the box is fitted to the text; changing text, w or fontSize later re-fits it unless you also pass h' },
  locked: { type: 'boolean', description: 'Prevent moving/resizing in the app (default: false)' },
  opacity: { type: 'number', description: 'Opacity 0..1 (default: 1)' },
  src: { type: 'string', description: 'image: "resources/images/<board>/<file>" or "https://…" (required)' },
  fit: { type: 'string', enum: ['cover', 'contain'], description: 'image: how the picture fills its frame (default: "cover")' },
  caption: { type: 'string', description: 'image: caption under the picture' },
  path: { type: 'string', description: 'doc: workspace-relative document path, e.g. "documents/notes.md" (required)' },
  expanded: { type: 'boolean', description: 'doc: show a content preview (default: false)' },
  previewHeight: { type: 'number', description: 'doc: height when expanded (default: 320)' },
  color: { type: 'string', description: 'doc/frame/sticky: tint key (coral, peach, sand, mint, sage, fog, dusk, blossom); frame also accepts a #rrggbb hex; sticky defaults to "sand" (yellow) and is never uncoloured. text: #rrggbb text colour' },
  url: { type: 'string', description: 'video: YouTube/Vimeo URL (required unless provider+videoId given). link: http(s) URL (required)' },
  provider: { type: 'string', enum: ['youtube', 'vimeo'], description: 'video: provider (alternative to url)' },
  videoId: { type: 'string', description: 'video: provider video id (alternative to url)' },
  title: { type: 'string', description: 'video/link/frame: title text' },
  description: { type: 'string', description: 'link: short blurb shown on the card (≤ 300 chars; the app fills it from og:description when omitted)' },
  image: { type: 'string', description: 'link: https URL of a preview picture (the app fetches og:image automatically when omitted and grows the card to 200 tall)' },
  text: { type: 'string', description: 'text/sticky: note content (required for text; a sticky may start blank). Keep it to one idea, ≤120 chars. shape: optional centred label' },
  fontSize: { type: 'number', description: 'text/sticky/shape: 14, 16, 20 or 28 (default: 16; use 28 for a title)' },
  align: { type: 'string', enum: ['left', 'center', 'right'], description: 'text/sticky: alignment (default: "left"). shape: label alignment (default: "center")' },
  tint: { type: 'string', description: 'text: optional highlight tint key (omit for plain free-floating handwritten text) (coral, peach, sand, mint, sage, fog, dusk, blossom)' },
  hex: { type: 'string', description: 'swatch: #rrggbb colour (required)' },
  label: { type: 'string', description: 'swatch: label under the colour' },
  kind: { type: 'string', enum: ['rect', 'ellipse', 'diamond'], description: 'shape: geometry (default: "rect")' },
  fill: { type: 'string', description: 'shape: tint key (adapts to dark mode), #rrggbb or "transparent" (default: "transparent")' },
  stroke: { type: 'string', description: 'shape: tint key, #rrggbb or "transparent" (default: "#1e1e1e")' },
  strokeWidth: { type: 'number', description: 'shape: outline width (default: 2)' },
  radius: { type: 'number', description: 'shape: corner radius for rect' }
};
// Optional fields an update may REMOVE by passing null.
const nullable = (prop) => ({ ...prop, type: [prop.type, 'null'], description: `${prop.description}; null removes it` });
const UPDATE_FIELD_PROPS = {
  ...ITEM_FIELD_PROPS,
  caption: nullable(ITEM_FIELD_PROPS.caption),
  previewHeight: nullable(ITEM_FIELD_PROPS.previewHeight),
  color: nullable(ITEM_FIELD_PROPS.color),
  title: nullable(ITEM_FIELD_PROPS.title),
  tint: nullable(ITEM_FIELD_PROPS.tint),
  label: nullable(ITEM_FIELD_PROPS.label),
  radius: nullable(ITEM_FIELD_PROPS.radius),
  description: nullable(ITEM_FIELD_PROPS.description),
  image: nullable(ITEM_FIELD_PROPS.image)
};

const INCLUDE_SUMMARY_PROP = { type: 'boolean', description: 'Also return an English summary of the whole board (default: false; read_moodboard always includes it)' };

/**
 * Moodboard tool definitions for MCP
 */
export const moodboardTools = [
  {
    name: 'get_moodboard_guide',
    description: 'Get the guide for moodboards (.moodboard.md) in Hillnote: free-form boards of images, document cards, videos, text notes, sticky notes, link cards, colour swatches, frames and shapes, joined by arrows. Call this before add_moodboard_items, because it explains item types, coordinates and default sizes. draw_on_moodboard does not need it.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: []
    }
  },
  {
    name: 'read_moodboard',
    description: 'Read and parse a moodboard file (.moodboard.md), returning an English summary plus every item (with its id, type, position, size and properties), every connector, and the board settings. Use this before connecting to or removing existing items. On a big board, pass ids, region or compact to read less. NEVER use read_document on moodboard files — it returns raw JSON.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        moodboardPath: {
          type: 'string',
          description: 'Moodboard file path relative to workspace (e.g., "documents/brand-inspiration.moodboard.md")'
        },
        ids: { type: 'array', items: { type: 'string' }, description: 'Only these items, and connectors attached to them' },
        region: {
          type: 'object',
          description: 'Only items touching this area of the board (world pixels), and connectors attached to them',
          properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } },
          required: ['x', 'y', 'w', 'h']
        },
        compact: { type: 'boolean', description: 'Return only id, type, position, size and a short label for each item' }
      },
      required: ['workspace', 'moodboardPath']
    }
  },
  {
    name: 'add_moodboard_items',
    description: `Add items (and optional connectors between them) to a moodboard file. Writes directly to the .moodboard.md file on disk; the app re-parses open boards automatically. Item types: ${ITEM_TYPE_LIST}. Coordinates are world pixels, origin top-left, +x right / +y down — start near (0,0), lay items out in 320px columns with 40px gutters, max 4 items per row, use frames as section backgrounds. Omit w/h to get the type default; omit h on text and sticky notes to fit the box to its text. For diagrams use draw_on_moodboard instead, which needs no coordinates. Image src MUST be "resources/images/<board>/<file>" or an https:// URL — never base64, data: or absolute paths (such items are dropped). Connectors may reference items added in this same call with "#<index>" (0-based index into items) or by a name you put in the item's "ref" field. Pass only connectors to join items already on the board. Results include issues: anything that overlaps, is cut off or is hidden behind a box. Items are appended (frames go to the back layer); the file is never rebuilt — use clear_moodboard to start over. Call get_moodboard_guide first.`,
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        moodboardPath: {
          type: 'string',
          description: 'Moodboard file path relative to workspace (e.g., "documents/brand-inspiration.moodboard.md"). The file must already exist — create it with add_document first.'
        },
        items: {
          type: 'array',
          description: `Items to add (max ${MAX_ITEMS_PER_CALL} per call). Ids are assigned by the system and returned. Optional when connectors are given.`,
          items: {
            type: 'object',
            properties: {
              type: {
                type: 'string',
                enum: [...ITEM_TYPES],
                description: 'Item type'
              },
              ref: { type: 'string', description: 'A name connectors in this call can use instead of "#<index>"' },
              ...ITEM_FIELD_PROPS
            },
            required: ['type']
          }
        },
        connectors: {
          type: 'array',
          description: 'Optional connectors. Endpoints are an existing item id, "#<index>" for an item in this call, { "item": id|"#<index>", "side": "auto"|"top"|"right"|"bottom"|"left" }, or a free point { "x", "y" }. Unknown endpoints and self-loops are dropped.',
          items: {
            type: 'object',
            properties: {
              from: {
                description: 'Start endpoint: item id string, "#<index>" alias, { item, side? } or { x, y }',
                anyOf: [{ type: 'string' }, { type: 'object' }]
              },
              to: {
                description: 'End endpoint: item id string, "#<index>" alias, { item, side? } or { x, y }',
                anyOf: [{ type: 'string' }, { type: 'object' }]
              },
              label: { type: 'string', description: 'Short label drawn at the midpoint (≤ 3 words)' },
              style: {
                type: 'object',
                properties: {
                  color: { type: 'string', description: '#rrggbb (default: "#1e1e1e")' },
                  width: { type: 'number', description: '1..12 (default: 2)' },
                  dash: { type: 'string', enum: ['solid', 'dashed', 'dotted'], description: 'Line dash (default: "solid")' },
                  start: { type: 'string', enum: ['none', 'arrow', 'dot'], description: 'Start marker (default: "none")' },
                  end: { type: 'string', enum: ['none', 'arrow', 'dot'], description: 'End marker (default: "arrow")' },
                  curve: { type: 'string', enum: ['curved', 'straight', 'elbow'], description: 'Path shape (default: "curved")' }
                }
              }
            },
            required: ['from', 'to']
          }
        },
        includeSummary: INCLUDE_SUMMARY_PROP
      },
      required: ['workspace', 'moodboardPath']
    }
  },
  {
    name: DRAW_TOOL_NAME,
    description: DRAW_TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        moodboardPath: {
          type: 'string',
          description: 'Moodboard file path relative to workspace (e.g., "documents/brand-inspiration.moodboard.md"). The file must already exist — create it with add_document first.'
        },
        ...DRAW_INPUT_PROPERTIES
      },
      required: ['workspace', 'moodboardPath']
    }
  },
  {
    name: 'render_moodboard',
    description: 'See a moodboard as a picture. Returns a PNG of the board, or part of it, painted the way Export as Image paints it, plus the same issues a write reports. Use it after drawing to check the result. A large board is scaled down to about 1.6 megapixels, so pass ids or region to look closer. Needs the Hillnote app running. If it is not, the result has rendered: false, a reason and the issues, and the app is never launched.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace name or path' },
        moodboardPath: { type: 'string', description: 'Path to the .moodboard.md file, relative to the workspace' },
        ids: { type: 'array', items: { type: 'string' }, description: 'Only these items and the arrows between them' },
        region: {
          type: 'object',
          properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } },
          required: ['x', 'y', 'w', 'h'],
          description: 'Only this rectangle of the board, in world pixels'
        }
      },
      required: ['workspace', 'moodboardPath']
    }
  },
  {
    name: 'update_moodboard_items',
    description: `Patch existing moodboard items in place by id — move, resize, recaption, retitle, retint, relock or change any field an add_moodboard_items item accepts. Connectors stay attached (their endpoints follow the item). Get ids from read_moodboard or a previous add_moodboard_items result. Each update is merged over the current item and re-validated: only the fields you pass change; pass null for an optional field (caption, title, label, color, tint, radius, previewHeight) to remove it; an update that would leave the item invalid (a non-portable image src, a non-http link url, a bad swatch hex…) is skipped with a reason and the item is left unchanged. Items with locked: true are skipped unless the update itself sets locked: false. The type of an item cannot be changed — remove it and add a new one instead. Pass connectors to change arrows: re-point an end, relabel or restyle. Writes directly to the .moodboard.md file on disk; max ${MAX_ITEMS_PER_CALL} updates per call.`,
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        moodboardPath: {
          type: 'string',
          description: 'Moodboard file path relative to workspace (e.g., "documents/brand-inspiration.moodboard.md")'
        },
        updates: {
          type: 'array',
          description: `Items to patch (max ${MAX_ITEMS_PER_CALL} per call). Each entry is { id, ...fields } — only the given fields change; type is immutable.`,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Id of the existing item to change (from read_moodboard)' },
              ...UPDATE_FIELD_PROPS
            },
            required: ['id']
          }
        },
        connectors: {
          type: 'array',
          description: 'Connectors to patch. Each entry is { id, from?, to?, label?, style? }: only the given fields change, style merges over the current style, and label: null removes the label. Connector ids come from read_moodboard or add_moodboard_items.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Id of the connector to change' },
              from: { description: 'New start: item id, { item, side? } or { x, y }', anyOf: [{ type: 'string' }, { type: 'object' }] },
              to: { description: 'New end: item id, { item, side? } or { x, y }', anyOf: [{ type: 'string' }, { type: 'object' }] },
              label: { type: ['string', 'null'], description: 'New label; null removes it' },
              style: { type: 'object', description: 'Any of color, width, dash, start, end, curve' }
            },
            required: ['id']
          }
        },
        includeSummary: INCLUDE_SUMMARY_PROP
      },
      required: ['workspace', 'moodboardPath']
    }
  },
  {
    name: 'remove_moodboard_items',
    description: 'Remove items or connectors from a moodboard file by id. Connectors attached to a removed item are removed too. Get ids from read_moodboard or from a previous add_moodboard_items result. To change an item\'s position, size or content use update_moodboard_items instead of remove + add. Writes directly to the .moodboard.md file on disk.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        moodboardPath: {
          type: 'string',
          description: 'Moodboard file path relative to workspace (e.g., "documents/brand-inspiration.moodboard.md")'
        },
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Item ids to remove'
        },
        connectorIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Connector ids to remove, leaving their items in place'
        },
        includeSummary: INCLUDE_SUMMARY_PROP
      },
      required: ['workspace', 'moodboardPath']
    }
  },
  {
    name: 'clear_moodboard',
    description: 'Remove every item, connector and pen stroke from a moodboard file, keeping its background/texture settings. Only for "start over" — prefer remove_moodboard_items for targeted edits. Permanently erases the board contents: on a non-empty board you must pass confirm: true.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path or name'
        },
        moodboardPath: {
          type: 'string',
          description: 'Moodboard file path relative to workspace (e.g., "documents/brand-inspiration.moodboard.md")'
        },
        confirm: {
          type: 'boolean',
          description: 'Must be true to clear a non-empty board. Confirm with the user before passing this.'
        }
      },
      required: ['workspace', 'moodboardPath']
    }
  }
];

// ---- file helpers ----------------------------------------------------------------

/**
 * Resolve workspace + moodboardPath to an absolute, workspace-confined file
 * path. Refuses non-.moodboard.md targets so board JSON can never be written
 * over a regular document. Returns { filePath } or { error }.
 */
async function resolveBoardFile(args) {
  if (!args.workspace) return { error: 'workspace parameter is required' };
  if (!args.moodboardPath) return { error: 'moodboardPath parameter is required' };
  if (typeof args.moodboardPath !== 'string' || !args.moodboardPath.toLowerCase().endsWith(MOODBOARD_EXT)) {
    return { error: `moodboardPath must point to a ${MOODBOARD_EXT} file (e.g., "documents/brand-inspiration${MOODBOARD_EXT}").` };
  }

  const workspace = await resolveWorkspace(args.workspace);
  let filePath;
  try {
    filePath = resolveInsideWorkspace(workspace.path, args.moodboardPath, 'moodboardPath');
  } catch (e) {
    return { error: e.message };
  }

  // add_document reports paths relative to documents/ — accept those too when
  // the literal path does not exist but documents/<path> does.
  try {
    await fs.access(filePath);
  } catch {
    const normalized = args.moodboardPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized.startsWith('documents/')) {
      try {
        const alt = resolveInsideWorkspace(workspace.path, `documents/${normalized}`, 'moodboardPath');
        await fs.access(alt);
        filePath = alt;
      } catch {
        // keep the literal path; callers report ENOENT
      }
    }
  }

  return { filePath, workspace };
}

/**
 * Read + parse a board file. Returns { data, warnings } or { error }.
 * A missing file is an error here — boards are created with add_document so
 * the registry (emoji, position, tab) stays in sync; the tools never create
 * files on their own.
 */
async function readBoardFile(filePath, moodboardPath) {
  let content;
  try {
    content = await readFileCapped(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { error: `Moodboard file not found: ${moodboardPath}. Create it first with add_document (title ending in ${MOODBOARD_EXT}, no content), then call this tool again with the path it returns.` };
    }
    return { error: `Failed to read moodboard: ${error.message}` };
  }
  // Password-protected: it would read as "no board block", and the next
  // write would replace the encrypted board.
  if (isEncryptedContent(content)) {
    return { error: `${encryptedEditMessage(moodboardPath)} Its items can't be read here either.` };
  }

  const parsed = parseMoodboard(content);
  const warnings = [];
  if (!parsed.ok) {
    if (parsed.reason === 'invalid-json') {
      return { error: `Moodboard file is corrupt (the \`\`\`moodboard fence does not contain valid JSON): ${moodboardPath}. Nothing was changed. Ask the user to fix or recreate the board, or call clear_moodboard with confirm: true to reset it.` };
    }
    // 'no-fence': content present but no board block — treat as an empty
    // board but tell the agent, since the existing text will be replaced on
    // the next write.
    warnings.push(`File has no \`\`\`moodboard block; treating it as an empty board. Any existing non-board content in ${moodboardPath} will be replaced by the next write.`);
  }
  return { data: parsed.board || emptyBoard(), warnings };
}

// Temp + rename, so a watcher or another reader never sees half a board.
async function writeBoardFile(filePath, data) {
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fs.writeFile(tempPath, serializeMoodboard(data), 'utf-8');
    await fs.rename(tempPath, filePath);
  } catch (error) {
    try { await fs.unlink(tempPath); } catch {}
    throw error;
  }
}

// Each mutating tool is read → modify → write of the whole file. Agents call
// tools in parallel, so hold the board's lock across that whole sequence or
// one call's changes are lost. Resolution failures are left to the handler,
// which reports them in its own words.
function lockedBoardWrite(handler) {
  return async (args) => {
    let filePath = null;
    try {
      filePath = (await resolveBoardFile(args)).filePath || null;
    } catch {}
    return filePath ? withDocumentLock(filePath, () => handler(args)) : handler(args);
  };
}

/**
 * Normalize specs and append them to a parsed board. Frames go to the front of
 * the array (rendered underneath), same as the in-app ADD_ITEMS reducer.
 * aliasMap is aligned with the spec index (dropped specs leave a hole) so
 * "#<index>" keeps meaning items[index] of this call.
 */
function appendToBoard(data, itemSpecs, connectorSpecs, warnings, { keepIds = false } = {}) {
  const newItems = [];
  const aliasMap = [];
  for (let i = 0; i < itemSpecs.length; i++) {
    for (const warning of checkItemSpec(itemSpecs[i])) warnings.push(`items[${i}]: ${warning}`);
    const spec = fitSpecHeight(itemSpecs[i]);
    const item = normalizeItem(spec, { freshId: !keepIds });
    if (!item) {
      aliasMap.push(null);
      warnings.push(`items[${i}] dropped: ${describeInvalidItem(spec)}`);
      continue;
    }
    if (item.__warn === 'src-outside-resources') {
      warnings.push(`items[${i}] (${item.id}): image src "${item.src}" is outside resources/ — prefer resources/images/<board>/<file> so the image travels with the workspace`);
    } else if (item.__warn) {
      warnings.push(`items[${i}] (${item.id}): ${item.__warn}`);
    }
    stripPrivateKeys(item);
    aliasMap.push(item.id);
    newItems.push(item);
  }

  // Connectors may attach to existing items or to this call's items.
  const knownIds = new Set(data.items.map((it) => it.id));
  for (const it of newItems) knownIds.add(it.id);
  const newConnectors = [];
  for (let i = 0; i < connectorSpecs.length; i++) {
    const spec = connectorSpecs[i];
    for (const warning of checkConnectorSpec(spec)) warnings.push(`connectors[${i}]: ${warning}`);
    const conn = normalizeConnector(spec, knownIds, aliasMap);
    if (!conn) {
      const from = describeEndpoint(spec && spec.from);
      const to = describeEndpoint(spec && spec.to);
      warnings.push(`connectors[${i}] dropped (from ${from} to ${to}): endpoints must resolve to existing item ids, "#<index>" aliases of items in this call, or {x, y} points, and may not both attach to the same item`);
      continue;
    }
    stripPrivateKeys(conn);
    newConnectors.push(conn);
  }

  const frames = newItems.filter(isFrame);
  const others = newItems.filter((it) => !isFrame(it));
  const merged = {
    ...data,
    items: [...frames, ...data.items, ...others],
    connectors: [...data.connectors, ...newConnectors],
  };
  return { merged, newItems, newConnectors, aliasMap };
}

function stripPrivateKeys(obj) {
  for (const k of Object.keys(obj)) if (k.startsWith('__')) delete obj[k];
  return obj;
}

function describeEndpoint(ref) {
  if (ref === null || ref === undefined) return 'missing';
  if (typeof ref === 'string' || typeof ref === 'number') return String(ref);
  if (typeof ref === 'object') {
    if (ref.item !== undefined) return String(ref.item);
    if (ref.x !== undefined || ref.y !== undefined) return `(${ref.x}, ${ref.y})`;
  }
  return JSON.stringify(ref);
}

function isFrame(item) {
  return item && item.type === 'frame';
}

// ---- handlers ----------------------------------------------------------------------

/**
 * Moodboard tool handlers
 */
export const moodboardHandlers = {
  get_moodboard_guide: async () => {
    try {
      return {
        success: true,
        guide: MOODBOARD_GUIDE,
        usage_notes: {
          file_extension: MOODBOARD_EXT,
          create_moodboard: `Use add_document with a title ending in ${MOODBOARD_EXT} (e.g., "Brand Inspiration${MOODBOARD_EXT}"). Do NOT provide content — the system writes the empty board.`,
          auto_open: 'Pass workspace + moodboardPath to every moodboard tool. The path is the one add_document / read_registry reports (e.g., "documents/brand-inspiration.moodboard.md").',
          draw: 'Use draw_on_moodboard for anything with connections: give nodes and edges and Hillnote does the layout, text fit and arrows. Pass name to redraw it in place later.',
          read: 'Use read_moodboard to get the summary, item ids, connectors and settings. Do this before connecting to or removing existing items.',
          add: 'Use add_moodboard_items with items[] (+ optional connectors[]). Ids are assigned and returned; "#<index>" in a connector refers to items[index] of the same call. Images must be "resources/images/<board>/<file>" or https:// URLs.',
          update: 'Use update_moodboard_items with updates: [{ id, ...fields }] to move, resize, recaption, retint or relock existing items in place (ids from read_moodboard). Only the given fields change; null removes an optional field; invalid patches and locked items (unless locked: false is set) are skipped with a reason; type cannot be changed. Connectors stay attached.',
          remove: 'Use remove_moodboard_items with ids[] — attached connectors are removed too. To change an item, use update_moodboard_items rather than remove + add.',
          clear: 'Use clear_moodboard only to start over; a non-empty board requires confirm: true.',
          layout: 'World px, origin top-left. 320px columns with 40px gutters (x = 0, 360, 720…), max 4 items per row, frames as section backgrounds, omit w/h for type defaults.',
          NEVER_do: 'Never hand-write the board JSON and never use insert_content / replace_content / delete_content or read_document on .moodboard.md files — the content tools reject them.',
          note: 'add/update/remove/clear write the .moodboard.md on disk; the app re-parses open boards automatically.'
        }
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to load moodboard guide: ${error.message}`
      };
    }
  },

  read_moodboard: async (args) => {
    try {
      const resolved = await resolveBoardFile(args);
      if (resolved.error) return { error: resolved.error };

      const read = await readBoardFile(resolved.filePath, args.moodboardPath);
      if (read.error) return { error: read.error };
      const { data, warnings } = read;

      // `__*` keys are parser-internal soft flags (never persisted) — surface
      // them as warnings rather than as item fields.
      const items = data.items.map((it) => {
        if (it.__warn === 'src-outside-resources') {
          warnings.push(`item ${it.id}: image src "${it.src}" is outside resources/ — it will not travel with the workspace`);
        } else if (it.__warn) {
          warnings.push(`item ${it.id}: ${it.__warn}`);
        }
        return stripPrivateKeys({ ...it });
      });
      const connectors = data.connectors.map((c) => stripPrivateKeys({ ...c }));

      // Stay under the response cap: a truncated result is cut mid-JSON and
      // useless to the model, so shrink it deliberately and say how.
      const filters = { ids: args.ids, region: args.region, compact: args.compact === true };
      let view = selectForRead(items, connectors, filters);
      const notes = [];
      const size = () => JSON.stringify(view.items).length + JSON.stringify(view.connectors).length;
      if (!filters.compact && size() > READ_CHAR_BUDGET) {
        view = selectForRead(items, connectors, { ...filters, compact: true });
        notes.push('This board is large, so items are in compact form. Pass ids or region for all their fields.');
      }
      if (size() > READ_CHAR_BUDGET) {
        const keep = Math.floor((view.items.length * READ_CHAR_BUDGET) / size());
        const listed = new Set(view.items.slice(0, keep).map((it) => it.id));
        view = {
          ...view,
          items: view.items.slice(0, keep),
          connectors: view.connectors.filter((c) => listed.has(c.from?.item) || listed.has(c.to?.item)),
        };
        notes.push(`Only the first ${keep} of ${view.matched} items are listed. Pass region or ids to see the rest.`);
      }

      return {
        moodboardPath: args.moodboardPath,
        summary: summarizeMoodboard(data),
        board: data.board,
        viewport: data.viewport,
        itemCount: items.length,
        connectorCount: connectors.length,
        strokeCount: data.strokes.length,
        items: view.items,
        connectors: view.connectors,
        warnings,
        ...(notes.length ? { note: notes.join(' ') } : {}),
      };
    } catch (error) {
      return { error: `Failed to read moodboard: ${error.message}` };
    }
  },

  add_moodboard_items: lockedBoardWrite(async (args) => {
    try {
      const rawItems = args.items === undefined || args.items === null ? [] : args.items;
      if (!Array.isArray(rawItems)) {
        return { error: 'items must be an array when provided' };
      }
      if (rawItems.length > MAX_ITEMS_PER_CALL) {
        return { error: `Too many items: ${rawItems.length} (max ${MAX_ITEMS_PER_CALL} per call). Split into multiple calls.` };
      }
      const rawConnectors = args.connectors === undefined || args.connectors === null ? [] : args.connectors;
      if (!Array.isArray(rawConnectors)) {
        return { error: 'connectors must be an array when provided' };
      }
      if (rawConnectors.length > MAX_CONNECTORS_PER_CALL) {
        return { error: `Too many connectors: ${rawConnectors.length} (max ${MAX_CONNECTORS_PER_CALL} per call). Split into multiple calls.` };
      }
      if (rawItems.length === 0 && rawConnectors.length === 0) {
        return { error: 'Nothing to add: pass items, connectors or both.' };
      }

      const resolved = await resolveBoardFile(args);
      if (resolved.error) return { error: resolved.error };

      const read = await readBoardFile(resolved.filePath, args.moodboardPath);
      if (read.error) return { error: read.error };
      const { data, warnings } = read;
      const locked = lockedError(data);
      if (locked) return locked;

      const { items: itemSpecs, connectors: connectorSpecs, names } = resolveItemRefs(rawItems, rawConnectors);
      const { merged, newItems, newConnectors, aliasMap } = appendToBoard(data, itemSpecs, connectorSpecs, warnings);

      if (rawItems.length > 0 && newItems.length === 0) {
        return {
          error: 'No valid items to add — every item was dropped. Nothing was written.',
          warnings,
        };
      }
      if (newItems.length === 0 && newConnectors.length === 0) {
        return {
          error: 'No valid connectors to add — every connector was dropped. Nothing was written.',
          warnings,
        };
      }

      await writeBoardFile(resolved.filePath, merged);

      const named = names.size > 0
        ? { named: Object.fromEntries([...names].map(([name, index]) => [name, aliasMap[index]])) }
        : {};
      return {
        success: true,
        added: newItems.length,
        ids: newItems.map((it) => it.id),
        refs: aliasMap,
        ...named,
        connectorsAdded: newConnectors.length,
        connectorIds: newConnectors.map((c) => c.id),
        totalItems: merged.items.length,
        totalConnectors: merged.connectors.length,
        warnings,
        ...lintFields(merged, { itemIds: newItems.map((it) => it.id), connectorIds: newConnectors.map((c) => c.id) }),
        ...(args.includeSummary === true ? { summary: summarizeMoodboard(merged) } : {}),
        moodboardPath: args.moodboardPath,
      };
    } catch (error) {
      return { error: `Failed to add moodboard items: ${error.message}` };
    }
  }),

  render_moodboard: async (args) => {
    try {
      const resolved = await resolveBoardFile(args);
      if (resolved.error) return { error: resolved.error };

      const read = await readBoardFile(resolved.filePath, args.moodboardPath);
      if (read.error) return { error: read.error };
      const { data, warnings } = read;
      const findings = lintFields(data, {});
      const notRendered = (reason, code) => ({
        rendered: false,
        reason,
        ...(code ? { code } : {}),
        warnings,
        ...findings,
        moodboardPath: args.moodboardPath,
      });

      const workspace = await resolveWorkspace(args.workspace);
      let result;
      try {
        result = await callBridge('renderMoodboard', {
          workspacePath: workspace.path,
          moodboardPath: args.moodboardPath,
          ...(Array.isArray(args.ids) && args.ids.length > 0 ? { ids: args.ids } : {}),
          ...(args.region ? { region: args.region } : {}),
        }, { timeoutMs: 45000 });
      } catch (error) {
        return notRendered(error.message, error.code);
      }
      if (result.empty) return notRendered('There is nothing to draw: the board or the selected items are empty.');
      return {
        rendered: true,
        path: result.path,
        width: result.width,
        height: result.height,
        scale: result.scale,
        warnings,
        ...findings,
        moodboardPath: args.moodboardPath,
        _images: [result.path],
      };
    } catch (error) {
      return { error: `Failed to render the moodboard: ${error.message}` };
    }
  },

  [DRAW_TOOL_NAME]: lockedBoardWrite(async (args) => {
    try {
      const resolved = await resolveBoardFile(args);
      if (resolved.error) return { error: resolved.error };

      const read = await readBoardFile(resolved.filePath, args.moodboardPath);
      if (read.error) return { error: read.error };
      const { data, warnings } = read;
      const locked = lockedError(data);
      if (locked) return locked;

      // A redraw takes the old drawing's place and hands its ids to the new one.
      const previous = findDrawing(data.items, args.name);
      const others = previous ? data.items.filter((it) => !previous.ids.has(it.id)) : data.items;
      const compiled = compileDrawing(args, { existingItems: others, origin: previous?.origin });
      if (compiled.errors.length > 0) {
        return {
          error: `Nothing was drawn. Fix these and call again: ${compiled.errors.join('; ')}`,
          errors: compiled.errors,
          warnings: compiled.warnings,
        };
      }
      warnings.push(...compiled.warnings);

      const specs = reuseDrawingIds(compiled.items, previous);
      const base = { ...data, items: others, connectors: connectorsSurvivingRedraw(data.connectors, previous, specs) };
      const { merged, newItems, newConnectors, aliasMap } = appendToBoard(base, specs, compiled.connectors, warnings, { keepIds: true });

      await writeBoardFile(resolved.filePath, merged);

      return {
        success: true,
        refs: Object.fromEntries(Object.entries(compiled.refs).map(([key, index]) => [key, aliasMap[index]])),
        bounds: compiled.bounds,
        drawn: newItems.length,
        connectorsDrawn: newConnectors.length,
        replaced: previous ? previous.ids.size : 0,
        warnings,
        ...lintFields(merged, { itemIds: newItems.map((it) => it.id), connectorIds: newConnectors.map((c) => c.id) }),
        moodboardPath: args.moodboardPath,
      };
    } catch (error) {
      return { error: `Failed to draw on the moodboard: ${error.message}` };
    }
  }),

  update_moodboard_items: lockedBoardWrite(async (args) => {
    try {
      const updates = args.updates === undefined || args.updates === null ? [] : args.updates;
      const connectorUpdates = args.connectors === undefined || args.connectors === null ? [] : args.connectors;
      if (!Array.isArray(updates) || !Array.isArray(connectorUpdates) || (updates.length === 0 && connectorUpdates.length === 0)) {
        return { error: 'Nothing to update: pass updates as [{ id, ...fields }] (ids from read_moodboard), connectors as [{ id, ...fields }], or both.' };
      }
      if (updates.length > MAX_ITEMS_PER_CALL) {
        return { error: `Too many updates: ${updates.length} (max ${MAX_ITEMS_PER_CALL} per call). Split into multiple calls.` };
      }
      if (connectorUpdates.length > MAX_CONNECTORS_PER_CALL) {
        return { error: `Too many connector updates: ${connectorUpdates.length} (max ${MAX_CONNECTORS_PER_CALL} per call). Split into multiple calls.` };
      }

      const resolved = await resolveBoardFile(args);
      if (resolved.error) return { error: resolved.error };

      const read = await readBoardFile(resolved.filePath, args.moodboardPath);
      if (read.error) return { error: read.error };
      const { data, warnings } = read;
      const locked = lockedError(data);
      if (locked) return locked;

      // Patch in place (array order = z-order, so positions never change).
      // A later update for the same id builds on the earlier one.
      const index = new Map(data.items.map((it, i) => [String(it.id), i]));
      const items = data.items.slice();
      const ids = [];
      const seen = new Set();
      const skipped = [];
      const notFound = [];
      for (let i = 0; i < updates.length; i++) {
        const update = updates[i];
        if (!update || typeof update !== 'object' || Array.isArray(update)) {
          skipped.push({ id: null, reason: `updates[${i}] is not an object` });
          continue;
        }
        const id = update.id === undefined || update.id === null ? '' : String(update.id).trim();
        const at = id ? index.get(id) : undefined;
        if (at === undefined) { notFound.push(id); continue; }
        const patch = { ...update };
        delete patch.id;
        for (const warning of checkItemSpec({ ...patch, type: items[at].type })) warnings.push(`updates[${i}] (${id}): ${warning}`);
        const res = applyItemPatch(items[at], fitPatchHeight(items[at], patch));
        if (res.error) { skipped.push({ id, reason: res.error }); continue; }
        for (const w of res.warnings) warnings.push(`updates[${i}] (${id}): ${w}`);
        if (res.item.__warn === 'src-outside-resources') {
          warnings.push(`updates[${i}] (${id}): image src "${res.item.src}" is outside resources/ — prefer resources/images/<board>/<file> so the image travels with the workspace`);
        } else if (res.item.__warn) {
          warnings.push(`updates[${i}] (${id}): ${res.item.__warn}`);
        }
        items[at] = stripPrivateKeys(res.item);
        if (!seen.has(id)) { seen.add(id); ids.push(id); }
      }

      const knownIds = new Set(data.items.map((it) => it.id));
      const connectorIndex = new Map(data.connectors.map((c, i) => [String(c.id), i]));
      const connectors = data.connectors.slice();
      const connectorIds = [];
      for (let i = 0; i < connectorUpdates.length; i++) {
        const update = connectorUpdates[i];
        if (!update || typeof update !== 'object' || Array.isArray(update)) {
          skipped.push({ id: null, reason: `connectors[${i}] is not an object` });
          continue;
        }
        const id = update.id === undefined || update.id === null ? '' : String(update.id).trim();
        const at = id ? connectorIndex.get(id) : undefined;
        if (at === undefined) { notFound.push(id); continue; }
        for (const warning of checkConnectorSpec(update)) warnings.push(`connectors[${i}] (${id}): ${warning}`);
        const res = applyConnectorPatch(connectors[at], update, knownIds);
        if (res.error) { skipped.push({ id, reason: res.error }); continue; }
        connectors[at] = stripPrivateKeys(res.connector);
        if (!connectorIds.includes(id)) connectorIds.push(id);
      }

      if (ids.length === 0 && connectorIds.length === 0) {
        return {
          error: `Nothing was updated (${skipped.length} skipped, ${notFound.length} not found). Nothing was written. Skipped entries carry the reason; call read_moodboard to see current ids.`,
          skipped,
          notFound,
          warnings,
        };
      }

      const merged = { ...data, items, connectors };
      await writeBoardFile(resolved.filePath, merged);

      return {
        success: true,
        updated: ids.length,
        ids,
        connectorsUpdated: connectorIds.length,
        connectorIds,
        skipped,
        notFound,
        warnings,
        ...lintFields(merged, { itemIds: ids, connectorIds }),
        ...(args.includeSummary === true ? { summary: summarizeMoodboard(merged) } : {}),
        totalItems: items.length,
        moodboardPath: args.moodboardPath,
      };
    } catch (error) {
      return { error: `Failed to update moodboard items: ${error.message}` };
    }
  }),

  remove_moodboard_items: lockedBoardWrite(async (args) => {
    try {
      const requestedIds = args.ids === undefined || args.ids === null ? [] : args.ids;
      const requestedConnectors = args.connectorIds === undefined || args.connectorIds === null ? [] : args.connectorIds;
      if (!Array.isArray(requestedIds) || !Array.isArray(requestedConnectors) || (requestedIds.length === 0 && requestedConnectors.length === 0)) {
        return { error: 'Nothing to remove: pass ids (items), connectorIds (arrows) or both.' };
      }
      if (requestedIds.length + requestedConnectors.length > MAX_IDS_PER_CALL) {
        return { error: `Too many ids: ${requestedIds.length + requestedConnectors.length} (max ${MAX_IDS_PER_CALL} per call).` };
      }

      const resolved = await resolveBoardFile(args);
      if (resolved.error) return { error: resolved.error };

      const read = await readBoardFile(resolved.filePath, args.moodboardPath);
      if (read.error) return { error: read.error };
      const { data, warnings } = read;
      const locked = lockedError(data);
      if (locked) return locked;

      const wanted = new Set(requestedIds.map((id) => String(id)));
      const existing = new Set(data.items.map((it) => String(it.id)));
      const removedIds = [...wanted].filter((id) => existing.has(id));
      const wantedConnectors = new Set(requestedConnectors.map((id) => String(id)));
      const existingConnectors = new Set(data.connectors.map((c) => String(c.id)));
      const removedConnectorIds = [...wantedConnectors].filter((id) => existingConnectors.has(id));
      const notFound = [
        ...[...wanted].filter((id) => !existing.has(id)),
        ...[...wantedConnectors].filter((id) => !existingConnectors.has(id)),
      ];

      if (removedIds.length === 0 && removedConnectorIds.length === 0) {
        return {
          error: `None of the given ids exist on this moodboard: ${notFound.join(', ')}. Nothing was changed. Call read_moodboard to see current ids.`,
          notFound,
        };
      }

      const removedSet = new Set(removedIds);
      const removedConnectorSet = new Set(removedConnectorIds);
      const items = data.items.filter((it) => !removedSet.has(String(it.id)));
      const touches = (ep) => ep && ep.item !== undefined && removedSet.has(String(ep.item));
      const connectors = data.connectors.filter((c) => !touches(c.from) && !touches(c.to) && !removedConnectorSet.has(String(c.id)));
      const connectorsRemoved = data.connectors.length - connectors.length;

      const merged = { ...data, items, connectors };
      await writeBoardFile(resolved.filePath, merged);

      return {
        success: true,
        removed: removedIds.length,
        removedIds,
        notFound,
        connectorsRemoved,
        remainingItems: items.length,
        remainingConnectors: connectors.length,
        warnings,
        ...(args.includeSummary === true ? { summary: summarizeMoodboard(merged) } : {}),
        moodboardPath: args.moodboardPath,
      };
    } catch (error) {
      return { error: `Failed to remove moodboard items: ${error.message}` };
    }
  }),

  clear_moodboard: lockedBoardWrite(async (args) => {
    try {
      const resolved = await resolveBoardFile(args);
      if (resolved.error) return { error: resolved.error };

      // Read existing to preserve settings + viewport — and count what would
      // be erased for the confirm failsafe below. A corrupt or missing file
      // is a fresh, empty board.
      let data = emptyBoard();
      let existingCount = 0;
      try {
        const content = await readFileCapped(resolved.filePath);
        if (isEncryptedContent(content)) {
          return { error: encryptedEditMessage(args.moodboardPath) };
        }
        const parsed = parseMoodboard(content);
        if (parsed.ok) {
          data = parsed.board;
          existingCount = data.items.length + data.connectors.length + data.strokes.length;
        }
      } catch (e) {
        if (e.code === 'ENOENT') {
          return { error: `Moodboard file not found: ${args.moodboardPath}. Create it first with add_document (title ending in ${MOODBOARD_EXT}, no content).` };
        }
        // Unreadable content — fall through with an empty board
      }
      const locked = lockedError(data);
      if (locked) return locked;

      // Blast-radius failsafe: clearing permanently erases the board.
      if (existingCount > 0 && args.confirm !== true) {
        return { error: `This permanently erases all ${data.items.length} item(s), ${data.connectors.length} connector(s) and ${data.strokes.length} pen stroke(s) on this moodboard. Nothing was cleared. If this is really intended, retry with confirm: true.` };
      }

      const cleared = { ...data, items: [], connectors: [], strokes: [] };
      await writeBoardFile(resolved.filePath, cleared);

      return {
        success: true,
        message: 'All items, connectors and pen strokes cleared from moodboard',
        moodboardPath: args.moodboardPath,
      };
    } catch (error) {
      return { error: `Failed to clear moodboard: ${error.message}` };
    }
  })
};
