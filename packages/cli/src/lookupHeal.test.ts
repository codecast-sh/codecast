import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { freshProcessResolves, lookupCheckDue, lookupVerdict, LOOKUP_CHECK_EVERY_MS, LOOKUP_HEAL_COOLDOWN_MS, LOOKUP_OUTAGE_MS } from "./lookupHeal";
import { functionBlock } from "./test-helpers/sourceRegion.js";

const failure = (code: string, name = "Error") => Object.assign(new Error(code), { code, name });

test("only a failed lookup counts; a timeout says nothing, any other answer proves the lookup", () => {
  expect(lookupVerdict(failure("EAI_AGAIN"))).toBe("failed");
  expect(lookupVerdict(Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } }))).toBe("failed");
  expect(lookupVerdict(failure("ConnectionRefused"))).toBe("works");
  expect(lookupVerdict(undefined)).toBe("works"); // an HTTP error status
  expect(lookupVerdict(failure("23", "TimeoutError"))).toBe("unknown");
});

test("a look from a fresh process is due after five minutes, once in five minutes, and not within half an hour of a restart", () => {
  const due = (down: number, check = Infinity, heal = Infinity) => lookupCheckDue(down, check, heal);
  expect(due(0)).toBe(false);
  expect(due(LOOKUP_OUTAGE_MS - 1)).toBe(false);
  expect(due(LOOKUP_OUTAGE_MS)).toBe(true);
  expect(due(LOOKUP_OUTAGE_MS, LOOKUP_CHECK_EVERY_MS - 1)).toBe(false);
  expect(due(LOOKUP_OUTAGE_MS, Infinity, LOOKUP_HEAL_COOLDOWN_MS - 1)).toBe(false);
});

test("the fresh process has to answer with an address", async () => {
  expect(await freshProcessResolves("localhost")).toBe(true);
  expect(await freshProcessResolves("nothing.invalid")).toBe(false);
  expect(await freshProcessResolves("h", ["true"])).toBe(false); // dscacheutil without an answer exits 0
  expect(await freshProcessResolves("h", ["no-such-tool"])).toBe(false);
}, 30_000);

// daemon.ts holds the state this decides over, so its own source runs here over stubs.
describe("healLookups", () => {
  const source = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf-8");
  const run = async (over: Record<string, unknown>) => {
    const did: string[] = [];
    const deps: Record<string, unknown> = {
      selfHealing: false, lastLookupCheckAt: 0, skipRespawn: false,
      readConfig: () => ({ convex_url: "https://x.convex.cloud" }), lookupOutage: { downFor: () => LOOKUP_OUTAGE_MS },
      lookupCheckDue, readDaemonState: () => ({}), closedOff: () => null,
      freshProcessResolves: async (host: string) => { did.push(`child ${host}`); return true; },
      restartWaitsForSends: () => false, log: () => {}, logLifecycle: (event: string) => did.push(event),
      saveDaemonState: () => did.push("saved"), persistLogQueue: () => {}, process: { exit: () => { did.push("exit"); throw new Error("exit"); } },
      plannedRestart: async () => { did.push("restart"); }, ...over,
    };
    const js = new Bun.Transpiler({ loader: "ts" }).transformSync(functionBlock(source, "healLookups").text);
    await new Function(...Object.keys(deps), `${js}\nreturn healLookups();`)(...Object.values(deps)).catch((e: Error) => { if (e.message !== "exit") throw e; });
    return did;
  };
  test("restarts when a fresh process finds the host this one cannot", async () => {
    expect(await run({})).toEqual(["child x.convex.site", "self_heal_restart", "saved", "restart"]);
  });
  test("an offline machine keeps its daemon", async () => {
    expect(await run({ freshProcessResolves: async () => false })).toEqual([]);
  });
  test("starts no child before the five minutes, nor soon after a restart", async () => {
    expect(await run({ lookupOutage: { downFor: () => LOOKUP_OUTAGE_MS - 1 } })).toEqual([]);
    expect(await run({ readDaemonState: () => ({ lastSelfHealRestart: Date.now() - 60_000 }) })).toEqual([]);
  });
  test("waits for a deploy's Send", async () => {
    expect(await run({ restartWaitsForSends: () => true })).toEqual(["child x.convex.site"]);
  });
  test("in a sandbox without a network it leaves and starts no successor there", async () => {
    expect(await run({ closedOff: () => "network" })).toEqual(["self_heal_restart", "saved", "exit"]);
  });
});
