import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { resolveWorkspace, listTrash, restoreFromTrash, TRASH_RETENTION_DAYS } from '../utils/helpers.js';

/**
 * Workspace trash tools.
 *
 * delete_document, delete_rows and delete_database move their target to
 * `<workspace>/.hillnote/trash/` instead of unlinking it. These two tools are
 * the other half: see what is there, and put an item back — with the registry
 * entry (emoji, pin, position, links) it had when it was deleted.
 */

export const trashTools = [
  {
    name: 'list_trash',
    description: `List what delete_document, delete_rows and delete_database have moved to the workspace trash, newest first. Each item reports the path it was deleted from — pass that to restore_from_trash. Items are kept ${TRASH_RETENTION_DAYS} days. Sheet rows and moodboard items are not recoverable and never appear here.`,
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path/name'
        }
      },
      required: ['workspace']
    }
  },
  {
    name: 'restore_from_trash',
    description: 'Put a deleted document, database row or database back where it was, together with its registry entry (emoji, pin, position, links). Never overwrites: if something now exists at the original path the restore is refused and nothing moves. When the same path was deleted more than once, the most recent delete is restored.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace path/name'
        },
        path: {
          type: 'string',
          description: 'The item to restore: the path it was deleted from (e.g. "documents/Old Draft.md", as list_trash reports it), its trashPath, or just its name ("Old Draft")'
        }
      },
      required: ['workspace', 'path']
    }
  }
];

export const trashHandlers = {
  list_trash: async (args) => {
    const workspace = await resolveWorkspace(args.workspace);
    const items = (await listTrash(workspace.path)).map(({ registryEntries, ...item }) => item);
    return { items, count: items.length, retentionDays: TRASH_RETENTION_DAYS };
  },

  restore_from_trash: async (args) => {
    if (typeof args.path !== 'string' || !args.path.trim()) {
      throw new McpError(ErrorCode.InvalidParams, '"path" is required: the path the item was deleted from (see list_trash), its trashPath, or its name. Nothing was restored.');
    }
    const workspace = await resolveWorkspace(args.workspace);
    try {
      const restored = await restoreFromTrash(workspace.path, args.path);
      return { success: true, ...restored, message: `Restored "${restored.path}".` };
    } catch (error) {
      if (error instanceof McpError) throw error;
      const candidates = Array.isArray(error.candidates) && error.candidates.length > 0
        ? ` In the trash: ${error.candidates.join(', ')}.`
        : error.code === 'not_found' ? ' The trash is empty.' : '';
      throw new McpError(
        error.code === 'not_found' || error.code === 'ambiguous' || error.code === 'occupied' ? ErrorCode.InvalidParams : ErrorCode.InternalError,
        `${error.message}${candidates}`
      );
    }
  }
};
