// A copy of run.sh in a checkout of its own with npx and cast stubbed, for the tests of run.sh and of its named runs:
// nothing in them reaches production. A test file removes what `made` holds when it is done.
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const REPO = join(import.meta.dir, "../../..");
export const made: string[] = [];

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
export const MAIL = { subject: "A made-up subject", body: "A made-up body.", sum: sha256("A made-up subject\n\nA made-up body.") };
export const SECOND = { subject: "A second subject", body: "A second body.", sum: sha256("A second subject\n\nA second body.") };

/** `vault` is the key the stand-in vault puts in a command's environment, or the exit code it stops with; without it the command starts with none. */
export type Identity = { signedIn?: string; gitName?: string; cast?: string; vault?: string | number };
const members = (handle: string) => JSON.stringify({ team: { id: "t", name: "T" }, people: [{ handle: "somebody" }, { handle, is_you: true }] });
export function checkout({ signedIn = "ashot", gitName = "Ashot Petrosian", cast, vault }: Identity) {
  const root = mkdtempSync(join(tmpdir(), "run-sh-"));
  made.push(root);
  for (const dir of ["packages/convex/scripts", "scripts", "bin"]) mkdirSync(join(root, dir), { recursive: true });
  for (const file of ["packages/convex/run.sh", "packages/convex/scripts/rows-by-hash.mjs", "packages/convex/scripts/prod-call.mjs", "packages/convex/scripts/account-mail.mjs", "packages/convex/scripts/key-service-file.mjs", "packages/convex/scripts/key-move.mjs", "packages/convex/scripts/decision-yes.mjs", "scripts/convex-prod-env.sh", "scripts/convex-prod-key-rule.sh"]) cpSync(join(REPO, file), join(root, file));
  // The approved mails are known here by their sums alone, so the copy approves made-up ones.
  const mail = join(root, "packages/convex/scripts/account-mail.mjs");
  writeFileSync(mail, readFileSync(mail, "utf-8").replace(/send: "[0-9a-f]{64}"/, `send: "${MAIL.sum}"`).replace(/named: "[0-9a-f]{64}"/, `named: "${SECOND.sum}"`));
  // The file run.sh moves aside while it runs: `held` says whether that ever happened.
  writeFileSync(join(root, "packages/convex/.env.local"), "CONVEX_DEPLOYMENT=other\n");
  const stub = (name: string, body: string) => { writeFileSync(join(root, "bin", name), `#!/bin/bash\n${body}\n`); chmodSync(join(root, "bin", name), 0o755); };
  // The last npx call's arguments, one by one.
  stub("npx", `echo npx >> "${root}/started"\nprintf '%s\\0' "$@" > "${root}/npx-argv"\n[ -f "${root}/packages/convex/.env.local" ] || : > "${root}/held"\necho "npx $*" >> "${root}/calls"\necho '{"ok":true}'`);
  // Asking who is signed in is no key fetched.
  stub("cast", `echo cast >> "${root}/started"\nif [ "$1 $2" = "teams members" ]; then ${cast ?? (signedIn ? `echo '${members(signedIn)}'` : "echo 'not signed in' >&2; exit 1")}; exit; fi\necho "key" >> "${root}/calls"\nwhile [ "$1" != -- ]; do shift; done\nshift\n${typeof vault === "number" ? `exit ${vault}\n` : vault ? `export CONVEX_SELF_HOSTED_ADMIN_KEY=${vault}\n` : ""}exec "$@"`);
  stub("git", `echo git >> "${root}/started"\ncase "$*" in *user.name) ${gitName ? `echo "${gitName}"` : "exit 1"} ;; *) echo someone@example.com ;; esac`);
  return root;
}
export type Opts = Identity & { env?: Record<string, string>; answer?: string };
/** The person whose calls only get a warning. */
export const WARNED = readFileSync(join(REPO, "scripts/convex-prod-key-rule.sh"), "utf-8").match(/^WARNS_ONLY=(\w+)/m)![1]!;
/** Runs run.sh with none of this shell's variables; with `answer`, on a terminal of its own that types it. */
export const run = (args: string[], opts: Opts = {}) => runIn(checkout(opts), (root) => ["bash", join(root, "packages/convex/run.sh"), ...args], opts);
/** The same for any command in such a checkout. */
export function runIn(root: string, command: (root: string) => [string, ...string[]], { env = {}, answer }: Opts = {}) {
  const TERMINAL = "import os,pty,sys\npid,fd=pty.fork()\nif pid==0: os.execvp(sys.argv[2],sys.argv[2:])\nos.write(fd,sys.argv[1].encode())\nout=b''\nwhile True:\n  try: b=os.read(fd,4096)\n  except OSError: break\n  if not b: break\n  out+=b\nsys.stdout.buffer.write(out)\nsys.exit(os.waitstatus_to_exitcode(os.waitpid(pid,0)[1]))";
  const [cmd, ...argv] = answer === undefined ? command(root) : ["python3", "-c", TERMINAL, `${answer}\n`, ...command(root)];
  // In the stand-in checkout: a bun started in packages/convex loads its .env.local, which on a person's machine holds the production key.
  const r = spawnSync(cmd!, argv, { cwd: root, encoding: "utf-8", timeout: 20_000, env: { PATH: `${root}/bin:${process.env.PATH}`, HOME: root, ...env } });
  const calls = existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf-8").trim().split("\n") : [];
  const read = (f: string, by: string) => (existsSync(join(root, f)) ? readFileSync(join(root, f), "utf-8").split(by).slice(0, -1) : []);
  return { code: r.status, started: read("started", "\n"), argv: read("npx-argv", "\0"), err: r.stderr, said: r.stdout + r.stderr, calls, held: existsSync(join(root, "held")), actor: calls.join("\n").match(/"actor":"([^"]*)"/)?.[1] };
}
export const refused = (r: ReturnType<typeof run>) => {
  expect(r.code).toBe(2);
  expect(r.calls).toEqual([]);
  expect(r.err.trim().split("\n")).toHaveLength(1);
  expect(r.err).toContain("the production key is for deploy.sh alone until further notice, reading included");
  expect(r.err).toContain("ask the person you work for, with the exact question or function");
};

export const listFile = (text: string, mode = 0o600) => {
  const dir = mkdtempSync(join(tmpdir(), "run-sh-list-"));
  made.push(dir);
  const file = join(dir, "list");
  writeFileSync(file, text);
  chmodSync(file, mode);
  return file;
};
export const ok = (value: unknown) => Response.json({ status: "success", value });
