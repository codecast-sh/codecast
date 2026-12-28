// The way out of an empty account a provider sign-in opened (components/ConnectAccount):
// an address, the code mailed to it, then sign in again. A wrong code stays on
// the code step; the last step still shows once the server stops offering it.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import type { Root } from "react-dom/client";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/inbox", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event", "HTMLInputElement", "sessionStorage", "localStorage"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
afterAll(() => closeDomWindow(dom.window as any));

const { getFunctionName } = await import("convex/server");
let offered: boolean | undefined = true;
let answer: (name: string) => any = () => ({});
const calls: Array<[string, any]> = [];
const convex = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({
  ...convex,
  useQueries: (queries: Record<string, unknown>) => Object.fromEntries(Object.keys(queries).map((k) => [k, offered])),
  useMutation: (ref: any) => async (args: any) => { const name = getFunctionName(ref); calls.push([name, args]); return answer(name); },
}));
mock.module("../../hooks/useCodecastSignOut", () => ({ useCodecastSignOut: () => async () => {} }));

const { ConnectAccount } = await import("../ConnectAccount");

let root: Root;
const render = () => act(async () => root.render(<ConnectAccount />));
const text = () => document.body.textContent ?? "";
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);
const click = (label: string) => act(async () => { button(label)!.click(); await new Promise((r) => setTimeout(r, 0)); });
const type = (value: string) => act(async () => {
  const input = document.querySelector("input")!;
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
});

beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  offered = true;
  calls.length = 0;
});

test("nothing shows until the server offers it", async () => {
  offered = undefined;
  await render();
  expect(text()).toBe("");
});

test("address, a wrong code, the right one, then sign in again", async () => {
  let right = false;
  answer = (name) => name === "accountEmail:requestAccountConnect" ? { sent_to: "sam@home.example" } : right ? { connected: true } : { connected: false, error: "That code is not right" };
  await render();
  await click("Open my existing account");
  await type("sam@home.example");
  await click("Send code");
  expect(text()).toContain("sam@home.example");
  await type("ZZZZZ99999");
  await click("Connect");
  expect(text()).toContain("That code is not right");
  right = true;
  await type("ABCDE23456");
  await click("Connect");
  expect(calls.at(-1)).toEqual(["accountEmail:confirmAccountConnect", { email: "sam@home.example", code: "ABCDE23456" }]);
  offered = false;
  await render();
  expect(text()).toContain("Account connected");
  expect(button("Sign in again")).toBeTruthy();
});
