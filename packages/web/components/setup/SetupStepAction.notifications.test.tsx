import { afterAll, describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

/**
 * ct-107330: in a browser with notifications blocked, the setup step drew an
 * "Open settings" button. A browser's "off" has no programmatic path
 * (requestOsPermission returns "unsupported" and does nothing), so the press
 * did nothing and the person stayed without notifications. The step must not
 * offer a press it cannot carry out: in a browser, "off" draws no button.
 */

let readiness: "ask" | "off" | "granted" | "unknown" = "off";
const real = { ...(await import("../../hooks/useOsPermissions")) };
afterAll(() => mock.module("../../hooks/useOsPermissions", () => real));
mock.module("../../hooks/useOsPermissions", () => ({
  ...real,
  useOsPermission: () => ({ readiness, refresh: async () => {} }),
}));

const { SetupStepAction } = await import("./SetupStepAction");
const { isElectron } = await import("../../lib/desktop");

const step = { key: "notifications" } as any;
const render = () => renderToStaticMarkup(<SetupStepAction step={step} team={null} />);

describe("notifications setup step in a browser", () => {
  test("runs outside the desktop app", () => {
    expect(isElectron()).toBe(false);
  });

  test("blocked notifications draw no button that cannot do anything", () => {
    readiness = "off";
    const html = render();
    expect(html).not.toContain("Open settings");
    expect(html).not.toContain('data-setup-action="notifications"');
  });

  test("notifications not yet asked still offer Turn on", () => {
    readiness = "ask";
    const html = render();
    expect(html).toContain('data-setup-action="notifications"');
    expect(html).toContain("Turn on");
  });
});
