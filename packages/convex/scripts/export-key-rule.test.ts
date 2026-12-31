// packages/evals/org-comms/export.ts asks run.sh's rule for the production key first (scripts/convex-prod-key-rule.sh).
// Nothing here makes a network call: `fetch` is replaced before the script loads, and notes what it was asked for.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkout, made, refused, REPO, run, runIn, WARNED, type Opts } from "./run-sh.testkit";

setDefaultTimeout(30_000);
afterAll(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

const ROWS = [{ _id: "b", _creationTime: 20, name: "new" }, { _id: "a", _creationTime: 5, name: "old" }];

/** export.ts in a checkout of its own. Without `key` there is none to find, so reading it before the rule would show. */
function exported(opts: Opts, { key = true, rule = true } = {}) {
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
  const r = runIn(root, () => [process.execPath, "--preload", join(root, "no-network.ts"), join(root, "packages/evals/org-comms/export.ts"), "teams", "--since", "10", "--out", out], opts);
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
