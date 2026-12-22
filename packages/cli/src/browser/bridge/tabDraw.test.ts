/**
 * Captures of a tab Chrome is not drawing (tabDraw.ts), through the real host
 * with a fake extension that answers a capture only once a screencast runs,
 * the way an idle cloud Chrome does.
 */

import { afterEach, expect, test } from "bun:test";
import { CdpConnection } from "../cdp.js";
import { FakeExtension, testBridgeHost } from "./host.testutil.js";
import { targetIdOfTab } from "./protocol.js";
import { DRAW_AFTER_MS } from "./tabDraw.js";
import { isolateCodecastDirEachTest } from "../../test-helpers/codecastDir.js";

isolateCodecastDirEachTest();

let host: Awaited<ReturnType<typeof testBridgeHost>> | null = null;
const conns: CdpConnection[] = [];
afterEach(async () => {
  for (const c of conns.splice(0)) c.close();
  await host?.close();
  host = null;
});

/** A tab whose window is idle: captures wait for a screencast unless `draws`. */
async function rig(draws = false) {
  host = await testBridgeHost();
  const ext = await new FakeExtension([FakeExtension.tab(7)]).connect(host.port);
  let casting = draws;
  const waiting: Array<() => void> = [];
  ext.cdpResult = (method) => {
    if (method === "Page.startScreencast") {
      casting = true;
      for (const answer of waiting.splice(0)) answer();
    }
    if (method === "Page.stopScreencast") casting = draws;
    if (method === "Page.captureScreenshot") {
      const image = { data: "aW1n" };
      return casting ? image : new Promise((r) => waiting.push(() => r(image)));
    }
    return {};
  };
  const attach = async () => {
    const conn = await CdpConnection.fromPort({ port: host!.port, token: host!.token });
    conns.push(conn);
    const { sessionId } = await conn.send<{ sessionId: string }>("Target.attachToTarget", { targetId: targetIdOfTab(7), flatten: true });
    return { conn, send: (method: string, params = {}) => conn.send<any>(method, params, sessionId, 3000) };
  };
  const casts = () => ext.seen.filter((m) => m.op === "cdp" && /Screencast$/.test(m.method)).map((m) => `${m.method.slice(5, 9)}${m.params.maxWidth ? ` ${m.params.maxWidth}` : ""}`);
  return { ext, attach, casts };
}

const settle = () => new Promise((r) => setTimeout(r, 80));

test("every capture of a tab Chrome is not drawing answers, and its screencast ends with it", async () => {
  const { attach, casts } = await rig();
  const tab = await attach();
  for (let i = 0; i < 3; i++) expect(await tab.send("Page.captureScreenshot")).toEqual({ data: "aW1n" });
  await settle();
  expect(casts()).toEqual(["star 16", "stop", "star 16", "stop", "star 16", "stop"]);
});

test("a capture that answers at once starts no screencast", async () => {
  const { attach, casts } = await rig(true);
  const tab = await attach();
  await tab.send("Page.captureScreenshot");
  await new Promise((r) => setTimeout(r, DRAW_AFTER_MS + 100));
  expect(casts()).toEqual([]);
});

test("two captures at once share one screencast", async () => {
  const { attach, casts } = await rig();
  const [a, b] = [await attach(), await attach()];
  await Promise.all([a.send("Page.captureScreenshot"), b.send("Page.captureScreenshot")]);
  await settle();
  expect(casts()).toEqual(["star 16", "stop"]);
});

test("a viewer's screencast is neither replaced nor stopped by a capture", async () => {
  const { ext, attach, casts } = await rig();
  const viewer = await attach();
  await viewer.send("Page.startScreencast", { maxWidth: 1280 });
  // Slower than the wait, so the capture asks for frames while the viewer's run.
  const answer = ext.cdpResult!;
  ext.cdpResult = (m, p, t) => (m === "Page.captureScreenshot" ? new Promise((r) => setTimeout(() => r({ data: "aW1n" }), DRAW_AFTER_MS + 100)) : answer(m, p, t));
  const agent = await attach();
  await agent.send("Page.captureScreenshot");
  await settle();
  expect(casts()).toEqual(["star 1280"]);

  // The viewer leaving mid-capture: Chrome's screencast ends when the capture does, not before.
  const shot = agent.send("Page.captureScreenshot");
  await new Promise((r) => setTimeout(r, DRAW_AFTER_MS + 50));
  await viewer.send("Page.stopScreencast");
  expect(casts()).toEqual(["star 1280"]);
  await shot;
  await settle();
  expect(casts()).toEqual(["star 1280", "stop"]);
});

test("frames reach a client that asked for a screencast, never one that only took a screenshot", async () => {
  const { ext, attach } = await rig();
  const tab = await attach();
  const frames: string[] = [];
  tab.conn.on((e) => void (e.method === "Page.screencastFrame" && frames.push(String(e.params.data))));
  ext.event(7, "Page.screencastFrame", { data: "own", sessionId: 1 });
  await settle();
  expect(frames).toEqual([]);
  await tab.send("Page.startScreencast", { maxWidth: 1280 });
  ext.event(7, "Page.screencastFrame", { data: "viewer", sessionId: 1 });
  await settle();
  expect(frames).toEqual(["viewer"]);
});

test("a client that leaves mid-capture leaves the released tab alone", async () => {
  const { ext, attach, casts } = await rig();
  const answer = ext.cdpResult!;
  ext.cdpResult = (m, p, t) => (m === "Page.captureScreenshot" ? new Promise(() => {}) : answer(m, p, t));
  const tab = await attach();
  tab.send("Page.captureScreenshot").catch(() => {});
  await ext.waitFor("cdp");
  tab.conn.close();
  await ext.waitFor("detach");
  await new Promise((r) => setTimeout(r, DRAW_AFTER_MS + 100));
  expect(casts()).toEqual([]);
});
