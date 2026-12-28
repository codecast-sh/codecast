// The way out of an empty account a provider sign-in opened (components/ConnectAccount):
// an address, then the code mailed to it. A wrong code stays on the code step.
// Once connected the account is gone, and EndedSignIn signs the window out.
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
let ended = false;
let signedOut = 0;
let answer: (name: string) => any = () => ({});
const calls: Array<[string, any]> = [];
const convex = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({
  ...convex,
  useQueries: (queries: Record<string, any>) => Object.fromEntries(Object.entries(queries).map(([k, q]) => [k, getFunctionName(q.query) === "accountEmail:signInEnded" ? ended : offered])),
  useMutation: (ref: any) => async (args: any) => { const name = getFunctionName(ref); calls.push([name, args]); return answer(name); },
}));
mock.module("../../hooks/useCodecastSignOut", () => ({ useCodecastSignOut: () => () => { signedOut++; return new Promise<void>(() => {}); } }));

const { ConnectAccount } = await import("../ConnectAccount");
const { EndedSignIn } = await import("../EndedSignIn");
const { endedSignInHref } = await import("../../lib/endedSignIn");

let root: Root;
const render = () => act(async () => root.render(<><ConnectAccount /><EndedSignIn /></>));
const text = () => document.body.textContent ?? "";
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);
const click = (label: string) => act(async () => { button(label)!.click(); await new Promise((r) => setTimeout(r, 0)); });
// Through React's own handler: a file that ran earlier may have loaded react-dom
// with no DOM, and then it never listens for "input".
const type = (value: string) => act(async () => {
  const input = document.querySelector("input")! as any;
  input[Object.keys(input).find((key) => key.startsWith("__reactProps"))!].onChange({ target: { value } });
});

beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  offered = true;
  ended = false;
  signedOut = 0;
  calls.length = 0;
});

test("nothing shows until the server offers it", async () => {
  offered = undefined;
  await render();
  expect(text()).toBe("");
});

test("address, a wrong code, the right one, then the login page", async () => {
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
  expect(endedSignInHref()).toBe("/login");
  expect(signedOut).toBe(0);
  right = true;
  await type("ABCDE23456");
  await click("Connect");
  expect(calls.at(-1)).toEqual(["accountEmail:confirmAccountConnect", { email: "sam@home.example", code: "ABCDE23456" }]);
  offered = false;
  ended = true;
  await render();
  expect(text()).toBe("");
  expect(signedOut).toBe(1);
  expect(endedSignInHref()).toBe("/login?reason=connected");
});
