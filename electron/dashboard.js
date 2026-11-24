// The frame a dashboard lives in. The bot writes HTML; this module decides what
// it is allowed to be: its own origin, its own policy, and a bridge that only
// reports a height and asks the app for the two actions it may take.
// Main-process code stays small because it cannot be tested by hand — the rules
// live here and every line of them is walked through by a test.

const { randomUUID } = require("node:crypto");

/** What a dashboard may load: itself, inline, and data images. Nothing else. */
const DASHBOARD_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

/** A turn can leave frames behind; the oldest one goes when the store is full. */
const MAX_DOCUMENTS = 32;
const MAX_ACTION_TEXT = 4000;

/**
 * The code the frame runs before the bot's own document. It hands the page the
 * two actions it may take, applies the host's tokens, and reports the height so
 * the chat column grows with the frame.
 */
const BOOTSTRAP = `(function () {
  var mark = 'hermes';
  function post(message) { parent.postMessage(message, '*'); }
  function clamp(value, max) { return typeof value === 'string' ? value.slice(0, max) : ''; }
  window.hermesDashboard = {
    sendMessage: function (text) {
      var clean = clamp(text, ${MAX_ACTION_TEXT});
      if (clean.trim()) post({ source: mark + '-dashboard', type: 'action', action: { kind: 'sendMessage', text: clean } });
    },
    openUrl: function (url) {
      var clean = clamp(url, 2048);
      if (clean) post({ source: mark + '-dashboard', type: 'action', action: { kind: 'openUrl', url: clean } });
    }
  };
  function measure() {
    var body = document.body;
    if (!body) return;
    post({ source: mark + '-dashboard', type: 'height', height: Math.ceil(body.getBoundingClientRect().height) });
  }
  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || data.source !== mark + '-host' || data.type !== 'theme') return;
    var tokens = data.tokens || {};
    Object.keys(tokens).forEach(function (name) {
      if (/^--[a-z0-9-]+$/.test(name) && typeof tokens[name] === 'string') {
        document.documentElement.style.setProperty(name, tokens[name]);
      }
    });
    measure();
  });
  function start() {
    measure();
    if (typeof ResizeObserver === 'function') new ResizeObserver(measure).observe(document.body);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();`;

/** A frame document: the bot's HTML, verbatim, inside the shell that owns it. */
function documentFor(html) {
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    '<meta name="color-scheme" content="dark light">',
    "<style>html,body{margin:0;padding:0;background:transparent;overflow:hidden;color:var(--text,#e7e7ea);font-family:var(--font,system-ui,sans-serif)}</style>",
    `<script>${BOOTSTRAP}</script>`,
    "</head><body>",
    html,
    "</body></html>",
  ].join("");
}

/** The documents the window has handed to frames, newest last. */
function createDashboardStore(max = MAX_DOCUMENTS) {
  const documents = new Map();
  return {
    create(html) {
      if (typeof html !== "string" || !html.trim()) return null;
      const id = randomUUID();
      documents.set(id, html);
      while (documents.size > max) {
        const oldest = documents.keys().next().value;
        documents.delete(oldest);
      }
      return id;
    },
    get(id) {
      return documents.get(id);
    },
    release(id) {
      documents.delete(id);
    },
    size() {
      return documents.size;
    },
  };
}

/** Where a frame loads from: a scheme of its own, so it has a policy of its own. */
function hrefFor(id) {
  return `hermes-ui://dashboard/${id}`;
}

/** The id in a frame URL, or null for anything else the app must not serve. */
function idFromUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "hermes-ui:" || url.hostname !== "dashboard")
    return null;
  const id = url.pathname.replace(/^\/+/, "");
  if (!id || id.includes("/")) return null;
  return id;
}

/** The answer a frame gets: the document and the policy it lives under. */
function frameResponse(html) {
  return {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": DASHBOARD_CSP,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
    body: documentFor(html),
  };
}

/**
 * The protocol answer, by URL: a document id the store knows, or a 404. Kept
 * here rather than in main.js so the route can be exercised without Electron.
 */
function serveDashboard(store, rawUrl) {
  const id = idFromUrl(rawUrl);
  const html = id ? store.get(id) : undefined;
  if (!html) {
    return new Response('Not found', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  }
  const frame = frameResponse(html);
  return new Response(frame.body, {
    status: frame.status,
    headers: frame.headers,
  });
}

module.exports = {
  BOOTSTRAP,
  DASHBOARD_CSP,
  MAX_ACTION_TEXT,
  MAX_DOCUMENTS,
  createDashboardStore,
  documentFor,
  frameResponse,
  hrefFor,
  idFromUrl,
  serveDashboard,
};
