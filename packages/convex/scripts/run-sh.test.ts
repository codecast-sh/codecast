// run.sh while the production key is for deploy.sh alone: whom it refuses, before a key is fetched, and who goes on.
// A copy of the script runs in a checkout of its own with npx and cast stubbed, so nothing here reaches production.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "../../..");
const made: string[] = [];
afterAll(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

type Identity = { signedIn?: string; gitName?: string; cast?: string };
const members = (handle: string) => JSON.stringify({ team: { id: "t", name: "T" }, people: [{ handle: "somebody" }, { handle, is_you: true }] });
function checkout({ signedIn = "ashot", gitName = "Ashot Petrosian", cast }: Identity) {
  const root = mkdtempSync(join(tmpdir(), "run-sh-"));
  made.push(root);
  for (const dir of ["packages/convex", "scripts", "bin"]) mkdirSync(join(root, dir), { recursive: true });
  for (const file of ["packages/convex/run.sh", "scripts/convex-prod-env.sh"]) cpSync(join(REPO, file), join(root, file));
  // The file run.sh moves aside while it runs: `held` says whether that ever happened.
  writeFileSync(join(root, "packages/convex/.env.local"), "CONVEX_DEPLOYMENT=other\n");
  const stub = (name: string, body: string) => { writeFileSync(join(root, "bin", name), `#!/bin/bash\n${body}\n`); chmodSync(join(root, "bin", name), 0o755); };
  stub("npx", `[ -f "${root}/packages/convex/.env.local" ] || : > "${root}/held"\necho "npx $*" >> "${root}/calls"\necho '{"ok":true}'`);
  // The sign-in is asked for before anything is let through, so asking is no key fetched.
  stub("cast", `if [ "$1 $2" = "teams members" ]; then ${cast ?? (signedIn ? `echo '${members(signedIn)}'` : "echo 'not signed in' >&2; exit 1")}; exit; fi\necho "key" >> "${root}/calls"\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"`);
  stub("git", `case "$*" in *user.name) ${gitName ? `echo "${gitName}"` : "exit 1"} ;; *) echo someone@example.com ;; esac`);
  return root;
}
type Opts = Identity & { env?: Record<string, string>; answer?: string };
/** Runs run.sh with none of this shell's variables; with `answer`, on a terminal of its own that types it. */
function run(args: string[], { env = {}, answer, ...who }: Opts = {}) {
  const root = checkout(who);
  const script = join(root, "packages/convex/run.sh");
  const TERMINAL = "import os,pty,sys\npid,fd=pty.fork()\nif pid==0: os.execvp(sys.argv[2],sys.argv[2:])\nos.write(fd,sys.argv[1].encode())\nout=b''\nwhile True:\n  try: b=os.read(fd,4096)\n  except OSError: break\n  if not b: break\n  out+=b\nsys.stdout.buffer.write(out)\nsys.exit(os.waitstatus_to_exitcode(os.waitpid(pid,0)[1]))";
  const [cmd, argv] = answer === undefined ? ["bash", [script, ...args]] as const : ["python3", ["-c", TERMINAL, `${answer}\n`, "bash", script, ...args]] as const;
  const r = spawnSync(cmd, argv, { encoding: "utf-8", timeout: 20_000, env: { PATH: `${root}/bin:${process.env.PATH}`, HOME: root, ...env } });
  const calls = existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf-8").trim().split("\n") : [];
  return { code: r.status, err: r.stderr, said: r.stdout + r.stderr, calls, held: existsSync(join(root, "held")), actor: calls.join("\n").match(/"actor":"([^"]*)"/)?.[1] };
}
const refused = (r: ReturnType<typeof run>) => {
  expect(r.code).toBe(2);
  expect(r.calls).toEqual([]);
  expect(r.err.trim().split("\n")).toHaveLength(1);
  expect(r.err).toContain("the production key is for deploy.sh alone until further notice, reading included");
  expect(r.err).toContain("send the exact question or function to the Infra lead");
};

test("a call without a terminal is refused before a key is fetched, with or without an agent's variables", () => {
  for (const env of [{}, { CLAUDECODE: "1" }, { CODEX_THREAD_ID: "x" }] as Record<string, string>[]) refused(run(["users:listUsers", "{}"], { env }));
  refused(run(["data", "teams"]));
  // Somebody else's sign-in decides, whether or not the git user can be read.
  refused(run(["users:listUsers"], { gitName: "" }));
});

test("a refused sign-in for a dev server says to sign in on the page", () => {
  const r = run(["verification:mintSession", "{}"]);
  refused(r);
  expect(r.err).toContain("Automatic local sign-in is off until further notice: sign in on the page itself.");
});

const TEAMS = ["data", "teams", "--limit", "5000", "--format", "jsonArray"];
test("the named runs make their own calls, recorded under their name", () => {
  for (const [name, args] of [["product-fit", TEAMS], ["product-fit", ["users:listUsers", "{}"]], ["session-links", ["sessionLinkSweep:look", '{"ids":[]}']]] as const) {
    const r = run([...args], { env: { CLAUDECODE: "1", CODECAST_PROD_RUN: name } });
    expect(r.code).toBe(0);
    expect(r.held).toBe(true);
    expect(r.actor).toStartWith(`${name}, someone@example.com on `);
    expect(r.calls.at(-1)).toBe(`npx convex ${args[0] === "data" ? "" : "run "}${args.join(" ")}`);
  }
});

test("a named run gets no other call, and an unknown name none at all", () => {
  for (const [name, args] of [
    ["product-fit", ["data", "users", "--limit", "5000", "--format", "jsonArray"]],
    ["product-fit", ["sessionLinkSweep:look", "{}"]],
    ["session-links", ["users:listUsers", "{}"]],
    ["session-links", ["sessionLinkSweep:other", "{}"]],
    ["session-links", ["sessionLinkSweep:look", "{}", "--push"]],
    ["anything", ["users:listUsers", "{}"]],
  ] as [string, string[]][]) {
    const r = run(args, { env: { CODECAST_PROD_RUN: name } });
    refused(r);
    expect(r.err).toContain(`'${name}' is no named run that may make this call`);
  }
});

test("the calls the two scripts make are the ones named", () => {
  const read = (file: string) => readFileSync(join(REPO, file), "utf-8");
  const report = [...read("scripts/product-fit-scorecard.ts").matchAll(/convexRows\((\[.*?\])\)/g)].map((m) => JSON.parse(m[1]!) as string[]);
  expect(report).toHaveLength(3);
  for (const args of report) expect(run(args, { env: { CODECAST_PROD_RUN: "product-fit" } }).code).toBe(0);
  const links = read("packages/convex/scripts/session-links.ts");
  const steps = links.slice(links.indexOf("const STEPS"), links.indexOf("} as const"));
  const fns = new Set([...links.matchAll(/sessionLinkSweep:(\w+)/g), ...links.matchAll(/ask\("(\w+)"/g), ...steps.matchAll(/(?:find|write): "(\w+)"/g)].map((m) => m[1]!));
  expect(fns.size).toBe(9);
  for (const fn of fns) expect(run([`sessionLinkSweep:${fn}`, "{}"], { env: { CODECAST_PROD_RUN: "session-links" } }).code).toBe(0);
});

const WARNED = readFileSync(join(REPO, "packages/convex/run.sh"), "utf-8").match(/^WARNS_ONLY=(\w+)/m)![1]!;
const slow = "exec sleep 20";
for (const [name, who, reason] of [
  ["their sign-in with another git user", { signedIn: WARNED }, "own sign-in"],
  ["their git user with a sign-in that cannot be read", { signedIn: "", gitName: "Jason Benn" }, "own sign-in"],
  ["their git user with another sign-in", { gitName: "Jason Benn" }, "own sign-in"],
  ["neither to be read", { signedIn: "", gitName: "" }, "identity unknown"],
  ["a sign-in that answers with something else", { cast: "echo oops" }, "identity unknown"],
  ["a sign-in that takes too long", { cast: slow }, "identity unknown"],
] as [string, Identity, string][]) {
  test(`${name}: warned only, and marked in the access log`, () => {
    const started = Date.now();
    const r = run(["users:listUsers", "{}"], { env: { CLAUDECODE: "1" }, ...who });
    expect(r.code).toBe(0);
    expect(r.err.trim().split("\n")).toHaveLength(1);
    expect(r.err).toContain("This call goes on for now");
    expect(r.err).not.toContain("@");
    expect(r.actor).toStartWith(`warned only (${reason}), someone@example.com on `);
    expect(Date.now() - started).toBeLessThan(6_000);
  });
}

test("a person at their own terminal is asked once, and only a yes goes on", () => {
  const yes = run(["users:listUsers", "{}"], { answer: "y" });
  expect(yes.said).toContain("Run it anyway? [y/N]");
  expect(yes.code).toBe(0);
  expect(yes.actor).toStartWith("someone@example.com on ");
  for (const answer of ["n", ""]) {
    const no = run(["users:listUsers", "{}"], { answer });
    expect(no.code).toBe(2);
    expect(no.calls).toEqual([]);
  }
  // Asked first, whoever they are.
  expect(run(["users:listUsers", "{}"], { answer: "n", signedIn: "", gitName: "" }).code).toBe(2);
  // An agent's shell on a terminal of its own is no person.
  const agent = run(["users:listUsers", "{}"], { answer: "y", env: { CLAUDECODE: "1" } });
  expect(agent.code).toBe(2);
  expect(agent.calls).toEqual([]);
  expect(agent.said).not.toContain("Run it anyway?");
});
