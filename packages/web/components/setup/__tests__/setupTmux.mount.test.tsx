// ct-110840: with tmux missing, the setup checklist keeps an Install tmux row
// whose press copies the install command, and the nudge strip asks for it
// ahead of the team, even after the corner tmux notice was dismissed.
import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { setupSteps } = await import("../../../lib/setupProgress");
const { SetupChecklist } = await import("../SetupMeter");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

test("the checklist shows Install tmux, next, with the copyable command", async () => {
  // The rows after it reach Convex for their presses; the order across all
  // steps is setupProgressTmux.test.ts's, so this draws the first two.
  const all = setupSteps({
    connected: true,
    team: null,
    agentFeatures: { on: 0, total: 5 },
    notifications: "granted",
    desktopOffered: false,
    hasTmux: false,
    platform: "darwin",
  });
  expect(all.map((s) => s.key).slice(0, 3)).toEqual(["connect", "tmux", "team"]);
  const steps = all.slice(0, 2);
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(<SetupChecklist steps={steps} team={null} done={1} total={all.length} />);
  });
  const row = container.querySelector('[data-setup-step="tmux"]');
  expect(row?.textContent).toContain("Install tmux");
  expect(row?.hasAttribute("data-done")).toBe(false);
  expect(row?.querySelector("[data-tmux-install]")?.getAttribute("data-tmux-install")).toBe("brew install tmux");
  root.unmount();
});
