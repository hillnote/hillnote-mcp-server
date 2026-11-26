import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import matter from 'gray-matter';
import { isLibrarySectionPath, hasLibrarySectionFrontmatter } from './librarySchema.mjs';

/**
 * Cap serialized tool results so a single huge file can't blow out the
 * model's context. Compact JSON (no pretty-printing) also saves ~15-25%
 * of tokens on large payloads.
 */
export const MAX_RESPONSE_CHARS = 100_000;

export function stringifyCapped(toolResult, maxChars = MAX_RESPONSE_CHARS) {
  const text = JSON.stringify(toolResult ?? null);
  if (text.length <= maxChars) return text;
  return JSON.stringify({
    truncated: true,
    totalChars: text.length,
    hint: 'Result truncated to stay within response limits. Use this tool\'s pagination parameters (startLine/endLine, listOnly, or a narrower query) to fetch a specific range instead of the full result.',
    preview: text.slice(0, maxChars)
  });
}

/**
 * Largest file the local tools will read into memory. Guards against a model
 * asking to read a multi-GB file and exhausting the process.
 */
export const MAX_READ_BYTES = 25 * 1024 * 1024; // 25MB

/**
 * Resolve an AI-supplied workspace-relative path and CONFINE it to the
 * workspace root. Rejects absolute paths and `..` escapes — the model may only
 * name paths inside its own workspace. Returns the safe absolute path.
 * Throws on any escape attempt.
 */
export function resolveInsideWorkspace(workspacePath, relativePath, label = 'path') {
  if (typeof relativePath !== 'string' || !relativePath) {
    throw new Error(`Invalid ${label}`);
  }
  // Strip null bytes and normalize separators, drop empty/./.. segments.
  const cleaned = relativePath
    .replace(/\0/g, '')
    .replace(/\\/g, '/')
    .split('/')
    .filter(seg => seg && seg !== '.' && seg !== '..')
    .join('/');
  if (!cleaned) throw new Error(`Invalid ${label}`);
  const root = path.resolve(workspacePath);
  const resolved = path.resolve(root, cleaned);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`${label} must stay inside the workspace`);
  }
  return resolved;
}

/**
 * fs.readFile with a size ceiling — stat first, refuse oversized files.
 */
export async function readFileCapped(absPath, maxBytes = MAX_READ_BYTES) {
  const stat = await fs.stat(absPath);
  if (stat.size > maxBytes) {
    throw new Error(`File too large to read (${Math.round(stat.size / 1048576)}MB, max ${Math.round(maxBytes / 1048576)}MB)`);
  }
  return fs.readFile(absPath, 'utf-8');
}

// Password-protected documents (the app's src/lib/fileEncryption.js): the
// whole file is an envelope that starts with this marker, and only the
// Hillnote app can open it, with the password. The tools never parse, quote
// or edit the envelope — a frontmatter parser throws on it, and any edit
// would break the encryption.
export const ENCRYPTED_HEADER = '---HILLNOTE-ENC-V1---';

export function isEncryptedContent(text) {
  return typeof text === 'string' && text.replace(/^\uFEFF/, '').startsWith(ENCRYPTED_HEADER);
}

export function encryptedReadMessage(docRef) {
  return `"${docRef}" is password-protected. Its content is encrypted, and only the Hillnote app can open it, with the password. Ask the user to open it in Hillnote.`;
}

export function encryptedEditMessage(docRef) {
  return `"${docRef}" is password-protected, so its content can't be edited here. Nothing was changed. Ask the user to unlock it in the Hillnote app and make the change there.`;
}

/**
 * gray-matter that never throws. A properties block that is not valid YAML
 * (or a file that only looks like it opens one) gives empty frontmatter and
 * the whole file as the body, with `error` set, instead of failing the tool.
 * Encrypted files come back as `encrypted: true` with no body.
 */
export function parseFrontmatterSafe(content) {
  if (isEncryptedContent(content)) return { data: {}, content: '', encrypted: true };
  try {
    const { data, content: body } = matter(content);
    return { data: data || {}, content: body };
  } catch (error) {
    return { data: {}, content: String(content ?? ''), error: error.message };
  }
}

/**
 * Get the workspaces.json file path
 */
export function getWorkspacesJsonPath() {
  const platform = process.platform;
  if (platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Hillnote', 'workspaces.json');
  } else if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Hillnote', 'workspaces.json');
  } else {
    return path.join(os.homedir(), '.config', 'Hillnote', 'workspaces.json');
  }
}

/**
 * This machine's Hillnote install id — the SAME id the app uses
 * (<userData>/machine-id.json, written by the app's `get-machine-id`).
 * Machine-specific workspace files a cloud drive may sync between machines
 * (.hillnote/scheduled-moves.json, .hillnote/project.json) are keyed by it,
 * so a move scheduled here fires on this machine only. Created (exclusive
 * create — the app may race us) when the app hasn't written it yet.
 */
const MACHINE_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
export async function getMachineId() {
  const file = path.join(path.dirname(getWorkspacesJsonPath()), 'machine-id.json');
  const read = async () => {
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
      return MACHINE_ID_RE.test(parsed?.id) ? parsed.id : null;
    } catch {
      return null;
    }
  };
  const existing = await read();
  if (existing) return existing;
  const id = crypto.randomUUID();
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ id }, null, 2), { flag: 'wx' });
    return id;
  } catch {
    return (await read()) || id;
  }
}

/**
 * Resolve a workspace identifier to its actual path
 * @param {string} workspaceIdOrPath - Either workspace ID, name, or path
 * @returns {Promise<{path: string, name: string, id: string}>}
 */
export async function resolveWorkspace(workspaceIdOrPath) {
  // If it's already a full path, return it — enriched with the registered
  // name/id when Hillnote knows the folder (tool payloads and error texts
  // name the workspace; the app's indexes are keyed by its id). An
  // unregistered folder still resolves, exactly as before.
  if (workspaceIdOrPath.startsWith('/') || workspaceIdOrPath.includes('\\') || /^[a-zA-Z]:/.test(workspaceIdOrPath)) {
    const normalize = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
    let registered = null;
    try {
      const workspaces = JSON.parse(await fs.readFile(getWorkspacesJsonPath(), 'utf-8'));
      const target = normalize(workspaceIdOrPath);
      registered = Array.isArray(workspaces) ? workspaces.find(ws => ws && normalize(ws.path) === target) : null;
    } catch {
      registered = null; // no workspaces.json (app never run here) — fine
    }
    return {
      path: workspaceIdOrPath,
      name: (registered && registered.name) || path.basename(workspaceIdOrPath),
      id: (registered && registered.id) || null
    };
  }
  
  // Otherwise, look it up in workspaces.json
  try {
    const workspacesJsonPath = getWorkspacesJsonPath();
    const data = await fs.readFile(workspacesJsonPath, 'utf-8');
    const workspaces = JSON.parse(data);
    
    // Find by ID or name
    const workspace = workspaces.find(ws => 
      ws.id === workspaceIdOrPath || 
      ws.name === workspaceIdOrPath
    );
    
    if (!workspace) {
      // List available workspaces to help the user
      const availableWorkspaces = workspaces.map(ws => ({
        name: ws.name,
        path: ws.path,
        id: ws.id
      }));
      
      const errorMessage = `Workspace not found: "${workspaceIdOrPath}"\n\nAvailable workspaces:\n${
        availableWorkspaces.map(ws => `- Name: "${ws.name}", Path: "${ws.path}"`).join('\n')
      }\n\nPlease use one of the available workspace paths or names listed above.`;
      
      throw new Error(errorMessage);
    }
    
    return {
      path: workspace.path,
      name: workspace.name,
      id: workspace.id
    };
  } catch (error) {
    throw new Error(`Failed to resolve workspace: ${error.message}`);
  }
}

/**
 * Ensure a directory exists, creating it if necessary
 */
export async function ensureDirectory(dirPath) {
  try {
    await fs.mkdir(dirPath, { recursive: true });
  } catch (error) {
    console.error(`Error creating directory ${dirPath}:`, error);
    throw error;
  }
}

/**
 * Read the document registry for a workspace
 */
export async function readRegistry(workspacePath) {
  const registryPath = path.join(workspacePath, 'documents-registry.json');
  let data;
  try {
    data = await fs.readFile(registryPath, 'utf-8');
  } catch (error) {
    // Only a genuinely absent file is an empty registry. Any other read error
    // (EBUSY, a stalled cloud-streamed drive) must not be reported as empty:
    // callers append to what we return and write it back, which would wipe
    // every existing document's emoji, position and pin.
    if (error && error.code === 'ENOENT') return { documents: [], folders: [] };
    throw error;
  }
  try {
    return JSON.parse(data);
  } catch (error) {
    // A parse failure means the file is corrupt or was read mid-write. Refuse
    // rather than hand back an empty registry that a write-back would persist.
    throw new Error(
      `documents-registry.json could not be parsed (${error.message}). ` +
      'Refusing to continue so existing document metadata is not overwritten.'
    );
  }
}

/**
 * Write the document registry for a workspace.
 *
 * Atomic: the renderer rescans the registry whenever the workspace changes, and
 * a plain overwrite leaves a window where it reads truncated JSON. It treats an
 * unparseable registry as absent and rebuilds documents[] from a disk scan,
 * dropping every emoji/position/pin. Write to a temp file in the same directory
 * and rename over the target so readers only ever see a complete file.
 */
export async function writeRegistry(workspacePath, registry) {
  const registryPath = path.join(workspacePath, 'documents-registry.json');
  const tmpPath = `${registryPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(tmpPath, JSON.stringify(registry, null, 2));
    await fs.rename(tmpPath, registryPath);
  } catch (error) {
    try { await fs.unlink(tmpPath); } catch { /* temp file already gone */ }
    throw error;
  }
}

/**
 * Workspace trash. Agent-driven deletes are recoverable: the target is moved to
 * `<workspace>/.hillnote/trash/<timestamp>/<workspace-relative path>` instead of
 * being unlinked. `.hillnote` is machine-local and excluded from sync, so the
 * deletion still propagates exactly as an unlink would. restoreFromTrash puts an
 * item back (with its registry entry); entries older than TRASH_RETENTION_DAYS
 * are pruned on the next delete.
 */
export const TRASH_RETENTION_DAYS = 30;

const TRASH_STAMP_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/;

/** A sortable, filesystem-safe timestamp for one delete operation. */
export function makeTrashStamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

async function pruneTrash(trashRoot, now = Date.now()) {
  let entries;
  try {
    entries = await fs.readdir(trashRoot);
  } catch {
    return; // no trash yet
  }
  const cutoff = now - TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  for (const entry of entries) {
    const m = TRASH_STAMP_RE.exec(entry);
    if (!m) continue; // never touch anything we did not create
    const stampedAt = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);
    if (!Number.isFinite(stampedAt) || stampedAt >= cutoff) continue;
    try { await fs.rm(path.join(trashRoot, entry), { recursive: true, force: true }); } catch { /* retried on the next delete */ }
  }
}

// Each delete folder carries a manifest: what was deleted, from where, and the
// registry entries that went with it — so a restore brings back a document's
// emoji, pin, position and link graph, not just its file.
const TRASH_MANIFEST = '.restore.json';
const toPosix = (p) => p.split(path.sep).join('/');

async function readTrashManifest(stampDir) {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(stampDir, TRASH_MANIFEST), 'utf-8'));
    return Array.isArray(parsed?.items) ? parsed.items.filter((i) => i && typeof i.path === 'string') : [];
  } catch {
    return null; // no manifest: a delete made before manifests existed
  }
}

async function writeTrashManifest(stampDir, items) {
  await fs.writeFile(path.join(stampDir, TRASH_MANIFEST), JSON.stringify({ version: 1, items }, null, 2));
}

/**
 * Move a file or folder inside the workspace to the workspace trash. Pass one
 * `stamp` for every item of a multi-item delete so a restore is one folder.
 * `registryEntries` are the documents-registry entries removed along with it;
 * restoreFromTrash puts them back. Returns the workspace-relative trash path.
 * Throws — leaving the target in place — if the move fails.
 */
export async function moveToTrash(workspacePath, absPath, { stamp = makeTrashStamp(), kind = 'document', registryEntries = [] } = {}) {
  const root = path.resolve(workspacePath);
  const target = path.resolve(absPath);
  if (target === root || !target.startsWith(root + path.sep)) {
    throw new Error('Refusing to trash a path outside the workspace');
  }
  const relative = path.relative(root, target);
  const trashRoot = path.join(root, '.hillnote', 'trash');
  const stampDir = path.join(trashRoot, stamp);
  const destination = path.join(stampDir, relative);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.rename(target, destination);
  // The manifest is a convenience for restore; the delete has already happened.
  try {
    const items = (await readTrashManifest(stampDir)) || [];
    items.push({ path: toPosix(relative), kind, deletedAt: new Date().toISOString(), registryEntries });
    await writeTrashManifest(stampDir, items);
  } catch { /* restore falls back to walking the folder */ }
  // Best effort, never awaited: pruning must not delay or fail the delete.
  pruneTrash(trashRoot).catch(() => {});
  return toPosix(path.relative(root, destination));
}

/** Items of a delete folder that has no manifest: every file, and every database / sheet folder as one item. */
async function walkTrashStamp(stampDir) {
  const items = [];
  async function walk(dir) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    const names = new Set(entries.map((e) => e.name));
    const rel = toPosix(path.relative(stampDir, dir));
    if (rel && (names.has('database.json') || names.has('sheet.json'))) {
      items.push({ path: rel, kind: names.has('sheet.json') ? 'sheet' : 'database', registryEntries: [] });
      return;
    }
    for (const entry of entries) {
      if (entry.name === TRASH_MANIFEST) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else items.push({ path: toPosix(path.relative(stampDir, full)), kind: 'document', registryEntries: [] });
    }
  }
  await walk(stampDir);
  return items;
}

/**
 * What the workspace trash holds, newest delete first:
 * [{ path, kind, deletedAt, trashPath }] — `path` is where the item lived.
 */
export async function listTrash(workspacePath) {
  const root = path.resolve(workspacePath);
  const trashRoot = path.join(root, '.hillnote', 'trash');
  let stamps;
  try {
    stamps = (await fs.readdir(trashRoot)).filter((name) => TRASH_STAMP_RE.test(name)).sort().reverse();
  } catch {
    return [];
  }
  const listed = [];
  for (const stamp of stamps) {
    const stampDir = path.join(trashRoot, stamp);
    const m = TRASH_STAMP_RE.exec(stamp);
    const stampedAt = `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`;
    const items = (await readTrashManifest(stampDir)) || await walkTrashStamp(stampDir);
    for (const item of items) {
      const inTrash = path.join(stampDir, ...item.path.split('/'));
      try { await fs.access(inTrash); } catch { continue; } // already restored, or removed by hand
      listed.push({
        path: item.path,
        kind: item.kind || 'document',
        deletedAt: item.deletedAt || stampedAt,
        trashPath: toPosix(path.relative(root, inTrash)),
        registryEntries: Array.isArray(item.registryEntries) ? item.registryEntries : [],
      });
    }
  }
  return listed;
}

/**
 * Put a trashed item back where it was. `ref` is its original path
 * ("documents/Old Draft.md"), its trash path, or just its name ("Old Draft").
 * The newest delete wins when the same path was deleted more than once; a
 * name that matches items from different places is refused with the list.
 * Never overwrites: if something now lives at the original path the restore
 * is refused and nothing moves.
 */
export async function restoreFromTrash(workspacePath, ref) {
  const root = path.resolve(workspacePath);
  const wanted = String(ref ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!wanted) throw new Error('Name the item to restore: its original path, its trash path, or its name.');
  const items = await listTrash(root);
  const lower = wanted.toLowerCase();
  const stem = (p) => p.split('/').pop().replace(/\.md$/i, '').toLowerCase();

  let matches = items.filter((i) => i.trashPath === wanted || i.path === wanted);
  if (matches.length === 0) matches = items.filter((i) => i.path.toLowerCase() === lower || i.path.toLowerCase() === `documents/${lower}` || i.path.toLowerCase() === `documents/${lower}.md`);
  if (matches.length === 0) matches = items.filter((i) => stem(i.path) === lower.replace(/\.md$/i, ''));
  if (matches.length === 0) {
    const error = new Error(`Nothing in the trash matches "${ref}".`);
    error.code = 'not_found';
    error.candidates = items.slice(0, 15).map((i) => i.path);
    throw error;
  }
  const places = [...new Set(matches.map((i) => i.path))];
  if (places.length > 1) {
    const error = new Error(`"${ref}" matches ${places.length} deleted items. Nothing was restored.`);
    error.code = 'ambiguous';
    error.candidates = places;
    throw error;
  }
  const item = matches[0]; // listTrash is newest first

  const destination = path.join(root, ...item.path.split('/'));
  let occupied = true;
  try { await fs.access(destination); } catch { occupied = false; }
  if (occupied) {
    const error = new Error(`Cannot restore "${item.path}" — something already exists there. Nothing was restored. Rename or move it first.`);
    error.code = 'occupied';
    throw error;
  }
  const source = path.join(root, ...item.trashPath.split('/'));
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.rename(source, destination);

  // Bring back the registry entries that were removed with it.
  let registryEntriesRestored = 0;
  if (item.registryEntries.length > 0) {
    const registry = await readRegistry(root);
    const known = new Set((registry.documents || []).map((d) => d.path));
    for (const entry of item.registryEntries) {
      if (!entry || typeof entry.path !== 'string' || known.has(entry.path)) continue;
      registry.documents.push(entry);
      registryEntriesRestored++;
    }
    if (registryEntriesRestored > 0) await writeRegistry(root, registry);
  }

  // Drop the item from its manifest, and the delete folder once it is empty.
  const stampDir = path.join(root, '.hillnote', 'trash', item.trashPath.split('/')[2]);
  try {
    const manifest = await readTrashManifest(stampDir);
    const left = manifest ? manifest.filter((i) => i.path !== item.path) : await walkTrashStamp(stampDir);
    if (left.length === 0) await fs.rm(stampDir, { recursive: true, force: true });
    else if (manifest) await writeTrashManifest(stampDir, left);
  } catch { /* tidying only */ }

  return { path: item.path, kind: item.kind, deletedAt: item.deletedAt, registryEntriesRestored };
}

// Frontmatter marker of the generated per-volume outline (reference/LIBRARY.md §1.6).
const OUTLINE_FRONT_RE = /^---\r?\n(?:(?!---\r?\n)[^\n]*\n){0,40}?hillnote:[ \t]*['"]?library-outline\b/;

/**
 * Library section / outline files are never registered (registering every
 * section of a 300-page book would flood the registry), so a documentId that
 * is a workspace-relative `documents/**.md` path resolves directly when the
 * file exists and is a library section (by path shape, or by its
 * `hillnote: library-section` frontmatter) or a generated volume outline.
 * `doc:` prefixes and `#fragment`s (citations) are stripped; `..` is refused.
 * Returns the absolute path or null (caller keeps its registry error).
 */
async function resolveLibraryFilePath(workspacePath, documentId) {
  const cleaned = String(documentId || '')
    .replace(/^doc:/, '')
    .replace(/#.*$/, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
  if (!/^documents\/.+\.md$/i.test(cleaned)) return null;
  if (cleaned.split('/').some(seg => seg === '' || seg === '.' || seg === '..')) return null;
  const abs = path.join(workspacePath, ...cleaned.split('/'));
  let stat;
  try { stat = await fs.stat(abs); } catch { return null; }
  if (!stat.isFile()) return null;
  if (isLibrarySectionPath(cleaned)) return abs;
  // Not the canonical sections/ shape — accept only on the frontmatter marker.
  let head = '';
  let handle;
  try {
    handle = await fs.open(abs, 'r');
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buf, 0, 4096, 0);
    head = buf.subarray(0, bytesRead).toString('utf-8');
  } catch {
    return null;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
  return hasLibrarySectionFrontmatter(head) || OUTLINE_FRONT_RE.test(head) ? abs : null;
}

/**
 * Get the full path to a document file
 */
export async function getDocumentPath(workspacePath, documentId) {
  const registry = await readRegistry(workspacePath);
  
  // Try to find by id first, then by name, then check if it's a filename
  let doc = registry.documents.find(d => 
    d.id === documentId || 
    d.name === documentId || 
    d.fileName === documentId ||
    d.fileName === `${documentId}.md`
  );
  
  if (!doc) {
    // If not found, check if the documentId itself is the filename
    // Separators are compared normalised: older Windows builds wrote registry
    // paths with backslashes, and callers may pass either.
    const slash = (p) => String(p ?? '').replace(/\\/g, '/');
    const possibleFilename = slash(documentId.endsWith('.md') ? documentId : `${documentId}.md`);
    doc = registry.documents.find(d =>
      slash(d.path) === `documents/${possibleFilename}` ||
      slash(d.path) === possibleFilename
    );
  }
  
  if (!doc) {
    // Library sections/outlines live outside the registry — resolve by path.
    const libraryFile = await resolveLibraryFilePath(workspacePath, documentId);
    if (libraryFile) return libraryFile;
  }

  if (!doc) {
    // Get list of available documents to help the user
    const availableDocs = registry.documents.map(d => ({
      name: d.name || d.title,
      id: d.id,
      fileName: d.fileName
    }));
    
    const errorMessage = `Document "${documentId}" not found in workspace.\n\nAvailable documents:\n${
      availableDocs.length > 0 
        ? availableDocs.slice(0, 10).map(d => `- "${d.name}" (id: ${d.id})`).join('\n') +
          (availableDocs.length > 10 ? `\n... and ${availableDocs.length - 10} more documents` : '')
        : 'No documents found in this workspace.'
    }\n\nTip: Use 'read_registry' tool first to see all documents with their IDs and titles.`;
    
    throw new Error(errorMessage);
  }
  
  // Handle different registry formats
  if (doc.path) {
    // New format with path field
    return path.join(workspacePath, doc.path);
  } else if (doc.fileName) {
    // Old format with fileName field
    return path.join(workspacePath, 'documents', doc.fileName);
  } else {
    // Fallback: construct from name
    const fileName = doc.name.endsWith('.md') ? doc.name : `${doc.name}.md`;
    return path.join(workspacePath, 'documents', fileName);
  }
}

/**
 * Read workspace metadata from readme.md
 */
export async function readWorkspaceMetadata(workspacePath) {
  let name = path.basename(workspacePath);
  let overview = '';
  
  try {
    const readmePath = path.join(workspacePath, 'readme.md');
    const readmeContent = await fs.readFile(readmePath, 'utf-8');
    
    const nameMatch = readmeContent.match(/^#\s+(.+)$/m);
    if (nameMatch) name = nameMatch[1].trim();
    
    const purposeMatch = readmeContent.match(/\*\*Purpose:\*\*\s+(.+)$/m);
    if (purposeMatch) overview = purposeMatch[1].trim();
  } catch (error) {
    // Ignore if readme doesn't exist
  }
  
  return { name, overview };
}

/**
 * Special document suffixes, longest first. Each entry maps every accepted
 * spelling (with or without the trailing `.md`) to the canonical on-disk
 * suffix. Kept as a table rather than per-type `slice(0, -N)` branches — the
 * suffixes have different lengths ('.moodboard.md' is 13 chars, the others 10)
 * and a hard-coded offset silently truncates or leaves a stray '.md'.
 */
const SPECIAL_SUFFIXES = [
  { matches: ['.moodboard.md', '.moodboard'], canonical: '.moodboard.md' },
  { matches: ['.slides.md', '.slides'], canonical: '.slides.md' },
  { matches: ['.canvas.md', '.canvas'], canonical: '.canvas.md' },
];

const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_FILE_NAME_BASE = 120;

/**
 * A title as a file-name base: the title itself, minus what a filesystem
 * cannot hold. This is the Hillnote app's own rule (its sanitizeFilename), and
 * it matters because the app shows a document — and a database row — under its
 * FILE NAME. The slug this used to produce ("Launch Plan" → "launch-plan")
 * therefore showed up in the sidebar and on kanban cards as the title, dropped
 * every non-Latin character ("会議メモ" became ".md"), and let two different
 * titles collapse onto one file.
 */
export function sanitizeFileNameBase(title) {
  let base = String(title == null ? '' : title)
    .replace(/[/\\]/g, '-')              // path separators
    .replace(/\.\.+/g, '.')               // no ".." runs
    .replace(/[<>:"|?*\u0000-\u001f]/g, '') // reserved on Windows + control characters
    .replace(/^\.+/, '')                  // never a hidden file
    .replace(/\s+/g, ' ')
    .trim();
  if (base.length > MAX_FILE_NAME_BASE) base = base.slice(0, MAX_FILE_NAME_BASE).trim();
  base = base.replace(/[. ]+$/, '');      // Windows drops trailing dots and spaces
  if (WINDOWS_RESERVED_NAME_RE.test(base)) base = `${base}_`;
  return base || 'Untitled';
}

/**
 * Generate a safe filename from a title
 * Handles special extensions like .slides.md, .canvas.md and .moodboard.md
 */
export function generateFileName(title) {
  const lower = title.toLowerCase();

  // Find the special suffix (if any) and strip exactly the matched spelling
  let suffix = '.md';
  let baseName = title;
  let matched = false;
  for (const entry of SPECIAL_SUFFIXES) {
    const spelling = entry.matches.find(s => lower.endsWith(s));
    if (spelling) {
      suffix = entry.canonical;
      baseName = title.slice(0, -spelling.length);
      matched = true;
      break;
    }
  }
  if (!matched && lower.endsWith('.md')) {
    baseName = title.slice(0, -3); // Remove '.md'
  }

  // Add back the appropriate extension
  return `${sanitizeFileNameBase(baseName)}${suffix}`;
}

/**
 * True when both paths name ONE file: a rename that only changes letter case
 * (or Unicode normalisation) on a disk that ignores it. Callers use this to
 * tell "the target exists because it is me" from a real collision — and a
 * false "same" would let a rename replace another file — so both must hold:
 * the names are equal once case is ignored, AND the file ids match exactly
 * (bigint: an NTFS file id does not fit a JS number, and two neighbouring
 * files could round to the same one).
 */
export async function isSameFile(a, b) {
  const fold = (p) => path.resolve(p).normalize('NFC').toLowerCase();
  if (fold(a) !== fold(b)) return false;
  try {
    const [x, y] = await Promise.all([fs.stat(a, { bigint: true }), fs.stat(b, { bigint: true })]);
    return x.ino === y.ino && x.dev === y.dev;
  } catch {
    return false;
  }
}

/**
 * Date comparison for greaterThan / lessThan filters. Returns null when the
 * filter value is a number or not a date at all — the caller then compares
 * numerically, exactly as before. Otherwise returns cell − value in
 * milliseconds, or NaN when the cell holds no date (so it matches nothing).
 * Without this a date filter coerced both sides to a number and silently
 * matched no rows.
 */
export function compareAsDates(cell, filterValue) {
  const wanted = String(filterValue ?? '').trim();
  if (wanted === '' || Number.isFinite(Number(wanted))) return null;
  const pivot = Date.parse(wanted);
  if (!Number.isFinite(pivot)) return null;
  if (cell instanceof Date) return cell.getTime() - pivot;
  const text = String(cell ?? '').trim();
  // A bare number is not a date, though Date.parse("3") says March 2001.
  if (typeof cell === 'number' || /^-?\d+(\.\d+)?$/.test(text)) return NaN;
  const at = Date.parse(text);
  return Number.isFinite(at) ? at - pivot : NaN;
}