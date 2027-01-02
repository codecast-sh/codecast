// The setup banner asks whether the account has a session only until it has one:
// held live in every window, each agent heartbeat re-ran it.
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

mock.restore();
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/inbox" });
const restoreGlobals = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
});

let user: any = { _id: "userA", cli_version: "1.1.0" };
let answer: any;
let asked: unknown;
mock.module("../../hooks/useCurrentUser", () => ({ useCurrentUser: () => ({ user }) }));
mock.module("../../hooks/useStoredQuery", () => ({
  useStoredQuery: (_q: unknown, args: unknown) => { asked = args; return { data: args === "skip" ? undefined : answer }; },
}));

const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { SetupPromptBanner } = await import("../SetupPromptBanner");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); mock.restore(); });

test("stays live while the account has no session, lets go at the first one, and asks again for another account", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const draw = () => act(async () => root.render(<MemoryRouter><SetupPromptBanner /></MemoryRouter>));
  const banner = () => host.querySelector("[data-cc-banner]");
  await draw();
  expect(banner()).toBeNull(); // no answer yet
  answer = { conversations: [] };
  await draw();
  expect(banner()).not.toBeNull();
  expect(asked).not.toBe("skip");
  const before = banner()!.textContent;
  answer = { conversations: [{ _id: "c1" }] };
  await draw();
  expect(asked).toBe("skip");
  const after = banner()?.textContent;
  expect(after).not.toBe(before);
  await draw();
  expect(banner()?.textContent).toBe(after); // letting go changes nothing on screen
  user = { _id: "userB", cli_version: "1.1.0" };
  answer = { conversations: [] };
  await draw();
  expect(asked).not.toBe("skip");
  expect(banner()!.textContent).toBe(before);
  await act(async () => root.unmount());
});
