import fs from 'fs/promises';
import path from 'path';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import {
  readRegistry,
  writeRegistry,
  getDocumentPath,
  ensureDirectory,
  generateFileName,
  resolveWorkspace,
  moveToTrash,
  isSameFile,
  isEncryptedContent,
  encryptedReadMessage,
  parseFrontmatterSafe
} from '../utils/helpers.js';
import { getDefaultMoodboardContent } from '../utils/moodboardParser.mjs';

// Registry paths are workspace-relative with forward slashes on every platform.
function toRegistryPath(workspacePath, absPath) {
  return path.relative(workspacePath, absPath).split(path.sep).join('/');
}

// A registry entry is "this document" when its id matches, or — for registries
// written by the app, whose entries have no id — when its path is the resolved
// workspace-relative path.
function matchesRegistryEntry(entry, documentId, relPath) {
  if (!entry) return false;
  if (entry.id !== undefined && entry.id !== null && entry.id === documentId) return true;
  return typeof entry.path === 'string' && entry.path.replace(/\\/g, '/') === relPath;
}

const LIBRARY_SECTION_READ_HINT = 'This is a library section (one node of a sectioned volume). Use get_library_section for its page breaks, neighbors and citation, and search_library to find related sections. To edit it, call replace_content with this documentId and keep the frontmatter.';

/**
 * Read a specific document. `startLine`/`endLine` (1-based, inclusive) slice
 * the body; `totalLines` is always reported so callers can page.
 */
export async function readDocument(workspaceIdOrPath, documentId, { startLine, endLine } = {}) {
  try {
    const workspace = await resolveWorkspace(workspaceIdOrPath);
    const docPath = await getDocumentPath(workspace.path, documentId);

    const content = await fs.readFile(docPath, 'utf-8');
    if (isEncryptedContent(content)) {
      throw new McpError(ErrorCode.InvalidRequest, encryptedReadMessage(documentId));
    }
    // A properties block that isn't valid YAML returns the whole file as the
    // body (with a warning) instead of failing the read.
    const { data: frontmatter, content: fullBody, error: frontmatterError } = parseFrontmatterSafe(content);
    const lines = fullBody.split('\n');
    const totalLines = lines.length;
    let body = fullBody;
    let lineRange;
    if (startLine != null || endLine != null) {
      const start = Math.max(1, Math.trunc(Number(startLine)) || 1);
      const end = Math.min(totalLines, Math.trunc(Number(endLine)) || totalLines);
      if (start > end) {
        throw new McpError(ErrorCode.InvalidParams, `Invalid line range ${start}-${end}: the document has ${totalLines} lines.`);
      }
      body = lines.slice(start - 1, end).join('\n');
      lineRange = { start, end };
    }
    const isLibrarySection = frontmatter && frontmatter.hillnote === 'library-section';
    
    // Get document metadata from registry
    const registry = await readRegistry(workspace.path);
    const metadata = registry.documents.find(d => 
      d.id === documentId || 
      d.name === documentId || 
      d.fileName === documentId ||
      d.fileName === `${documentId}.md` ||
      d.path === `documents/${documentId}.md` ||
      d.path === `documents/${documentId}` ||
      d.path === `documents\\${documentId}.md` ||
      d.path === `documents\\${documentId}`
    );
    
    return {
      workspace,
      documentId,
      metadata,
      frontmatter,
      content: body,
      totalLines,
      ...(lineRange ? { lineRange } : {}),
      ...(isLibrarySection ? { isLibrarySection: true, _hint: LIBRARY_SECTION_READ_HINT } : {}),
      ...(frontmatterError ? { warning: `The properties block at the top of this document is not valid YAML (${frontmatterError.split('\n')[0]}), so it is returned as part of the content.` } : {})
    };
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw new McpError(ErrorCode.InternalError, `Failed to read document: ${error.message}`);
  }
}

/**
 * Add a new document
 */
export async function addDocument(workspaceIdOrPath, title, content = '', tags = [], folder = null, aiModel = null, aiNote = null, emoji = null) {
  try {
    const workspace = await resolveWorkspace(workspaceIdOrPath);
    const documentsPath = path.join(workspace.path, 'documents');
    
    // Handle folder paths - create subdirectories if specified
    let targetPath = documentsPath;
    let relativePath = '';
    if (folder) {
      // Sanitize folder path to prevent directory traversal
      const sanitizedFolder = folder.replace(/\.\./g, '').replace(/^\//, '');
      targetPath = path.join(documentsPath, sanitizedFolder);
      relativePath = sanitizedFolder;
      // Ensure the folder exists
      await ensureDirectory(targetPath);
    }
    
    // Generate document ID and filename
    const documentId = Date.now().toString();
    const fileName = generateFileName(title);
    const filePath = path.join(targetPath, fileName);
    // Registry paths use forward slashes on every platform (path.join would
    // write backslashes on Windows, and no later lookup would find the entry).
    const relativeSlash = relativePath.split(/[\\/]+/).filter(Boolean).join('/');
    const registryPath = relativeSlash ? `documents/${relativeSlash}/${fileName}` : `documents/${fileName}`;

    // Overwrite failsafe: creating a document whose file already exists would
    // silently destroy the existing one.
    let fileExists = false;
    try { await fs.access(filePath); fileExists = true; } catch { /* free to create */ }
    if (fileExists) {
      throw new McpError(ErrorCode.InvalidRequest, `A document file named "${fileName}" already exists${relativePath ? ` in folder "${relativePath}"` : ''}. Nothing was written. Use insert_content/replace_content to edit it, or choose a different title.`);
    }

    // Check if this is a slides, canvas or moodboard file - don't add header (it breaks frontmatter/JSON)
    const isSlidesDocument = fileName.endsWith('.slides.md');
    const isCanvasDocument = fileName.endsWith('.canvas.md');
    const isMoodboardDocument = fileName.endsWith('.moodboard.md');

    // Format creation date
    const creationDate = new Date().toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    });

    // Build document header (skip for slides, canvas and moodboard files)
    let documentHeader = '';
    if (!isSlidesDocument && !isCanvasDocument && !isMoodboardDocument && (aiModel || aiNote)) {
      documentHeader = `### This document was added on ${creationDate}${aiModel ? ` by ${aiModel}` : ''}\n`;
      if (aiNote) {
        documentHeader += `AI Note: ${aiNote}\n`;
      }
      documentHeader += '\n---\n\n';
    }

    // Create document content — canvas files get default Excalidraw content,
    // moodboard files get the empty board (any supplied content is ignored:
    // the board JSON is machine-managed via the moodboard tools).
    let fullContent;
    if (isCanvasDocument && !content) {
      const canvasJson = JSON.stringify({ type: 'excalidraw', version: 2, elements: [], appState: {}, files: {} });
      fullContent = `---\ntype: canvas\n---\n\n\`\`\`excalidraw\n${canvasJson}\n\`\`\`\n`;
    } else if (isMoodboardDocument) {
      fullContent = getDefaultMoodboardContent(title);
    } else {
      fullContent = documentHeader + content;
    }
    
    // Write document file without frontmatter
    await fs.writeFile(filePath, fullContent);
    
    // Update registry
    const registry = await readRegistry(workspace.path);
    registry.documents.push({
      id: documentId,
      // `name` is what the app lists a document under (its file name without
      // `.md`); an entry without it shows up nameless until the next rescan.
      name: fileName.replace(/\.md$/i, ''),
      fileName,
      path: registryPath,
      title,
      tags,
      folder: relativePath || null,
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
      aiModel: aiModel || undefined,
      aiNote: aiNote || undefined,
      emoji: emoji || '🌵'  // Default to cactus emoji if not provided
    });
    
    await writeRegistry(workspace.path, registry);
    
    return {
      success: true,
      documentId,
      fileName,
      path: relativeSlash ? `${relativeSlash}/${fileName}` : fileName,
      message: `Document "${title}" created successfully${relativePath ? ` in folder "${relativePath}"` : ''}`,
      ...(isMoodboardDocument ? {
        moodboardPath: registryPath,
        hint: 'Empty moodboard created. Use draw_on_moodboard with this moodboardPath for diagrams, or add_moodboard_items to add loose items (call get_moodboard_guide first).'
      } : {})
    };
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw new McpError(ErrorCode.InternalError, `Failed to add document: ${error.message}`);
  }
}

/**
 * Rename a document
 */
export async function renameDocument(workspaceIdOrPath, documentId, newTitle) {
  try {
    if (typeof newTitle !== 'string' || !newTitle.trim()) {
      throw new McpError(ErrorCode.InvalidParams, 'newTitle must be a non-empty string. Nothing was renamed.');
    }
    const workspace = await resolveWorkspace(workspaceIdOrPath);
    const oldPath = await getDocumentPath(workspace.path, documentId);

    // Rename in place: a doc in a subfolder stays in its subfolder.
    const newFileName = generateFileName(newTitle);
    const newPath = path.join(path.dirname(oldPath), newFileName);

    // Collision failsafe: renaming over another document's file would silently
    // destroy it. A change of letter case only ("plan" → "Plan") finds the
    // document's OWN file on a case-insensitive disk — that is not a collision.
    if (newPath !== oldPath) {
      let targetExists = false;
      try { await fs.access(newPath); targetExists = true; } catch { /* free */ }
      if (targetExists && !(await isSameFile(newPath, oldPath))) {
        throw new McpError(ErrorCode.InvalidRequest, `Cannot rename to "${newTitle}" — another document already uses the file name "${newFileName}". Nothing was renamed. Pick a different title.`);
      }
      // A rename never holds two copies and never deletes: the content is kept
      // byte for byte.
      await fs.rename(oldPath, newPath);
    }

    // Update registry — including the path field, which getDocumentPath and
    // the app both resolve documents by. Registries written by the app carry
    // no `id` (entries are keyed by `path`), so match the resolved path too;
    // an id-only match never hits there and leaves a stale entry behind, which
    // costs the document its emoji/position/pin on the app's next rescan.
    const oldRelPath = toRegistryPath(workspace.path, oldPath);
    const newRelPath = toRegistryPath(workspace.path, newPath);
    const registry = await readRegistry(workspace.path);
    const docIndex = registry.documents.findIndex(d => matchesRegistryEntry(d, documentId, oldRelPath));
    if (docIndex !== -1) {
      const entry = registry.documents[docIndex];
      const now = new Date().toISOString();
      entry.path = newRelPath;
      // App-shaped entries: `name` is the file name without `.md`, exactly as
      // the app's registry scan derives it.
      if ('name' in entry) entry.name = newFileName.replace('.md', '');
      if ('lastModified' in entry) entry.lastModified = now;
      // Entries created by add_document carry these instead.
      if ('fileName' in entry) entry.fileName = newFileName;
      if ('title' in entry) entry.title = newTitle;
      if ('modified' in entry) entry.modified = now;
      // The links INSIDE this document moved with it: every entry that lists it
      // as a source (referencedIn) must name the new path, or `backlinks` shows
      // a source that no longer exists. Links pointing AT the old path from
      // other documents are left alone — their text still says the old path,
      // so "unresolved" is the truth for them.
      for (const other of registry.documents) {
        if (Array.isArray(other.referencedIn) && other.referencedIn.includes(oldRelPath)) {
          other.referencedIn = other.referencedIn.map((p) => (p === oldRelPath ? newRelPath : p));
        }
      }
      await writeRegistry(workspace.path, registry);
    }

    return {
      success: true,
      documentId,
      newFileName,
      path: newRelPath,
      message: `Document renamed to "${newTitle}"`
    };
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw new McpError(ErrorCode.InternalError, `Failed to rename document: ${error.message}`);
  }
}

/**
 * Delete a document. Recoverable by default: the file is moved to the
 * workspace trash (`.hillnote/trash/`); `permanent: true` unlinks it instead.
 */
export async function deleteDocument(workspaceIdOrPath, documentId, { permanent = false } = {}) {
  try {
    const workspace = await resolveWorkspace(workspaceIdOrPath);
    const docPath = await getDocumentPath(workspace.path, documentId);
    const relPath = toRegistryPath(workspace.path, docPath);

    // Match the resolved path as well as the id: registries written by the app
    // carry no `id`, so an id-only filter never removed the entry and left it
    // pointing at a missing file.
    const registry = await readRegistry(workspace.path);
    const removed = registry.documents.filter(d => matchesRegistryEntry(d, documentId, relPath));
    const remaining = registry.documents.filter(d => !matchesRegistryEntry(d, documentId, relPath));

    let trashPath = null;
    if (permanent === true) {
      await fs.unlink(docPath);
    } else {
      // The registry entry travels with the file, so restore_from_trash brings
      // back its emoji, pin, position and links too.
      trashPath = await moveToTrash(workspace.path, docPath, { kind: 'document', registryEntries: removed });
    }

    if (remaining.length !== registry.documents.length) {
      registry.documents = remaining;
      await writeRegistry(workspace.path, registry);
    }

    return {
      success: true,
      documentId,
      path: relPath,
      ...(trashPath ? { trashPath } : {}),
      message: trashPath
        ? `Document moved to the workspace trash at "${trashPath}". Restore it with restore_from_trash (path: "${relPath}").`
        : 'Document permanently deleted'
    };
  } catch (error) {
    throw new McpError(ErrorCode.InternalError, `Failed to delete document: ${error.message}`);
  }
}

// Tool definitions
export const documentTools = [
  {
    name: 'read_document',
    description: 'Read a specific document or task. Works with both regular documents and tasks from tasklists (tasks are markdown documents). Also reads library section files by path (documents/<Library>/<Volume>/sections/<file>.md or a doc:…#s-… citation) — but for library questions prefer search_library + get_library_section, and never read a whole volume. For large documents pass startLine/endLine; the response includes totalLines.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path/name'
        },
        documentId: {
          type: 'string',
          description: 'Document ID, path from registry, task path (e.g., "documents/Mobile Tasks/Core/task-name.md"), or a library section file path'
        },
        startLine: {
          type: 'integer',
          minimum: 1,
          description: 'First line to return (1-based, inclusive). Omit to start from the beginning.'
        },
        endLine: {
          type: 'integer',
          minimum: 1,
          description: 'Last line to return (1-based, inclusive). Omit to read to the end.'
        }
      },
      required: ['workspace', 'documentId']
    }
  },
  {
    name: 'add_document',
    description: 'Create a new document in a workspace, optionally in a specific folder. NOTE: Do NOT use this for tasks in tasklists - use add_task instead. FOR SLIDES: IMPORTANT - Before creating a slide presentation, you MUST first call get_slides_story_guide. The title MUST end with ".slides.md" (e.g., "My Presentation.slides.md"). FOR MOODBOARDS: Before creating a moodboard, call get_moodboard_guide. The title MUST end with ".moodboard.md" (e.g., "Brand Inspiration.moodboard.md"). Do NOT provide content for moodboard files — the system writes the empty board; add items with add_moodboard_items.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path/name'
        },
        title: {
          type: 'string',
          description: 'Document title. For slides, end with ".slides.md". For moodboards, end with ".moodboard.md" (e.g., "Inspiration.moodboard.md"). The system sanitizes the title into a filename.'
        },
        content: {
          type: 'string',
          description: 'Document content (markdown). Omit for moodboard files — their content is generated and any value supplied is ignored.'
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Document tags'
        },
        folder: {
          type: 'string',
          description: 'Folder path within documents directory (e.g., "projects/2024" or "notes"). Creates folder if it doesn\'t exist.'
        },
        aiModel: {
          type: 'string',
          description: 'AI model that created this document (e.g., "Claude 3.5 Sonnet")'
        },
        aiNote: {
          type: 'string',
          description: 'Note about the creation of this document'
        },
        emoji: {
          type: 'string',
          description: 'Emoji to display next to the document in the sidebar (e.g., "📄", "📝", "💡", "🔍", "📚", "🎯")'
        }
      },
      required: ['workspace', 'title']
    }
  },
  {
    name: 'rename_document',
    description: 'Rename a document. NOTE: Do NOT use this for tasks in tasklists - use rename_task instead.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path/name'
        },
        documentId: {
          type: 'string',
          description: 'Document ID or path'
        },
        newTitle: {
          type: 'string',
          description: 'New title for the document'
        }
      },
      required: ['workspace', 'documentId', 'newTitle']
    }
  },
  {
    name: 'delete_document',
    description: 'Delete a document. IMPORTANT: You must provide the full document path from the registry (e.g., "documents/my-document.md" or "documents/folder/my-document.md"). Recoverable: the file is moved to the workspace trash and the result reports trashPath (.hillnote/trash/<timestamp>/…, kept 30 days) — restore_from_trash puts it back. NOTE: Do NOT use this for tasks in tasklists - use delete_task instead.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path/name'
        },
        documentId: {
          type: 'string',
          description: 'Full document path from registry (e.g., "documents/my-document.md"). MUST be the complete path including "documents/" prefix and file extension.'
        }
      },
      required: ['workspace', 'documentId']
    }
  }
];

// Tool handlers
export const documentHandlers = {
  read_document: async (args) =>
    readDocument(args.workspace, args.documentId, { startLine: args.startLine, endLine: args.endLine }),
  
  add_document: async (args) => 
    addDocument(args.workspace, args.title, args.content, args.tags, args.folder, args.aiModel, args.aiNote, args.emoji),
  
  rename_document: async (args) => 
    renameDocument(args.workspace, args.documentId, args.newTitle),
  
  delete_document: async (args) =>
    deleteDocument(args.workspace, args.documentId, { permanent: args.permanent === true })
};