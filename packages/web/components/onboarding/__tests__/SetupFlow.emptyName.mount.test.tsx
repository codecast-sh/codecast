// The team-name step of setup: pressing Create team before a name is typed
// must not be a dead press. It answers by putting focus on the empty Team
// name field, even after the icon and color pickers took focus away from it.
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/settings/team/create", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "HTMLInputElement", "Element", "Node", "MutationObserver", "Event", "MouseEvent", "KeyboardEvent", "FocusEvent", "sessionStorage", "localStorage", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const convex = await import("convex/react");
mock.module("convex/react", () => ({ ...convex, useMutation: () => async () => null, useQuery: () => undefined, useQueries: () => ({}) }));
mock.module("next/navigation", () => ({ useRouter: () => ({ push() {}, replace() {}, back() {} }), usePathname: () => "/settings/team/create", useSearchParams: () => new URLSearchParams() }));
mock.module("../../../hooks/useCurrentUser", () => ({ useCurrentUser: () => ({ user: { _id: "u1", name: "Pat" } }) }));

const { SetupFlow } = await import("../SetupFlow");

let root: Root;
beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
});
afterEach(async () => { await act(async () => root.unmount()); });

test("Create team with an empty name moves focus to the Team name field", async () => {
  await act(async () => root.render(<SetupFlow mode="create" />));
  const nameField = document.getElementById("teamName") as HTMLInputElement;
  expect(nameField).toBeTruthy();
  expect(nameField.value).toBe("");

  // The person picks an icon/color first: focus leaves the name field.
  const other = [...document.querySelectorAll("button")].find((b) => b !== nameField && !/Create team|Cancel/.test(b.textContent ?? ""))!;
  other.focus();
  expect(document.activeElement).not.toBe(nameField);

  const createBtn = [...document.querySelectorAll("button")].find((b) => /Create team/.test(b.textContent ?? ""))!;
  expect(createBtn).toBeTruthy();
  await act(async () => {
    createBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });

  expect(document.activeElement).toBe(nameField);
});
