// Cross-agent awareness for shared documents.
//
// Several agents (one MCP server process each) can work on the same document
// at once. Their edits merge safely (see the lock in tools/content.js and the
// editor's three-way merge), but an agent that doesn't KNOW it has company
// plans badly: it rewrites a section someone else is mid-way through, or acts
// on a read that is already stale. This module keeps a tiny per-document
// activity ledger and turns it into a plain-language notice that is returned
// alongside the tool result — the one channel every agent is guaranteed to
// read.
//
// The ledger lives in the OS temp dir, keyed by the document's absolute path
// (same keying as the edit lock), so nothing appears in the workspace: no sync
// noise, no file-watcher events. It is advisory only — every failure here is
// swallowed and a lost entry just means a missed heads-up.

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { resolveWorkspace, getDocumentPath } from './helpers.js';

const ACTIVE_WINDOW_MS = 5 * 60 * 1000;   // "working on it" = touched in the last 5 min
const RETAIN_MS = 15 * 60 * 1000;
const MAX_ENTRIES = 40;
const MAX_NOTICE_AGENTS = 4;

// Tools whose target is a single markdown document. Reads count too: an agent
// that just read a document is about to act on it.
const READ_TOOLS = new Set(['read_document']);
const WRITE_TOOLS = new Set(['insert_content', 'replace_content', 'delete_content']);

// The how-to-behave paragraph is only worth its tokens when the situation is
// new to this agent: remember who it was last told about, per document, and
// send the short form while the company stays the same. (In-memory: a one-shot
// CLI process simply always gets the full form.)
const lastCompanyTold = new Map(); // docPath -> signature of others

const ledgerPath = (docPath) => path.join(
  os.tmpdir(),
  `hillnote-doc-${crypto.createHash('sha1').update(docPath).digest('hex')}.activity.json`
);

async function readLedger(file) {
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf-8'));
    return Array.isArray(parsed?.entries) ? parsed.entries : [];
  } catch {
    return [];
  }
}

async function writeLedger(file, entries) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fs.writeFile(tmp, JSON.stringify({ entries }), 'utf-8');
    await fs.rename(tmp, file);
  } catch {
    try { await fs.unlink(tmp); } catch {}
  }
}

// What the write touched, in a few words, so the other agent can tell whether
// it overlaps with its own plans.
function describeWrite(toolName, args) {
  const clip = (s) => {
    const flat = String(s).replace(/\s+/g, ' ').trim();
    return flat.length > 70 ? `${flat.slice(0, 67)}…` : flat;
  };
  if (toolName === 'replace_content' && args.searchText) return `replaced text near "${clip(args.searchText)}"`;
  if (toolName === 'delete_content' && args.expectedContent) return `deleted text near "${clip(args.expectedContent)}"`;
  if (toolName === 'insert_content') {
    const where = typeof args.position === 'object' && args.position
      ? Object.entries(args.position).map(([k, v]) => `${k} ${clip(v)}`).join(', ')
      : String(args.position ?? '');
    return `inserted "${clip(args.text ?? '')}"${where ? ` (${clip(where)})` : ''}`;
  }
  return toolName;
}

const ago = (ms) => {
  const s = Math.max(1, Math.round(ms / 1000));
  return s < 90 ? `${s}s ago` : `${Math.round(s / 60)} min ago`;
};

// Is the user in this document right now, with unsaved typing? The app
// publishes that to .hillnote/ui-context.json.
async function readUserPresence(workspacePath, relDocPath) {
  try {
    const ctx = JSON.parse(await fs.readFile(path.join(workspacePath, '.hillnote', 'ui-context.json'), 'utf-8'));
    const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (norm(ctx.activeDocument) !== norm(relDocPath)) return null;
    // Stale file = the app isn't running any more.
    if (ctx.updatedAt && Date.now() - Date.parse(ctx.updatedAt) > 30 * 60 * 1000) return null;
    return { isDirty: !!ctx.isDirty };
  } catch {
    return null;
  }
}

/**
 * Record this agent's tool call against the document and return a notice about
 * anyone else working in it — or null when the agent has it to itself (the
 * common case: no notice, no tokens).
 *
 * agent: { id, name } — id must be unique per running agent, not per product:
 * two Claude Code sessions are two agents.
 */
export async function noteDocumentActivity(toolName, args, agent, { ok = true } = {}) {
  try {
    if (!agent?.id) return null;
    const isWrite = WRITE_TOOLS.has(toolName);
    if (!isWrite && !READ_TOOLS.has(toolName)) return null;
    const docRef = args?.document ?? args?.documentId ?? args?.path ?? args?.title;
    if (typeof docRef !== 'string' || typeof args?.workspace !== 'string') return null;

    const workspace = await resolveWorkspace(args.workspace);
    const docPath = await getDocumentPath(workspace.path, docRef);
    const relDocPath = path.relative(workspace.path, docPath).split(path.sep).join('/');
    const file = ledgerPath(docPath);
    const now = Date.now();

    const entries = (await readLedger(file)).filter((e) => e && now - e.at < RETAIN_MS);
    const mine = entries.filter((e) => e.agentId === agent.id);
    const lastSeenAt = mine.length ? Math.max(...mine.map((e) => e.at)) : 0;

    // Everyone else active in the window, newest action per agent.
    const others = new Map();
    for (const e of entries) {
      if (e.agentId === agent.id || now - e.at > ACTIVE_WINDOW_MS) continue;
      const prev = others.get(e.agentId);
      // Prefer showing a write over a later read: "edited X" is what matters.
      if (!prev || (e.op === 'write' && prev.op !== 'write') || (e.op === prev.op && e.at > prev.at)) {
        others.set(e.agentId, e);
      }
    }
    // Writes by others since this agent last looked: its picture is stale.
    const unseenWrites = entries.filter((e) => e.agentId !== agent.id && e.op === 'write' && e.at > lastSeenAt);

    if (ok) {
      entries.push({
        agentId: agent.id,
        agentName: agent.name,
        op: isWrite ? 'write' : 'read',
        what: isWrite ? describeWrite(toolName, args) : 'read the document',
        at: now,
      });
      await writeLedger(file, entries.slice(-MAX_ENTRIES));
    }

    const user = await readUserPresence(workspace.path, relDocPath);
    if (others.size === 0 && !user?.isDirty) {
      lastCompanyTold.delete(docPath);
      return null;
    }

    const lines = [];
    if (others.size > 0) {
      lines.push(`SHARED DOCUMENT — you are not the only one working in "${relDocPath}":`);
      const list = [...others.values()].sort((a, b) => b.at - a.at).slice(0, MAX_NOTICE_AGENTS);
      for (const e of list) lines.push(`- ${e.agentName} ${e.what} ${ago(now - e.at)}`);
      if (others.size > list.length) lines.push(`- …and ${others.size - list.length} more`);
    }
    if (user?.isDirty) {
      lines.push(`${others.size ? 'Also, the' : 'The'} user has "${relDocPath}" open in Hillnote with unsaved typing.`);
    }
    if (isWrite && ok && unseenWrites.length > 0) {
      lines.push(`Your edit was applied and merged, but the document had changed since you last read it (${unseenWrites.length} edit${unseenWrites.length === 1 ? '' : 's'} by others). Re-read it before your next edit.`);
    } else if (!isWrite && unseenWrites.length > 0 && lastSeenAt > 0) {
      lines.push('It changed since your previous read — what you see now is current.');
    }
    const company = [...others.keys()].sort().join('|') + (user?.isDirty ? '|user' : '');
    if (lastCompanyTold.get(docPath) !== company) {
      lastCompanyTold.set(docPath, company);
      lines.push('Edits to different parts merge automatically. Stay in your own section, make small targeted edits (never rewrite the whole document), re-read right before each edit, and do not undo changes you did not make.');
    }
    return lines.join('\n');
  } catch {
    return null;
  }
}
