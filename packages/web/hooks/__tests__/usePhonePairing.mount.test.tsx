import { afterAll, expect, mock, test } from "bun:test";
import { act, StrictMode } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { useInboxStore } from "../../store/inboxStore";

const events: unknown[] = [];
const analytics = { ...(await import("../../lib/analytics")) };
mock.module("../../lib/analytics", () => ({ ...analytics, track: (...args: unknown[]) => events.push(args) }));
const { usePhonePairing, createPhonePairingSession } = await import("../usePhonePairing");

function Panel() {
  const { pairing, phone, stopped } = usePhonePairing("setup");
  return <span>{phone?.verified ? "paired" : pairing?.token}{stopped && " stopped"}</span>;
}

test("remounts reuse the token, expiry renews it, and a live pairing retires it", async () => {
  const dom = new JSDOM("<div></div>", { url: "https://codecast.test/" });
  const restore = replaceGlobals({ window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.body);
  const line = "+14155550100";
  let starts = 0;
  const owner = {};
  const store = useInboxStore.getState();
  store._setDispatch(async () => ({
    token: `test-${++starts}`, pairing_id: String(starts), line, expires_at: Date.now() + (starts === 1 ? 200 : 900000),
  }), { owner });
  useInboxStore.setState({ currentUser: { _id: "fixture" }, myPhone: { line, verified: false } } as any);
  const render = () => act(async () => root.render(<StrictMode><Panel /></StrictMode>));
  try {
    await render();
    await render();
    await act(async () => root.render(null));
    await render();
    expect(dom.window.document.body.textContent).toBe("test-1");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 250)); });
    expect(dom.window.document.body.textContent).toBe("test-2");
    const feed = (over: object) => act(async () => useInboxStore.setState({ myPhone: { line, verified: false, ...over } } as any));
    await feed({ pairing_id: "2", pairing_opted_out: true });
    expect(dom.window.document.body.textContent).toBe("test-2 stopped");
    await act(async () => useInboxStore.setState({ myPhone: { line, verified: true } } as any));
    expect(dom.window.document.body.textContent).toBe("paired");
    expect(events).toEqual([
      ["phone_panel_opened", { source: "setup" }],
      ["phone_pairing_started", {}],
      ["phone_panel_opened", { source: "setup" }],
      ["phone_pairing_started", {}],
      ["phone_paired", {}],
    ]);
  } finally {
    await act(async () => root.unmount());
    store._clearDispatch(owner);
    closeDomWindow(dom);
    restore();

  }
});

const line = "+14155550100";
const token = (id: string) => ({ line, pairing_id: id, token: `secret-${id}`, expires_at: Date.now() + 900000 });
const fixture = (user: string, over = {}) => useInboxStore.setState({
  currentUser: { _id: user }, myPhone: { line, verified: false, pairing_id: null, ...over },
} as any);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a different runtime supersedes the old QR, which cannot automatically replace the new one", async () => {
  const first = createPhonePairingSession();
  const second = createPhonePairingSession();
  const owner = {};
  const store = useInboxStore.getState();
  fixture("owner");
  let starts = 0;
  store._setDispatch(async () => token(String(++starts)), { owner });
  try {
    first.start("owner", line);
    await flush();
    fixture("owner", { pairing_id: "1", pairing_until: Date.now() + 900000 });
    second.start("owner", line);
    expect(second.snapshot()?.status).toBe("superseded");
    second.start("owner", line, true);
    await flush();
    fixture("owner", { pairing_id: "2" });
    expect(first.snapshot()?.status).toBe("superseded");
    expect(first.snapshot()?.pairing).toBeUndefined();
    first.start("owner", line);
    expect(starts).toBe(2);
    expect(second.snapshot()?.pairing).toEqual(expect.objectContaining({ token: "secret-2" }));
    fixture("owner", { verified: true });
    fixture("owner");
    first.start("owner", line);
    await flush();
    expect(first.snapshot()?.pairing?.token).toBe("secret-3");
    fixture("different");
    expect(first.snapshot()).toBeUndefined();
    expect(second.snapshot()?.pairing).toBeUndefined();
  } finally {
    store._clearDispatch(owner);
  }
});

test("a late response cannot revive a code after pairing or an account switch", async () => {
  const session = createPhonePairingSession();
  const owner = {};
  const store = useInboxStore.getState();
  let resolve!: (value: unknown) => void;
  store._setDispatch(async () => new Promise((done) => { resolve = done; }), { owner });
  try {
    for (const user of ["one", "two"]) {
      fixture(user);
      session.start(user, line);
      await flush();
      fixture(user === "one" ? "other" : user, { verified: true });
      resolve(token(user));
      await flush();
      expect(session.snapshot()?.pairing).toBeUndefined();
      expect(session.snapshot()?.status).toBe(user === "one" ? undefined : "paired");
    }
  } finally {
    store._clearDispatch(owner);
  }
});

test("a retry replaces a verified phone without unlinking it or counting unrelated writes as pairing", async () => {
  const session = createPhonePairingSession();
  const owner = {};
  const store = useInboxStore.getState();
  const settings = { text_from_team: true, text_decisions: false, text_deploy_failed: true, text_blocked: false };
  const paired = { verified: true, handle: "+14155550101", ...settings };
  fixture("owner", paired);
  let starts = 0;
  store._setDispatch(async () => {
    if (!starts++) throw new Error("[CONVEX M(dispatch:dispatch)] Uncaught Error: Refused");
    return token("replacement");
  }, { owner });
  try {
    events.length = 0;
    session.start("owner", line, true);
    await flush();
    expect(session.snapshot()?.status).toBe("failed");
    session.start("owner", line, true);
    await flush();
    fixture("owner", { ...paired, pairing_id: "replacement" });
    useInboxStore.setState({});
    expect(session.snapshot()?.status).toBe("ready");
    expect(useInboxStore.getState().myPhone).toMatchObject(paired);
    expect(events).toEqual([["phone_pairing_started", {}]]);
    fixture("owner", { ...paired, handle: "+14155550102" });
    expect(session.snapshot()?.status).toBe("paired");
    expect(useInboxStore.getState().myPhone).toMatchObject(settings);
    expect(events.at(-1)).toEqual(["phone_paired", {}]);
  } finally {
    store._clearDispatch(owner);
  }
});

test("cancel revokes only its own ID, including when a response arrives after reopening", async () => {
  const session = createPhonePairingSession();
  const owner = {};
  const store = useInboxStore.getState();
  fixture("owner", { verified: true, handle: "+14155550101" });
  let resolve!: (value: unknown) => void;
  const revoked: string[] = [];
  let starts = 0;
  store._setDispatch(async (action, args) => {
    if (action === "cancelPhoneTokenPairing") {
      revoked.push(args[0]);
      return true;
    }
    if (++starts === 1) return new Promise((done) => { resolve = done; });
    return token(String(starts));
  }, { owner });
  try {
    session.start("owner", line, true);
    await flush();
    session.cancel();
    session.start("owner", line, true);
    await flush();
    resolve(token("1"));
    await flush();
    expect(revoked).toEqual(["1"]);
    expect(session.snapshot()?.pairing?.pairing_id).toBe("2");
    session.cancel();
    await flush();
    expect(session.snapshot()).toBeUndefined();
    expect(revoked).toEqual(["1", "2"]);
    session.start("owner", line, true);
    await flush();
    expect(session.snapshot()?.pairing?.pairing_id).toBe("3");
    fixture("owner", { verified: true, handle: "+14155550101", pairing_id: "foreign" });
    session.cancel();
    await flush();
    expect(revoked).toEqual(["1", "2"]);
  } finally {
    store._clearDispatch(owner);
  }
});

afterAll(() => mock.restore());
