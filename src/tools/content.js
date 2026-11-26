import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import matter from 'gray-matter';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { getDocumentPath, resolveWorkspace, isEncryptedContent, encryptedEditMessage } from '../utils/helpers.js';

// A `---` … `---` block at the very top of a file (the properties block).
const LEADING_FRONTMATTER_RE = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;

/**
 * Machine-managed document types whose body is a JSON block the app owns.
 * Raw text edits corrupt them — they must go through their dedicated tools.
 * Checked on BOTH the id the model passed and the path the registry resolved
 * it to (a registry id says nothing about the extension).
 */
const PROTECTED_DOCUMENT_TYPES = [
  {
    suffix: '.moodboard.md',
    message: 'Cannot directly edit moodboard files. Use add_moodboard_items to add items, update_moodboard_items to change them in place, remove_moodboard_items to remove them, or clear_moodboard to start fresh. Call get_moodboard_guide for help.'
  },
  {
    suffix: '.canvas.md',
    message: 'Cannot edit canvas files through MCP: a canvas holds Excalidraw JSON that text edits would corrupt. Edit canvases in the Hillnote app.'
  }
];

// --- concurrent-writer safety -------------------------------------------------
// Several agents (each with its own MCP server process) plus the Hillnote editor
// can be editing the same document. Every content tool is read → modify → write,
// so without a check the slower writer silently erases the faster one's edit.
// commitAtomic re-reads right before the rename and refuses to write over a
// file that moved since this operation read it; withChangeRetry then re-runs the
// whole operation against the fresh content.
class DocumentChangedError extends McpError {
  constructor() {
    super(
      ErrorCode.InvalidRequest,
      'The document was changed by another writer while this edit was being applied. Re-read the document and retry the edit.'
    );
    this.documentChanged = true;
  }
}

async function commitAtomic(docPath, originalContent, newContent) {
  // pid + random: Date.now() alone collides when two server processes write
  // the same document in the same millisecond.
  const tempPath = `${docPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fs.writeFile(tempPath, newContent, 'utf-8');
    const current = await fs.readFile(docPath, 'utf-8');
    if (current !== originalContent) throw new DocumentChangedError();
    await fs.rename(tempPath, docPath);
  } catch (writeError) {
    // Clean up temp file if it exists
    try {
      await fs.unlink(tempPath);
    } catch {}
    if (writeError instanceof McpError) throw writeError;
    throw new McpError(ErrorCode.InternalError, `Failed to write file: ${writeError.message}`);
  }
}

// Serialize MCP edits to one document. The compare-in-commitAtomic alone is
// not enough: two edits that both read, both pass the compare, then both
// rename still lose one. So each edit holds a per-document lock for its whole
// read → modify → write:
//   - in-process: a promise chain per path (parallel tool calls, one server)
//   - cross-process: an O_EXCL lockfile (one MCP server process per agent)
// The lockfile lives in the OS temp dir, keyed by the document's path hash, so
// nothing appears in the workspace (no sync noise, no watcher events). It fails
// OPEN: a stale or unobtainable lock never blocks an edit — commitAtomic still
// guards against writers that don't take the lock (the editor, CLI file tools).
const docLockChains = new Map(); // docPath -> tail promise
const LOCK_STALE_MS = 10000;
const LOCK_WAIT_MS = 5000;

async function acquireLockFile(docPath) {
  const lockPath = path.join(
    os.tmpdir(),
    `hillnote-doc-${crypto.createHash('sha1').update(docPath).digest('hex')}.lock`
  );
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (Date.now() < deadline) {
    try {
      const handle = await fs.open(lockPath, 'wx');
      await handle.close();
      return lockPath;
    } catch (err) {
      if (err.code !== 'EEXIST') return null; // can't lock here — fail open
      try {
        const stat = await fs.stat(lockPath);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) await fs.unlink(lockPath); // holder died
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 15 + Math.random() * 25));
    }
  }
  return null; // waited long enough — fail open
}

// Exported for html-tool.js, which serializes tool.meta.json read-modify-writes
// per tool folder with the same two-level lock (its keys are prefixed, so they
// never collide with a document's).
export async function withDocumentLock(docPath, operation) {
  const previous = docLockChains.get(docPath) || Promise.resolve();
  let release;
  const tail = new Promise((resolve) => { release = resolve; });
  const chained = previous.then(() => tail);
  docLockChains.set(docPath, chained);
  await previous;
  let lockPath = null;
  try {
    lockPath = await acquireLockFile(docPath);
    return await operation();
  } finally {
    if (lockPath) {
      try { await fs.unlink(lockPath); } catch {}
    }
    release();
    if (docLockChains.get(docPath) === chained) docLockChains.delete(docPath);
  }
}

// Re-run `operation` when another writer got in first. Only for edits that
// locate their target by CONTENT (search text, anchors, expected lines): those
// re-resolve correctly against the fresh document. A bare numeric offset would
// land somewhere else after a concurrent edit, so it is surfaced instead.
async function withChangeRetry(operation, { retryable = true } = {}) {
  const MAX_ATTEMPTS = 4;
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!error?.documentChanged || !retryable || attempt >= MAX_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * attempt + Math.random() * 25));
    }
  }
}

// Lock the document, then run the edit (with change-retry) under that lock.
// Path resolution failures are left to the operation itself, which reports
// them with the full "available documents" help.
async function lockedEdit(workspaceIdOrPath, documentId, operation, retryOptions) {
  let docPath = null;
  try {
    const workspace = await resolveWorkspace(workspaceIdOrPath);
    docPath = await getDocumentPath(workspace.path, documentId);
  } catch {}
  const run = () => withChangeRetry(operation, retryOptions);
  return docPath ? withDocumentLock(docPath, run) : run();
}

function assertEditableDocument(documentId, docPath) {
  const candidates = [documentId, docPath]
    .filter(v => typeof v === 'string')
    .map(v => v.toLowerCase());
  for (const { suffix, message } of PROTECTED_DOCUMENT_TYPES) {
    if (candidates.some(c => c.endsWith(suffix))) {
      throw new McpError(ErrorCode.InvalidParams, message);
    }
  }
}

/**
 * Insert content at specific position in document with optional position validation
 */
export async function insertContent(workspaceIdOrPath, documentId, position, text, expectedLineBefore = null) {
  // A numeric offset with no expected-line check can't be re-resolved safely.
  const retryable = typeof position !== 'number' || expectedLineBefore != null;
  return lockedEdit(
    workspaceIdOrPath,
    documentId,
    () => insertContentOnce(workspaceIdOrPath, documentId, position, text, expectedLineBefore),
    { retryable }
  );
}

async function insertContentOnce(workspaceIdOrPath, documentId, position, text, expectedLineBefore = null) {
  try {
    // Input validation
    if (!workspaceIdOrPath) {
      throw new McpError(ErrorCode.InvalidParams, 'Workspace ID or path is required');
    }
    if (!documentId) {
      throw new McpError(ErrorCode.InvalidParams, 'Document ID is required');
    }
    if (text === null || text === undefined) {
      throw new McpError(ErrorCode.InvalidParams, 'Text to insert is required');
    }
    
    // Validate and normalize position parameter
    const validPositions = ['start', 'end'];
    if (position !== null && position !== undefined) {
      if (typeof position === 'string' && !validPositions.includes(position.toLowerCase())) {
        throw new McpError(ErrorCode.InvalidParams, `Invalid position "${position}". Use "start", "end", or a number.`);
      }
      if (typeof position === 'number' && (position < 0 || !Number.isFinite(position))) {
        throw new McpError(ErrorCode.InvalidParams, `Invalid position number ${position}. Must be a non-negative finite number.`);
      }
    }
    
    // Normalize position to lowercase if string
    if (typeof position === 'string') {
      position = position.toLowerCase();
    }
    
    const workspace = await resolveWorkspace(workspaceIdOrPath);
    assertEditableDocument(documentId);
    const docPath = await getDocumentPath(workspace.path, documentId);
    assertEditableDocument(documentId, docPath);
    
    // Check file size before reading (limit to 10MB to prevent memory issues)
    const stats = await fs.stat(docPath);
    const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
    if (stats.size > MAX_FILE_SIZE) {
      throw new McpError(
        ErrorCode.InvalidParams, 
        `File too large (${(stats.size / 1024 / 1024).toFixed(2)}MB). Maximum supported size is 10MB.`
      );
    }
    
    const content = await fs.readFile(docPath, 'utf-8');
    // Password-protected: any edit would break the encryption.
    if (isEncryptedContent(content)) {
      throw new McpError(ErrorCode.InvalidRequest, encryptedEditMessage(documentId));
    }
    const lines = content.split('\n');
    
    // Determine actual insertion position
    let actualPosition;
    let insertionLine = -1;
    
    if (position === 'start') {
      // "Start" means the start of the BODY. Text placed above a leading
      // `---` frontmatter block stops it being frontmatter at all — a slide
      // deck loses `type: slides`, a database row loses every property.
      const frontmatter = LEADING_FRONTMATTER_RE.exec(content);
      actualPosition = frontmatter ? frontmatter[0].length : 0;
      insertionLine = frontmatter ? frontmatter[0].split('\n').length - 1 : 0;
    } else if (position === 'end' || position === null || position === undefined) {
      // Default to 'end' if position is null/undefined
      actualPosition = content.length;
      insertionLine = lines.length;
    } else if (typeof position === 'number') {
      // Clamp position to valid range
      actualPosition = Math.min(Math.max(0, position), content.length);
      
      // Calculate which line the position falls on
      let charCount = 0;
      for (let i = 0; i < lines.length; i++) {
        if (charCount + lines[i].length >= actualPosition) {
          insertionLine = i;
          break;
        }
        charCount += lines[i].length + 1; // +1 for newline
      }
      if (insertionLine === -1) insertionLine = lines.length;
    }
    
    // Validate expected line before insertion if provided
    if (expectedLineBefore !== null && expectedLineBefore !== undefined) {
      // Get the line that would be before the insertion point
      let lineBeforeInsertion = '';
      if (insertionLine > 0 && insertionLine <= lines.length) {
        lineBeforeInsertion = lines[insertionLine - 1];
      } else if (insertionLine === 0) {
        lineBeforeInsertion = '(beginning of document)';
      } else {
        lineBeforeInsertion = insertionLine >= lines.length ? lines[lines.length - 1] : '';
      }
      
      // Check if it matches the expected line
      if (lineBeforeInsertion !== expectedLineBefore) {
        // Find all occurrences of the expected line
        const occurrences = [];
        lines.forEach((line, index) => {
          if (line === expectedLineBefore) {
            occurrences.push({
              lineNumber: index + 1,
              afterPosition: lines.slice(0, index + 1).join('\n').length,
              contextBefore: lines[Math.max(0, index - 1)] || '(beginning)',
              contextAfter: lines[index + 1] || '(end)'
            });
          }
        });
        
        return {
          success: false,
          error: 'Position validation failed',
          message: 'The line before the insertion point does not match the expected content',
          expected: expectedLineBefore,
          actual: lineBeforeInsertion,
          currentPosition: {
            line: insertionLine + 1,
            character: actualPosition
          },
          suggestedPositions: occurrences.length > 0 ? occurrences : null,
          hint: occurrences.length > 0 
            ? `Found ${occurrences.length} occurrence(s) of the expected line. Please verify the insertion position.`
            : 'The expected line was not found in the document. Please check the content.'
        };
      }
    }
    
    // Insert text at position
    let newContent;
    if (position === 'start') {
      if (actualPosition > 0) {
        const head = content.slice(0, actualPosition);
        const rest = content.slice(actualPosition).replace(/^(?:[ \t]*\r?\n)+/, '');
        newContent = `${head}${head.endsWith('\n') ? '' : '\n'}\n${text}\n\n${rest}`;
      } else {
        newContent = text + '\n\n' + content;
      }
    } else if (position === 'end' || position === null || position === undefined) {
      newContent = content + '\n\n' + text;
    } else if (typeof position === 'number') {
      newContent = content.slice(0, actualPosition) + text + content.slice(actualPosition);
    }
    
    // Generate preview with context
    const newLines = newContent.split('\n');
    const insertedLines = text.split('\n');
    
    // Calculate where inserted content ends in the new document
    let insertedEndLine = insertionLine + insertedLines.length;
    
    // Get exactly 3 lines before and after the inserted content
    const contextLinesBefore = 3;
    const contextLinesAfter = 3;
    
    // Build focused preview
    const focusedPreview = [];
    
    // Add lines before insertion (from new content)
    const beforeStart = Math.max(0, insertionLine - contextLinesBefore);
    for (let i = beforeStart; i < insertionLine && i < newLines.length; i++) {
      focusedPreview.push({
        lineNumber: i + 1,
        content: newLines[i],
        type: 'context-before'
      });
    }
    
    // Add inserted lines
    for (let i = insertionLine; i < insertedEndLine && i < newLines.length; i++) {
      focusedPreview.push({
        lineNumber: i + 1,
        content: newLines[i],
        type: 'inserted',
        isFirstInserted: i === insertionLine,
        isLastInserted: i === insertedEndLine - 1
      });
    }
    
    // Add lines after insertion
    const afterEnd = Math.min(newLines.length, insertedEndLine + contextLinesAfter);
    for (let i = insertedEndLine; i < afterEnd; i++) {
      focusedPreview.push({
        lineNumber: i + 1,
        content: newLines[i],
        type: 'context-after'
      });
    }
    
    // Format the preview for display
    const formattedPreview = focusedPreview.map(line => {
      let marker = '    ';
      if (line.type === 'inserted') {
        marker = '>>> ';
        if (line.isFirstInserted) marker = '>>> [START]';
        if (line.isLastInserted) marker = '>>> [END]  ';
      }
      return `${marker} ${line.lineNumber.toString().padStart(4)}: ${line.content}`;
    }).join('\n');
    
    // Create simple context preview (for backward compatibility)
    const contextBefore = lines.slice(Math.max(0, insertionLine - 3), insertionLine).join('\n');
    const contextAfter = newLines.slice(insertedEndLine, Math.min(newLines.length, insertedEndLine + 3)).join('\n');
    
    // Atomic write that refuses to overwrite a concurrent writer's edit
    await commitAtomic(docPath, content, newContent);
    
    return {
      success: true,
      documentId,
      message: 'Content inserted successfully',
      insertion: {
        position: typeof position === 'number' ? actualPosition : position,
        lineNumber: insertionLine + 1,
        textLength: text.length,
        linesInserted: insertedLines.length
      },
      preview: {
        // New focused preview showing exactly what was requested
        focused: formattedPreview,
        // Simple context for quick understanding
        context: {
          before: contextBefore || '(beginning of document)',
          inserted: text.length > 200 ? text.substring(0, 200) + '...' : text,
          after: contextAfter || '(end of document)'
        },
        // Summary of what's shown
        summary: `Showing ${focusedPreview.length} lines: ${contextLinesBefore} before, ${insertedLines.length} inserted, ${Math.min(contextLinesAfter, newLines.length - insertedEndLine)} after`
      },
      validation: {
        expectedLineBefore: expectedLineBefore || 'not provided',
        actualLineBefore: insertionLine > 0 ? lines[insertionLine - 1] : '(beginning of document)',
        positionValidated: expectedLineBefore !== null
      },
      documentStats: {
        originalLength: content.length,
        newLength: newContent.length,
        originalLines: lines.length,
        newLines: newLines.length
      }
    };
  } catch (error) {
    // If it's already an McpError, pass it through
    if (error instanceof McpError) {
      throw error;
    }
    // Otherwise wrap it
    throw new McpError(ErrorCode.InternalError, `Failed to insert content: ${error.message}`);
  }
}

/**
 * Delete content from document between positions with safety check
 */
export async function deleteContent(workspaceIdOrPath, documentId, startPos, endPos, expectedContent = null) {
  // Safe to retry: expectedContent is mandatory and re-validated each attempt.
  return lockedEdit(workspaceIdOrPath, documentId,
    () => deleteContentOnce(workspaceIdOrPath, documentId, startPos, endPos, expectedContent));
}

async function deleteContentOnce(workspaceIdOrPath, documentId, startPos, endPos, expectedContent = null) {
  try {
    // Input validation
    if (!workspaceIdOrPath) {
      throw new McpError(ErrorCode.InvalidParams, 'Workspace ID or path is required');
    }
    if (!documentId) {
      throw new McpError(ErrorCode.InvalidParams, 'Document ID is required');
    }
    // Blind positional deletes are blocked — positions drift as documents
    // change, so the caller must state what they expect to delete.
    if (typeof expectedContent !== 'string' || expectedContent.length === 0) {
      throw new McpError(ErrorCode.InvalidParams, 'expectedContent is required: pass the exact text you expect to delete at these positions (read_document first). Nothing was deleted.');
    }

    const workspace = await resolveWorkspace(workspaceIdOrPath);
    assertEditableDocument(documentId);
    const docPath = await getDocumentPath(workspace.path, documentId);
    assertEditableDocument(documentId, docPath);
    
    // Check file size before reading
    const stats = await fs.stat(docPath);
    const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
    if (stats.size > MAX_FILE_SIZE) {
      throw new McpError(
        ErrorCode.InvalidParams, 
        `File too large (${(stats.size / 1024 / 1024).toFixed(2)}MB). Maximum supported size is 10MB.`
      );
    }
    
    const content = await fs.readFile(docPath, 'utf-8');
    // Password-protected: any edit would break the encryption.
    if (isEncryptedContent(content)) {
      throw new McpError(ErrorCode.InvalidRequest, encryptedEditMessage(documentId));
    }
    
    // Validate positions
    if (startPos < 0 || endPos > content.length || startPos >= endPos) {
      throw new Error(`Invalid positions: startPos=${startPos}, endPos=${endPos}, content length=${content.length}`);
    }
    
    // Extract the content that will be deleted
    const contentToDelete = content.slice(startPos, endPos);
    
    // If expectedContent is provided, verify it matches
    if (expectedContent !== null && expectedContent !== undefined) {
      // Normalize both strings for comparison (trim whitespace)
      const normalizedExpected = expectedContent.trim();
      const normalizedActual = contentToDelete.trim();
      
      if (normalizedExpected !== normalizedActual) {
        // Find all occurrences of the expected content in the document
        const occurrences = [];
        let searchPos = 0;
        
        while (searchPos < content.length) {
          const index = content.indexOf(expectedContent, searchPos);
          if (index === -1) break;
          
          occurrences.push({
            startPos: index,
            endPos: index + expectedContent.length,
            context: content.substring(Math.max(0, index - 20), Math.min(content.length, index + expectedContent.length + 20))
          });
          
          searchPos = index + 1;
        }
        
        return {
          success: false,
          error: 'Content mismatch',
          message: 'The content at the specified positions does not match the expected content',
          actualAtPosition: {
            content: contentToDelete.substring(0, 200) + (contentToDelete.length > 200 ? '...' : ''),
            startPos,
            endPos
          },
          suggestedPositions: occurrences.length > 0 ? occurrences : null,
          hint: occurrences.length > 0 
            ? `Found ${occurrences.length} occurrence(s) of the expected content at different positions. Please verify and use the correct positions.`
            : 'The expected content was not found anywhere in the document. Please check the content and try again.'
        };
      }
    }
    
    // Delete content between positions
    const newContent = content.slice(0, startPos) + content.slice(endPos);
    
    // Atomic write that refuses to overwrite a concurrent writer's edit
    await commitAtomic(docPath, content, newContent);
    
    return {
      success: true,
      documentId,
      message: 'Content deleted successfully',
      deletedLength: endPos - startPos,
      deletedPreview: contentToDelete.substring(0, 100) + (contentToDelete.length > 100 ? '...' : '')
    };
  } catch (error) {
    // If it's already an McpError, pass it through
    if (error instanceof McpError) {
      throw error;
    }
    // Otherwise wrap it
    throw new McpError(ErrorCode.InternalError, `Failed to delete content: ${error.message}`);
  }
}

/**
 * Replace content in document with advanced error handling and suggestions
 */
export async function replaceContent(workspaceIdOrPath, documentId, searchText, replaceText, all = false) {
  return lockedEdit(workspaceIdOrPath, documentId,
    () => replaceContentOnce(workspaceIdOrPath, documentId, searchText, replaceText, all));
}

async function replaceContentOnce(workspaceIdOrPath, documentId, searchText, replaceText, all = false) {
  try {
    // Input validation
    if (!workspaceIdOrPath) {
      throw new McpError(ErrorCode.InvalidParams, 'Workspace ID or path is required');
    }
    if (!documentId) {
      throw new McpError(ErrorCode.InvalidParams, 'Document ID is required');
    }
    if (searchText === null || searchText === undefined || searchText === '') {
      throw new McpError(ErrorCode.InvalidParams, 'Search text is required and cannot be empty');
    }
    if (replaceText === null || replaceText === undefined) {
      throw new McpError(ErrorCode.InvalidParams, 'Replace text is required');
    }
    
    const workspace = await resolveWorkspace(workspaceIdOrPath);
    assertEditableDocument(documentId);
    const docPath = await getDocumentPath(workspace.path, documentId);
    assertEditableDocument(documentId, docPath);
    
    // Check file size before reading
    const stats = await fs.stat(docPath);
    const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
    if (stats.size > MAX_FILE_SIZE) {
      throw new McpError(
        ErrorCode.InvalidParams, 
        `File too large (${(stats.size / 1024 / 1024).toFixed(2)}MB). Maximum supported size is 10MB.`
      );
    }
    
    const content = await fs.readFile(docPath, 'utf-8');
    // Password-protected: any edit would break the encryption.
    if (isEncryptedContent(content)) {
      throw new McpError(ErrorCode.InvalidRequest, encryptedEditMessage(documentId));
    }
    
    // Check if the search text exists in the document
    if (!content.includes(searchText)) {
      // Find similar or partial matches to help with debugging
      const suggestions = [];
      
      // 1. Try to find partial matches (first 50 chars of search text)
      const partialSearch = searchText.substring(0, Math.min(50, searchText.length));
      let searchPos = 0;
      while (searchPos < content.length) {
        const index = content.indexOf(partialSearch, searchPos);
        if (index === -1) break;
        
        suggestions.push({
          type: 'partial',
          startPos: index,
          endPos: Math.min(index + searchText.length, content.length),
          content: content.substring(index, Math.min(index + 200, content.length)),
          matchLength: partialSearch.length
        });
        
        searchPos = index + 1;
        if (suggestions.length >= 3) break; // Limit to 3 suggestions
      }
      
      // 2. Try fuzzy matching by looking for key phrases
      if (suggestions.length === 0) {
        // Extract key phrases (e.g., headings, unique words)
        const keyPhrases = searchText.match(/##\s+[^\n]+|Fact \d+:|[A-Z][a-z]+ [A-Z][a-z]+/g) || [];
        
        for (const phrase of keyPhrases.slice(0, 3)) {
          const phraseIndex = content.indexOf(phrase);
          if (phraseIndex !== -1) {
            suggestions.push({
              type: 'keyPhrase',
              phrase,
              startPos: phraseIndex,
              endPos: Math.min(phraseIndex + 200, content.length),
              content: content.substring(phraseIndex, Math.min(phraseIndex + 200, content.length))
            });
          }
        }
      }
      
      // 3. Find line-based context if search text has line breaks
      if (searchText.includes('\n')) {
        const searchLines = searchText.split('\n').filter(line => line.trim());
        const firstLine = searchLines[0];
        const lineIndex = content.indexOf(firstLine);
        
        if (lineIndex !== -1) {
          suggestions.push({
            type: 'firstLine',
            startPos: lineIndex,
            endPos: Math.min(lineIndex + searchText.length, content.length),
            content: content.substring(lineIndex, Math.min(lineIndex + 300, content.length)),
            note: 'Found the first line of your search text'
          });
        }
      }
      
      return {
        success: false,
        error: 'Content not found',
        message: 'The exact search text was not found in the document',
        searchTextPreview: searchText.substring(0, 200) + (searchText.length > 200 ? '...' : ''),
        suggestions: suggestions.length > 0 ? suggestions : null,
        hint: suggestions.length > 0 
          ? `Found ${suggestions.length} potential match(es). The content might have been modified. Try using one of the suggested positions or search for a smaller, exact portion of text.`
          : 'No similar content found. Please verify the exact text exists in the document.',
        documentInfo: {
          totalLength: content.length,
          lineCount: content.split('\n').length
        }
      };
    }
    
    // Find all occurrences with their positions for verification
    const occurrences = [];
    let searchPos = 0;
    
    while (searchPos < content.length) {
      const index = content.indexOf(searchText, searchPos);
      if (index === -1) break;
      
      occurrences.push({
        startPos: index,
        endPos: index + searchText.length,
        preview: content.substring(Math.max(0, index - 30), Math.min(content.length, index + searchText.length + 30))
      });
      
      searchPos = index + 1;
    }
    
    // Replace content by literal splice — String.replace/replaceAll interpret
    // $-patterns ($&, $1, $`, $') in replaceText, corrupting document content.
    let newContent;
    let replacedCount;

    if (all) {
      newContent = content.split(searchText).join(replaceText);
      replacedCount = occurrences.length;
    } else {
      const at = content.indexOf(searchText);
      newContent = content.slice(0, at) + replaceText + content.slice(at + searchText.length);
      replacedCount = 1;
    }
    
    // Verify that replacement actually happened
    if (newContent === content) {
      return {
        success: false,
        error: 'No changes made',
        message: 'The replacement did not result in any changes to the document',
        hint: 'This might occur if the search and replace text are identical',
        searchText: searchText.substring(0, 200),
        replaceText: replaceText.substring(0, 200)
      };
    }
    
    // Calculate what changed for verification
    const changedPositions = occurrences.slice(0, all ? occurrences.length : 1).map(occ => ({
      originalStart: occ.startPos,
      originalEnd: occ.endPos,
      newLength: replaceText.length
    }));
    
    // Atomic write that refuses to overwrite a concurrent writer's edit
    await commitAtomic(docPath, content, newContent);
    
    return {
      success: true,
      documentId,
      message: `Content replaced successfully`,
      details: {
        occurrencesFound: occurrences.length,
        occurrencesReplaced: replacedCount,
        mode: all ? 'all occurrences' : 'first occurrence only',
        positions: changedPositions,
        originalLength: searchText.length,
        newLength: replaceText.length,
        documentLengthChange: newContent.length - content.length
      }
    };
  } catch (error) {
    // If it's already an McpError, pass it through
    if (error instanceof McpError) {
      throw error;
    }
    // Otherwise wrap it
    throw new McpError(ErrorCode.InternalError, `Failed to replace content: ${error.message}`);
  }
}

// Tool definitions
export const contentTools = [
  {
    name: 'insert_content',
    description: 'Insert content at a specific position with validation and preview',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string'
        },
        documentId: {
          type: 'string'
        },
        position: {
          type: ['string', 'number'],
          description: '"start", "end", or character position'
        },
        text: {
          type: 'string',
          description: 'Text to insert'
        },
        expectedLineBefore: {
          type: 'string',
          description: 'Optional: The exact line expected before the insertion point for position validation'
        }
      },
      required: ['workspace', 'documentId', 'position', 'text']
    }
  },
  {
    name: 'delete_content',
    description: 'Delete content between positions (requires content verification for safety)',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string'
        },
        documentId: {
          type: 'string'
        },
        startPos: {
          type: 'number',
          description: 'Start position of content to delete'
        },
        endPos: {
          type: 'number',
          description: 'End position of content to delete'
        },
        expectedContent: {
          type: 'string',
          description: 'The exact content expected at these positions (required for safety verification)'
        }
      },
      required: ['workspace', 'documentId', 'startPos', 'endPos', 'expectedContent']
    }
  },
  {
    name: 'replace_content',
    description: 'Replace text in document',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string'
        },
        documentId: {
          type: 'string'
        },
        searchText: {
          type: 'string'
        },
        replaceText: {
          type: 'string'
        },
        all: {
          type: 'boolean',
          description: 'Replace all occurrences (default: false)'
        }
      },
      required: ['workspace', 'documentId', 'searchText', 'replaceText']
    }
  }
];

// Tool handlers
export const contentHandlers = {
  insert_content: async (args) => 
    insertContent(args.workspace, args.documentId, args.position, args.text, args.expectedLineBefore),
  
  delete_content: async (args) => 
    deleteContent(args.workspace, args.documentId, args.startPos, args.endPos, args.expectedContent),
  
  replace_content: async (args) => 
    replaceContent(args.workspace, args.documentId, args.searchText, args.replaceText, args.all)
};