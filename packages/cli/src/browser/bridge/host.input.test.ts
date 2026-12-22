/**
 * What the bridge host does to input and page loads on their way to the
 * human's Chrome (humanInput.ts): text becomes key presses unless it is a
 * secret's atomic insert, and a page load goes through as sent.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { CdpConnection } from "../cdp.js";
import { AS_SENT, humanInput, TEXT_FOCUS_PROBE } from "../humanInput.js";
import { freePort } from "../instance.js";
import { pollUntil } from "../../test-helpers/pollUntil.js";
import { startBridgeHost, type RunningHost } from "./host.js";
import { FakeExtension, TEST_TOKEN as TOKEN } from "./host.testutil.js";
import { targetIdOfTab } from "./protocol.js";

let host: RunningHost | null = null;
let priorHumanInput: string | undefined;

async function hostWithPacing(): Promise<RunningHost> {
  priorHumanInput = process.env.CAST_BROWSER_HUMAN_INPUT;
  process.env.CAST_BROWSER_HUMAN_INPUT = "on";
  host = await startBridgeHost({ port: await freePort(), token: TOKEN });
  return host;
}

afterEach(async () => {
  await host?.close();
  host = null;
  if (priorHumanInput === undefined) delete process.env.CAST_BROWSER_HUMAN_INPUT;
  else process.env.CAST_BROWSER_HUMAN_INPUT = priorHumanInput;
});

const agentTab = (tabId: number, url: string) => ({ ...FakeExtension.tab(tabId, url), owned: true });

async function attach(port: number, tabId: number) {
  const conn = await CdpConnection.fromPort({ port, token: TOKEN });
  const { sessionId } = await conn.send<{ sessionId: string }>("Target.attachToTarget", { targetId: targetIdOfTab(tabId), flatten: true });
  return { conn, sessionId };
}

/** Answers the text-focus probe; everything else gets the fake's own reply. */
const focusProbe = (inField: () => boolean) => (method: string, params: any) =>
  method === "Runtime.evaluate" && params?.expression === TEXT_FOCUS_PROBE ? { result: { value: inField() } } : undefined;

describe("bridge host input to the human's Chrome", () => {
  test("typed text arrives as key presses, but a secret's insert stays one atomic insert with its flag stripped", async () => {
    const h = await hostWithPacing();
    const ext = await new FakeExtension([agentTab(7, "https://www.example.com/a")]).connect(h.port);
    const { conn, sessionId } = await attach(h.port, 7);
    const input = () => ext.seen.filter((m) => m.op === "cdp" && m.method.startsWith("Input."));
    ext.cdpResult = focusProbe(() => true);

    await conn.send("Input.insertText", { text: "Hi" }, sessionId);
    const typed = input();
    expect(typed.map((m) => m.method)).not.toContain("Input.insertText");
    expect(typed.filter((m) => m.params.type === "keyDown").map((m) => m.params.text).join("")).toBe("Hi");

    const before = input().length;
    await conn.send("Input.insertText", { text: "hunter2", [AS_SENT]: true }, sessionId);
    expect(input().slice(before).map((m) => [m.method, m.params])).toEqual([["Input.insertText", { text: "hunter2" }]]);
    conn.close();
  });

  test("text sent with no text field focused stays the insert it was, so it presses no shortcut or button", async () => {
    const h = await hostWithPacing();
    const ext = await new FakeExtension([agentTab(7, "https://www.example.com/a")]).connect(h.port);
    const { conn, sessionId } = await attach(h.port, 7);
    ext.cdpResult = focusProbe(() => false);
    await conn.send("Input.insertText", { text: "hi to you" }, sessionId);
    expect(ext.seen.filter((m) => m.op === "cdp" && m.method.startsWith("Input.")).map((m) => [m.method, m.params])).toEqual([["Input.insertText", { text: "hi to you" }]]);
    conn.close();
  });

  test("a person's own input from the live view reaches Chrome unchanged and at once", async () => {
    const h = await hostWithPacing();
    const ext = await new FakeExtension([agentTab(7, "https://www.example.com/a")]).connect(h.port);
    const { conn, sessionId } = await attach(h.port, 7);
    ext.cdpResult = focusProbe(() => true);
    const from = ext.seen.length;
    const mouse = (type: string, x: number) => ["Input.dispatchMouseEvent", { type, x, y: 50, button: "left" }] as const;
    const hand = [...Array.from({ length: 60 }, (_, i) => mouse("mouseMoved", i * 10)), mouse("mousePressed", 600), mouse("mouseReleased", 600),
      ["Input.insertText", { text: "pasted text" }] as const, ["Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", text: "\r" }] as const];
    await Promise.all(hand.map(([method, params]) => conn.send(method, { ...params, [AS_SENT]: true }, sessionId)));
    expect(ext.seen.slice(from).filter((m) => m.op === "cdp").map((m) => [m.method, m.params])).toEqual(hand.map((x) => [...x]));
    conn.close();
  });

  test("two texts and a key sent without waiting for replies land in order, each whole", async () => {
    const h = await hostWithPacing();
    const ext = await new FakeExtension([agentTab(7, "https://www.example.com/a")]).connect(h.port);
    const { conn, sessionId } = await attach(h.port, 7);
    ext.cdpResult = focusProbe(() => true);
    await Promise.all([
      conn.send("Input.insertText", { text: "ab " }, sessionId),
      conn.send("Input.insertText", { text: "é" }, sessionId),
      conn.send("Input.insertText", { text: "cd" }, sessionId),
      conn.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape" }, sessionId),
    ]);
    const landed = ext.seen.filter((m) => m.op === "cdp" && (m.method === "Input.insertText" || /KeyDown|keyDown/.test(m.params?.type)));
    expect(landed.map((m) => m.params.text ?? m.params.key)).toEqual(["a", "b", " ", "é", "c", "d", "Escape"]);
    conn.close();
  });

  test("a page opened in a new tab, and a reload, wait for and count toward their site's spacing", async () => {
    const h = await hostWithPacing();
    const ext = await new FakeExtension([agentTab(7, "https://www.spaced-tabs.com/a")]).connect(h.port);
    const { conn, sessionId } = await attach(h.port, 7);
    const spy = spyOn(humanInput, "beforeNavigate");
    // Holds each load until let go, so what reached Chrome shows whether it waited.
    let letGo = () => {};
    spy.mockImplementation(() => new Promise<void>((r) => (letGo = r)));
    try {
      for (const [method, params, session, url, reached] of [
        ["Target.createTarget", { url: "https://www.spaced-tabs.com/b" }, undefined, "https://www.spaced-tabs.com/b", (m: any) => m.op === "tabs.create"],
        ["Page.reload", {}, sessionId, "https://www.spaced-tabs.com/a", (m: any) => m.op === "cdp" && m.method === "Page.reload"],
        ["Page.navigate", { url: "https://www.spaced-tabs.com/c" }, sessionId, "https://www.spaced-tabs.com/c", (m: any) => m.op === "cdp" && m.method === "Page.navigate"],
      ] as const) {
        spy.mockClear();
        const done = conn.send(method, params, session);
        await pollUntil(() => spy.mock.calls.length > 0, `${method} asks for its slot`);
        expect(spy.mock.calls).toEqual([[url]]);
        expect(ext.seen.some(reached)).toBe(false);
        letGo();
        await done;
        expect(ext.seen.some(reached)).toBe(true);
      }
    } finally {
      spy.mockRestore();
      conn.close();
    }
  });

  test("a page load, on the tab's own site too, reaches Chrome as the Page.navigate it was, and Chrome's own answer comes back", async () => {
    const h = await hostWithPacing();
    const ext = await new FakeExtension([agentTab(7, "https://shop.example.net/a")]).connect(h.port);
    const answer = { frameId: "F", loaderId: "L2", errorText: "net::ERR_CONNECTION_REFUSED" };
    ext.cdpResult = (method) => (method === "Page.navigate" ? answer : undefined);
    const { conn, sessionId } = await attach(h.port, 7);
    const from = ext.seen.length;

    expect(await conn.send("Page.navigate", { url: "https://shop.example.net/s?k=milk" }, sessionId)).toEqual(answer);
    expect(ext.seen.slice(from).filter((m) => m.op === "cdp").map((m) => [m.method, m.params])).toEqual([["Page.navigate", { url: "https://shop.example.net/s?k=milk" }]]);
    conn.close();
  });
});
