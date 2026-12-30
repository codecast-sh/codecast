import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// A role's brief and charter are read through lib/roleDocs alone, which asks
// who is reading. A module that takes the id off the role and gets the row
// itself hands the text to whoever can see the role.
const ROOT = join(import.meta.dir, "..");
const HELPER = "lib/roleDocs.ts";
/** Reads the row an id names, straight off the role or through a variable named for it. */
const READS_ROW = /\bget\(\s*(?:[^()]*\.)?(?:brief|charter)_?(?:doc_?id|DocId)\b/i;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === "_generated" || e.name === "node_modules" ? [] : sources(join(dir, e.name)))
      : /\.ts$/.test(e.name) && !/\.(test|testkit|d)\.ts$/.test(e.name) ? [join(dir, e.name)] : []);
}

describe("a role's brief and charter have one reader", () => {
  test("the pattern sees the ways such a read is written", () => {
    for (const line of ["await ctx.db.get(role.brief_doc_id)", "ctx.db.get(role.charter_doc_id as Id<\"docs\">)", "ctx.db.get(role!.brief_doc_id!)", "db.get(briefDocId)"]) expect(READS_ROW.test(line)).toBe(true);
    for (const line of ["await ctx.db.get(role.anchor_id)", "doc_id: role.brief_doc_id ?? null", "getSnapshot(doc.id)"]) expect(READS_ROW.test(line)).toBe(false);
  });

  test("no other module gets the row itself", () => {
    const files = sources(ROOT);
    expect(files.length).toBeGreaterThan(300);
    const found = files.flatMap((f) => {
      const name = relative(ROOT, f);
      return name === HELPER ? [] : readFileSync(f, "utf8").split("\n").flatMap((l, i) => (READS_ROW.test(l) ? [`${name}:${i + 1}`] : []));
    });
    expect(found).toEqual([]);
  });

  test("the helper itself reads it, so the guard is not passing on nothing", () => {
    expect(readFileSync(join(ROOT, HELPER), "utf8")).toMatch(/role\.brief_doc_id : role\.charter_doc_id;\n\s*const doc = id \? await ctx\.db\.get\(id\)/);
  });

  test("a module that takes the words of earlier state lines asks whether a limit closed them", () => {
    // These read no words: the writer compares what the newest row serves, one drops old rows, one counts moments.
    const wordless = ["lib/threadStateWrite.ts", "priorityClassifierEval.ts", "threadStateEvents.ts"];
    const reading = sources(ROOT).filter((f) => /query\("thread_state_events"\)/.test(readFileSync(f, "utf8"))).map((f) => relative(ROOT, f)).sort();
    expect(reading.filter((f) => !wordless.includes(f))).toEqual(["priorityClassifier.ts", "priorityPassInputs.ts"]);
    for (const f of reading) if (!wordless.includes(f)) expect(readFileSync(join(ROOT, f), "utf8")).toContain("pinsAsRead(ctx)");
  });
});
