// Both halves of a password reset under the real auth root, whose boundary
// remounts everything when the signed-in account changes.
import "fake-indexeddb/auto";
import { PASSWORD_CHANGED } from "@codecast/shared/contracts/signIn";
import { ConvexError } from "convex/values";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://codecast.test", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "Element", "Node", "MutationObserver", "Event", "StorageEvent", "sessionStorage", "localStorage"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
mock.module("next/link", () => ({ default: ({ children, ...props }: any) => <a {...props}>{children}</a> }));

const left: string[] = [];
const realHooks = { ...(await import("../../hooks/useEmailAuth")) };
mock.module("../../hooks/useEmailAuth", () => ({ ...realHooks, leaveTo: (to: string) => { left.push(to); } }));

const { ConvexReactClient } = await import("convex/react");
const { CodecastAuthRoot } = await import("../../lib/authRoot");
const { authPrincipal } = await import("../../lib/authPrincipal");
const { CONVEX_URL, AUTH_JWT_STORAGE_KEY, AUTH_REFRESH_TOKEN_STORAGE_KEY } = await import("../../lib/localAuth");
const { default: ForgotPassword } = await import("../forgot-password/page");
const { default: ResetPassword } = await import("./page");

const jwt = (sub: string) =>
  [JSON.stringify({ alg: "RS256" }), JSON.stringify({ iss: "https://example.convex.site", aud: "convex", sub, exp: 4102444800, iat: 1700000000 }), "sig"].map((p) => Buffer.from(p).toString("base64url")).join(".");

let root: Root;
let calls: any[];
let answer: any;

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
async function show(path: string) {
  const client = new ConvexReactClient(CONVEX_URL, {
    webSocketConstructor: class { close() {} send() {} addEventListener() {} } as any,
  });
  client.action = (async (_ref: any, args: any) => { calls.push(args); if (answer instanceof Error) throw answer; return answer; }) as any;
  await act(async () => root.render(
    <MemoryRouter initialEntries={[path]}>
      <CodecastAuthRoot client={client}>
        <Routes>
          <Route path="/forgot-password" element={<ForgotPassword />} />
          <Route path="/reset-password" element={<ResetPassword />} />
        </Routes>
      </CodecastAuthRoot>
    </MemoryRouter>,
  ));
  await settle();
}
async function type(id: string, value: string) {
  const input = document.getElementById(id) as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    const propsKey = Object.keys(input).find((k) => k.startsWith("__reactProps"))!;
    (input as any)[propsKey].onChange({ target: input, currentTarget: input });
  });
}
async function submit() {
  await act(async () => { document.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  await settle();
}

beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  calls = []; left.length = 0;
  localStorage.clear();
  authPrincipal.check();
});
afterEach(async () => { await act(async () => root.unmount()); });
afterAll(() => closeDomWindow(dom.window as any));

test("a signed-in person who asks for a link sees it was sent and stays signed in", async () => {
  const token = jwt("user1|session1");
  localStorage.setItem(AUTH_JWT_STORAGE_KEY, token);
  localStorage.setItem(AUTH_REFRESH_TOKEN_STORAGE_KEY, "refresh");
  authPrincipal.check();
  expect(authPrincipal.current()).toBe("user1");
  answer = { tokens: null };
  await show("/forgot-password");
  await type("email", "ada@example.com");
  await submit();
  expect(calls).toEqual([{ provider: "password", params: { email: "ada@example.com", flow: "reset" } }]);
  expect(document.body.textContent).toContain("If ada@example.com has an account, we sent it a reset link");
  expect(localStorage.getItem(AUTH_JWT_STORAGE_KEY)).toBe(token);
});

test("the link opens the new-password form, and saving signs in and leaves for the inbox", async () => {
  const token = jwt("user1|session2");
  answer = { tokens: { token, refreshToken: "refresh2" } };
  await show("/reset-password#email=ada%2Bdev%40example.com&token=X9Y8Z7");
  expect(document.body.textContent).toContain("Choose a new password for ada+dev@example.com");
  await type("newPassword", "correct horse");
  await type("confirmPassword", "correct horse");
  await submit();
  expect(calls[0].params).toEqual({ email: "ada+dev@example.com", code: "X9Y8Z7", newPassword: "correct horse", flow: "reset-verification" });
  expect(localStorage.getItem(AUTH_JWT_STORAGE_KEY)).toBe(token);
  expect(left).toEqual(["/inbox"]);
});

test("only a refusal from the server blames the link; a dropped connection asks to try again", async () => {
  await show("/reset-password#email=ada%40example.com&token=X9Y8Z7");
  await type("newPassword", "correct horse");
  await type("confirmPassword", "correct horse");
  answer = new Error("[CONVEX A(auth:signIn)] [Request ID: abc] Server Error");
  await submit();
  expect(document.querySelector("[role=alert]")!.textContent).toContain("expired or was already used");
  answer = new Error("Connection lost while action was in flight");
  await submit();
  expect(document.querySelector("[role=alert]")!.textContent).toContain("Check your connection");
  expect(left).toEqual([]);
});

test("a link that lost its code offers a new one", async () => {
  await show("/reset-password?email=ada%40example.com");
  expect(document.querySelector("form")).toBeNull();
  expect(document.querySelector("a")!.getAttribute("href")).toBe("/forgot-password");
});

test("a completed reset offers sign-in with the link address without asking for the code again", async () => {
  await show("/reset-password#email=ada%2Bdev%40example.com&token=X9Y8Z7");
  await type("newPassword", "correct horse");
  await type("confirmPassword", "correct horse");
  answer = new ConvexError(PASSWORD_CHANGED);
  await submit();
  expect(document.querySelector("[role=status]")?.textContent).toBe(PASSWORD_CHANGED);
  expect(document.querySelector("form")).toBeNull();
  expect(document.querySelector("a")?.getAttribute("href")).toBe("/login?login_hint=ada%2Bdev%40example.com");
  expect(left).toEqual([]);
});
