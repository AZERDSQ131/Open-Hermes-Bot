// A bot can answer with a dashboard instead of prose: the model writes a small
// HTML program, and the app paints it in an isolated frame under the reply.
// Hermes owns the content, the app owns the drawing — the payload travels as a
// marker in the assistant's own text, so it is stored and read back with the
// turn, exactly like `[[react:👍]]` and `[[silent]]`.

export type Dashboard = {
  /** What the frame is called in the transcript; optional. */
  title?: string;
  /** The document the model wrote. Never injected into the app's own page. */
  html: string;
};

/** Above this, a payload is not a dashboard but an accident. */
export const DASHBOARD_MAX_HTML = 512 * 1024;
const MAX_TITLE = 80;

/**
 * Appended to the system prompt for one turn; never stored in the history.
 * The security rules are the app's, not the model's: this only teaches the
 * shape so a dashboard arrives at all.
 */
export const DASHBOARD_PROMPT = [
  "Hermes Bot dashboards: when a table, a chart, a comparison or a small interactive control says it better than a paragraph, answer with a dashboard instead of prose.",
  "A dashboard is a marker on its own line, [[dashboard]] (or [[dashboard:Title]]), followed by the document in a fenced html block: ```html … ```. The app removes both from the reply and paints the block under it.",
  'A single-marker form is accepted for tools: [[dashboard:<payload>]] where the payload is the base64url encoding of the UTF-8 JSON {"title":"…","html":"…"}.',
  "The html is a complete fragment (no <html> or <body> wrapper is needed) that may use inline <style> and <script>. It runs in an isolated frame with no network access: no CDN, no fetch, no external images — draw with CSS, canvas or inline SVG, and use data: URLs for images.",
  "It inherits the app's look through these CSS variables on :root: --bg, --field, --bubble-ai, --text, --text-2, --text-3, --divider, --focus-ring, --font. Use them instead of hard-coded colours (a 14px radius reads as part of the app), and keep the background transparent.",
  "The frame measures itself; never set a fixed body height. To act, call window.hermesDashboard.sendMessage(text) to put a message in the composer, or window.hermesDashboard.openUrl(url) to ask the app to open an http(s) link.",
  "Keep the document small (under 64 KB is plenty) and put the marker after any prose you want to keep: the app renders the dashboard under the reply and never shows the marker.",
].join(" ");

const MARKER = /\[\[dashboard:([A-Za-z0-9_-]+)\]\]/g;
// The form a model writes: the marker names the frame, the block is the page.
const FENCE_MARKER = /\[\[dashboard(?::([^\]]{0,80}))?\]\]/i;
const FENCE = /```(?:html)?[ \t]*\r?\n([\s\S]*?)\r?\n```/i;
// A marker split across streaming chunks must not flash its syntax on screen.
const PARTIAL = /\[\[dashboard:[^\]]*$/i;

function base64UrlToBytes(value: string): Uint8Array | null {
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** The marker a model would write, for tests, docs and the demo. */
export function encodeDashboard(dashboard: Dashboard): string {
  const title = dashboard.title?.trim().slice(0, MAX_TITLE);
  const payload = JSON.stringify({
    ...(title ? { title } : {}),
    html: dashboard.html,
  });
  const bytes = new TextEncoder().encode(payload);
  return `[[dashboard:${bytesToBase64Url(bytes)}]]`;
}

/** What a payload is allowed to be, or undefined when it is not one. */
function decodeDashboard(encoded: string): Dashboard | undefined {
  const bytes = base64UrlToBytes(encoded);
  if (!bytes) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const record = parsed as Record<string, unknown>;
  const html = typeof record.html === "string" ? record.html.trim() : "";
  if (!html || html.length > DASHBOARD_MAX_HTML) return undefined;
  const rawTitle = typeof record.title === "string" ? record.title.trim() : "";
  const title = rawTitle.slice(0, MAX_TITLE);
  return title ? { title, html } : { html };
}

/**
 * The reply as the app shows it: the dashboard, once, and the text without any
 * marker. An invalid payload is dropped with its marker — a person must never
 * read protocol syntax in a bubble.
 */
export function parseDashboard(text: string): {
  dashboard?: Dashboard;
  text: string;
} {
  const fenced = takeFencedDashboard(text);
  if (fenced) return fenced;

  let dashboard: Dashboard | undefined;
  const cleaned = text
    .replace(MARKER, (_match, encoded: string) => {
      if (!dashboard) dashboard = decodeDashboard(encoded);
      return "";
    })
    .replace(PARTIAL, "")
    .replace(FENCE_MARKER, "");
  return { ...(dashboard ? { dashboard } : {}), text: cleaned.trim() };
}

/**
 * The marker a model writes, and the fenced block under it. Both leave the
 * reply: a bubble shows prose, and the frame gets the page. A marker without a
 * block is still protocol and is stripped, but draws nothing.
 */
function takeFencedDashboard(text: string): {
  dashboard?: Dashboard;
  text: string;
} | null {
  const marker = FENCE_MARKER.exec(text);
  if (!marker) return null;
  // `[[dashboard:<payload>]]` is the single-marker form: let the decoder have
  // it, and only read a colon as a title when it is not a payload.
  if (marker[1] && decodeDashboard(marker[1])) return null;
  const after = text.slice(marker.index + marker[0].length);
  const fence = FENCE.exec(after);
  const title = (marker[1] ?? "").trim().slice(0, MAX_TITLE);
  // No block: the marker may still be the single-marker form, or a stray
  // `[[dashboard:Title]]`. The caller's scan and clean-up decides.
  if (!fence) return null;
  const html = fence[1].trim();
  const rest =
    text.slice(0, marker.index) +
    after.slice(0, fence.index) +
    after.slice(fence.index + fence[0].length);
  if (!html || html.length > DASHBOARD_MAX_HTML) {
    return { text: rest.trim() };
  }
  return {
    ...(title ? { dashboard: { title, html } } : { dashboard: { html } }),
    text: rest.trim(),
  };
}

/** For the places that only need the reply, never the dashboard. */
export function stripDashboardMarkers(text: string): string {
  // A finished dashboard leaves with its block; a half-written one only has
  // its marker to remove.
  const fenced = takeFencedDashboard(text);
  return (fenced ? fenced.text : text)
    .replace(MARKER, "")
    .replace(PARTIAL, "")
    .replace(FENCE_MARKER, "");
}
