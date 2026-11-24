import { describe, expect, it } from "vitest";
import {
  DASHBOARD_MAX_HTML,
  DASHBOARD_PROMPT,
  encodeDashboard,
  parseDashboard,
  stripDashboardMarkers,
} from "./dashboard";

const b64 = (text: string) => encodeDashboard({ html: text });

describe("the dashboard marker", () => {
  it("carries the document and the title through the round trip", () => {
    const html = "<style>body{color:var(--text)}</style><p>Ça va</p>";
    const parsed = parseDashboard(
      `Here is the picture.\n${encodeDashboard({ title: "  Budget  ", html })}\nDone.`,
    );
    expect(parsed.dashboard).toEqual({ title: "Budget", html });
    expect(parsed.text).toBe("Here is the picture.\n\nDone.");
  });

  it("leaves the title out when it is empty, and trims it when it is long", () => {
    expect(parseDashboard(b64("<b>x</b>")).dashboard).toEqual({
      html: "<b>x</b>",
    });
    expect(
      parseDashboard(encodeDashboard({ title: "   ", html: "<b>x</b>" }))
        .dashboard,
    ).toEqual({ html: "<b>x</b>" });
    expect(
      parseDashboard(
        encodeDashboard({ title: "a".repeat(200), html: "<b>x</b>" }),
      ).dashboard?.title,
    ).toHaveLength(80);
  });

  it("keeps the first valid dashboard and strips every marker", () => {
    const parsed = parseDashboard(
      `${b64("<i>one</i>")} text ${b64("<i>two</i>")}`,
    );
    expect(parsed.dashboard?.html).toBe("<i>one</i>");
    expect(parsed.text).toBe("text");
  });

  it("falls through to a later marker when the first payload is invalid", () => {
    const parsed = parseDashboard(
      `[[dashboard:not-base64!]] ${b64("<i>two</i>")}`,
    );
    expect(parsed.dashboard?.html).toBe("<i>two</i>");
  });

  it("drops a marker whose payload is not a dashboard", () => {
    const cases = [
      "not json at all",
      JSON.stringify({ title: "no html" }),
      JSON.stringify({ html: "   " }),
      JSON.stringify({ html: 42 }),
      JSON.stringify({ html: "<b>x</b>".repeat(DASHBOARD_MAX_HTML) }),
      "5",
      "null",
    ];
    for (const payload of cases) {
      const marker = `[[dashboard:${Buffer.from(payload)
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "")}]]`;
      const parsed = parseDashboard(`before ${marker} after`);
      expect(parsed.dashboard).toBeUndefined();
      expect(parsed.text).toBe("before  after");
    }
  });

  it("hides a marker the stream cut in half", () => {
    expect(parseDashboard("Working [[dashboard:eyJodG").text).toBe("Working");
    expect(stripDashboardMarkers("a [[dashboard:eyJodG")).toBe("a ");
  });

  it("takes the block a model writes under the marker", () => {
    const html = "<style>b{color:var(--text)}</style><b>hi</b>";
    const parsed = parseDashboard(
      `Two lines.\n\n[[dashboard]]\n\`\`\`html\n${html}\n\`\`\``,
    );
    expect(parsed.dashboard).toEqual({ html });
    expect(parsed.text).toBe("Two lines.");

    expect(
      parseDashboard("[[dashboard:Spend by month]]\n\`\`\`\n<p>1</p>\n\`\`\`")
        .dashboard,
    ).toEqual({ title: "Spend by month", html: "<p>1</p>" });

    // Prose after the block stays.
    expect(
      parseDashboard("[[dashboard]]\n\`\`\`html\n<i>x</i>\n\`\`\`\nThanks.")
        .text,
    ).toBe("Thanks.");
  });

  it("strips a marker with no usable block and draws nothing", () => {
    expect(parseDashboard("Keep this [[dashboard]]").text).toBe("Keep this");
    expect(parseDashboard("Keep this [[dashboard]]").dashboard).toBeUndefined();
    expect(
      parseDashboard("[[dashboard]]\n```html\n\n```").dashboard,
    ).toBeUndefined();
    // A block nobody opened for a dashboard is left alone.
    const prose = "Run this:\n```ts\nconst x = 1;\n```";
    expect(parseDashboard(prose)).toEqual({ text: prose });
  });

  it("leaves no dashboard syntax for a place that only shows the reply", () => {
    // The finished form loses the block as well as the marker.
    expect(
      stripDashboardMarkers("Before.\n[[dashboard]]\n```html\n<b>x</b>\n```"),
    ).toBe("Before.");
    // A bare marker, and a half-written one, still go.
    expect(stripDashboardMarkers("Before [[dashboard]] after")).toBe(
      "Before  after",
    );
    expect(stripDashboardMarkers("Before [[dashboard:eyJodG")).toBe("Before ");
  });

  it("survives characters outside the BMP", () => {
    const html = "<p>🎛️ 温度</p>";
    expect(parseDashboard(encodeDashboard({ html })).dashboard?.html).toBe(
      html,
    );
  });

  it("teaches the model the marker and the boundary, without teaching it secrets", () => {
    expect(DASHBOARD_PROMPT).toContain("[[dashboard:");
    expect(DASHBOARD_PROMPT).toContain("no network");
  });
});
