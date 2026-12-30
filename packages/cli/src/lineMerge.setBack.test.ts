import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { contentsHeld, defaultExec, mergeBranch, undoneChanges, type Exec } from "./lineMerge";
import { gitRepo } from "./lineMerge.testkit";

// The set-back check (undoneChanges): a landing that would put main's files back to what they were.

// ct-116574: deleting a backfill 4a5ade60a had added also took its two lines out of Convex's generated api.d.ts, which
// set that file back to its exact earlier content, and Land refused the change three times.
describe("a Convex module that landed recently, with its lines in the generated api.d.ts", () => {
  const API = "convex/_generated/api.d.ts";
  const moduleFile = (name: string) => `convex/${name}.ts`;
  const api = (names: string[], header = "/* eslint-disable */") => [header,
    ...names.map((n) => `import type * as ${n.replace("/", "_")} from "../${n}.js";`),
    "declare const fullApi: ApiFromModules<{",
    ...names.map((n) => `  ${n.includes("/") ? `"${n}"` : n}: typeof ${n.replace("/", "_")};`),
    "}>;", ""].join("\n");
  type Files = Record<string, string | null>;
  /** `files` (null deletes) as one commit in `work`. */
  const change = (r: ReturnType<typeof gitRepo>, files: Files, message: string) => {
    for (const [file, text] of Object.entries(files)) {
      if (text === null) { r.git(r.work, "rm", "-q", file); continue; }
      mkdirSync(dirname(join(r.work, file)), { recursive: true });
      writeFileSync(join(r.work, file), text);
      r.git(r.work, "add", file);
    }
    r.git(r.work, "commit", "-q", "-m", message);
    return r.git(r.work, "rev-parse", "HEAD");
  };
  const land = (r: ReturnType<typeof gitRepo>, files: Files, message: string) => {
    const sha = change(r, files, message);
    r.git(r.work, "push", "-q", "origin", "HEAD:main");
    return sha;
  };
  /** Everything on `b` as one commit on the default branch's head, its tree as it was: what a stale tree lands. */
  const squashOntoMain = (r: ReturnType<typeof gitRepo>) => {
    r.git(r.work, "fetch", "-q", "origin");
    r.git(r.work, "reset", "-q", "--soft", "origin/main");
    r.git(r.work, "commit", "-q", "-m", "fix: b, squashed");
  };
  const merge = (r: ReturnType<typeof gitRepo>) => {
    r.git(r.work, "push", "-q", "-f", "origin", "b");
    return mergeBranch({ cwd: r.work, branch: "b", into: "main", pr_url: null });
  };
  const expectHeld = (r: ReturnType<typeof gitRepo>, ...named: string[]) => {
    const main = r.git(r.origin, "rev-parse", "main");
    const out = merge(r);
    expect(out.kind).toBe("left");
    for (const n of named) expect(out.kind === "left" ? out.reason : "").toContain(n);
    expect(r.git(r.origin, "rev-parse", "main")).toBe(main);
  };
  /** Main holds `users`; `b` starts here unless a test lands more first. */
  const withApi = () => {
    const r = gitRepo();
    land(r, { [moduleFile("users")]: "users\n", [API]: api(["users"]) }, "add users");
    return r;
  };
  const branch = (r: ReturnType<typeof gitRepo>) => r.git(r.work, "checkout", "-q", "-b", "b");
  const onMain = (r: ReturnType<typeof gitRepo>) => r.git(r.work, "checkout", "-q", "-B", "side", "origin/main");

  test("a branch that deletes the modules and only their generated lines lands", () => {
    const r = withApi();
    try {
      land(r, { [moduleFile("backfill")]: "backfill\n", [moduleFile("lib/walk")]: "walk\n", [API]: api(["backfill", "users", "lib/walk"]), "docs.md": "docs\n" }, "add backfill");
      branch(r);
      change(r, { [moduleFile("backfill")]: null, [moduleFile("lib/walk")]: null, [API]: api(["users"]) }, "backfill is done");
      expect(merge(r).kind).toBe("merged");
      expect(r.git(r.origin, "ls-tree", "-r", "--name-only", "main").split("\n")).toEqual(["a.txt", API, moduleFile("users"), "docs.md"]);
    } finally { r.done(); }
  });

  test("a stale tree that drops someone else's module and its generated lines is held, whether its commits are read or squashed away", () => {
    const r = withApi();
    try {
      branch(r);
      const head = change(r, { "b.txt": "fix\n" }, "fix: b");
      onMain(r);
      const theirs = land(r, { [moduleFile("theirs")]: "theirs\n", [API]: api(["theirs", "users"]) }, "add theirs");
      r.git(r.work, "checkout", "-q", "b");
      squashOntoMain(r);
      const landing = r.git(r.work, "rev-parse", "HEAD");
      const held = [{ file: API, commit: theirs }, { file: moduleFile("theirs"), commit: theirs }];
      expect(undoneChanges(defaultExec, r.work, theirs, landing, { head })).toEqual(held);
      expect(undoneChanges(defaultExec, r.work, theirs, landing)).toEqual(held);
      expectHeld(r, `${API} from `, `${moduleFile("theirs")} from `);
    } finally { r.done(); }
  });

  test("a stale tree is read against what main's merges brought in, in one git command a file", () => {
    const r = withApi();
    try {
      const names = ["docs/naïve plan.md", "one.md", "two.md", "three.md"];
      land(r, Object.fromEntries(names.map((n) => [n, "old\n"])), "add the docs");
      const stale = r.git(r.work, "rev-parse", "HEAD^{tree}");
      branch(r);
      change(r, Object.fromEntries(names.map((n) => [n, "new\n"])), "rewrite the docs");
      onMain(r);
      land(r, { "other.md": "other\n" }, "add other");
      r.git(r.work, "merge", "-q", "--no-ff", "-m", "merge the rewrite", "b");
      const theirs = r.git(r.work, "rev-parse", "HEAD"), rewrite = r.git(r.work, "rev-parse", "HEAD^2");
      const landing = r.git(r.work, "commit-tree", stale, "-p", theirs, "-m", "fix: b");
      let ran = 0;
      const counted: Exec = (...a) => { ran++; return defaultExec(...a); };
      const undone = undoneChanges(counted, r.work, theirs, landing);
      expect(undone.map((u) => u.file).sort()).toEqual([...names, "other.md"].sort());
      for (const u of undone.filter((u) => u.file !== "other.md")) expect(u.commit).toBe(rewrite);
      expect(ran).toBeLessThan(names.length + 10);
    } finally { r.done(); }
  });

  test("a branch that deletes a file main added lately lands, whatever letters its name has", () => {
    const r = withApi();
    try {
      land(r, { "docs/naïve.md": "naïve\n", " spaced.md": "spaced\n" }, "add the docs");
      const onto = r.git(r.work, "rev-parse", "HEAD");
      branch(r);
      const landing = change(r, { "docs/naïve.md": null, " spaced.md": null }, "the docs are done");
      expect(undoneChanges(defaultExec, r.work, onto, landing)).toEqual([]);
      expect(merge(r).kind).toBe("merged");
    } finally { r.done(); }
  });

  test("a stale tree that puts a file back where main now has a directory is held", () => {
    const r = withApi();
    try {
      land(r, { doc: "one page\n" }, "add doc");
      const stale = r.git(r.work, "rev-parse", "HEAD^{tree}");
      change(r, { doc: null }, "doc moves");
      const page = land(r, { "doc/page": "its page\n" }, "doc is a directory");
      const moved = r.git(r.work, "rev-parse", "HEAD~1");
      const landing = r.git(r.work, "commit-tree", stale, "-p", page, "-m", "fix: b");
      expect(undoneChanges(defaultExec, r.work, page, landing)).toEqual([{ file: "doc", commit: moved }, { file: "doc/page", commit: page }]);
    } finally { r.done(); }
  });

  test("a stale tree is held when one commit of main's made the file a directory", () => {
    const r = withApi();
    try {
      land(r, { doc: "one page\n" }, "add doc");
      const stale = r.git(r.work, "rev-parse", "HEAD^{tree}");
      r.git(r.work, "rm", "-q", "doc");
      const page = land(r, { "doc/page": "its page\n" }, "doc is a directory");
      const landing = r.git(r.work, "commit-tree", stale, "-p", page, "-m", "fix: b");
      expect(undoneChanges(defaultExec, r.work, page, landing)).toEqual([{ file: "doc", commit: page }, { file: "doc/page", commit: page }]);
    } finally { r.done(); }
  });

  test("a landing that keeps main's other work is held with both files named when the branch's own commits never deleted the module", () => {
    const r = withApi();
    try {
      branch(r);
      const head = change(r, { "b.txt": "fix\n" }, "fix: b");
      onMain(r);
      const theirs = land(r, { [moduleFile("theirs")]: "theirs\n", [API]: api(["theirs", "users"]), "docs.md": "docs\n" }, "add theirs");
      const landing = change(r, { [moduleFile("theirs")]: null, [API]: api(["users"]), "b.txt": "fix\n" }, "fix: b, landed");
      expect(undoneChanges(defaultExec, r.work, theirs, landing, { head })).toEqual([{ file: API, commit: theirs }, { file: moduleFile("theirs"), commit: theirs }]);
    } finally { r.done(); }
  });

  test("a branch that deletes its own module is held when its generated file also loses another module's lines", () => {
    const r = withApi();
    try {
      land(r, { [moduleFile("backfill")]: "backfill\n", [API]: api(["backfill", "users"]), "docs.md": "docs\n" }, "add backfill");
      land(r, { [moduleFile("theirs")]: "theirs\n", [API]: api(["backfill", "theirs", "users"]), "docs.md": "docs\nmore\n" }, "add theirs");
      branch(r);
      change(r, { [moduleFile("backfill")]: null, [API]: api(["users"]) }, "backfill is done");
      expectHeld(r, `${API} from `);
    } finally { r.done(); }
  });

  test("the same, where the stale tree drops the other module's file too", () => {
    const r = withApi();
    try {
      land(r, { [moduleFile("backfill")]: "backfill\n", [API]: api(["backfill", "users"]), "docs.md": "docs\n" }, "add backfill");
      branch(r);
      change(r, { [moduleFile("backfill")]: null, [API]: api(["users"]) }, "backfill is done");
      onMain(r);
      land(r, { [moduleFile("theirs")]: "theirs\n", [API]: api(["backfill", "theirs", "users"]) }, "add theirs");
      r.git(r.work, "checkout", "-q", "b");
      squashOntoMain(r);
      expectHeld(r, `${API} from `, `${moduleFile("theirs")} from `);
    } finally { r.done(); }
  });

  test("a stale tree that deletes its own module and drops a file main added since is held", () => {
    const r = withApi();
    try {
      land(r, { [moduleFile("backfill")]: "backfill\n", [API]: api(["backfill", "users"]), "docs.md": "docs\n" }, "add backfill");
      branch(r);
      change(r, { [moduleFile("backfill")]: null, [API]: api(["users"]) }, "backfill is done");
      onMain(r);
      land(r, { "notes.md": "notes\n" }, "add notes");
      r.git(r.work, "checkout", "-q", "b");
      squashOntoMain(r);
      expectHeld(r, `${API} from `, "notes.md from ");
    } finally { r.done(); }
  });

  test("a generated file with any other change set back is held, though the branch deleted the module", () => {
    const r = withApi();
    try {
      land(r, { [moduleFile("backfill")]: "backfill\n", [API]: api(["backfill", "users"], "/* eslint-disable */ // codegen 2"), "docs.md": "docs\n" }, "add backfill, new codegen");
      branch(r);
      change(r, { [moduleFile("backfill")]: null, [API]: api(["users"]) }, "backfill is done");
      expectHeld(r, `${API} from `);
    } finally { r.done(); }
  });
});

// Asked file by file, the history of a batch's files held the landing line for eight minutes (2026-12-30).
test("a change of many files reads main's history once, asks after only the files main held before, and names the one set back", () => {
  const r = gitRepo();
  try {
    const FILES = Array.from({ length: 12 }, (_, i) => `f${i}.txt`);
    for (const f of FILES) writeFileSync(join(r.work, f), `${f} first\n`);
    r.git(r.work, "add", ".");
    r.git(r.work, "commit", "-q", "-m", "files");
    r.commit("f3.txt", "f3.txt second\n", "main's own change");
    const onto = r.git(r.work, "rev-parse", "HEAD");
    const land = (stale: boolean) => {
      r.git(r.work, "checkout", "-q", "--detach", onto);
      for (const f of FILES) writeFileSync(join(r.work, f), stale && f === "f3.txt" ? "f3.txt first\n" : `${f} landed\n`);
      r.git(r.work, "commit", "-qam", "the change");
      return r.git(r.work, "rev-parse", "HEAD");
    };
    const logs: string[][] = [];
    const exec: Exec = (c, a, cwd, env) => { if (a[0] === "log") logs.push(a); return defaultExec(c, a, cwd, env); };
    const held = contentsHeld(exec, r.work);
    const asked = (landing: string) => { logs.length = 0; const undone = undoneChanges(exec, r.work, onto, landing, { held }).map((u) => u.file); return { undone, whole: logs.filter((a) => a.includes("-m")).length, files: logs.filter((a) => a.includes("-n")).length }; };
    expect(asked(land(true))).toEqual({ undone: ["f3.txt"], whole: 1, files: 1 });
    // The next change on the same main reads no history at all.
    expect(asked(land(false))).toEqual({ undone: [], whole: 0, files: 0 });
    // With no history to go by, each file is asked after, and the answer is the same.
    const blind = undoneChanges(defaultExec, r.work, onto, land(true), { held: () => null });
    expect(blind.map((u) => u.file)).toEqual(["f3.txt"]);
  } finally { r.done(); }
}, 30_000);

test("git's answer is read whole past the 1 MB a command may print by default", () => {
  const r = gitRepo();
  try {
    r.commit("big.txt", "x".repeat(3 * 1024 * 1024), "big");
    const shown = defaultExec("git", ["show", "HEAD:big.txt"], r.work);
    expect([shown.status, shown.stdout.length]).toEqual([0, 3 * 1024 * 1024]);
  } finally { r.done(); }
}, 30_000);
