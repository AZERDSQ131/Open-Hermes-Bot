const {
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
} = require("./dashboard.js");

describe("the store of frame documents", () => {
  it("hands out an id, serves the document back, and forgets it on release", () => {
    const store = createDashboardStore();
    const id = store.create("<p>hello</p>");
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(store.get(id)).toBe("<p>hello</p>");
    expect(store.size()).toBe(1);
    store.release(id);
    expect(store.get(id)).toBeUndefined();
    expect(store.size()).toBe(0);
  });

  it("refuses anything that is not a document", () => {
    const store = createDashboardStore();
    expect(store.create("")).toBeNull();
    expect(store.create("   ")).toBeNull();
    expect(store.create(null)).toBeNull();
    expect(store.create(42)).toBeNull();
    expect(store.size()).toBe(0);
  });

  it("drops the oldest document when a window keeps opening frames", () => {
    const store = createDashboardStore(2);
    const first = store.create("<p>1</p>");
    const second = store.create("<p>2</p>");
    const third = store.create("<p>3</p>");
    expect(store.size()).toBe(2);
    expect(store.get(first)).toBeUndefined();
    expect(store.get(second)).toBe("<p>2</p>");
    expect(store.get(third)).toBe("<p>3</p>");
  });

  it("keeps a bounded store by default", () => {
    expect(MAX_DOCUMENTS).toBe(32);
  });
});

describe("the address of a frame", () => {
  it("names the scheme and the document", () => {
    const id = "11111111-2222-3333-4444-555555555555";
    expect(hrefFor(id)).toBe(`hermes-ui://dashboard/${id}`);
    expect(idFromUrl(hrefFor(id))).toBe(id);
  });

  it("refuses every other address", () => {
    expect(idFromUrl("https://dashboard/abc")).toBeNull();
    expect(idFromUrl("hermes-ui://elsewhere/abc")).toBeNull();
    expect(idFromUrl("hermes-ui://dashboard/")).toBeNull();
    expect(idFromUrl("hermes-ui://dashboard/a/b")).toBeNull();
    expect(idFromUrl("not a url")).toBeNull();
  });
});

describe("the document a frame is served", () => {
  it("wraps the bot html verbatim and carries its own policy", () => {
    const html = '<p onclick="x()">hi</p><script>1</script>';
    const response = frameResponse(html);
    expect(response.status).toBe(200);
    expect(response.body).toContain(html);
    expect(response.body.startsWith("<!doctype html>")).toBe(true);
    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.headers["content-security-policy"]).toBe(DASHBOARD_CSP);
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("allows inline work and nothing that leaves the frame", () => {
    expect(DASHBOARD_CSP).toContain("default-src 'none'");
    expect(DASHBOARD_CSP).toContain("script-src 'unsafe-inline'");
    expect(DASHBOARD_CSP).toContain("connect-src 'none'");
    expect(DASHBOARD_CSP).not.toContain("http:");
    expect(DASHBOARD_CSP).not.toContain("https:");
  });

  it("runs the bridge before the bot document", () => {
    const body = documentFor("<p>x</p>");
    expect(body.indexOf("hermesDashboard")).toBeGreaterThan(-1);
    expect(body.indexOf("hermesDashboard")).toBeLessThan(
      body.indexOf("<p>x</p>"),
    );
    expect(body).toContain(String(MAX_ACTION_TEXT));
    expect(BOOTSTRAP).toContain("ResizeObserver");
    expect(BOOTSTRAP).toContain("type: 'height'");
    expect(BOOTSTRAP).toContain("kind: 'sendMessage'");
    expect(BOOTSTRAP).toContain("kind: 'openUrl'");
  });
});

describe("the protocol route", () => {
  it("serves a document the store holds, under the frame policy", async () => {
    const store = createDashboardStore();
    const id = store.create("<p>served</p>");
    const response = serveDashboard(store, hrefFor(id));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "text/html; charset=utf-8",
    );
    expect(response.headers.get("content-security-policy")).toBe(
      DASHBOARD_CSP,
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.text();
    expect(body).toContain("<p>served</p>");
    expect(body.indexOf("hermesDashboard")).toBeLessThan(
      body.indexOf("<p>served</p>"),
    );
  });

  it("answers 404 for an id it never served, a foreign host, and a released one", async () => {
    const store = createDashboardStore();
    for (const url of [
      "hermes-ui://dashboard/00000000-0000-0000-0000-000000000000",
      "hermes-ui://elsewhere/abc",
      "https://dashboard/abc",
      "not a url",
    ]) {
      const response = serveDashboard(store, url);
      expect(response.status).toBe(404);
      expect(response.headers.get("content-security-policy")).toBeNull();
      expect(await response.text()).toBe("Not found");
    }

    const id = store.create("<p>gone</p>");
    store.release(id);
    expect(serveDashboard(store, hrefFor(id)).status).toBe(404);
  });
});
