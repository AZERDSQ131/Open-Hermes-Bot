import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { DashboardFrame } from "./DashboardFrame";

const dashboard = { title: "Budget", html: "<p>Hello</p>" };

function bridge() {
  return {
    dashboardCreate: vi
      .fn()
      .mockResolvedValue({ id: "d1", url: "hermes-ui://dashboard/d1" }),
    dashboardRelease: vi.fn().mockResolvedValue(true),
    openExternal: vi.fn().mockResolvedValue(true),
  };
}

function frame(): HTMLIFrameElement {
  return screen.getByTitle("Budget") as HTMLIFrameElement;
}

function send(data: unknown) {
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", { data, source: frame().contentWindow }),
    );
  });
}

beforeEach(() => {
  (window as unknown as { hermes: unknown }).hermes = bridge();
});

afterEach(() => {
  delete (window as unknown as { hermes?: unknown }).hermes;
  vi.restoreAllMocks();
});

describe("the dashboard frame", () => {
  it("draws the served document in a sandbox that cannot reach the app", async () => {
    render(<DashboardFrame dashboard={dashboard} onAsk={() => undefined} />);
    await waitFor(() => expect(screen.getByTitle("Budget")).toBeTruthy());

    const el = frame();
    expect(el.getAttribute("src")).toBe("hermes-ui://dashboard/d1");
    expect(el.getAttribute("sandbox")).toBe("allow-scripts");
    expect(el.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(el.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(el.style.height).toBe("240px");
  });

  it("grows with the height the document reports, within reach of the column", async () => {
    render(<DashboardFrame dashboard={dashboard} onAsk={() => undefined} />);
    await waitFor(() => expect(screen.getByTitle("Budget")).toBeTruthy());

    send({ source: "hermes-dashboard", type: "height", height: 420 });
    expect(frame().style.height).toBe("420px");

    send({ source: "hermes-dashboard", type: "height", height: 99999 });
    expect(frame().style.height).toBe("1400px");
  });

  it("asks the app for a message, and nothing else", async () => {
    const onAsk = vi.fn();
    const hermes = (window as unknown as { hermes: ReturnType<typeof bridge> })
      .hermes;
    render(<DashboardFrame dashboard={dashboard} onAsk={onAsk} />);
    await waitFor(() => expect(screen.getByTitle("Budget")).toBeTruthy());

    send({
      source: "hermes-dashboard",
      type: "action",
      action: { kind: "sendMessage", text: "  show me March  " },
    });
    expect(onAsk).toHaveBeenCalledWith("show me March");

    send({
      source: "hermes-dashboard",
      type: "action",
      action: { kind: "openUrl", url: "https://example.com/x" },
    });
    expect(hermes.openExternal).toHaveBeenCalledWith({
      url: "https://example.com/x",
    });
  });

  it("ignores anything the app did not ask for", async () => {
    const onAsk = vi.fn();
    render(<DashboardFrame dashboard={dashboard} onAsk={onAsk} />);
    await waitFor(() => expect(screen.getByTitle("Budget")).toBeTruthy());

    // Another window, another protocol, a broken height, an unknown action.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { source: "hermes-dashboard", type: "height", height: 500 },
          source: window,
        }),
      );
    });
    send({ source: "someone-else", type: "height", height: 500 });
    send({ source: "hermes-dashboard", type: "height", height: Number.NaN });
    send({ source: "hermes-dashboard", type: "action", action: null });
    send({
      source: "hermes-dashboard",
      type: "action",
      action: { kind: "sendMessage", text: "   " },
    });
    send({
      source: "hermes-dashboard",
      type: "action",
      action: { kind: "runTool", name: "rm" },
    });

    expect(onAsk).not.toHaveBeenCalled();
    expect(frame().style.height).toBe("240px");
  });

  it("can be dismissed, and gives the document back", async () => {
    const hermes = (window as unknown as { hermes: ReturnType<typeof bridge> })
      .hermes;
    const { unmount } = render(
      <DashboardFrame dashboard={dashboard} onAsk={() => undefined} />,
    );
    await waitFor(() => expect(screen.getByTitle("Budget")).toBeTruthy());

    fireEvent.click(screen.getByLabelText("Close the dashboard"));
    expect(screen.queryByTitle("Budget")).toBeNull();

    unmount();
    expect(hermes.dashboardRelease).toHaveBeenCalledWith({ id: "d1" });
  });

  it("draws nothing when the app cannot serve a frame", () => {
    delete (window as unknown as { hermes?: unknown }).hermes;
    const { container } = render(
      <DashboardFrame dashboard={dashboard} onAsk={() => undefined} />,
    );
    expect(container.innerHTML).toBe("");
  });
});
