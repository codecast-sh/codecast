/**
 * Captures of a tab Chrome is not drawing (tabDraw.ts), through the real host
 * with a fake extension that answers a capture only once a screencast runs,
 * the way an idle cloud Chrome does, and refuses a second screencast while one
 * runs, as every Chrome does.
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
  let screencast = false;
  const waiting: Array<() => void> = [];
  ext.cdpResult = (method) => {
    if (method === "Page.startScreencast") {
      if (screencast) throw new Error("Screencast is already active");
      screencast = casting = true;
      for (const answer of waiting.splice(0)) answer();
    }
    if (method === "Page.stopScreencast") {
      screencast = false;
      casting = draws;
    }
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

/** Captures that never answer by themselves; the function returned answers them all. */
function stallCaptures(ext: FakeExtension): () => void {
  const answer = ext.cdpResult!;
  const waiting: Array<() => void> = [];
  ext.cdpResult = (m, p, t) => (m === "Page.captureScreenshot" ? new Promise((r) => waiting.push(() => r({ data: "aW1n" }))) : answer(m, p, t));
  return () => void waiting.splice(0).forEach((go) => go());
}

test("a viewer who starts during a capture takes over from its screencast", async () => {
  const { ext, attach, casts } = await rig();
  const finish = stallCaptures(ext);
  const [agent, viewer] = [await attach(), await attach()];
  const shot = agent.send("Page.captureScreenshot");
  await new Promise((r) => setTimeout(r, DRAW_AFTER_MS + 50));
  expect(casts()).toEqual(["star 16"]);

  await viewer.send("Page.startScreencast", { maxWidth: 1280 });
  expect(casts()).toEqual(["star 16", "stop", "star 1280"]);
  const frames: string[] = [];
  viewer.conn.on((e) => void (e.method === "Page.screencastFrame" && frames.push(String(e.params.data))));
  finish();
  expect(await shot).toEqual({ data: "aW1n" });
  ext.event(7, "Page.screencastFrame", { data: "viewer", sessionId: 1 });
  await settle();
  expect(casts()).toEqual(["star 16", "stop", "star 1280"]);
  expect(frames).toEqual(["viewer"]);
});

test("a viewer Chrome refuses is not counted: the capture draws again and later captures draw themselves", async () => {
  const { ext, attach, casts } = await rig();
  const finish = stallCaptures(ext);
  const answer = ext.cdpResult!;
  ext.cdpResult = (m, p, t) => {
    if (m === "Page.startScreencast" && p.maxWidth === 1280) throw new Error("Not allowed");
    return answer(m, p, t);
  };
  const [agent, viewer] = [await attach(), await attach()];
  const shot = agent.send("Page.captureScreenshot");
  await new Promise((r) => setTimeout(r, DRAW_AFTER_MS + 50));
  await expect(viewer.send("Page.startScreencast", { maxWidth: 1280 })).rejects.toThrow("Not allowed");
  await settle();
  expect(casts()).toEqual(["star 16", "stop", "star 1280", "star 16"]);
  finish();
  await shot;
  await settle();
  expect(casts()).toEqual(["star 16", "stop", "star 1280", "star 16", "stop"]);
});

test("a viewer who drops its connection without a stop leaves the tab free for the next one", async () => {
  const { attach, casts } = await rig();
  await attach(); // the agent's own client keeps the tab held
  const viewer = await attach();
  await viewer.send("Page.startScreencast", { maxWidth: 1280 });
  viewer.conn.close();
  await settle();
  expect(casts()).toEqual(["star 1280", "stop"]);
  const next = await attach();
  await next.send("Page.startScreencast", { maxWidth: 800 });
  expect(casts()).toEqual(["star 1280", "stop", "star 800"]);
});

test("a second viewer is refused, and its leaving does not end the first one's", async () => {
  const { attach, casts } = await rig();
  const [first, second] = [await attach(), await attach()];
  await first.send("Page.startScreencast", { maxWidth: 1280 });
  await expect(second.send("Page.startScreencast", { maxWidth: 800 })).rejects.toThrow("already active");
  await second.send("Page.stopScreencast");
  second.conn.close();
  await settle();
  expect(casts()).toEqual(["star 1280", "star 800"]);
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
