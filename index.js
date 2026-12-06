#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ErrorCode,
  McpError
} from '@modelcontextprotocol/sdk/types.js';
import path from 'path';
import { promises as fs } from 'fs';
import { createRequire } from 'module';

const { version } = createRequire(import.meta.url)('./package.json');

// Import all tools and handlers from centralized index
import { tools, handlers, UI_TOOL_NAMES } from './src/tools/index.js';
import { stringifyCapped } from './src/utils/helpers.js';
import { setBridgeClient, postToolActivityBestEffort, activityHintFromResult, getAgentIdentity } from './src/utils/bridge.js';
import { noteDocumentActivity } from './src/utils/docActivity.js';

// Server configuration
const server = new Server(
  {
    name: 'hillnote-app',
    version,
  },
  {
    capabilities: {
      tools: {}
    },
    // Many clients load tool schemas on demand, so a model sees only bare tool
    // names until it goes looking. This text is always in front of it.
    instructions: 'This server works on the user\'s local Hillnote workspaces and can also drive the Hillnote app running on this computer. When the user asks to see, find or go to part of a document ("show me the Risks section", "where does it say…", "take me to…"), put it on their screen: open_document with heading (or text / anchorId) opens the document, scrolls there and highlights it. Do that rather than only quoting the passage, and do not say you cannot show part of a document. Leave the user\'s screen alone when they did not ask to see something.'
  }
);

// A result's `_images`: paths of PNG files the app saved (check_preview's
// screenshot), sent as image content after the text. Never fails the call.
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
async function imageBlocks(result) {
  const paths = result && typeof result === 'object' && Array.isArray(result._images) ? result._images : [];
  const blocks = [];
  for (const file of paths.slice(0, 4)) {
    if (typeof file !== 'string' || !path.isAbsolute(file) || !/\.png$/i.test(file)) continue;
    try {
      const st = await fs.stat(file);
      if (!st.isFile() || st.size > IMAGE_MAX_BYTES) continue;
      blocks.push({ type: 'image', data: (await fs.readFile(file)).toString('base64'), mimeType: 'image/png' });
    } catch { /* gone: the text still names it */ }
  }
  return blocks;
}

// Register handlers
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  
  if (!handlers[name]) {
    throw new McpError(ErrorCode.MethodNotFound, `Tool ${name} not found`);
  }
  
  // Fire-and-forget ping to the running app's activity feed so every tool
  // call lights up the in-app "agent is working" indicator (and follow mode
  // can surface written documents). UI tools are skipped — they already
  // produce their own feed entries via the bridge. Never awaited. The result
  // names documents the arguments can't (the sheets attach_tool_sheet made).
  const reportActivity = (ok, result) => {
    if (!UI_TOOL_NAMES.has(name)) {
      postToolActivityBestEffort(name, args || {}, ok, ok ? activityHintFromResult(name, result) : undefined);
    }
  };

  try {
    const result = await handlers[name](args || {});
    reportActivity(true, result);
    // Shared-document heads-up: if another agent (or the user) is working in
    // the same document, say so right next to the result. Its own text block,
    // FIRST, so a capped/truncated result can never cut it off. null (the
    // usual case — nobody else there) adds nothing.
    const sharedNotice = await noteDocumentActivity(name, args || {}, getAgentIdentity());
    const images = await imageBlocks(result);
    let text = result;
    if (result && typeof result === 'object' && !Array.isArray(result) && '_images' in result) {
      const { _images, ...rest } = result;
      text = rest;
    }
    return {
      content: [
        ...(sharedNotice ? [{ type: 'text', text: sharedNotice }] : []),
        {
          type: 'text',
          // Compact + capped: pretty-printed JSON wastes tokens, and uncapped
          // file reads can blow out the model's context.
          text: stringifyCapped(text)
        },
        ...images
      ]
    };
  } catch (error) {
    reportActivity(false);
    if (error instanceof McpError) {
      throw error;
    }
    throw new McpError(ErrorCode.InternalError, error.message);
  }
});

// Start server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Identify the connecting MCP client (e.g. "Claude Code") to the app's
  // Agent Bridge, so its consent dialog and activity feed can name it.
  // getClientVersion() is populated during the initialize handshake, which
  // may not have happened yet at connect time — resolve it lazily too.
  const updateClientIdentity = () => {
    const clientInfo = server.getClientVersion();
    if (clientInfo?.name) setBridgeClient(clientInfo);
  };
  updateClientIdentity();
  server.oninitialized = updateClientIdentity;

  // Only log in development mode to avoid polluting stdio in production
  if (process.env.NODE_ENV === 'development') {
    console.error('Hillnote MCP server started');
    console.error(`Available tools: ${tools.length}`);
    console.error('Tools:', tools.map(t => t.name).join(', '));
  }
}

main().catch((error) => {
  // Only log errors in development to avoid stdio pollution
  if (process.env.NODE_ENV === 'development') {
    console.error('Server error:', error);
  }
  process.exit(1);
});