import { useEffect, useRef, useState } from "react";
import type { Dashboard } from "../dashboard";

// The tokens a dashboard may read: enough to sit in the app, never enough to
// restyle it. The list is the app's own (src/styles.css), not the model's.
const TOKENS = [
  "--bg",
  "--field",
  "--bubble-ai",
  "--text",
  "--text-2",
  "--text-3",
  "--divider",
  "--focus-ring",
  "--font",
];

const MIN_HEIGHT = 80;
const MAX_HEIGHT = 1400;
const MAX_ACTION_TEXT = 4000;

type FrameMessage =
  | { source: "hermes-dashboard"; type: "height"; height: number }
  | {
      source: "hermes-dashboard";
      type: "action";
      action:
        | { kind: "sendMessage"; text: string }
        | { kind: "openUrl"; url: string };
    };

/**
 * The bot's dashboard, drawn under its reply. The document never enters the
 * app's own page: the main process serves it from `hermes-ui://`, the frame is
 * sandboxed without `allow-same-origin`, and the only way out is a message the
 * app validates before acting on it.
 */
export function DashboardFrame({
  dashboard,
  onAsk,
}: {
  dashboard: Dashboard;
  onAsk: (text: string) => void;
}) {
  const [url, setUrl] = useState<string>();
  const [height, setHeight] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const documentId = useRef<string | undefined>(undefined);

  useEffect(() => {
    const bridge = window.hermes;
    if (!bridge?.dashboardCreate) return;
    let alive = true;
    Promise.resolve(bridge.dashboardCreate({ html: dashboard.html })).then(
      (made) => {
        if (!alive || !made) return;
        documentId.current = made.id;
        setUrl(made.url);
      },
    );
    return () => {
      alive = false;
      if (documentId.current && bridge.dashboardRelease) {
        void bridge.dashboardRelease({ id: documentId.current });
        documentId.current = undefined;
      }
    };
  }, [dashboard.html]);

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const data = event.data as FrameMessage | undefined;
      if (!data || data.source !== "hermes-dashboard") return;
      if (data.type === "height") {
        if (typeof data.height !== "number" || !Number.isFinite(data.height)) {
          return;
        }
        setHeight(
          Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(data.height))),
        );
        return;
      }
      if (data.type !== "action" || !data.action) return;
      if (data.action.kind === "sendMessage") {
        if (typeof data.action.text !== "string") return;
        const text = data.action.text.slice(0, MAX_ACTION_TEXT).trim();
        if (text) onAsk(text);
        return;
      }
      if (
        data.action.kind === "openUrl" &&
        typeof data.action.url === "string"
      ) {
        void window.hermes?.openExternal?.({ url: data.action.url });
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [onAsk]);

  function sendTheme() {
    const frame = frameRef.current?.contentWindow;
    if (!frame) return;
    const styles = getComputedStyle(document.documentElement);
    const tokens: Record<string, string> = {};
    for (const name of TOKENS)
      tokens[name] = styles.getPropertyValue(name).trim();
    frame.postMessage({ source: "hermes-host", type: "theme", tokens }, "*");
  }

  if (dismissed || !window.hermes?.dashboardCreate) return null;

  return (
    <section
      className="dashboard-frame"
      aria-label={dashboard.title || "Dashboard"}
    >
      <header className="dashboard-frame-head">
        <span className="dashboard-frame-title">
          {dashboard.title || "Dashboard"}
        </span>
        <button
          type="button"
          className="dashboard-frame-close"
          aria-label="Close the dashboard"
          onClick={() => setDismissed(true)}
        >
          ×
        </button>
      </header>
      {url ? (
        <iframe
          ref={frameRef}
          className="dashboard-frame-body"
          title={dashboard.title || "Dashboard"}
          src={url}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          style={{ height: height || 240 }}
          onLoad={sendTheme}
        />
      ) : null}
    </section>
  );
}
