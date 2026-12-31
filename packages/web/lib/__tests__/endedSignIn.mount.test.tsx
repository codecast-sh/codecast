// A window that is open when the server ends its sign-in, under the real auth
// root and a real Convex client, whose socket is a small stand-in for the
// backend: it says who a token names while that sign-in lives, and "nobody"
// from the moment it is ended, without closing or refusing the token.
import "fake-indexeddb/auto";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://codecast.test/inbox", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "Element", "Node", "MutationObserver", "Event", "StorageEvent", "sessionStorage", "localStorage"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { ConvexReactClient } = await import("convex/react");
const { api } = await import("@codecast/convex/convex/_generated/api");
const { CodecastAuthRoot } = await import("../authRoot");
const { authPrincipal } = await import("../authPrincipal");
const { clearEndedSignIn } = await import("../endedSignIn");
const { clearSignedOutMark, markSignedOut } = await import("../signedOutMark");
const { durableAuthStorage, purgeDurableAuthValues } = await import("../durableAuthStorage");
const { onSignInRenewed } = await import("../signInRenewal");
const { AuthGuard } = await import("../../components/AuthGuard");
const { CONVEX_URL, AUTH_JWT_STORAGE_KEY: JWT, AUTH_REFRESH_TOKEN_STORAGE_KEY: REFRESH } = await import("../localAuth");

let minted = 0;
const jwt = (sub: string) =>
  [{ alg: "RS256" }, { iss: "https://example.convex.site", aud: "convex", sub, exp: 4102444800, iat: 1700000000, n: ++minted }, "sig"]
    .map((p) => Buffer.from(typeof p === "string" ? p : JSON.stringify(p)).toString("base64url")).join(".");

/** The sign-ins the server holds, and what it was asked. */
const server = { live: new Set<string>(), authenticated: [] as string[], renewals: 0, renew: async (): Promise<Response> => answer(null) };
const answer = (value: unknown) => new Response(JSON.stringify({ status: "success", value, logLines: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
const subjectOf = (token: string | null) => (token ? JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sub : null);

/** The backend's clock, as the wire carries it: a write counts once a transition reaches its time. */
const at = (n: number) => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(BigInt(n)); return bytes.toString("base64"); };
class Socket {
  static all: Socket[] = [];
  readyState = 1; onopen: any; onmessage: any; onclose: any; onerror: any;
  version = { querySet: 0, identity: 0, ts: at(0) };
  clock = 0;
  token: string | null = null;
  queries = new Map<number, string>();
  constructor() { Socket.all.push(this); setTimeout(() => this.onopen?.({}), 0); }
  close() { this.readyState = 3; }
  private say(message: any) { setTimeout(() => this.readyState === 1 && this.onmessage?.({ data: JSON.stringify(message) }), 0); }
  private move(next: Partial<typeof this.version>, modifications: any[] = []) {
    const startVersion = { ...this.version };
    this.version = { ...this.version, ...next };
    this.say({ type: "Transition", startVersion, endVersion: { ...this.version }, modifications });
  }
  who() { const subject = subjectOf(this.token); return subject && server.live.has(subject) ? subject.split("|")[0] : null; }
  answers() { return [...this.queries].map(([queryId]) => ({ type: "QueryUpdated", queryId, value: this.who() && { _id: this.who() }, logLines: [], journal: null })); }
  push() { this.move({}, this.answers()); }
  send(raw: string) {
    const m = JSON.parse(raw);
    if (m.type === "Authenticate") {
      this.token = m.tokenType === "User" ? m.value : null;
      if (this.token) server.authenticated.push(this.token);
      this.move({ identity: m.baseVersion + 1 }, this.answers());
    } else if (m.type === "ModifyQuerySet") {
      for (const change of m.modifications) change.type === "Add" ? this.queries.set(change.queryId, change.udfPath) : this.queries.delete(change.queryId);
      this.move({ querySet: m.newVersion }, this.answers());
    } else if (m.type === "Mutation") {
      const refusal = m.udfPath.startsWith("forbidden") ? "FORBIDDEN" : this.who() ? null : "UNAUTHENTICATED";
      if (!refusal) this.clock++;
      this.say({ type: "MutationResponse", requestId: m.requestId, logLines: [], ...(refusal
        ? { success: false, result: "[Request ID: x] Server Error\nUncaught ConvexError", errorData: { code: refusal, message: "refused" } }
        : { success: true, result: this.who(), ts: at(this.clock) }) });
      if (!refusal) this.move({ ts: at(this.clock) });
    }
  }
}

const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
async function until(what: string, holds: () => boolean, ms = 3000) {
  for (const end = Date.now() + ms; !holds() && Date.now() < end;) await wait(10);
  if (!holds()) throw new Error(`never happened: ${what}`);
}

let root: Root;
let client: InstanceType<typeof ConvexReactClient>;
const realFetch = globalThis.fetch;
function Where() { const { pathname, search } = useLocation(); return <p id="where">{pathname + search}</p>; }
const where = () => document.getElementById("where")?.textContent ?? "";
async function open(guestOk = false) {
  client = new ConvexReactClient(CONVEX_URL, { webSocketConstructor: Socket as any, unsavedChangesWarning: false, logger: false });
  await act(async () => root.render(
    <MemoryRouter initialEntries={["/inbox"]}>
      <CodecastAuthRoot client={client}>
        <Where />
        <Routes>
          <Route path="/inbox" element={<AuthGuard guestOk={guestOk}><p id="app">the app</p></AuthGuard>} />
          <Route path="*" element={null} />
        </Routes>
      </CodecastAuthRoot>
    </MemoryRouter>,
  ));
}
const send = (name = "dispatch:dispatch") => client.mutation(name as any, {} as any).then((value) => ({ value }), (error) => ({ error }));
/** Signed in as ada, confirmed by the server, its first renewal done. */
async function openSignedIn(guestOk = false) {
  localStorage.setItem(JWT, jwt("ada|s1"));
  localStorage.setItem(REFRESH, "r1");
  authPrincipal.check();
  server.live.add("ada|s1");
  server.renew = async () => answer({ tokens: { token: jwt("ada|s1"), refreshToken: "r2" } });
  await open(guestOk);
  await until("the first renewal", () => server.authenticated.length >= 2);
  await wait(20);
  expect(await send()).toEqual({ value: "ada" });
  server.renewals = 0;
}
function endSignIn() {
  server.live.clear();
  server.renew = async () => answer({ tokens: null });
}

beforeEach(async () => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  Object.assign(server, { live: new Set(), authenticated: [], renewals: 0 });
  Socket.all = [];
  // Both tiers: a wiped localStorage alone is given its token back.
  await purgeDurableAuthValues([JWT, REFRESH]);
  localStorage.clear();
  authPrincipal.check();
  clearEndedSignIn();
  clearSignedOutMark();
  globalThis.fetch = (async () => { server.renewals++; return server.renew(); }) as any;
});
afterEach(async () => { await act(async () => root.unmount()); for (const socket of Socket.all) socket.close(); globalThis.fetch = realFetch; });
afterAll(() => closeDomWindow(dom.window as any));

test("a send refused because the sign-in was ended takes the window to the sign-in page", async () => {
  await openSignedIn();
  endSignIn();
  expect((await send() as any).error.data.code).toBe("UNAUTHENTICATED");
  await until("the sign-in page", () => where().startsWith("/login"));
  expect(where()).toBe("/login?reason=session_expired&return_to=%2Finbox");
  expect(localStorage.getItem(JWT)).toBeNull();
  expect(server.renewals).toBe(1);
});

test("a window nobody touches finds out from what the server pushes", async () => {
  await openSignedIn();
  const stop = client.watchQuery(api.users.getCurrentUser, {}).onUpdate(() => {});
  await wait(20);
  endSignIn();
  Socket.all.at(-1)!.push();
  await until("the sign-in page", () => where().startsWith("/login"));
  stop();
});

test("a page guests may read also asks the person whose sign-in ended to sign in", async () => {
  await openSignedIn(true);
  endSignIn();
  await send();
  await until("the sign-in page", () => where().startsWith("/login"));
});

test("a sign-in that renews keeps the window, gives the socket its token and says so once", async () => {
  await openSignedIn();
  let told = 0;
  const stop = onSignInRenewed(() => { told++; });
  // The same person signed in again in another tab: this window's token names the ended sign-in, the stored one renews.
  server.live = new Set(["ada|s2"]);
  server.renew = async () => answer({ tokens: { token: jwt("ada|s2"), refreshToken: "r3" } });
  const refused = await Promise.all([send(), send(), send()]);
  expect(refused.every((r: any) => r.error)).toBe(true);
  await until("the renewal", () => told > 0);
  expect(await send()).toEqual({ value: "ada" });
  await wait(50);
  expect({ told, renewals: server.renewals, where: where(), app: !!document.getElementById("app") }).toEqual({ told: 1, renewals: 1, where: "/inbox", app: true });
  stop();
});

test("a renewal lost on the way signs nobody out, and goes through once the network is back", async () => {
  await openSignedIn();
  let lost = 0;
  server.live = new Set(["ada|s2"]);
  server.renew = async () => { lost++; throw new TypeError("Failed to fetch"); };
  await send();
  await until("a lost renewal", () => lost >= 2);
  expect(where()).toBe("/inbox");
  expect(localStorage.getItem(REFRESH)).toBe("r2");
  server.renew = async () => answer({ tokens: { token: jwt("ada|s2"), refreshToken: "r3" } });
  await until("the renewal", () => localStorage.getItem(REFRESH) === "r3", 8000);
  await wait(50);
  expect(await send()).toEqual({ value: "ada" });
}, 15_000);

test("being refused one thing renews nothing", async () => {
  await openSignedIn();
  expect((await send("forbidden:thing") as any).error.data.code).toBe("FORBIDDEN");
  await wait(100);
  expect({ renewals: server.renewals, where: where() }).toEqual({ renewals: 0, where: "/inbox" });
});

test("a guest told they are nobody stays on the page", async () => {
  await open(true);
  await wait(30);
  expect((await send() as any).error.data.code).toBe("UNAUTHENTICATED");
  await wait(100);
  expect({ renewals: server.renewals, where: where(), app: !!document.getElementById("app") }).toEqual({ renewals: 0, where: "/inbox", app: true });
});

test("a server that calls a live sign-in nobody is asked for a renewal once, then after a wait", async () => {
  await openSignedIn();
  server.live.clear();
  server.renew = async () => answer({ tokens: { token: jwt("ada|s1"), refreshToken: "r3" } });
  for (let i = 0; i < 20; i++) { await send(); await wait(5); }
  expect({ renewals: server.renewals, where: where() }).toEqual({ renewals: 1, where: "/inbox" });
});

test("a sign-out the person asked for is not called an expired one", async () => {
  await openSignedIn();
  markSignedOut("ada");
  await act(async () => { durableAuthStorage.removeItem(REFRESH); durableAuthStorage.removeItem(JWT); });
  await wait(30);
  expect(where()).toBe("/inbox");
});
