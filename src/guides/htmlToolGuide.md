<!-- SOURCE OF TRUTH for HTML tool authoring guidance. On edit, update:
  (1) copy at HillnoteApp/mcp-server/src/guides/htmlToolGuide.md (+ inline fallback in mcp-server/src/tools/html-tool.js),
  (2) mirror both into Accessory modules/hillnote-mcp-server,
  (3) re-condense the Tier-1 guide in HillnoteWebsite/backend/mcp/handlers/guides.js and the TOOLFORGE_SYSTEM_PROMPT in src/lib/llm.js,
  (4) the Claude skill: Accessory modules/hillnote-skills/plugins/hillnote/skills/hillnote/references/tool-design.md (+ html-tools.md).
  Keep DESIGN_INVENTORY in src/lib/htmlToolBaseline.mjs consistent with the token/class lists here. -->

# Building HTML Tools for Hillnote

HTML tools are **single-file, self-contained mini-apps** (`index.html`) that run in a sandboxed iframe in Hillnote's sidebar (~350–450px wide) and can be embedded in documents. Design for vertical scrolling. This ships straight to the user — make it genuinely beautiful, not functional-but-plain.

## The injected design system (do not write this yourself)

Every saved HTML file gets a baseline stylesheet auto-injected: shadcn-style tokens that resolve for light AND dark automatically (`--background --foreground --card --card-foreground --muted --muted-foreground --secondary --accent --primary --primary-foreground --destructive --success --warning --info --border --input --ring --radius --font --shadow-sm --shadow`), pre-styled bare elements (h1–h4, p, a, code, table, dialog, button, input, select, textarea, label — inputs are full-width), and these classes:

`.btn .btn-primary .btn-ghost .btn-destructive .btn-sm .btn-icon · .card · .toolbar (sticky header) · .row .stack (flex+gap) · .field (label+control) · .list .list-item · .badge .badge-success .badge-warning .badge-info .badge-danger · .muted · .empty-state`

**Hard rules:** never hardcode colors — status colors come from `var(--success)/var(--warning)/var(--info)/var(--destructive)`, and tinted backgrounds from `color-mix(in srgb, var(--success) 14%, transparent)`. Never write resets, dark-mode media queries, base typography, scrollbar, or form-control CSS. **Compose the provided classes** (`.card`, `.list-item`, `.badge-*`) with your own modifier classes instead of re-implementing lookalike components. Write only tool-specific CSS. Exactly one `.btn-primary` (dominant action) per view.

## Component recipes

**App shell** (most tools):
```html
<div class="toolbar"><h1 style="margin:0;font-size:15px">Expenses</h1>
  <span class="badge" id="count">0</span>
  <button class="btn btn-primary btn-sm" style="margin-left:auto" id="add">Add</button></div>
<main class="stack" id="content"></main>
```

**List with actions** (render rows into `.list`):
```html
<div class="list card" style="padding:4px">
  <div class="list-item"><span style="flex:1">Groceries</span>
    <span class="badge">$42</span>
    <button class="btn btn-ghost btn-icon" title="Delete">✕</button></div>
</div>
```

**Stat row** (dashboard header):
```html
<div class="row"><div class="card" style="flex:1"><div class="muted" style="font-size:11px">TOTAL</div>
  <div style="font-size:20px;font-weight:650">$1,284</div></div>
  <!-- repeat per stat --></div>
```

**Form / settings**:
```html
<form class="stack card" id="form">
  <div class="field"><label for="name">Name</label><input id="name" required placeholder="e.g. Coffee"></div>
  <div class="field"><label for="cat">Category</label><select id="cat"><option>Food</option></select></div>
  <div class="row"><button type="submit" class="btn btn-primary" style="flex:1">Save</button>
    <button type="button" class="btn" id="cancel">Cancel</button></div>
</form>
```

**Tabs** (single-file view switching):
```html
<div class="row" role="tablist" id="tabs">
  <button class="btn btn-sm btn-primary" data-tab="all">All</button>
  <button class="btn btn-sm" data-tab="done">Done</button></div>
<!-- JS: on click, move btn-primary to the active tab and re-render -->
```

**Modal** — use native `<dialog>` (pre-styled): `dialog.showModal()` / `dialog.close()`.

**Mini chart** — no library; draw with a sized `<canvas>` and `getContext('2d')`. Most tokens are light/dark pairs a canvas can't parse, so resolve colors through an element, and redraw when the app's theme flips (tools follow the app's light/dark toggle, not the OS):
```js
const probe = document.body.appendChild(document.createElement('i'));
const token = (name) => { probe.style.color = `var(${name})`; return getComputedStyle(probe).color; };
ctx.fillStyle = token('--success');
hillnote.onContextChange(draw);   // theme toggles (and Custom-view filter changes)
```

**Empty state** — always render one when there's no data:
```html
<div class="empty-state">No expenses yet.<br><span style="font-size:12px">Click Add to create your first one.</span></div>
```

## Quality bar

Real placeholder content (never lorem ipsum), empty AND error states, hover/focus already handled by the baseline, spacing on a 4px grid (the `gap` in `.row`/`.stack` is 8px), 13–14px body text. Wrap risky operations (JSON.parse, sheet calls) in try/catch and show a friendly message.

## Data persistence

Tools run in a sandbox: `localStorage`, `sessionStorage`, IndexedDB and cookies do **not** persist (they reset on every reload, and validation flags them). Hillnote gives every tool two stores instead.

**Records → a Sheet.** Anything that is a list of entries (expenses, sessions, tasks, logs, history) lives in a Sheet in `documents/Tools/`, where the user can see and edit it and other agents can query it. Declare it when you create the tool — `add_html_tool` with `sheets: [{ name: 'Expenses', columns: [{ name: 'Item' }, { name: 'Amount', type: 'number' }, { name: 'Date', type: 'date' }] }]` (the first column is the row title; types: text, number, checkbox, date, datetime, select, multiselect, status, url, email, location, image — give select/multiselect/status their `options` and they render as coloured chips). Write typed values: numbers, `true`/`false`, dates as `"YYYY-MM-DD"`, multiselect as an array of strings, select/status as one option; a value not yet in the options is added to them automatically. To use a sheet that already exists, pass just its name (`sheets: [{ name: 'CRM' }]`) — the user approves access once. For an existing tool, use `attach_tool_sheet`.
```js
const expenses = await hillnote.sheet('Expenses');
let rows = await expenses.rows();          // [{ id, title, amount, date }] — keys are column ids
await expenses.add({ title: 'Coffee', amount: 3.5, date: '2026-09-22' });
await expenses.update(row.id, { amount: 4 });
await expenses.remove(row.id);
expenses.onChange(async () => { rows = await expenses.rows(); render(); }); // edits made elsewhere — never fires for this tool's own writes
```
`rows({ search, filters: [{ column, operator, value }], sort: { column, direction }, limit })` filters on the host (operators: equals, notEquals, contains, greaterThan, greaterThanOrEqual, lessThan, lessThanOrEqual, isEmpty, isNotEmpty); an unknown column or operator throws rather than returning every row. `rows()` returns at most 10,000 rows (no paging) and each `add`/`update`/`remove` call takes at most 1,000. Column ids are returned by `add_html_tool` / `attach_tool_sheet`; display names also work as keys. Save as values change — writes started while the tool is closing (`beforeunload`/`pagehide`) may not reach Hillnote.

**Small state → `hillnote.settings`.** Preferences, the selected tab, a draft, a counter: `hillnote.settings.get('tab', 'week')` (synchronous) and `hillnote.settings.set('tab', 'month')` — JSON values, 64KB total, saved next to the tool and synced with the workspace.

## Linked data & Custom views

A tool can be built **for an existing database or sheet** — a card layout for a deck of cards, an HTML chart, a game board — and shown as a **Custom view tab** of that data.

**Existing databases → `hillnote.database(name)`.** Declare them with `add_html_tool` `databases: [{ name: 'Cards' }]` (connect-only — tools never create databases; for new records use a sheet with columns), or `attach_tool_database` for an existing tool. Same surface as a sheet: `rows()/add()/update()/remove()/onChange()/columns()`. A database row's `id` is its row document's filename (`"Ace of spades.md"`); setting `title` renames the row (re-read ids after a rename). Formula columns are computed and read-only.

**The tool's main source → `hillnote.data()`.** Mark one sheet or database `primary: true` and read it without naming it (a tool with a single declared source needs no mark; otherwise `data()` rejects — catch it and show an empty state). When the tool is shown as a Custom view (`add_tool_view` with the tool and `database`/`sheet`), `data()` is **that view's** database/sheet and `rows()` already follows the view's toolbar filters, search and sort (`rows({ ignoreView: true })` for everything). The tool is told when rows or the view's filters change through `onChange` — re-read and re-render there. A Custom view fills the whole view area — far wider than the sidebar — so keep layouts fluid (`repeat(auto-fill, minmax(200px, 1fr))`); the view tab already names the tool and the toolbar already filters, searches and sorts, so don't repeat those.
```js
await hillnote.ready();                      // hillnote.context is filled in
const data = await hillnote.data();          // the linked database/sheet
const columns = data.columns();              // [{ id, name, type, options?, optionStyles?, optionStates?, computed? }]
let rows = await data.rows();                // respects the Custom view's filters/search/sort
data.onChange(async () => { rows = await data.rows(); render(); });
await data.update(card.id, { status: 'Played' });
const viewKey = 'layout:' + (hillnote.context.view?.id || 'default');   // per-view settings
```
`hillnote.context` is `{ surface: 'view' | 'preview' | 'embed' | 'quickmenu', view: { id, name, filters, search, sort } | null, source: { kind, name } | null, theme: 'light' | 'dark' }`; `hillnote.onContextChange(cb)` fires when it changes. The page follows the app's light/dark toggle automatically. To look like the database views, draw select/status chips with each option's own colours from `columns()[i].optionStyles[value]` (`{ bg, fg }`) — status columns also carry `optionStates` (`done` / `archive`). The user approves a tool's access to a database/sheet once (no prompt when they added the view or linked the data themselves).

## Dependencies

Default: **vanilla JS, everything inline, zero dependencies** (works offline, fastest to write). Only when the task genuinely needs a heavy library (rich charts, markdown, PDF): at most ONE pinned CDN `<script>`, and render a visible "This feature needs an internet connection" empty-state if its global is missing. **Prefer one self-contained `index.html`** — fastest to write and to edit. Sibling files in the tool's folder (`style.css`, `app.js`, JS modules, extra pages) do load (tools are served from their own folder), but each is another file to keep in sync.

## Workflow (token-efficient)

1. State a 2–3 bullet design direction (layout, hierarchy, what makes it feel polished), then create the complete tool — with its `sheets` if it stores records, its `databases`/`primary` if it is built for existing data — in ONE `add_html_tool` call (then `add_tool_view` when it should open as a view tab of that data).
2. Every write returns a `validation` summary. If `issues` is empty, open/preview the tool and finish — do NOT read the file back. If not, fix each issue with `replace_in_html_file`.
3. Editing later: go straight to `replace_in_html_file` with a short unique `searchText`. On a not-found error, use the returned file sample; for more context read only a line range (`startLine`/`endLine`). Use `replaceAll` or `occurrenceIndex` when the target appears more than once. Never re-read a whole file after a clean write.
4. The injected baseline appears in reads as one `<!-- hillnote-baseline … -->` placeholder — never edit it; override its variables in your own CSS instead.
