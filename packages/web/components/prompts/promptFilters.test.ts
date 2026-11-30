import { expect, test } from "bun:test";
import type { PromptRow } from "../../hooks/useSyncPrompts";
import { columnsOf, facetCounts, filterParams, filterRows, readFilters, runsOf } from "./promptFilters";

const row = (id: string, user: string, conv: string, ts: number, extra: Partial<PromptRow> = {}): PromptRow => ({
  _id: `ps:${id}`, team_id: "t" as any, date: "2026-11-27", user_id: user as any, conversation_id: conv as any,
  session_title: `Session ${conv}`, message_id: id as any, timestamp: ts, words: 2, text: `prompt ${id}`, clipped: false, ...extra,
});

const at = (q: string) => new URLSearchParams(q);

test("a bare address shows everything with the Session and Priority chips; defaults encode as nothing", () => {
  const f = readFilters(at(""));
  expect(f).toEqual({ people: [], projects: [], hideTaps: false, cols: "prompts", newestFirst: false, show: ["session", "priority"] });
  expect(Object.values(filterParams(f)).every((v) => v === null)).toBe(true);
  expect(readFilters(at("show=none")).show).toEqual([]);
  expect(filterParams({ ...f, show: [] }).show).toBe("none");
});

test("filters round-trip through the address", () => {
  const f = { people: ["u1", "u2"], projects: ["codecast"], hideTaps: true, cols: "words" as const, newestFirst: true, show: ["branch" as const, "task" as const] };
  const params = filterParams(f);
  const back = readFilters(at(new URLSearchParams(Object.entries(params).filter(([, v]) => v !== null) as [string, string][]).toString()));
  expect(back).toEqual({ ...f, show: ["task", "branch"] });
});

test("filters keep the picked people and projects, drop tapped answers, and match the search on text or session title", () => {
  const rows = [
    row("a", "u1", "c1", 1, { project: "codecast" }),
    row("b", "u2", "c2", 2, { project: "union" }),
    row("c", "u1", "c1", 3, { project: "codecast", decision: { question: "q", picked: true } }),
    row("d", "u1", "c3", 4, { project: "union", text: "Fix the SYNC race" }),
  ];
  const f = readFilters(at(""));
  expect(filterRows(rows, { ...f, people: ["u1"] }, "").map((r) => r.text)).toEqual(["prompt a", "prompt c", "Fix the SYNC race"]);
  expect(filterRows(rows, { ...f, projects: ["union"] }, "").map((r) => r._id)).toEqual(["ps:b", "ps:d"]);
  expect(filterRows(rows, { ...f, hideTaps: true }, "").map((r) => r._id)).toEqual(["ps:a", "ps:b", "ps:d"]);
  expect(filterRows(rows, f, " sync ").map((r) => r._id)).toEqual(["ps:d"]);
  expect(filterRows(rows, f, "session c2").map((r) => r._id)).toEqual(["ps:b"]);
  // A facet's counts ignore that facet's own pick, so the other options still say what they would list.
  const counts = facetCounts(rows, { ...f, people: ["u1"], projects: ["union"] }, "");
  expect(Object.fromEntries(counts.people)).toEqual({ u1: 1, u2: 1 });
  expect(Object.fromEntries(counts.projects)).toEqual({ codecast: 2, union: 1 });
});

test("prompts in a row to one session form one run; a return to it later starts another", () => {
  const runs = runsOf([row("a", "u", "c1", 1), row("b", "u", "c1", 2), row("c", "u", "c2", 3), row("d", "u", "c1", 4)]);
  expect(runs.map((r) => [r.conversation_id, r.rows.length])).toEqual([["c1", 2], ["c2", 1], ["c1", 1]]);
});

test("columns put the viewer first, then sort by the chosen order; prompts run oldest or newest first", () => {
  const rows = [
    row("a", "me", "c", 50), row("b", "zed", "c", 10, { words: 100 }), row("c", "amy", "c", 20), row("d", "amy", "c", 30),
  ];
  const names: Record<string, string> = { me: "Me", zed: "Zed", amy: "Amy" };
  const cols = (c: "prompts" | "words" | "name" | "first", newestFirst = false) =>
    columnsOf(rows, (id) => id, (p) => names[p ?? ""] ?? "", "me", { cols: c, newestFirst });
  expect(cols("prompts").map((c) => c.userId)).toEqual(["me", "amy", "zed"]);
  expect(cols("words").map((c) => c.userId)).toEqual(["me", "zed", "amy"]);
  expect(cols("name").map((c) => c.userId)).toEqual(["me", "amy", "zed"]);
  expect(cols("first").map((c) => c.userId)).toEqual(["me", "zed", "amy"]);
  expect(cols("prompts", true)[1].rows.map((r) => r._id)).toEqual(["ps:d", "ps:c"]);
});
