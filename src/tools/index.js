/**
 * Central export for all MCP tools
 * This file aggregates all tool definitions and handlers
 */

import { workspaceTools, workspaceHandlers } from './workspace.js';
import { documentTools, documentHandlers } from './document.js';
import { contentTools, contentHandlers } from './content.js';
import { searchTools, searchHandlers } from './search.js';
import { recipeTools, recipeHandlers } from './recipe.js';
import { htmlToolTools, htmlToolHandlers } from './html-tool.js';
import { slidesTools, slidesHandlers } from './slides.js';
import { databaseTools, databaseHandlers } from './database.js';
import { sheetTools, sheetHandlers } from './sheet.js';
import { moodboardTools, moodboardHandlers } from './moodboard.js';
import { libraryTools, libraryHandlers } from './library.js';
import { uiTools, uiHandlers } from './ui.js';
import { trashTools, trashHandlers } from './trash.js';
import { automationTools, automationHandlers } from './automation.js';
// Note: UI tools (open_document, open_workspace, get_app_state, post_activity)
// control the RUNNING app through the Agent Bridge (localhost, token-gated,
// user-consented). They are LOCAL-ONLY — never port them to the remote/backend
// MCP server, which has no live app to drive.

// Export all tool definitions
export const tools = [
  ...workspaceTools,
  ...documentTools,
  ...contentTools,
  ...searchTools,
  ...recipeTools,
  ...htmlToolTools,
  ...slidesTools,
  ...databaseTools,
  ...sheetTools,
  ...moodboardTools,
  ...libraryTools,
  ...uiTools,
  ...trashTools,
  ...automationTools
];

// Export all handlers
export const handlers = {
  ...workspaceHandlers,
  ...documentHandlers,
  ...contentHandlers,
  ...searchHandlers,
  ...recipeHandlers,
  ...htmlToolHandlers,
  ...slidesHandlers,
  ...databaseHandlers,
  ...sheetHandlers,
  ...moodboardHandlers,
  ...libraryHandlers,
  ...uiHandlers,
  ...trashHandlers,
  ...automationHandlers
};

// UI tool names — the index.js activity wrapper skips these so agent-driven
// navigation doesn't produce duplicate feed lines.
export const UI_TOOL_NAMES = new Set(uiTools.map(t => t.name));

// Export individual tool categories for flexibility
export {
  workspaceTools,
  workspaceHandlers,
  documentTools,
  documentHandlers,
  contentTools,
  contentHandlers,
  searchTools,
  searchHandlers,
  recipeTools,
  recipeHandlers,
  htmlToolTools,
  htmlToolHandlers,
  slidesTools,
  slidesHandlers,
  databaseTools,
  databaseHandlers,
  sheetTools,
  sheetHandlers,
  moodboardTools,
  moodboardHandlers,
  libraryTools,
  libraryHandlers,
  uiTools,
  uiHandlers,
  trashTools,
  trashHandlers,
  automationTools,
  automationHandlers
};
