// First run (/start): a person who will work alone is offered that choice
// before the team form, so they never fill in a team name, icon and colour
// that "Just me for now" then throws away. ct-103503.
// /settings/team/create keeps opening on the team form with no solo choice.
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import type { Root } from "react-dom/client";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/start", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "Element", "Node", "MutationObserver", "Event", "InputEvent", "sessionStorage", "localStorage", "getComputedStyle"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
// react-dom picks its input-event path from `document` when it first loads, so it loads after jsdom.
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");

const convex = await import("convex/react");
mock.module("convex/react", () => ({ ...convex, useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }), useQuery: () => undefined, useMutation: () => async () => null, useAction: () => async () => null, useQueries: () => ({}) }));
mock.module("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, replace: () => {}, back: () => {}, prefetch: () => {} }),
  usePathname: () => "/start",
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
}));
const currentUser = await import("../../../hooks/useCurrentUser");
mock.module("../../../hooks/useCurrentUser", () => ({ ...currentUser, useCurrentUser: () => ({ user: { _id: "u1", name: "New Person", email: "new@dev.test" }, isLoading: false }) }));

const { SetupFlow } = await import("../SetupFlow");

let root: Root;
const render = (mode: "welcome" | "create") => act(async () => root.render(<SetupFlow mode={mode} />));
const nameInput = () => document.getElementById("teamName") as HTMLInputElement | null;
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;

beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
});
afterEach(async () => { await act(async () => root.unmount()); });

test("on /start the solo choice is offered before the team name, icon and colour", async () => {
  await render("welcome");
  const solo = button("Just me for now");
  expect(solo).toBeDefined();
  // The miss: the first screen already holds the team form, so a solo person
  // fills it in before they see the solo choice.
  expect(nameInput() ? "Team name input shown before the solo choice" : null).toBeNull();
});

test("/settings/team/create opens on the team form and offers no solo choice", async () => {
  await render("create");
  expect(nameInput()).not.toBeNull();
  expect(button("Just me for now")).toBeUndefined();
});
