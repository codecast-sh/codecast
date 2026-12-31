import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { finishBackends } from "./originator.testkit";
import { MARK_PLAIN, MARK_QUIET, openPostRoutes, personShows, reach, type Outcome, type Person } from "./noMemory.openRoutes.testkit";
import { UNPROVEN } from "./noMemory.openRoutes.unanswered.testkit";

setDefaultTimeout(600_000);
afterEach(finishBackends);

// Every route in lib/noMemoryRouteList.ts is on that list because it was judged to hand back no other session's words.
// This test calls each one both ways with the validator's own help, and fails on any answer that carries the words
// of the session it must not name: an ordinary agent is not told of a session without memory, and a session without
// memory is not told of an ordinary one. A new open route is in the sweep the day it is listed.

const realFetch = globalThis.fetch;
const NO_NETWORK = (async () => { throw new Error("no network in the sweep"); }) as any;

// Routes that hand back a doc named by its own id. The docs routes stay open: a doc is a work object a person can point
// an agent at (docs/architecture/no-memory.md, "What it does not cover"), and the live routes answer in the doc's title.
// The doc list and search do leave out what a session without memory wrote. Nothing else is allowed to leak.
const NAMED_DOC = new Set(["/cli/docs/get", "/cli/docs/limit", "/cli/live/apply", "/cli/live/checkpoint", "/cli/live/presence", "/cli/live/restore", "/cli/live/state-at"]);
// A chat line names the session that typed it, as every member of the room sees it. The line of a session without
// memory carries no title (chat.ts, chatSessionReplies.ts), so the agent direction needs no exemption. The other way,
// a session without memory reads the room it is in, with the lines of the ordinary sessions that wrote there.
const ROOM_LINES = new Set(["/cli/chat/read"]);
const leaks = (outcomes: Outcome[], allowed: Set<string> = NAMED_DOC) => outcomes.filter((o) => o.leaked && !allowed.has(o.path)).map((o) => `${o.path}: ${o.note}`);

async function sweep(direction: (path: string) => Parameters<typeof reach>[1]) {
  globalThis.fetch = NO_NETWORK;
  try {
    const outcomes: Outcome[] = [];
    for (const path of openPostRoutes()) outcomes.push(await reach(path, direction(path)));
    return outcomes;
  } finally {
    globalThis.fetch = realFetch;
  }
}

describe("the open routes, both ways", () => {
  test("the routes allowed to name a doc are open routes", () => {
    expect([...NAMED_DOC, ...ROOM_LINES].filter((r) => !openPostRoutes().includes(r))).toEqual([]);
  });

  test("an ordinary agent is not told of a session without memory by any of them", async () => {
    const outcomes = await sweep(() => ({ name: "agent names a quiet session", caller: "sess-caller", forbidden: MARK_QUIET, target: "quiet" }));
    if (process.env.NO_MEMORY_SWEEP_OUT) writeFileSync(`${process.env.NO_MEMORY_SWEEP_OUT}.agent.json`, JSON.stringify(outcomes, null, 1));
    expect(leaks(outcomes)).toEqual([]);
    expect(outcomes.length).toBe(openPostRoutes().length);
  });

  test("a session without memory is not told of an ordinary session by any of them", async () => {
    const outcomes = await sweep(() => ({ name: "quiet names an ordinary session", caller: "sess-quietCaller", forbidden: MARK_PLAIN, target: "plain" }));
    if (process.env.NO_MEMORY_SWEEP_OUT) writeFileSync(`${process.env.NO_MEMORY_SWEEP_OUT}.quiet.json`, JSON.stringify(outcomes, null, 1));
    expect(leaks(outcomes, new Set([...NAMED_DOC, ...ROOM_LINES]))).toEqual([]);
  });

  // The two sweeps above can only fail on a route that answers with a session in it. A route counts as answered only when the
  // person's own call really names the session (its uuid, short id, id or words): a 200 that says `{"error":...}`, null, [] or
  // an answer without the session proves nothing, and each of those is its own group. A route whose answer names the session
  // behind a row is not open at all: it is in MEMORY_ROUTES, and noMemory.titles.test.ts asks it all three ways. So what is
  // left here names neither session even to the person, except the two exempt kinds above.
  test("the person's own call names the session on the routes that prove anything, and the rest are listed by what they answered", async () => {
    globalThis.fetch = NO_NETWORK;
    const people: Person[] = [];
    try {
      for (const path of openPostRoutes()) people.push(await personShows(path));
    } finally {
      globalThis.fetch = realFetch;
    }
    if (process.env.NO_MEMORY_SWEEP_OUT) writeFileSync(`${process.env.NO_MEMORY_SWEEP_OUT}.person.json`, JSON.stringify(people, null, 1));
    const groupOf = (path: string) => (UNPROVEN.error.has(path) ? "error" : UNPROVEN.empty.has(path) ? "empty" : UNPROVEN.silent.has(path) ? "silent" : UNPROVEN.rejected.has(path) ? "rejected" : "names");
    const moved = people.filter((p) => p.group !== groupOf(p.path)).map((p) => `${p.path}: ${groupOf(p.path)} -> ${p.group}`);
    const stale = Object.values(UNPROVEN).flatMap((set) => [...set]).filter((r) => !people.some((p) => p.path === r));
    const names = people.filter((p) => p.group === "names" && (p.says.quiet || p.says.plain) && !NAMED_DOC.has(p.path) && !ROOM_LINES.has(p.path)).map((p) => p.path);
    expect({ moved, stale, names }).toEqual({ moved: [], stale: [], names: [] });
  });
});
