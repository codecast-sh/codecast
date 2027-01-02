import { describe, expect, test } from "bun:test";
import { RuntimeDriverRegistry, type RuntimeDriver } from "./driver.js";
import { fencedStartRefusal } from "../noMemoryLaunch.js";
import type { RuntimeStartRequest } from "./types.js";

const request = { operationId: "op1", target: { conversationId: "conv-fenced" } } as unknown as RuntimeStartRequest;

function driver(started: string[]): RuntimeDriver {
  return {
    id: "fake", transport: "app-server" as RuntimeDriver["transport"], supportedAgents: new Set(["codex" as const]), capabilities: [],
    start: async (r) => { started.push(r.operationId); return { state: "started", handle: { id: "h1" } as never }; },
    adopt: async () => ({ state: "missing" }), deliver: async () => ({}) as never, stop: async () => {}, quarantine: async () => {},
  };
}

describe("a guarded start", () => {
  test("starts the runtime when the check has nothing against it", async () => {
    const started: string[] = [];
    const registry = new RuntimeDriverRegistry([driver(started)]).guardStarts(async () => undefined);
    const result = await registry.resolve("codex", "app-server" as never).start(request);
    expect(result.state).toBe("started");
    expect(started).toEqual(["op1"]);
  });

  test("fails before any effect when the check names a failure, and the driver is never asked", async () => {
    const started: string[] = [];
    const registry = new RuntimeDriverRegistry([driver(started)]).guardStarts(async () => ({ code: "NO", message: "no" }));
    const guarded = registry.resolve("codex", "app-server" as never);
    expect(await guarded.start(request)).toEqual({ state: "failed-before-effect", failure: { code: "NO", message: "no" } });
    expect(started).toEqual([]);
    expect((await guarded.adopt({} as never)).state).toBe("missing");
  });

  test("the fenced runtime's check refuses a session without memory", async () => {
    const started: string[] = [];
    const server = { getProjectInfo: async () => ({ no_memory: true }) };
    const registry = new RuntimeDriverRegistry([driver(started)]).guardStarts((r) => fencedStartRefusal(server, r.target.conversationId, () => {}));
    const result = await registry.resolve("codex", "app-server" as never).start(request);
    expect(result).toMatchObject({ state: "failed-before-effect", failure: { code: "NO_MEMORY_UNSUPPORTED" } });
    expect(started).toEqual([]);
  });
});
