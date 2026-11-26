/**
 * Hillnote HTML Tool baseline — shared design system + validation for AI-built tools.
 *
 * CANONICAL SOURCE: HillnoteApp/src/lib/htmlToolBaseline.mjs
 * Byte-identical copies (keep in sync, `diff` after editing):
 *   - HillnoteApp/mcp-server/src/utils/htmlToolBaseline.mjs   (npm package can't reach src/lib)
 *   - Accessory modules/hillnote-mcp-server/src/utils/htmlToolBaseline.mjs
 * CJS port (NOT generated — mirror validateToolHtml/baseline edits by hand):
 *   - HillnoteWebsite/backend/mcp/html-tool-baseline.js
 *
 * Pure ESM, zero dependencies — imported by the renderer (webpack) and both
 * Node MCP servers. No DOM/Node APIs at module scope.
 *
 * Design notes:
 *   - Token names follow shadcn/ui conventions (models know them from training).
 *   - Element layer is Pico-CSS-style classless: bare semantic HTML looks right.
 *   - Light/dark via `light-dark()` + `color-scheme`; `data-theme` on <html>
 *     flips color-scheme, so a host can force a theme without duplicate tokens.
 */

export const BASELINE_VERSION = '1';

export const DEFAULT_PRIMARY_HEX = '#4f46e5';

/** Accent palette for per-tool identity. Keys must exist in src/lib/colors.js TAG_COLORS
 *  (registry consumers render the key; the hex feeds --primary at injection time).
 *  All picked for white foreground contrast. */
export const PRIMARY_PALETTE = [
  { key: 'crimson', hex: '#DC143C' },
  { key: 'raspberry', hex: '#D52C78' },
  { key: 'persimmon', hex: '#EC5800' },
  { key: 'copper', hex: '#B87333' },
  { key: 'teal', hex: '#008080' },
  { key: 'cobalt', hex: '#0047AB' },
  { key: 'indigo', hex: '#4B0082' },
  { key: 'violet', hex: '#8A2BE2' }
];

/** Deterministic per-tool color from the tool name (stable across rebuilds). */
export function hashColor(name) {
  let h = 0;
  const s = String(name || '');
  for (let i = 0; i < s.length; i++) h = ((h * 31) + s.charCodeAt(i)) | 0;
  return PRIMARY_PALETTE[Math.abs(h) % PRIMARY_PALETTE.length];
}

/* ------------------------------------------------------------------ */
/* Baseline CSS (template — __PRIMARY__ substituted at injection time) */
/* ------------------------------------------------------------------ */

export const HTML_TOOL_BASELINE_CSS = `/* hillnote-baseline v${BASELINE_VERSION} */
:root{
  color-scheme:light dark;
  --background:light-dark(#f7f7f8,#131316);
  --foreground:light-dark(#1c1c1f,#ededf0);
  --card:light-dark(#ffffff,#1c1c20);
  --card-foreground:light-dark(#1c1c1f,#ededf0);
  --muted:light-dark(#efeff1,#26262b);
  --muted-foreground:light-dark(#6f6f78,#9d9da7);
  --secondary:light-dark(#ececef,#26262b);
  --secondary-foreground:light-dark(#1c1c1f,#ededf0);
  --accent:light-dark(#ececef,#2b2b31);
  --accent-foreground:light-dark(#1c1c1f,#ededf0);
  --primary:__PRIMARY__;
  --primary-foreground:#ffffff;
  --destructive:light-dark(#dc2626,#ef4444);
  --destructive-foreground:#ffffff;
  --success:light-dark(#16a34a,#4ade80);
  --warning:light-dark(#d97706,#fbbf24);
  --info:light-dark(#2563eb,#60a5fa);
  --border:light-dark(#e2e2e6,#2c2c32);
  --input:light-dark(#d9d9de,#34343b);
  --ring:__PRIMARY__;
  --radius:8px;
  --font:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;
  --shadow-sm:0 1px 2px rgb(0 0 0/.05);
  --shadow:0 4px 12px -2px rgb(0 0 0/.1),0 2px 4px -2px rgb(0 0 0/.05);
}
:root[data-theme=light]{color-scheme:light}
:root[data-theme=dark]{color-scheme:dark}
*,*::before,*::after{box-sizing:border-box}
body{margin:0;padding:14px;background:var(--background);color:var(--foreground);font:14px/1.55 var(--font);-webkit-font-smoothing:antialiased}
h1,h2,h3,h4{margin:0 0 .5em;line-height:1.25;font-weight:650}
h1{font-size:19px}h2{font-size:16px}h3{font-size:14px}
h4{font-size:12px;color:var(--muted-foreground);text-transform:uppercase;letter-spacing:.05em}
p{margin:0 0 .75em}
a{color:var(--primary)}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.9em;background:var(--muted);padding:2px 5px;border-radius:4px}
img,svg,canvas,video{max-width:100%}
hr{border:none;border-top:1px solid var(--border);margin:14px 0}
button,.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:7px 14px;border:1px solid var(--border);border-radius:calc(var(--radius) - 2px);background:var(--card);color:var(--foreground);font:inherit;font-size:13px;font-weight:500;line-height:1.2;cursor:pointer;box-shadow:var(--shadow-sm);transition:background .15s,border-color .15s,opacity .15s;text-decoration:none;user-select:none}
button:hover,.btn:hover{background:var(--muted)}
button:active,.btn:active{transform:translateY(.5px)}
button:disabled,.btn:disabled{opacity:.5;cursor:not-allowed;pointer-events:none}
.btn-primary{background:var(--primary);border-color:var(--primary);color:var(--primary-foreground)}
.btn-primary:hover{background:var(--primary);filter:brightness(1.1)}
.btn-destructive{background:var(--destructive);border-color:var(--destructive);color:var(--destructive-foreground)}
.btn-destructive:hover{background:var(--destructive);filter:brightness(1.1)}
.btn-ghost{background:transparent;border-color:transparent;box-shadow:none}
.btn-ghost:hover{background:var(--muted)}
.btn-sm{padding:4px 10px;font-size:12px}
.btn-icon{padding:6px;width:30px;height:30px}
input,select,textarea{width:100%;padding:7px 10px;border:1px solid var(--input);border-radius:calc(var(--radius) - 2px);background:var(--card);color:var(--foreground);font:inherit;font-size:13px}
textarea{resize:vertical;min-height:64px}
input::placeholder,textarea::placeholder{color:var(--muted-foreground)}
input[type=checkbox],input[type=radio]{width:auto;accent-color:var(--primary)}
input[type=range]{padding:0;border:none;box-shadow:none;accent-color:var(--primary)}
input[type=color]{width:36px;height:30px;padding:2px}
:is(button,.btn,input,select,textarea,a,summary):focus-visible{outline:2px solid color-mix(in srgb,var(--ring) 55%,transparent);outline-offset:1px}
label{font-size:12px;font-weight:500;color:var(--muted-foreground)}
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;font-weight:600;font-size:12px;color:var(--muted-foreground)}
th,td{padding:7px 10px;border-bottom:1px solid var(--border)}
dialog{border:1px solid var(--border);border-radius:var(--radius);background:var(--card);color:var(--card-foreground);box-shadow:var(--shadow);padding:16px;max-width:min(92vw,420px)}
dialog::backdrop{background:rgb(0 0 0/.4)}
.card{background:var(--card);border:1px solid var(--border);border-radius:var(--radius);padding:14px;box-shadow:var(--shadow-sm)}
.toolbar{position:sticky;top:0;z-index:10;display:flex;align-items:center;gap:8px;margin:-14px -14px 12px;padding:10px 14px;background:color-mix(in srgb,var(--background) 86%,transparent);backdrop-filter:blur(8px);border-bottom:1px solid var(--border)}
.row{display:flex;align-items:center;gap:8px}
.stack{display:flex;flex-direction:column;gap:8px}
.field{display:flex;flex-direction:column;gap:4px}
.list{display:flex;flex-direction:column}
.list-item{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:calc(var(--radius) - 2px);border-bottom:1px solid var(--border)}
.list-item:last-child{border-bottom:none}
.list-item:hover{background:var(--muted)}
.badge{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:var(--muted);color:var(--muted-foreground)}
.badge-success{background:color-mix(in srgb,var(--success) 14%,transparent);color:var(--success)}
.badge-warning{background:color-mix(in srgb,var(--warning) 16%,transparent);color:var(--warning)}
.badge-info{background:color-mix(in srgb,var(--info) 14%,transparent);color:var(--info)}
.badge-danger{background:color-mix(in srgb,var(--destructive) 12%,transparent);color:var(--destructive)}
.muted{color:var(--muted-foreground)}
.empty-state{padding:32px 12px;text-align:center;color:var(--muted-foreground);font-size:13px}
::-webkit-scrollbar{width:10px;height:10px}
::-webkit-scrollbar-thumb{background:var(--border);border-radius:5px;border:2px solid transparent;background-clip:padding-box}
::-webkit-scrollbar-thumb:hover{background:var(--muted-foreground);border:2px solid transparent;background-clip:padding-box}
`;

/** Runtime error bridge — posts tool errors to the host so they can be fed
 *  back to the model (open_tool returns them) and shown in the preview panel. */
export const ERROR_BRIDGE_SCRIPT = `<script id="hillnote-error-bridge">(function(){var seen={};function send(m,s,l){try{m=String(m).slice(0,500);var k=m+'|'+(l||0);if(seen[k])return;seen[k]=1;window.parent.postMessage({type:'hillnote-tool-error',message:m,source:s?String(s).slice(0,200):'',line:l||0},'*')}catch(e){}}
window.addEventListener('error',function(e){send(e.message||'Script error',e.filename,e.lineno)});
window.addEventListener('unhandledrejection',function(e){var r=e.reason;send((r&&r.message)||String(r||'Unhandled promise rejection'),'',0)});
var ce=console.error;console.error=function(){try{send(Array.prototype.map.call(arguments,function(a){return a instanceof Error?(a.message||String(a)):(typeof a==='object'?JSON.stringify(a):String(a))}).join(' '),'',0)}catch(e){}return ce.apply(console,arguments)};})()</script>`;

export const NO_BASELINE_MARKER = '<!-- hillnote-no-baseline -->';

export const BASELINE_PLACEHOLDER = `<!-- hillnote-baseline v${BASELINE_VERSION}: injected design system + error bridge (hidden, do not edit). shadcn-style tokens, auto light/dark: --background --foreground --card --muted --muted-foreground --secondary --accent --primary --destructive --success --warning --info --border --input --ring --radius --font --shadow. Classes: .btn .btn-primary .btn-ghost .btn-destructive .btn-sm .btn-icon .card .toolbar .row .stack .field .list .list-item .badge .badge-success .badge-warning .badge-info .badge-danger .muted .empty-state. Bare semantic HTML (h1-h4, p, button, input, select, textarea, table, dialog) is pre-styled. -->`;

/** Prompt-ready design-system inventory (kept terse — shadcn names need no teaching). */
export const DESIGN_INVENTORY = `A design-system stylesheet is auto-injected into every tool file at save time. NEVER write CSS resets, dark-mode media queries, base typography, scrollbar styling, or form-control styles — they are provided. You get:
- shadcn-style tokens (resolve automatically for light AND dark): --background --foreground --card --card-foreground --muted --muted-foreground --secondary --accent --primary --primary-foreground --destructive --success --warning --info --border --input --ring --radius --font --shadow-sm --shadow. --primary is set per-tool (brand accent).
- Pre-styled bare elements: body (14px, padded), h1-h4, p, a, code, hr, table, dialog, button, input, select, textarea, label. Inputs are full-width; checkbox/radio/range use accent-color.
- Classes: .btn .btn-primary .btn-ghost .btn-destructive .btn-sm .btn-icon | .card | .toolbar (sticky header) | .row .stack (flex + gap) | .field (label+control) | .list .list-item | .badge .badge-success .badge-warning .badge-info .badge-danger | .muted | .empty-state.
Hard rules: NEVER hardcode colors — status colors come from var(--success)/var(--warning)/var(--info)/var(--destructive); tint with color-mix(in srgb, var(--success) 14%, transparent). Compose the provided classes (.card, .list-item, .badge-*) instead of re-implementing lookalikes — add modifier classes on top for tool-specific tweaks. Write only tool-specific CSS. Use .btn-primary for exactly one dominant action per view.`;

/* ------------------------------------------------------------------ */
/* Injection / stripping                                                */
/* ------------------------------------------------------------------ */

// Loose matchers locate ANY block carrying our ids (used to heal outdated or
// spoofed blocks on write). The canonical matcher only matches content that is
// byte-identical to what we inject (any accent hex) — stripping/hiding is
// gated on it so a crafted lookalike block can NOT hide content from model
// reads or the preview security scanner.
// All matchers are GLOBAL so a single .replace() pass removes every occurrence
// in O(n) — never loop `while (re.test) replace-one`, which is O(n²) and a
// single-request event-loop DoS on a ~10MB adversarial payload.
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Loose matchers locate ANY id-marked block (used to heal outdated/spoofed blocks).
const BASELINE_STYLE_RE_G = /[ \t]*<style id="hillnote-baseline">[\s\S]*?<\/style>\n?/g;
const ERROR_BRIDGE_RE_G = /[ \t]*<script id="hillnote-error-bridge">[\s\S]*?<\/script>\n?/g;
// Exact literal of the injected bridge — for strict, canonical-only stripping.
const ERROR_BRIDGE_LITERAL_RE_G = new RegExp('[ \\t]*' + escapeRe(ERROR_BRIDGE_SCRIPT) + '\\n?', 'g');
// Canonical style block (any accent hex). Non-global for the boolean test,
// global for the strict strip so multiple canonical blocks are all hidden.
const CANONICAL_STYLE_BODY =
  '[ \\t]*<style id="hillnote-baseline">\\n' +
  escapeRe(HTML_TOOL_BASELINE_CSS).replaceAll('__PRIMARY__', '#[0-9a-fA-F]{3,8}') +
  '</style>\\n?';
const CANONICAL_STYLE_RE = new RegExp(CANONICAL_STYLE_BODY);
const CANONICAL_STYLE_RE_G = new RegExp(CANONICAL_STYLE_BODY, 'g');

function hasCanonicalBaseline(html) {
  return CANONICAL_STYLE_RE.test(html) && html.includes(ERROR_BRIDGE_SCRIPT);
}

/** Should this workspace-relative path receive baseline injection on write? */
export function shouldInjectPath(filePath) {
  return /^resources\/html\/.+\.html?$/i.test(String(filePath || '').replace(/\\/g, '/'));
}

/**
 * Inject the baseline <style> + error bridge into an HTML document.
 * Idempotent; honors the opt-out marker; wraps fragments in a full shell;
 * ensures a viewport meta.
 */
export function injectBaseline(html, { primaryHex } = {}) {
  let out = String(html ?? '');
  if (out.includes(NO_BASELINE_MARKER)) return out;
  if (out.includes('id="hillnote-baseline"')) {
    if (hasCanonicalBaseline(out)) return out; // current version — idempotent no-op
    // Outdated version or a spoofed lookalike block: remove every id-marked
    // block in one linear pass (global regex) and fall through to a fresh
    // injection (heals old files, destroys content hiding behind our ids).
    out = out.replace(BASELINE_STYLE_RE_G, '').replace(ERROR_BRIDGE_RE_G, '');
  }

  // Wrap fragments in a full document shell.
  if (!/<head[\s>]/i.test(out)) {
    if (/<html[\s>]/i.test(out)) {
      out = out.replace(/(<html[^>]*>)/i, '$1\n<head>\n</head>');
    } else {
      const body = /<body[\s>]/i.test(out) ? out : `<body>\n${out}\n</body>`;
      out = `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n</head>\n${body}\n</html>`;
    }
  }

  // Relocate the charset declaration to the very top of <head>. The HTML spec
  // requires it within the FIRST 1024 BYTES — the injected stylesheet would
  // otherwise push the tool's own <meta charset> past that limit, and anything
  // that sniffs the prelude (file:// opens, editor encoding guessers) then
  // misreads emoji as windows-1252 mojibake.
  out = out.replace(/[ \t]*<meta\s+charset=["']?[^"'>\s]*["']?\s*\/?>\s*\n?/i, '');

  const styleBlock = `<style id="hillnote-baseline">\n${HTML_TOOL_BASELINE_CSS.replaceAll('__PRIMARY__', primaryHex || DEFAULT_PRIMARY_HEX)}</style>`;
  const viewport = /name=["']viewport["']/i.test(out)
    ? ''
    : '<meta name="viewport" content="width=device-width, initial-scale=1">\n';

  return out.replace(/<head[^>]*>/i, (headTag) => `${headTag}\n<meta charset="utf-8">\n${viewport}${styleBlock}\n${ERROR_BRIDGE_SCRIPT}`);
}

/** Hide the injected baseline + error bridge behind a one-line placeholder (for model reads).
 *  STRICT: only blocks byte-matching the canonical injected content are hidden —
 *  a crafted lookalike block stays visible to reads and security scanners. */
export function stripBaseline(html) {
  let out = String(html ?? '');
  if (!out.includes('id="hillnote-baseline"') && !out.includes('id="hillnote-error-bridge"')) return out;
  // Single global pass each — O(n), no re-scan loop. Only canonical (exact)
  // blocks are hidden; spoofed lookalikes stay visible.
  out = out.replace(CANONICAL_STYLE_RE_G, `${BASELINE_PLACEHOLDER}\n`);
  out = out.replace(ERROR_BRIDGE_LITERAL_RE_G, '');
  return out;
}

/** True if an entry HTML file has lost its injected baseline (caller may re-inject). */
export function baselineMissing(html) {
  return !String(html ?? '').includes('id="hillnote-baseline"');
}

/* ------------------------------------------------------------------ */
/* Validation — cheap static checks so models skip full read-backs      */
/* ------------------------------------------------------------------ */

const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
// Optional-close tags the HTML parser auto-closes; skip them in the balance scan.
const OPTIONAL_CLOSE = new Set(['li', 'p', 'td', 'th', 'tr', 'thead', 'tbody', 'tfoot', 'option', 'dt', 'dd']);

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text[i] === '\n') line++;
  return line;
}

/**
 * Validate tool HTML. Returns { bytes, lines, issues, notes }.
 * `issues` are actionable problems the model should fix; `notes` are advisory.
 * Never throws.
 */
export function validateToolHtml(html) {
  const text = String(html ?? '');
  const issues = [];
  const notes = [];
  const bytes = text.length;
  const lines = text.split('\n').length;

  try {
    // --- Tag balance (skips comments and script/style bodies) ---
    const stack = [];
    const tagRe = /<!--[\s\S]*?-->|<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
    let m;
    let reported = false;
    while ((m = tagRe.exec(text)) !== null) {
      if (!m[1]) continue; // comment
      const name = m[1].toLowerCase();
      const isClose = m[0][1] === '/';
      const selfClose = /\/>$/.test(m[0]);
      if (VOID_ELEMENTS.has(name) || selfClose || OPTIONAL_CLOSE.has(name)) continue;
      if (!isClose) {
        stack.push({ name, index: m.index });
        // Skip raw-text element bodies so JS `<` doesn't confuse the scan.
        if (name === 'script' || name === 'style') {
          const closeRe = new RegExp(`</${name}\\s*>`, 'i');
          closeRe.lastIndex = 0;
          const rest = text.slice(tagRe.lastIndex);
          const close = rest.search(closeRe);
          if (close === -1) {
            issues.push({ code: 'unclosed-tag', message: `<${name}> is never closed`, line: lineOf(text, m.index) });
            reported = true;
            stack.pop();
            break;
          }
          tagRe.lastIndex += close + rest.match(closeRe)[0].length;
          stack.pop();
        }
      } else {
        if (name === 'script' || name === 'style') continue;
        // Pop until we find the matching open tag (tolerates auto-closed children).
        let found = -1;
        for (let i = stack.length - 1; i >= 0; i--) {
          if (stack[i].name === name) { found = i; break; }
        }
        if (found === -1) {
          if (!reported) {
            issues.push({ code: 'unclosed-tag', message: `Stray closing </${name}> with no open tag`, line: lineOf(text, m.index) });
            reported = true;
          }
        } else {
          stack.length = found;
        }
      }
    }
    if (!reported) {
      const leftover = stack.find(t => !['html', 'body', 'head', 'main'].includes(t.name));
      if (leftover) {
        issues.push({ code: 'unclosed-tag', message: `<${leftover.name}> opened but never closed`, line: lineOf(text, leftover.index) });
      }
    }

    // --- Script syntax (classic scripts only; parse-check, never executed) ---
    const scriptRe = /<script(\s[^>]*)?>([\s\S]*?)<\/script\s*>/gi;
    let s;
    while ((s = scriptRe.exec(text)) !== null) {
      const attrs = s[1] || '';
      if (/\bsrc\s*=/i.test(attrs)) continue;
      if (/type\s*=\s*["'](?!text\/javascript)[^"']+["']/i.test(attrs) && !/type\s*=\s*["']module["']/i.test(attrs)) continue;
      if (/id="hillnote-error-bridge"/.test(attrs)) continue;
      const body = s[2];
      if (/type\s*=\s*["']module["']/i.test(attrs)) {
        // Function constructor can't parse import/export; do a cheap balance check instead.
        const braces = (body.match(/{/g) || []).length - (body.match(/}/g) || []).length;
        const ticks = (body.match(/(?<!\\)`/g) || []).length;
        if (braces !== 0 || ticks % 2 !== 0) {
          issues.push({ code: 'script-syntax', message: `Module script looks truncated (unbalanced ${braces !== 0 ? 'braces' : 'template literals'})`, line: lineOf(text, s.index) });
        }
        continue;
      }
      try {
        // Parse-only syntax check — the function is never invoked.
        new Function(body);
      } catch (e) {
        if (e instanceof SyntaxError) {
          issues.push({ code: 'script-syntax', message: `Script syntax error: ${e.message}`, line: lineOf(text, s.index) });
        }
        // Non-syntax errors (e.g. CSP blocking Function) — skip silently.
      }
    }

    // --- Fixed widths that break the ~350-450px sidebar ---
    const noComments = text.replace(/\/\*[\s\S]*?\*\//g, '');
    const widthRe = /(?:^|[^-])width\s*:\s*(\d{3,})px/g;
    let w;
    while ((w = widthRe.exec(noComments)) !== null) {
      if (parseInt(w[1], 10) >= 480) {
        issues.push({ code: 'fixed-width', message: `Fixed width ${w[1]}px will overflow the ~350-450px sidebar — use width:100% / max-width` });
        break; // one report is enough
      }
    }

    // --- Hardcoded colors in tool CSS (break dark mode; tokens exist) ---
    const ownCss = [...stripBaseline(text).matchAll(/<style[^>]*>([\s\S]*?)<\/style\s*>/gi)]
      .map(m => m[1]).join('\n');
    const hexes = new Set((ownCss.match(/#[0-9a-fA-F]{3,8}\b/g) || []).map(h => h.toLowerCase()));
    if (hexes.size >= 3) {
      issues.push({
        code: 'hardcoded-colors',
        message: `${hexes.size} distinct hardcoded hex colors in tool CSS — these break dark mode. Use the design tokens instead: var(--primary), var(--success), var(--warning), var(--info), var(--destructive), var(--muted-foreground), or tint with color-mix(in srgb, var(--success) 14%, transparent).`
      });
    }

    // --- Browser storage (tools run in an opaque-origin sandbox: these APIs
    // are memory-only there and reset on every reload). Data must go through
    // the host: records → hillnote.sheet(), small state → hillnote.settings.
    // Comments are dropped first so "no localStorage here" notes don't trip it.
    const ownCode = stripBaseline(text)
      .replace(/<script id="hillnote-tool-runtime">[\s\S]*?<\/script>/g, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, '$1');
    const storageApis = [
      [/\blocalStorage\b/, 'localStorage'],
      [/\bsessionStorage\b/, 'sessionStorage'],
      [/\bindexedDB\b/, 'indexedDB'],
      [/\bdocument\s*\.\s*cookie\b/, 'document.cookie'],
    ].filter(([re]) => re.test(ownCode)).map(([, name]) => name);
    if (storageApis.length) {
      issues.push({
        code: 'browser-storage',
        message: `Uses ${storageApis.join(', ')} — tools can't persist there (sandboxed: it resets on every reload). Save records to a Sheet with \`const sheet = await hillnote.sheet('<Sheet name>')\` (declare the sheet with add_html_tool \`sheets\` or attach_tool_sheet), and small state with \`hillnote.settings.get(key, fallback)\` / \`hillnote.settings.set(key, value)\`.`
      });
    }

    // --- Advisory notes ---
    if (!/name=["']viewport["']/i.test(text)) {
      notes.push({ code: 'missing-viewport', message: 'No viewport meta (auto-added when the baseline is injected)' });
    }
    if (bytes > 64 * 1024) {
      notes.push({ code: 'file-too-large', message: `File is ${Math.round(bytes / 1024)}KB — consider trimming` });
    }
    if (baselineMissing(text)) {
      notes.push({ code: 'baseline-missing', message: 'No injected baseline found (it is re-injected automatically on entry files)' });
    }
  } catch {
    // Validation must never break a write.
  }

  return { bytes, lines, issues, notes };
}

/* ------------------------------------------------------------------ */
/* Path safety (shared by in-app executor and MCP servers)              */
/* ------------------------------------------------------------------ */

/** Normalize a workspace-relative path, removing traversal segments. Throws on empty. */
export function sanitizeRelPath(p) {
  const cleaned = String(p ?? '')
    .replace(/\0/g, '')
    .replace(/\\/g, '/')
    .split('/')
    .filter(seg => seg && seg !== '.' && seg !== '..')
    .join('/');
  if (!cleaned) throw new Error('Invalid file path');
  return cleaned;
}

/** Sanitize and require the path to live under resources/html/. */
export function assertHtmlPath(p, toolLabel = 'This tool') {
  const safe = sanitizeRelPath(p);
  if (!safe.startsWith('resources/html/')) {
    throw new Error(`${toolLabel} can only access files under resources/html/. Use document tools for workspace documents.`);
  }
  return safe;
}
