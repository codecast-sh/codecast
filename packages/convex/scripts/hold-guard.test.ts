import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deploy, removeDeployTrees } from "./deployRun.testkit";
import { holdProblem } from "./hold-guard";

const PKG = join(import.meta.dir, "..");
const made: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "hold-guard-")); made.push(d); return d; };
afterAll(() => {
  removeDeployTrees();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

// A small backend with the hold, in the fewest lines that have its shape.
const SCHEMA = `const held = { data_sync_held: {} };\nexport default { tables: { data_files: {}, ...held } };\n`;
const HOLD = `
export const kept = (d) => /^records/i.test(d?.reserved_for ?? "");
export async function refuse(ctx, id) { if (id && kept(await ctx.db.get(id))) throw new Error("Paused"); }
export async function list(ctx, row) { await ctx.db.insert("data_sync_held", row); }
`;
const SYNC = `
import { refuse, list } from "./hold";
const mutation = (x) => x;
export const changes = mutation({ handler: async (ctx, args) => { await refuse(ctx, args.id); return ctx.db.rows; } });
export const commit = mutation({ handler: async (ctx, args) => { await refuse(ctx, args.id); if (!args.ok) throw new Error("no"); await list(ctx, args.row); } });
`;
const small = (over: Record<string, string> = {}) => ({ "schema.ts": SCHEMA, "hold.ts": HOLD, "dataSync.ts": SYNC, ...over });
async function judge(files: Record<string, string>): Promise<string | null> {
  const dir = tmp();
  for (const [f, text] of Object.entries(files)) { mkdirSync(join(dir, f, ".."), { recursive: true }); writeFileSync(join(dir, f), text); }
  return await holdProblem(dir);
}
/** `text` with `from` replaced; a `from` that is not there would make a test of nothing. */
const swap = (text: string, from: string | RegExp, to: string): string => {
  const next = text.replace(from, () => to);
  if (next === text) throw new Error(`nothing to replace: ${from}`);
  return next;
};

/** The backend of this checkout in a tree of its own, with some files changed. */
function real(edits: Record<string, (text: string) => string> = {}): Promise<string | null> {
  const dir = tmp();
  const functions = join(dir, "convex");
  cpSync(join(PKG, "convex"), functions, { recursive: true, filter: (f) => !/\.(test|testkit)\.tsx?$/.test(f) });
  symlinkSync(join(PKG, "node_modules"), join(dir, "node_modules"));
  for (const [f, edit] of Object.entries(edits)) writeFileSync(join(functions, f), edit(readFileSync(join(functions, f), "utf-8")));
  return holdProblem(functions);
}
const HOLD_FILE = "lib/dataSyncHold.ts";

describe("this checkout's backend", () => {
  test("carries the hold", async () => {
    expect(await real()).toBeNull();
  });

  test("still does with every helper renamed and the sentence reworded", async () => {
    const rename = (s: string) => ["refuseRecordsMachine", "holdVersion", "keepReplaced", "requireMover", "isRecordsReservation", "RECORDS_REFUSAL", "holdOf"]
      .reduce((t, n) => t.replaceAll(new RegExp(`\\b${n}\\b`, "g"), `${n}2`), s);
    expect(await real({
      "dataSync.ts": rename, [HOLD_FILE]: (s) => swap(rename(s), "Shared folders are paused", "Nothing is shared"),
      "deviceRouting.ts": rename,
    })).toBeNull();
  });

  test("is refused without the table, naming why it matters and whom to ask", async () => {
    const said = await real({ "schema.ts": (s) => swap(s, "...dataSyncTables", "...(({ data_sync_held, ...rest }) => rest)(dataSyncTables)") });
    expect(said).toContain("its schema has no table data_sync_held");
    expect(said).toContain("pass held deletions and changes on to every machine");
    expect(said).toContain("the infra lead role");
    expect(said).toContain("changes packages/convex/scripts/hold-guard.ts in the same commit");
    expect(said).not.toMatch(/commit (does not|writes)/);
  });

  test("is refused when nothing calls the refusal, though its helper is still there", async () => {
    const said = await real({ "dataSync.ts": (s) => swap(s, "  await refuseRecordsMachine(ctx, userId, boundDeviceId);", "  // await refuseRecordsMachine(ctx, userId, boundDeviceId);") });
    expect(said).toContain("commit does not refuse");
    expect(said).toContain("changes does not refuse");
  });

  test("is refused when nothing is written to the list", async () => {
    const said = await real({ [HOLD_FILE]: (s) => s.replaceAll(/insert\("data_sync_held"/g, `insert("data_files"`) });
    expect(said).toContain("commit writes nothing to data_sync_held");
    expect(said).not.toContain("does not refuse");
  });
});

describe("what counts as the hold", () => {
  test("the shapes a repair may take go through", async () => {
    expect(await judge(small())).toBeNull();
    const shapes: Record<string, Record<string, string>> = {
      "the refusal written in place": { "hold.ts": swap(HOLD, "if (id && kept(await ctx.db.get(id))) throw", `const d = await ctx.db.get(id); if (d.reserved_for.startsWith("records")) throw`) },
      "everyone else let go first": { "hold.ts": swap(HOLD, "if (id && kept(await ctx.db.get(id))) throw", "const d = await ctx.db.get(id); if (!kept(d)) return; throw") },
      "a function that only throws": { "hold.ts": swap(HOLD, `if (id && kept(await ctx.db.get(id))) throw new Error("Paused");`, "const is = kept(await ctx.db.get(id)); if (is) stop();") + `function stop() { throw new Error("Paused"); }\n` },
      "the answer handed to an assertion": { "hold.ts": swap(HOLD, `if (id && kept(await ctx.db.get(id))) throw new Error("Paused");`, "ensure(!kept(await ctx.db.get(id)));") + `function ensure(ok) { if (!ok) throw new Error("Paused"); }\n` },
      "names for the table and the purpose": { "hold.ts": `const LIST = "data_sync_held", FOR = "records";\n` + swap(swap(HOLD, `"data_sync_held"`, "LIST"), `/^records/i.test(d?.reserved_for ?? "")`, "d.reserved_for === FOR") },
      "a wrapper around both functions": { "dataSync.ts": swap(swap(swap(SYNC, "(x) => x", "(x) => ({ handler: async (ctx, args) => { await refuse(ctx, args.id); return await x.handler(ctx, args); } })"), "await refuse(ctx, args.id); return ctx.db.rows;", "return ctx.db.rows;"), "await refuse(ctx, args.id); if (!args.ok)", "if (!args.ok)") },
      "the functions moved to a file of their own": { "moved.ts": SYNC, "dataSync.ts": `export { commit, changes } from "./moved";\n` },
      "the reservation read in the shared package": {
        "hold.ts": `import { kept } from "@codecast/shared/kept";\n` + HOLD.replace(/export const kept.*\n/, ""),
        "node_modules/@codecast/shared/package.json": `{ "name": "@codecast/shared" }`, "node_modules/@codecast/shared/kept.ts": `export const kept = (d) => /^records/i.test(d.reserved_for);\n`,
      },
    };
    for (const [shape, files] of Object.entries(shapes)) expect([shape, await judge(small(files))]).toEqual([shape, null]);
  });

  test("a hold that is only talked about, or only lies there, does not", async () => {
    const comment = HOLD.replace(/^/gm, "// ");
    const none = `${comment}\nexport async function refuse() {}\nexport async function list() {}\n`;
    const all = await judge(small({ "hold.ts": none, "schema.ts": `// data_sync_held\nconst data_sync_held = {};\nexport default { tables: {} };\n` }));
    for (const gap of ["no table data_sync_held", "commit does not refuse", "changes does not refuse", "commit writes nothing"]) expect(all).toContain(gap);
    // The sentence and the names in a string are no hold either.
    expect(await judge(small({ "hold.ts": `${none}export const about = "refuses reserved_for records, inserts into data_sync_held";\n` }))).toContain("commit does not refuse");
    // One of the two functions without it is enough.
    const open = await judge(small({ "dataSync.ts": swap(SYNC, "await refuse(ctx, args.id); return ctx.db.rows;", "return ctx.db.rows;") }));
    expect(open).toContain("changes does not refuse");
    expect(open).not.toMatch(/commit (does not|writes)/);
    // A throw that has nothing to do with the reservation it reads.
    expect(await judge(small({ "hold.ts": swap(HOLD, "if (id && kept(await ctx.db.get(id))) throw", "const is = kept(await ctx.db.get(id)); if (!id) throw") }))).toContain("commit does not refuse");
    expect(await judge(small({ "hold.ts": swap(HOLD, "/^records/i", "/^off/i") }))).toContain("commit does not refuse");
  });

  test("a tree it cannot read is refused, saying what is wrong", async () => {
    expect(await judge(small({ "dataSync.ts": "export const commit = {" }))).toContain("its dataSync.ts cannot be bundled");
    expect(await judge({ "schema.ts": SCHEMA })).toContain("its dataSync.ts cannot be bundled");
    expect(await judge(small({ "schema.ts": `throw new Error("broken schema");` }))).toContain("cannot be loaded: broken schema");
    expect(await judge(small({ "dataSync.ts": "export const changes = 1;\n" }))).toContain("dataSync.ts exports no commit");
  });
});

describe("deploy.sh and the hold", () => {
  const files = (over: Record<string, string> = {}) => Object.fromEntries(Object.entries(small(over)).map(([f, text]) => [`packages/convex/convex/${f}`, text]));

  test("a tree with the hold is pushed, and was looked at twice", () => {
    const r = deploy("true", { files: files(), guarded: true });
    expect(r).toMatchObject({ code: 0, pushed: true });
    expect(r.ran).toEqual(["scripts/hold-guard.ts", "scripts/prod-diff.ts", "scripts/typecheck.ts", "scripts/hold-guard.ts"]);
  });

  test("a tree without the table, without the refusal, or with the hold in a comment is refused before anything else runs", () => {
    for (const over of [
      { "schema.ts": "export default { tables: {} };\n" },
      { "dataSync.ts": SYNC.replaceAll("await refuse(ctx, args.id);", "") },
      { "hold.ts": `${HOLD.replace(/^/gm, "// ")}\nexport async function refuse() {}\nexport async function list() {}\n` },
    ]) {
      const r = deploy("true", { files: files(over), guarded: true });
      expect(r).toMatchObject({ code: 1, pushed: false, checked: false, ran: ["scripts/hold-guard.ts"] });
      expect(r.stderr).toContain("the infra lead role");
    }
  });

  test("a tree that loses the hold while it typechecks is refused right before the push", () => {
    const r = deploy(`echo 'export default { tables: {} };' > "$WORK/packages/convex/convex/schema.ts"`, { files: files(), guarded: true });
    expect(r).toMatchObject({ code: 1, pushed: false, checked: true });
    expect(r.stderr).toContain("no table data_sync_held");
  });

  test("a check that cannot run refuses too", () => {
    const r = deploy("true", { files: { ...files(), "packages/convex/convex/schema.ts": "process.exit(7);\n" }, guarded: true });
    expect(r).toMatchObject({ code: 1, pushed: false, checked: false });
    expect(r.stderr).toContain("did not finish");
  });
});
