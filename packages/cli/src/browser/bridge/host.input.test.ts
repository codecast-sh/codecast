/**
 * What the bridge host does to input and page loads on their way to the
 * human's Chrome (humanInput.ts, linkFollow.ts): text becomes key presses
 * unless it is a secret's atomic insert, and a load within the page's origin
 * goes as a link from the page.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { CdpConnection } from "../cdp.js";
import { ATOMIC_INSERT } from "../humanInput.js";
import { freePort } from "../instance.js";
import { startBridgeHost, type RunningHost } from "./host.js";
import { FakeExtension, TEST_TOKEN as TOKEN } from "./host.testutil.js";
import { followExpression } from "./linkFollow.js";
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

describe("bridge host input to the human's Chrome", () => {
  test("typed text arrives as key presses, but a secret's insert stays one atomic insert with its flag stripped", async () => {
    const h = await hostWithPacing();
    const ext = await new FakeExtension([agentTab(7, "https://www.example.com/a")]).connect(h.port);
    const { conn, sessionId } = await attach(h.port, 7);
    const input = () => ext.seen.filter((m) => m.op === "cdp" && m.method.startsWith("Input."));

    await conn.send("Input.insertText", { text: "Hi" }, sessionId);
    const typed = input();
    expect(typed.map((m) => m.method)).not.toContain("Input.insertText");
    expect(typed.filter((m) => m.params.type === "keyDown").map((m) => m.params.text).join("")).toBe("Hi");

    const before = input().length;
    await conn.send("Input.insertText", { text: "hunter2", [ATOMIC_INSERT]: true }, sessionId);
    expect(input().slice(before).map((m) => [m.method, m.params])).toEqual([["Input.insertText", { text: "hunter2" }]]);
    conn.close();
  });

  test("a load within the page's origin goes as a link from the page and answers with the new loader, or errorText for an error page", async () => {
    const h = await hostWithPacing();
    const ext = await new FakeExtension([agentTab(7, "https://shop.example.net/a")]).connect(h.port);
    let loader = "L1";
    let unreachable: string | undefined;
    ext.cdpResult = (method, params) => {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F", loaderId: loader, url: "https://shop.example.net/a", ...(unreachable ? { unreachableUrl: unreachable } : {}) } } };
      if (method === "Runtime.evaluate" && String(params?.expression).includes("location.assign(")) {
        setTimeout(() => (loader = `L${Number(loader.slice(1)) + 1}`), 30);
        return { result: { type: "string", value: "loading" } };
      }
      return undefined;
    };
    const { conn, sessionId } = await attach(h.port, 7);

    expect(await conn.send("Page.navigate", { url: "https://shop.example.net/s?k=milk" }, sessionId)).toEqual({ frameId: "F", loaderId: "L2" });
    const assign = ext.seen.find((m) => m.op === "cdp" && m.method === "Runtime.evaluate" && String(m.params.expression).includes("location.assign("))!;
    expect(assign.params).toMatchObject({ expression: followExpression("https://shop.example.net/s?k=milk"), userGesture: true });

    unreachable = "https://shop.example.net/down";
    expect(await conn.send("Page.navigate", { url: "https://shop.example.net/down" }, sessionId)).toEqual({ frameId: "F", loaderId: "L3", errorText: "net::ERR_FAILED" });
    // Another origin goes to Page.navigate as sent.
    expect((await conn.send<any>("Page.navigate", { url: "https://other.test/" }, sessionId)).echo.method).toBe("Page.navigate");
    conn.close();
  });
});
