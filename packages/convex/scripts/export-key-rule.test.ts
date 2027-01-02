// packages/evals/org-comms/export.ts asks run.sh's rule for the production key first (scripts/convex-prod-key-rule.sh).
// Nothing here makes a network call: `fetch` is replaced before the script loads, and notes what it was asked for.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkout, made, refused, REPO, run, runIn, WARNED, type Opts } from "./run-sh.testkit";

setDefaultTimeout(30_000);
afterAll(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

const ROWS = [{ _id: "b", _creationTime: 20, name: "new" }, { _id: "a", _creationTime: 5, name: "old" }];

/** export.ts in a checkout of its own. Without `key` there is none to find, so reading it before the rule would show. */
function exported(opts: Opts, { key = true, rule = true, table = "teams", weekly = false } = {}) {
  const root = checkout(opts);
  mkdirSync(join(root, "packages/evals/org-comms"), { recursive: true });
  for (const file of ["packages/evals/org-comms/export.ts", "packages/convex/scripts/prod-diff.ts"]) cpSync(join(REPO, file), join(root, file));
  if (!rule) rmSync(join(root, "scripts/convex-prod-key-rule.sh"));
  if (key) writeFileSync(join(root, "packages/convex/.env.local"), "CONVEX_SELF_HOSTED_URL=http://127.0.0.1:9\nCONVEX_SELF_HOSTED_ADMIN_KEY=example\n");
  writeFileSync(join(root, "no-network.ts"), `
    import { appendFileSync } from "node:fs";
    globalThis.fetch = (async (url, init) => {
      appendFileSync(${JSON.stringify(join(root, "asked"))}, JSON.stringify([String(url), init.headers.Authorization, JSON.parse(init.body).args.table]) + "\\n");
      return Response.json({ status: "success", value: { page: ${JSON.stringify(ROWS)}, isDone: true, continueCursor: "" } });
    }) as typeof fetch;`);
  const out = join(root, "rows.jsonl");
  const bun = [process.execPath, "--preload", join(root, "no-network.ts")] as const;
  if (weekly) {
    // The way the weekly check asks: monitor.py's own function, with its `bun` the stand-in's.
    for (const file of ["packages/evals/org-comms/monitor.py", "packages/convex/convex/lib/sessionDelivery.ts"]) {
      mkdirSync(join(root, file, ".."), { recursive: true });
      cpSync(join(REPO, file), join(root, file));
    }
    writeFileSync(join(root, "bin/bun"), `#!/bin/bash\nexec ${bun.map((a) => `"${a}"`).join(" ")} "$@"\n`);
    chmodSync(join(root, "bin/bun"), 0o755);
    // An old key in the folder it starts in, which bun loads by itself.
    writeFileSync(join(root, ".env.local"), "CONVEX_SELF_HOSTED_ADMIN_KEY=old\n");
  }
  const ask = `import sys; sys.dont_write_bytecode = True; sys.path.insert(0, ${JSON.stringify(join(root, "packages/evals/org-comms"))}); import monitor; monitor.convex_data(${JSON.stringify(table)}, 10, ${JSON.stringify(out)})`;
  const r = runIn(root, () => (weekly ? ["python3", "-c", ask] : [...bun, join(root, "packages/evals/org-comms/export.ts"), table, "--since", "10", "--out", out]), opts);
  const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf-8").trim().split("\n").map((line) => JSON.parse(line)) : null);
  return { ...r, asked: read(join(root, "asked")), rows: read(out), begun: existsSync(`${out}.tmp`) };
}
const nothingRead = (r: ReturnType<typeof exported>) => expect([r.asked, r.rows, r.begun]).toEqual([null, null, false]);
const allRead = (r: ReturnType<typeof exported>) => {
  expect([r.code, r.rows]).toEqual([0, [ROWS[0]]]);
  expect(r.asked).toEqual([["http://127.0.0.1:9/api/query", "Convex example", "teams"]]);
};

test("a caller run.sh refuses is refused in the same words, before the key is read", () => {
  const callers: Opts[] = [{}, { env: { CLAUDECODE: "1" } }, { signedIn: "" }, { signedIn: "", gitName: "Jason Benn" }, { env: { CODECAST_PROD_RUN: "product-fit" } }];
  for (const who of callers) {
    for (const key of [true, false]) {
      const r = exported(who, { key });
      refused(r);
      nothingRead(r);
      expect(r.err).toBe(run(["users:listUsers"], who).err.replace("run.sh:", "export.ts:"));
    }
  }
});

test("a caller run.sh lets through with a warning reads the table", () => {
  const r = exported({ signedIn: WARNED, env: { CLAUDECODE: "1" } });
  allRead(r);
  expect(r.err).toContain("export.ts: the production key is for deploy.sh alone");
  expect(r.err).toContain("This call goes on for now");
});

test("a person at their own terminal is asked, and only a yes reads the table", () => {
  const yes = exported({ answer: "y" });
  allRead(yes);
  expect(yes.said).toContain("Run it anyway? [y/N]");
  const no = exported({ answer: "n" });
  expect(no.code).toBe(2);
  nothingRead(no);
});

test("without the rule's file nothing is read", () => {
  const r = exported({ signedIn: WARNED }, { rule: false });
  expect(r.code).toBe(2);
  nothingRead(r);
});

// The address is one where nothing listens, should the stand-in for `fetch` ever be missed.
const NOWHERE = { CONVEX_SELF_HOSTED_URL: "http://127.0.0.1:9" };
const WEEKLY: Opts = { vault: "from-vault", env: { ...NOWHERE, CLAUDECODE: "1", CODECAST_PROD_RUN: "org-comms-weekly" } };
const readWith = (r: ReturnType<typeof exported>, key: string, table: string) => {
  expect([r.code, r.rows]).toEqual([0, [ROWS[0]]]);
  expect(r.asked).toEqual([["http://127.0.0.1:9/api/query", `Convex ${key}`, table]]);
  expect(r.said).not.toContain(key);
};
/** The tables monitor.py and weekly_checks.py ask for, read from their source. */
const source = (file: string) => readFileSync(join(REPO, "packages/evals/org-comms", file), "utf-8");
const TABLES = [
  ...[...source("monitor.py").split("jobs = [")[1]!.split("with ThreadPoolExecutor")[0]!.matchAll(/^\s*\(?"(\w+)", (?:since|convs_since|0), /gm)].map((m) => m[1]!),
  ...[...source("weekly_checks.py").matchAll(/convex_data\("(\w+)"/g)].map((m) => m[1]!),
];

test("the weekly run reads each table its two scripts ask for, with the vault's key and never the file's", () => {
  expect(TABLES).toHaveLength(6);
  const listed = [...readFileSync(join(REPO, "scripts/convex-prod-key-rule.sh"), "utf-8").matchAll(/"export\.ts org-comms-weekly: (.*?)"\)/g)].map((m) => m[1]!);
  expect(listed.sort()).toEqual([...TABLES].sort());
  for (const table of TABLES) {
    const r = exported(WEEKLY, { table });
    readWith(r, "from-vault", table);
    expect(r.calls).toEqual(["key"]);
  }
});

test("monitor.py sets the named run itself, and an old key in the folder it starts in is not taken for the shell's", () => {
  readWith(exported({ vault: "from-vault", env: { ...NOWHERE, CLAUDECODE: "1" } }, { weekly: true, table: "conversations" }), "from-vault", "conversations");
  const unlisted = exported({ vault: "from-vault", env: NOWHERE }, { weekly: true, table: "users" });
  expect(unlisted.code).not.toBe(0);
  nothingRead(unlisted);
});

test("a key the shell carries is used as it is", () => {
  const r = exported({ ...WEEKLY, env: { ...WEEKLY.env, CONVEX_SELF_HOSTED_ADMIN_KEY: "from-shell" } }, { table: "conversations" });
  readWith(r, "from-shell", "conversations");
  expect(r.calls).toEqual([]);
});

test("when the vault gives no key nothing is read", () => {
  const none = exported({ ...WEEKLY, vault: undefined }, { table: "conversations" });
  expect(none.code).toBe(1);
  expect(none.err).toContain("the vault gave no CONVEX_SELF_HOSTED_ADMIN_KEY");
  nothingRead(none);
  // Its own exit code comes through: 3 says it has asked a person first.
  const asks = exported({ ...WEEKLY, vault: 3 }, { table: "conversations" });
  expect(asks.code).toBe(3);
  nothingRead(asks);
});

test("the weekly run gets no other table, nothing through run.sh, and no other script", () => {
  for (const table of ["teams", "users", "messages", "conversations extra"]) {
    const r = exported(WEEKLY, { table });
    refused(r);
    expect(r.err).toContain("'org-comms-weekly' is no named run that may make this call");
    nothingRead(r);
  }
  for (const args of [["data", "conversations"], ["conversations"], ["users:listUsers", "{}"]]) refused(run(args, WEEKLY));
  const other = (script: string) => runIn(checkout(WEEKLY), (root) => ["bash", join(root, "scripts/convex-prod-key-rule.sh"), script, "conversations"], WEEKLY);
  expect(other("export.ts").code).toBe(0);
  refused(other("other.ts"));
});

test("an agent without the named run is refused a listed table, and sent to a person", () => {
  const r = exported({ vault: "from-vault", env: { ...NOWHERE, CLAUDECODE: "1" } }, { table: "conversations" });
  refused(r);
  nothingRead(r);
  expect(r.err).not.toContain("@");
  expect(r.err).not.toContain("Infra");
});
