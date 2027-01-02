// What the rules of code changes leave to one place each (docs/architecture/changes.md CH6 to CH14), read from the
// source: a second writer or a second reader of these would compile and pass until the day the two disagree.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
const FILES = new Map(["", "lib"].flatMap((dir) => readdirSync(join(import.meta.dir, dir))
  .filter((name) => name.endsWith(".ts") && !/\.(test|testkit|testing)\.ts$/.test(name))
  .map((name) => [dir ? `${dir}/${name}` : name, code(readFileSync(join(import.meta.dir, dir, name), "utf8"))] as const)));

/** The words of every call of `names` in a source, its brackets balanced. */
function callsOf(src: string, names: RegExp): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(names)) {
    let at = m.index! + m[0].length, depth = 1;
    for (; depth && at < src.length; at++) depth += src[at] === "(" ? 1 : src[at] === ")" ? -1 : 0;
    out.push(src.slice(m.index! + m[0].length, at - 1).replace(/\s+/g, " "));
  }
  return out;
}
const patches = (src: string) => callsOf(src, /\bdb\.patch\(|\bpatched\(/g);
const setsField = (field: string) => new RegExp(`[{,]\\s*${field}\\s*[:,}]`);
/** Where a file matches, each with what it says there. */
const where = (find: (src: string, file: string) => string[]) => [...FILES].flatMap(([file, src]) => find(src, file).map((said) => `${file}: ${said}`));
const files = (hits: string[]) => [...new Set(hits.map((h) => h.slice(0, h.indexOf(":"))))].sort();

/** A write on a change's own row, by the names its modules use for one. */
const onChange = (call: string) => /^(ctx, )?change(\._id)?,/.test(call);

describe("each rule of code changes has one home", () => {
  test("the readers of the source see what they look for", () => {
    expect(patches(`await ctx.db.patch(change._id, { workspace: key(a, b), updated_at: 1 });`)).toEqual(["change._id, { workspace: key(a, b), updated_at: 1 }"]);
    expect(setsField("workspace").test("change._id, { workspace: key }")).toBe(true);
    expect(setsField("branch").test("change._id, { ...at, branch }")).toBe(true);
    expect(setsField("branch").test("change._id, { default_branch: at }")).toBe(false);
    expect(where((src) => patches(src).filter(onChange)).length).toBeGreaterThan(5);
  });

  test("rule 14: nothing moves a change's readers", () => {
    expect(where((src) => patches(src).filter((call) => onChange(call) && setsField("workspace").test(call)))).toEqual([]);
  });

  test("rule 2: no run is given a change after it is made", () => {
    expect(where((src) => patches(src).filter((call) => /^run\w*\._id,/.test(call) && setsField("change_id").test(call)))).toEqual([]);
  });

  test("rule 4: one function writes a branch on a change that is there, and one moves it for a run at its start", () => {
    const writes = where((src) => patches(src).filter((call) => onChange(call) && setsField("branch").test(call)));
    expect(files(writes)).toEqual(["lib/codeChangeWrite.ts"]);
    expect(writes).toHaveLength(2);
    // The exception has one caller, which holds its conditions.
    expect(files(where((src) => callsOf(src, /(?<!function )\bmoveBranch\(/g)))).toEqual(["lib/runChange.ts"]);
    expect(FILES.get("lib/codeChangeWrite.ts")!.split("export async function takeBranch")[1]!.split("\n}\n")[0]).toContain("branch: at.branch");
  });

  test("rule 7: a start alone names a change's current run", () => {
    expect(files(where((src) => patches(src).filter((call) => setsField("current_run").test(call))))).toEqual(["lib/runChange.ts"]);
    // Read by the gate, by the start that waits for it, and to show it.
    expect(files(where((src) => [...src.matchAll(/\.current_run\b/g)].map((m) => m[0])))).toEqual(["lib/changeGate.ts", "lib/changeLock.ts", "lib/codeChangeDetail.ts", "lib/codeChangeRead.ts"]);
  });

  test("rule 8: every door to the default branch asks the gate, and none works it out", () => {
    const DOORS = ["orgLineMerge.ts", "changeApprovals.ts", "lib/changeLock.ts"];
    expect(files(where((src, file) => (file === "lib/changeGate.ts" ? [] : callsOf(src, /\bmayLand\(/g))))).toEqual([...DOORS].sort());
    for (const door of DOORS) expect(callsOf(FILES.get(door)!, /\b(?:overFor|looseRunRefusal)\(/g)).toEqual([]);
  });

  test("rule 14: one function says who may read a change", () => {
    const asked = where((src) => callsOf(src, /\bworkspaceGrantsAccess\(/g).filter((call) => /\bchange\.workspace$/.test(call)));
    expect(asked).toEqual(["lib/codeChangeRead.ts: ctx, userId, change.workspace"]);
  });
});
