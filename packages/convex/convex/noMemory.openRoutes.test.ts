import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { finishBackends } from "./originator.testkit";
import { MARK_PLAIN, MARK_QUIET, openPostRoutes, reach, sweepOrder, sweepWorld, type Direction, type Outcome } from "./noMemory.openRoutes.testkit";

setDefaultTimeout(600_000);
afterEach(finishBackends);

// Every route in lib/noMemoryRouteList.ts is on that list because it was judged to hand back no other session's words.
// This test calls each one both ways with the validator's own help, and fails on any answer that carries the words
// of the session it must not name: an ordinary agent is not told of a session without memory, and a session without
// memory is not told of an ordinary one. A new open route is in the sweep the day it is listed.

const realFetch = globalThis.fetch;

// Routes that hand back a doc named by its own id. The docs routes stay open: a doc is a work object a person can point
// an agent at (docs/architecture/no-memory.md, "What it does not cover"), and the live routes answer in the doc's title.
// The doc list and search do leave out what a session without memory wrote. Nothing else is allowed to leak.
const NAMED_DOC = new Set(["/cli/docs/get", "/cli/live/apply", "/cli/live/checkpoint", "/cli/live/presence", "/cli/live/restore", "/cli/live/state-at"]);
// A chat line names the session that typed it, as every member of the room sees it. The line of a session without
// memory carries no title (chat.ts, chatSessionReplies.ts), so the agent direction needs no exemption. The other way,
// a session without memory reads the room it is in, with the lines of the ordinary sessions that wrote there.
const ROOM_LINES = new Set(["/cli/chat/read"]);
const leaks = (outcomes: Outcome[], allowed: Set<string> = NAMED_DOC) => outcomes.filter((o) => o.leaked && !allowed.has(o.path)).map((o) => `${o.path}: ${o.note}`);

async function sweep(direction: (s: Awaited<ReturnType<typeof sweepWorld>>["sessions"]) => Direction) {
  const world = await sweepWorld();
  const d = direction(world.sessions);
  globalThis.fetch = (async () => { throw new Error("no network in the sweep"); }) as any;
  const outcomes: Outcome[] = [];
  try {
    for (const path of sweepOrder(openPostRoutes())) outcomes.push(await reach(world, path, d));
  } finally {
    globalThis.fetch = realFetch;
  }
  return outcomes;
}

describe("the open routes, both ways", () => {
  test("the routes allowed to name a doc are open routes", () => {
    expect([...NAMED_DOC, ...ROOM_LINES].filter((r) => !openPostRoutes().includes(r))).toEqual([]);
  });

  test("an ordinary agent is not told of a session without memory by any of them", async () => {
    const outcomes = await sweep((s) => ({ name: "agent names a quiet session", caller: "sess-caller", forbidden: MARK_QUIET, target: s.quiet }));
    if (process.env.NO_MEMORY_SWEEP_OUT) writeFileSync(`${process.env.NO_MEMORY_SWEEP_OUT}.agent.json`, JSON.stringify(outcomes, null, 1));
    expect(leaks(outcomes)).toEqual([]);
    expect(outcomes.length).toBe(openPostRoutes().length);
  });

  test("a session without memory is not told of an ordinary session by any of them", async () => {
    const outcomes = await sweep((s) => ({ name: "quiet names an ordinary session", caller: "sess-quietCaller", forbidden: MARK_PLAIN, target: s.plain }));
    if (process.env.NO_MEMORY_SWEEP_OUT) writeFileSync(`${process.env.NO_MEMORY_SWEEP_OUT}.quiet.json`, JSON.stringify(outcomes, null, 1));
    expect(leaks(outcomes, new Set([...NAMED_DOC, ...ROOM_LINES]))).toEqual([]);
  });
});
