// Shift+Tab on a native session, through the real client and a socket that plays the host: which modes one press asks for.

import { afterEach, describe, expect, test } from "bun:test";
import * as net from "node:net";
import { makeBackend, useBackends, worlds } from "../test-helpers/sdkBackendWorld.js";
import { SdkHostClient } from "./client.js";
import { sdkHostPaths } from "./paths.js";
import { encodeFrame, frameReader, type ClientFrame, type SdkHostState } from "./protocol.js";
import { fakeWorld } from "./testing/harness.js";

useBackends();
const closers: Array<() => void> = [];
afterEach(() => { for (const close of closers.splice(0)) close(); });

type Answer = "takes" | "refuses" | "silent" | "drops";

/** A session in `mode` whose host answers each mode as `answers` says, and takes the ones it does not name. */
async function session(mode: string | null, answers: Record<string, Answer> = {}) {
  const world = fakeWorld(["text"]);
  worlds.push(world);
  const { backend } = makeBackend(world);
  const { sessionId } = world.spec();
  const asked: string[] = [];
  const state = () => ({ pid: process.pid, status: "idle", pending: [], init: mode && { permissionMode: mode } }) as unknown as SdkHostState;
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.on("data", frameReader<ClientFrame>((frame) => {
      if (frame.op === "hello") socket.write(encodeFrame({ type: "state", state: state() }));
      if (frame.op !== "set_permission_mode") return;
      asked.push(frame.mode);
      const answer = answers[frame.mode] ?? "takes";
      if (answer === "drops") socket.destroy();
      if (answer === "refuses") socket.write(encodeFrame({ type: "reply", id: frame.id, ok: false, error: `Cannot set permission mode to ${frame.mode}` }));
      if (answer !== "takes") return;
      mode = frame.mode;
      socket.write(encodeFrame({ type: "state", state: state() }) + encodeFrame({ type: "reply", id: frame.id, ok: true }));
    }));
  });
  const client = new SdkHostClient(sessionId, world.hostDir);
  await new Promise<void>((resolve) => server.listen(sdkHostPaths(sessionId, world.hostDir).socket, resolve));
  closers.push(() => { client.close(); server.close(); });
  const request = client.request.bind(client);
  client.request = (frame) => request(frame, 200);
  await client.connect();
  (backend as unknown as { live: Map<string, unknown> }).live.set("conv1", { client, prompts: new Map(), heard: true });
  const press = async (target?: string) => {
    const out = await backend.setPermissionMode("conv1", target);
    return "mode" in out ? out.mode : out.error;
  };
  const lap = async (presses: number) => {
    const seen: string[] = [];
    for (let i = 0; i < presses; i++) seen.push(await press());
    return seen;
  };
  return { press, lap, asked, mode: () => backend.permissionModeFor("conv1") };
}

describe("a native session's permission mode", () => {
  test("Shift+Tab goes round Claude Code's modes, auto included", async () => {
    expect(await (await session("default")).lap(5)).toEqual(["acceptEdits", "plan", "bypassPermissions", "auto", "default"]);
    // One that has not said its mode yet counts as default, and one outside the cycle starts it over.
    expect(await (await session(null)).press()).toBe("acceptEdits");
    expect(await (await session("dontAsk")).press()).toBe("default");
  });

  test("a mode Claude refuses is stepped over", async () => {
    expect(await (await session("default", { auto: "refuses" })).lap(4)).toEqual(["acceptEdits", "plan", "bypassPermissions", "default"]);
    expect(await (await session("default", { bypassPermissions: "refuses", auto: "refuses" })).lap(3)).toEqual(["acceptEdits", "plan", "default"]);
    const none = await session("default", { acceptEdits: "refuses", plan: "refuses", bypassPermissions: "refuses", auto: "refuses" });
    expect(await none.press()).toContain("did not change to auto: Cannot set permission mode to auto");
    expect(none.asked).toEqual(["acceptEdits", "plan", "bypassPermissions", "auto"]);
  });

  test("a mode the host does not answer ends the press: nothing after it is asked for, and the caller hears why", async () => {
    const silent = await session("default", { acceptEdits: "silent" });
    expect(await silent.press()).toContain("did not change to acceptEdits: host did not reply in time");
    expect(silent.asked).toEqual(["acceptEdits"]);
    expect(silent.mode()).toBe("default");

    const dropped = await session("default", { acceptEdits: "drops" });
    expect(await dropped.press()).toContain("did not change to acceptEdits: host connection closed");
    expect(dropped.asked).toEqual(["acceptEdits"]);

    // The same after a mode it did refuse.
    const later = await session("plan", { bypassPermissions: "refuses", auto: "silent" });
    expect(await later.press()).toContain("did not change to auto: host did not reply in time");
    expect(later.asked).toEqual(["bypassPermissions", "auto"]);
  });

  test("a named mode is the only one asked for", async () => {
    const s = await session("default", { auto: "refuses" });
    expect(await s.press("plan")).toBe("plan");
    expect(await s.press("auto")).toContain("did not change to auto");
    expect(s.asked).toEqual(["plan", "auto"]);
    expect(await makeBackend(worlds[0]!).backend.setPermissionMode("conv9")).toEqual({ error: "The Claude SDK session for conv9 is not running" });
  });
});
