// run.sh while the production key is for deploy.sh alone: whom it refuses, before a key is fetched, and who goes on.
// A copy of the script runs in a checkout of its own with npx and cast stubbed, so nothing here reaches production.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Cases here start real processes, which a busy machine takes more than bun's five seconds for.
setDefaultTimeout(30_000);

const REPO = join(import.meta.dir, "../../..");
const made: string[] = [];
afterAll(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const MAIL = { subject: "A made-up subject", body: "A made-up body.", sum: sha256("A made-up subject\n\nA made-up body.") };

const SECOND = { subject: "A second subject", body: "A second body.", sum: sha256("A second subject\n\nA second body.") };

type Identity = { signedIn?: string; gitName?: string; cast?: string };
const members = (handle: string) => JSON.stringify({ team: { id: "t", name: "T" }, people: [{ handle: "somebody" }, { handle, is_you: true }] });
function checkout({ signedIn = "ashot", gitName = "Ashot Petrosian", cast }: Identity) {
  const root = mkdtempSync(join(tmpdir(), "run-sh-"));
  made.push(root);
  for (const dir of ["packages/convex/scripts", "scripts", "bin"]) mkdirSync(join(root, dir), { recursive: true });
  for (const file of ["packages/convex/run.sh", "packages/convex/scripts/rows-by-hash.mjs", "packages/convex/scripts/prod-call.mjs", "packages/convex/scripts/account-mail.mjs", "packages/convex/scripts/key-service-file.mjs", "packages/convex/scripts/key-move.mjs", "packages/convex/scripts/decision-yes.mjs", "scripts/convex-prod-env.sh"]) cpSync(join(REPO, file), join(root, file));
  // The approved mails are known here by their sums alone, so the copy approves made-up ones.
  const mail = join(root, "packages/convex/scripts/account-mail.mjs");
  writeFileSync(mail, readFileSync(mail, "utf-8").replace(/send: "[0-9a-f]{64}"/, `send: "${MAIL.sum}"`).replace(/named: "[0-9a-f]{64}"/, `named: "${SECOND.sum}"`));
  // The file run.sh moves aside while it runs: `held` says whether that ever happened.
  writeFileSync(join(root, "packages/convex/.env.local"), "CONVEX_DEPLOYMENT=other\n");
  const stub = (name: string, body: string) => { writeFileSync(join(root, "bin", name), `#!/bin/bash\n${body}\n`); chmodSync(join(root, "bin", name), 0o755); };
  // The last npx call's arguments, one by one.
  stub("npx", `echo npx >> "${root}/started"\nprintf '%s\\0' "$@" > "${root}/npx-argv"\n[ -f "${root}/packages/convex/.env.local" ] || : > "${root}/held"\necho "npx $*" >> "${root}/calls"\necho '{"ok":true}'`);
  // Asking who is signed in is no key fetched.
  stub("cast", `echo cast >> "${root}/started"\nif [ "$1 $2" = "teams members" ]; then ${cast ?? (signedIn ? `echo '${members(signedIn)}'` : "echo 'not signed in' >&2; exit 1")}; exit; fi\necho "key" >> "${root}/calls"\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"`);
  stub("git", `echo git >> "${root}/started"\ncase "$*" in *user.name) ${gitName ? `echo "${gitName}"` : "exit 1"} ;; *) echo someone@example.com ;; esac`);
  return root;
}
const WARNED = readFileSync(join(REPO, "packages/convex/run.sh"), "utf-8").match(/^WARNS_ONLY=(\w+)/m)![1]!;
type Opts = Identity & { env?: Record<string, string>; answer?: string };
/** Runs run.sh with none of this shell's variables; with `answer`, on a terminal of its own that types it. */
function run(args: string[], { env = {}, answer, ...who }: Opts = {}) {
  const root = checkout(who);
  const script = join(root, "packages/convex/run.sh");
  const TERMINAL = "import os,pty,sys\npid,fd=pty.fork()\nif pid==0: os.execvp(sys.argv[2],sys.argv[2:])\nos.write(fd,sys.argv[1].encode())\nout=b''\nwhile True:\n  try: b=os.read(fd,4096)\n  except OSError: break\n  if not b: break\n  out+=b\nsys.stdout.buffer.write(out)\nsys.exit(os.waitstatus_to_exitcode(os.waitpid(pid,0)[1]))";
  const [cmd, argv] = answer === undefined ? ["bash", [script, ...args]] as const : ["python3", ["-c", TERMINAL, `${answer}\n`, "bash", script, ...args]] as const;
  const r = spawnSync(cmd, argv, { encoding: "utf-8", timeout: 20_000, env: { PATH: `${root}/bin:${process.env.PATH}`, HOME: root, ...env } });
  const calls = existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf-8").trim().split("\n") : [];
  const read = (f: string, by: string) => (existsSync(join(root, f)) ? readFileSync(join(root, f), "utf-8").split(by).slice(0, -1) : []);
  return { code: r.status, started: read("started", "\n"), argv: read("npx-argv", "\0"), err: r.stderr, said: r.stdout + r.stderr, calls, held: existsSync(join(root, "held")), actor: calls.join("\n").match(/"actor":"([^"]*)"/)?.[1] };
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
test("--push is refused before anything is started, whoever asks and wherever it stands", () => {
  const byHash = [["apiTokens:endByHash", "/list", "confirm", "--push"], ["apiTokens:endByHash", "--push", "/list"], ["--push", "apiTokens.ts:endByHash", "{}"], ["accountNotice:send", "/mail.json", "/list", "{}", "--push"]];
  const callers: Opts[] = [ROWS, {}, { env: { CODECAST_PROD_RUN: "product-fit" } }, { signedIn: WARNED }, { answer: "y" }];
  for (const args of [["users:listUsers", "{}", "--push"], ["--push", "users:listUsers"], ["users:listUsers", "--push=true"], ["data", "teams", "--push"], ...byHash]) {
    for (const who of callers) {
      const r = run(args, who);
      expect(r.code).toBe(2);
      expect([r.started, r.held]).toEqual([[], false]);
      expect(r.said).toContain("packages/convex/deploy.sh only");
      expect(r.said).not.toContain("Run it anyway?");
    }
  }
});

test("without it the arguments arrive unchanged, the word inside one of them included", () => {
  for (const args of [
    ["notes:add", '{"text": "use --push  or --push=now", "n": 1}', "--watch"],
    ["users:listUsers", "{}", "--no-push", "--identity", '{"name":"--push"}'],
    ["users:listUsers", "", "--typecheck", "disable"],
  ]) {
    const r = run(args, { signedIn: WARNED });
    expect(r.code).toBe(0);
    expect(r.argv).toEqual(["convex", "run", ...args]);
  }
});

test("the named runs make their own calls, recorded under their name", () => {
  for (const [name, args] of [["product-fit", TEAMS], ["product-fit", ["users:listUsers", "{}"]]] as const) {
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
    ["product-fit", ["teams:list", "{}"]],
    ["product-fit", ["users:listUsers", "{}", "--watch"]],
    ["anything", ["users:listUsers", "{}"]],
  ] as [string, string[]][]) {
    const r = run(args, { env: { CODECAST_PROD_RUN: name } });
    refused(r);
    expect(r.err).toContain(`'${name}' is no named run that may make this call`);
  }
});

test("the calls the weekly report makes are the ones named", () => {
  const report = [...readFileSync(join(REPO, "scripts/product-fit-scorecard.ts"), "utf-8").matchAll(/convexRows\((\[.*?\])\)/g)].map((m) => JSON.parse(m[1]!) as string[]);
  expect(report).toHaveLength(3);
  for (const args of report) expect(run(args, { env: { CODECAST_PROD_RUN: "product-fit" } }).code).toBe(0);
});

for (const [name, who] of [
  ["their sign-in with another git user", { signedIn: WARNED }],
  ["their git user with another sign-in", { gitName: "Jason Benn" }],
] as [string, Identity][]) {
  test(`${name}: warned only, and marked in the access log`, () => {
    const r = run(["users:listUsers", "{}"], { env: { CLAUDECODE: "1" }, ...who });
    expect(r.code).toBe(0);
    expect(r.err.trim().split("\n")).toHaveLength(1);
    expect(r.err).toContain("This call goes on for now");
    expect(r.err).not.toContain("@");
    expect(r.actor).toStartWith(`warned only, someone@example.com on `);
  });
}

const UNREAD: [string, Identity][] = [
  ["cannot be read", { signedIn: "" }],
  ["cannot be read, whatever the git user", { signedIn: "", gitName: "Jason Benn" }],
  ["answers with something else", { cast: "echo oops" }],
  ["takes too long", { cast: "exec sleep 20" }],
];
for (const [name, who] of UNREAD) {
  test(`a sign-in that ${name}: refused in a few seconds with the reason, and the weekly report goes on`, () => {
    const started = Date.now();
    const r = run(["users:listUsers", "{}"], { env: { CLAUDECODE: "1" }, ...who });
    expect(Date.now() - started).toBeLessThan(6_000);
    refused(r);
    expect(r.err).toContain("Who is signed in to cast here could not be read, so this call is refused: try again.");
    const report = run(["users:listUsers", "{}"], { env: { CLAUDECODE: "1", CODECAST_PROD_RUN: "product-fit" }, ...who });
    expect(report.code).toBe(0);
    expect(report.actor).toStartWith("product-fit, ");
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

// The named run that takes its hashes from a file. A server of its own stands in for production.
const HASHES = ["a", "b", "c"].map((c) => c.repeat(64));
const listFile = (text: string, mode = 0o600) => {
  const dir = mkdtempSync(join(tmpdir(), "run-sh-list-"));
  made.push(dir);
  const file = join(dir, "list");
  writeFileSync(file, text);
  chmodSync(file, mode);
  return file;
};
const ROWS = { env: { CLAUDECODE: "1", CODECAST_PROD_RUN: "row-check" } };

/** A named run's call against a stand-in server; `argv` holds every command line node was started with. */
async function rowCheck(args: string[], answer: (body: any) => Response, npx?: string, env: Record<string, string> = ROWS.env) {
  const root = checkout({});
  if (npx) writeFileSync(join(root, "bin/npx"), `#!/bin/bash\n${npx}\n`);
  const asked: { path: string; auth: string | null; body: any }[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => {
    const body = await req.json();
    asked.push({ path: new URL(req.url).pathname, auth: req.headers.get("authorization"), body });
    return answer(body);
  } });
  writeFileSync(join(root, "bin/node"), `#!/bin/bash\necho "node $*" >> "${root}/argv"\nexec "${Bun.which("node")}" "$@"\n`);
  chmodSync(join(root, "bin/node"), 0o755);
  const p = Bun.spawn(["bash", join(root, "packages/convex/run.sh"), ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { PATH: `${root}/bin:${process.env.PATH}`, HOME: root, ...env, CONVEX_SELF_HOSTED_URL: `http://127.0.0.1:${server.port}`, CONVEX_SELF_HOSTED_ADMIN_KEY: "example" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  server.stop(true);
  const read = (name: string) => (existsSync(join(root, name)) ? readFileSync(join(root, name), "utf-8") : "");
  return { code, out, err, asked, calls: read("calls"), argv: read("argv") };
}
const ok = (value: unknown) => Response.json({ status: "success", value });

test("row-check sends the file's hashes in the request alone, and logs the call and the count", async () => {
  const file = listFile(`${HASHES[0]}\n${HASHES[1]}\n`);
  const status = await rowCheck(["apiTokens:statusByHash", file], () => ok({ exists: false }));
  expect(status.code).toBe(0);
  expect(status.out).toBe('{"exists":false}\n{"exists":false}\n');
  expect(status.asked.map((a) => [a.path, a.auth, a.body])).toEqual(HASHES.slice(0, 2).map((token_hash) => ["/api/query", "Convex example", { path: "apiTokens:statusByHash", args: { token_hash }, format: "json" }]));
  const dry = await rowCheck(["apiTokens:endByHash", file], () => ok({ ended: 0 }));
  const confirmed = await rowCheck(["apiTokens:endByHash", file, "confirm"], () => ok({ ended: 2 }));
  for (const [r, confirm] of [[dry, false], [confirmed, true]] as const) {
    expect(r.code).toBe(0);
    expect(r.asked.map((a) => [a.path, a.body])).toEqual([["/api/mutation", { path: "apiTokens:endByHash", args: { token_hashes: HASHES.slice(0, 2), confirm }, format: "json" }]]);
    expect(r.calls).toContain("accessLog:recordStaffRun");
    expect(r.calls).toContain(`"args_json":"{\\"count\\":2,\\"confirm\\":${confirm}}"`);
  }
  for (const r of [status, dry, confirmed]) {
    expect(r.argv).toContain("rows-by-hash.mjs call");
    for (const hash of HASHES) expect(r.out + r.err + r.calls + r.argv).not.toContain(hash);
  }
});

test("row-check shows no message of a failed call, which can quote the hashes", async () => {
  const r = await rowCheck(["apiTokens:endByHash", listFile(HASHES[0]!), "confirm"], (body) => Response.json({ status: "error", errorMessage: JSON.stringify(body) }));
  expect(r.code).toBe(2);
  expect(r.asked).toHaveLength(1);
  expect(r.err).toContain("the call failed (HTTP 200)");
  expect(r.out + r.err).not.toContain(HASHES[0]!);
});

test("a confirmed ending stops when its log entry fails, the other calls only warn", async () => {
  const file = listFile(HASHES[0]!);
  for (const [args, code, asked] of [[["apiTokens:endByHash", file, "confirm"], 2, 0], [["apiTokens:endByHash", file], 0, 1], [["apiTokens:statusByHash", file], 0, 1]] as [string[], number, number][]) {
    const r = await rowCheck(args, () => ok({}), "exit 1");
    expect([r.code, r.asked.length]).toEqual([code, asked]);
    expect(r.err).toContain("was not recorded in the access log");
    expect(r.err.includes("nothing was ended")).toBe(code === 2);
  }
});

test("row-check takes no other call and no other shape", () => {
  const file = listFile(HASHES[0]!);
  for (const args of [
    ["apiTokens:statusByHash"],
    ["apiTokens:statusByHash", file, "confirm"],
    ["apiTokens:statusByHash", file, ""],
    ["apiTokens:endByHash", file, "yes"],
    ["apiTokens:endByHash", file, "confirm", "--watch"],
    ["apiTokens:endByHash", "--watch", file],
    ["apiTokens:endByHash", "list"],
    ["apiTokens:endByHash", JSON.stringify({ token_hashes: [HASHES[0]] })],
    ["apiTokens:endByHash", HASHES[0]!],
    [`apiTokens:endByHash ${file}`],
    ["apiTokens:revokeToken", file],
    ["users:listUsers", "{}"],
  ]) {
    const r = run(args, ROWS);
    refused(r);
    expect(r.err).not.toContain(HASHES[0]!);
  }
  // The other named run has no part in it.
  refused(run(["apiTokens:statusByHash", file], { env: { CODECAST_PROD_RUN: "product-fit" } }));
});

test("the calls by hash are refused outside row-check, to a person at a terminal too", () => {
  for (const [args, opts] of [
    [["apiTokens:endByHash", JSON.stringify({ token_hashes: [HASHES[0]] })], { answer: "y" }],
    [["--watch", "apiTokens.ts:endByHash", "{}"], { answer: "y" }],
    [["apiTokens:statusByHash", "{}"], { signedIn: WARNED }],
  ] as [string[], Opts][]) {
    const r = run(args, opts);
    expect(r.code).toBe(2);
    expect(r.calls).toEqual([]);
    expect(r.said).toContain("only for the named run row-check");
    expect(r.said).not.toContain(HASHES[0]!);
  }
});

test("row-check refuses a file that others can read, a link, and a list that is no one or two hashes", () => {
  const good = listFile(HASHES[0]!);
  const link = `${good}-link`;
  symlinkSync(good, link);
  for (const file of [listFile(HASHES[0]!, 0o640), listFile(HASHES[0]!, 0o644), link, `${good}-none`, join(good, ".."), listFile(""), listFile(HASHES.join("\n")), listFile(`${HASHES[0]}\n${HASHES[0]}`), listFile(`${HASHES[0]}\nnone`), listFile(HASHES[0]!.toUpperCase())]) {
    const r = run(["apiTokens:endByHash", file, "confirm"], ROWS);
    expect(r.code).toBe(2);
    expect(r.calls).toEqual([]);
    expect(r.held).toBe(false);
    expect(r.err).toStartWith("rows-by-hash: ");
    expect(r.err).not.toContain(HASHES[0]!);
  }
});

// The named run of the two approved mails.
const MAILS = { env: { CLAUDECODE: "1", CODECAST_PROD_RUN: "account-mail" } };
const LIST = "example.test\n";
const mailCall = (fn: string, options: object, answer: (body: any) => Response = () => ok({}), npx?: string, mail: object = MAIL) =>
  rowCheck([`accountNotice:${fn}`, listFile(JSON.stringify(mail)), listFile(LIST), JSON.stringify(options)], answer, npx, MAILS.env);

test("account-mail sends the text in the request alone, and logs the sum and the options", async () => {
  const list = { test_list: LIST, test_list_sum: sha256(LIST) };
  for (const [fn, kind, options, args, mail = MAIL] of [
    ["count", "action", { vault_owner: "u1" }, list],
    ["vaultUse", "action", { vault_owner: "u1" }, list],
    ["test", "action", { user_id: "u1" }, { ...MAIL, ...list }],
    ["send", "action", { scope: "used", groups: ["normal"], approved_number: 3, per_day: 30 }, { ...MAIL, ...list }],
    ["resume", "mutation", { per_day: 5 }, { ...MAIL, kind: "send" }],
    ["status", "query", {}, { kind: "send" }],
    ["stop", "mutation", {}, { kind: "send" }],
    ["test", "action", { user_id: "u1" }, { ...SECOND, ...list }, SECOND],
    ["sendNamed", "mutation", { user_ids: ["u1", "u2"], approved_number: 2 }, SECOND, SECOND],
    ["resume", "mutation", {}, { ...SECOND, kind: "named" }, SECOND],
    ["status", "query", {}, { kind: "named" }, SECOND],
    ["stop", "mutation", {}, { kind: "named" }, SECOND],
  ] as [string, string, object, object, typeof MAIL?][]) {
    const r = await mailCall(fn, options, () => ok({ fine: 1 }), undefined, mail);
    expect([r.code, r.out]).toEqual([0, '{"fine":1}\n']);
    expect(r.asked.map((a) => [a.path, a.auth, a.body])).toEqual([[`/api/${kind}`, "Convex example", { path: `accountNotice:${fn}`, args: { ...options, ...args }, format: "json" }]]);
    const logged = JSON.parse(JSON.parse(r.calls.match(/recordStaffRun (\{.*\})/)![1]!).args_json);
    expect(logged).toEqual({ sum: mail.sum, ...options, run: expect.any(String) });
    for (const text of [mail.subject, mail.body, "example.test"]) expect(r.out + r.err + r.calls + r.argv).not.toContain(text);
  }
}, 30_000);

test("account-mail takes no other mail, option, call or shape", async () => {
  for (const [fn, options, mail] of [
    ["send", {}, { ...MAIL, body: "Another body." }],
    ["test", {}, { subject: "x", body: "y", sum: sha256("x\n\ny") }],
    ["send", { subject: "x" }, MAIL],
    ["status", { per_day: 1 }, MAIL],
    ["send", {}, SECOND],
    ["count", {}, SECOND],
    ["sendNamed", {}, MAIL],
    ["sendNamed", { per_day: 1 }, SECOND],
    ["resume", { per_day: 1 }, SECOND],
  ] as [string, object, object][]) {
    const r = await mailCall(fn, options, undefined, undefined, mail);
    expect([r.code, r.asked, r.calls]).toEqual([2, [], ""]);
    expect(r.err).toStartWith("account-mail: ");
  }
  const [mail, list] = [listFile(JSON.stringify(MAIL)), listFile(LIST)];
  for (const args of [
    ["accountNotice:start", mail, list, "{}"],
    ["accountNotice:send", mail, list],
    ["accountNotice:send", mail, list, "{}", "--no-push"],
    ["accountNotice:send", "mail.json", list, "{}"],
    ["users:listUsers", mail, list, "{}"],
    ["apiTokens:statusByHash", list],
  ]) refused(run(args, MAILS));
  refused(run(["accountNotice:status", mail, list, "{}"], { env: { CODECAST_PROD_RUN: "product-fit" } }));
  const person = run(["accountNotice:send", JSON.stringify(MAIL)], { answer: "y" });
  expect([person.code, person.calls]).toEqual([2, []]);
  expect(person.said).toContain("only for the named run account-mail");
}, 30_000);

test("account-mail shows a function's own refusal, and nothing that holds an address or the text", async () => {
  const failed = (errorMessage: string) => mailCall("test", { user_id: "u1" }, () => Response.json({ status: "error", errorMessage }));
  expect((await failed("[Request ID: 1] Server Error\nUncaught Error: Nothing was counted yet\n    at handler")).err).toContain("the call failed (HTTP 200): Nothing was counted yet");
  for (const hidden of ["Uncaught Error: to a@people.dev", `Uncaught Error: ${MAIL.subject}`, `ArgumentValidationError: ${JSON.stringify(MAIL)}`]) {
    const r = await failed(hidden);
    expect(r.code).toBe(2);
    expect(r.err.trim()).toEndWith("the call failed (HTTP 200)");
  }
}, 30_000);

test("without a log entry account-mail makes no call, except to stop the send", async () => {
  for (const [fn, code, asked] of [["send", 2, 0], ["test", 2, 0], ["count", 2, 0], ["stop", 0, 1]] as [string, number, number][]) {
    const r = await mailCall(fn, {}, undefined, "exit 1");
    expect([fn, r.code, r.asked.length]).toEqual([fn, code, asked]);
  }
}, 30_000);

// ── The named run vault-key-move ─────────────────────────────────────────────
// Each of these starts the whole script a dozen times or more.
const MANY_RUNS_MS = 60_000;
const KEY_ID = (n: number) => `${String(n).repeat(8)}-0000-0000-0000-000000000000`;
const HELD: Record<string, string> = {
  VAULT_KMS_KEY_ARN: `arn:aws:kms:us-east-1:000000000000:key/${KEY_ID(1)}`,
  SIGN_IN_KMS_KEY_ARN: `arn:aws:kms:us-east-1:000000000000:key/${KEY_ID(2)}`,
  GITHUB_APP_KMS_KEY_ARN: `arn:aws:kms:us-east-1:000000000000:key/${KEY_ID(4)}`,
  SIGN_IN_JWKS: JSON.stringify({ keys: [{ kty: "RSA", n: "abc", e: "AQAB", kid: KEY_ID(2) }] }),
  VAULT_KMS_ACCESS_KEY_ID: "A".repeat(20),
  VAULT_KMS_SECRET_ACCESS_KEY: "b".repeat(40),
  VAULT_RECOVERY_PUBLIC_KEY: "c".repeat(564),
};
const keyFile = (over: Record<string, string | undefined> = {}, mode?: number, more = "") =>
  listFile(Object.entries({ ...HELD, ...over }).flatMap(([k, v]) => (v === undefined ? [] : [`${k}='${v}'`])).join("\n") + `\n${more}`, mode);

const pem = () => generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const NO_KEYS = '{"keys":[]}';
const OLD: Record<string, string> = {
  CONNECTION_SECRETS_KEY: "invented-old-key-of-forty-four-characters-==",
  CONNECTION_SECRETS_KEY_PREVIOUS: "invented-older-key-of-forty-four-characters=",
  JWKS: JSON.stringify({ keys: [{ use: "sig", kty: "RSA", n: "old", e: "AQAB" }] }),
  JWT_PRIVATE_KEY: pem().trim().replaceAll("\n", " "), // one line, as the sign-in library has it
  GITHUB_APP_PRIVATE_KEY: Buffer.from(pem()).toString("base64"),
  RESEND_API_KEY: "re_inventedOldKey_0123456789",
};
const NEW_MAIL = "re_inventedNewKey_0123456789";
const SECRETS = [...Object.values(HELD), ...Object.values(OLD), NEW_MAIL];
OLD.GITHUB_APP_ID = "7700077"; // public
const APP_KEY = createPublicKey(Buffer.from(OLD.GITHUB_APP_PRIVATE_KEY!, "base64").toString());
const ALL_ON = { VAULT_KEY_SOURCE: "kms", SIGN_IN_KEY_SOURCE: "kms", GITHUB_APP_KEY_SOURCE: "kms" };
const YES = { short_id: "sd-7", category: "production", question: "Ship moving the keys?", context_md: "The run is vault-key-move.", status: "answered", answered_by: { kind: "user", id: "u" }, answer_label: "Ship", resolved_at: Date.now() - 3_600_000 };

/** Production as the run meets it: `env` holds each setting's value and since how many days it stands. */
function production(values: Record<string, string>, days = 30) {
  const env = new Map(Object.entries(values).map(([k, value]) => [k, { value, at: Date.now() - days * 86_400_000 }]));
  return {
    env, writes: 0, asked: [] as string[], mail: [] as string[],
    value: (name: string) => env.get(name)?.value,
    aged: (name: string, d: number) => { env.get(name)!.at = Date.now() - d * 86_400_000; },
    service: { ok: true, checked: ["vault", "sign-in", "github-app"] } as any,
    stored: [{ target: "kms", done: true, needs_older: 0, unreadable: 0, safe_to_remove: true }] as any[],
    resend: (key: string) => (key === NEW_MAIL ? "sending" : "full") as string,
    // What GitHub says to a JWT the App's old key signed: which App it is, a refusal, or nothing.
    github: (() => ({ id: 7700077 })) as () => { id: number } | "refused" | "down",
    // Convex's own log of setting changes: minutes ago.
    changed: [] as { name: string; ago: number }[],
    // What goes wrong with a call, by its path, asked before the call is served. A write can be `refused`, `dropped` (no
    // answer, not made), `lost` (made, and its answer did not arrive) or made that many ms after no answer came; a read
    // just fails.
    trip: (() => undefined) as (path: string) => "refused" | "dropped" | "lost" | number | undefined,
  };
}
type Production = ReturnType<typeof production>;
const WRITE = "write", READ = "_system/cli/queryEnvironmentVariables";
/** From the nth write on, reading the settings fails. */
const blindAfter = (prod: Production, n: number, write?: "lost" | "dropped") => {
  let writes = 0;
  prod.trip = (path) => (path === WRITE ? (++writes, write) : path === READ && writes >= n ? "dropped" : undefined);
};
const SAFE = "Running the same command again is safe";

/** The run's call against that production, behind the decision given; no real server, key or mail. */
async function move(prod: Production, args: string[], { decision = YES as any, yes = "sd-7", log = true, named = "vault-key-move", env = {} as Record<string, string> } = {}) {
  const root = checkout({ cast: undefined });
  const lock = join(env.HOME ?? root, ".codecast/key-move.lock"), locked = existsSync(lock);
  const json = join(root, "decision.json");
  writeFileSync(json, typeof decision === "string" ? decision : JSON.stringify({ decision }));
  writeFileSync(join(root, "bin/cast"), readFileSync(join(root, "bin/cast"), "utf-8").replace("#!/bin/bash\n", `#!/bin/bash\nif [ "$1 $2 $4" = "decide show --json" ]; then cat "${json}"; exit; fi\n`));
  if (!log) writeFileSync(join(root, "bin/npx"), "#!/bin/bash\nexit 1\n");
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => {
    const path = new URL(req.url).pathname;
    const key = req.headers.get("authorization")!.replace(/^(Bearer|Convex) /, "");
    if (path.startsWith("/resend/")) {
      const kind = prod.resend(key);
      if (kind === "dead") return Response.json({ name: "validation_error" }, { status: 401 });
      if (path.endsWith("/emails")) { prod.mail.push(((await req.json()) as any).to); return kind === "sending" ? Response.json({ id: "m" }) : Response.json({}, { status: 403 }); }
      return kind === "full" ? Response.json({ name: "not_found" }, { status: 404 }) : Response.json({ name: "restricted_api_key" }, { status: 401 });
    }
    if (path === "/github/app") {
      const [head, claims, signature] = key.split("."), said = prod.github();
      const { iss, iat, exp } = JSON.parse(Buffer.from(claims!, "base64url").toString()), now = Date.now() / 1000;
      const good = verify("RSA-SHA256", Buffer.from(`${head}.${claims}`), APP_KEY, Buffer.from(signature!, "base64url")) && iss === "7700077" && iat < now && exp > now && exp - iat <= 600;
      prod.asked.push("github");
      return said === "down" ? new Response("", { status: 503 }) : said === "refused" || !good ? Response.json({ message: "Bad credentials" }, { status: 401 }) : Response.json(said);
    }
    if (key !== "example") return new Response("", { status: 403 });
    const body = (await req.json()) as any;
    if (path === "/api/update_environment_variables") {
      const trip = prod.trip(WRITE);
      if (trip === "refused") return new Response("", { status: 403 });
      if (trip === "dropped") return new Response("", { status: 502 });
      const make = () => {
        prod.writes++;
        for (const { name, value } of body.changes) value === null ? prod.env.delete(name) : prod.env.set(name, { value, at: Date.now() });
      };
      if (typeof trip === "number") { setTimeout(make, trip); return new Response("", { status: 502 }); }
      make();
      return new Response("", { status: trip === "lost" ? 502 : 200 });
    }
    prod.asked.push(body.path);
    if (prod.trip(body.path)) return new Response("", { status: 502 });
    if (body.path === "_system/cli/queryEnvironmentVariables") return ok([...prod.env].map(([name, v]) => ({ _creationTime: v.at, _id: name, name, value: v.value })));
    if (body.path === "_system/frontend/paginatedDeploymentEvents") {
      const { filters: { minDate }, paginationOpts: { cursor } } = body.args, page = prod.changed.map((c) => ({ _creationTime: Date.now() - c.ago * 60_000, action: "delete_environment_variable", metadata: { variable_name: c.name } })).filter((e) => e._creationTime >= minDate);
      const at = Number(cursor ?? 0); // one to a page
      return ok({ page: page.slice(at, at + 1), isDone: at + 1 >= page.length, continueCursor: String(at + 1) });
    }
    if (body.path === "connectionKeyRotation:keyServiceCheck") return ok(prod.service);
    if (body.path === "connectionKeyRotation:check") return ok(prod.stored.length > 1 ? prod.stored.shift() : prod.stored[0]);
    if (body.path === "mailKey:kind") return ok({ kind: prod.resend(prod.value("RESEND_API_KEY")!) });
    return Response.json({ status: "error" });
  } });
  // Resend's address goes to the stand-in, and every command line node was started with is kept.
  writeFileSync(join(root, "resend.mjs"), `const later = globalThis.setTimeout; globalThis.setTimeout = (f, ms, ...a) => later(f, ms / 100, ...a); const real = globalThis.fetch; globalThis.fetch = (u, i) => real(String(u).replace("https://api.resend.com/", "http://127.0.0.1:${server.port}/resend/").replace("https://api.github.com/", "http://127.0.0.1:${server.port}/github/"), i);`);
  writeFileSync(join(root, "bin/node"), `#!/bin/bash\necho "node $*" >> "${root}/argv"\nexec "${Bun.which("node")}" --import "${root}/resend.mjs" "$@"\n`);
  chmodSync(join(root, "bin/node"), 0o755);
  const p = Bun.spawn(["bash", join(root, "packages/convex/run.sh"), ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { PATH: `${root}/bin:${process.env.PATH}`, HOME: root, CLAUDECODE: "1", CODECAST_PROD_RUN: named, ...env, ...(yes ? { CODECAST_PROD_YES: yes } : {}), CONVEX_SELF_HOSTED_URL: `http://127.0.0.1:${server.port}`, CONVEX_SELF_HOSTED_ADMIN_KEY: "example" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  server.stop(true);
  if (!locked) expect(existsSync(lock)).toBe(false); // it lets go, however it ends
  const read = (name: string) => (existsSync(join(root, name)) ? readFileSync(join(root, name), "utf-8") : "");
  const r = { code, out, err, calls: read("calls"), argv: read("argv") };
  // Whatever happened, no value is shown, logged or on a command line.
  for (const value of SECRETS) expect(Object.values(r).join("\n")).not.toContain(value);
  return r;
}
const folder = () => { const d = mkdtempSync(join(tmpdir(), "run-sh-kept-")); made.push(d); return d; };
/** Refused with this reason, and production is as it was. */
async function held(prod: Production, args: string[], why: string, opts?: Parameters<typeof move>[2]) {
  const r = await move(prod, args, opts);
  expect([args.slice(0, 3), r.code, r.err.includes(why) ? why : r.err]).toEqual([args.slice(0, 3), 2, why]);
  expect(prod.writes).toBe(0);
  return r;
}

test("vault-key-move makes its reads and its move, recorded, and no other call", async () => {
  const prod = production({});
  for (const args of [["connectionKeyRotation:keyServiceCheck"], ["connectionKeyRotation:check", '{"resume":{"table":"secrets","cursor":null,"places":{}}}'], ["connectionKeyRotation:run", '{"dry":false}'], ["refreshSecrets:countOld"], ["mailKey:kind"]]) {
    const r = await move(prod, args);
    expect([args, r.code]).toEqual([args, 0]);
    expect(r.calls).toContain('"actor":"vault-key-move, someone@example.com on ');
    expect(r.calls.trim().split("\n").at(-1)).toBe(`npx convex run ${args.join(" ")}`);
  }
  const MOVE = { env: { CLAUDECODE: "1", CODECAST_PROD_RUN: "vault-key-move", CODECAST_PROD_YES: "sd-7" } };
  for (const args of [
    ["connectionKeyRotation:replace", "{}"], ["connectionKeyRotation:run", '{"dry":false}', "--push"], ["connectionKeyRotation:run", "--push"],
    ["refreshSecrets:forget", "{}"], ["data", "refresh_secrets"], ["endSessions:run"], ["endSessions:run", '{"dry":false}'], ["users:listUsers", "{}"],
    ["env", "list"], ["env", "get", "JWT_PRIVATE_KEY"], ["env", "set", "VAULT_KEY_SOURCE", "kms"], ["env", "remove", "JWT_PRIVATE_KEY"],
    ["key-move"], ["key-move", "list"], ["key-move", "send", "here"], ["key-move", "retire", "JWKS"], ["key-move", "replace", "JWT_PRIVATE_KEY", "/a", "/b"], ["key-move", "--local", "state"],
  ]) refused(run(args, MOVE));
  refused(run(["key-move", "state"], { env: { CODECAST_PROD_RUN: "product-fit" } }));
  refused(run(["refreshSecrets:countOld"], { env: { CLAUDECODE: "1" } }));
  const person = run(["key-move", "state"], { answer: "y" });
  expect([person.code, person.calls]).toEqual([2, []]);
  expect(person.said).toContain("only changed by the named run vault-key-move");
}, MANY_RUNS_MS);

test("vault-key-move works only behind a person's yes to this run", async () => {
  const prod = production({ ...OLD, ...HELD });
  for (const [decision, why] of [
    ["not json", "could not be read"],
    [{ ...YES, short_id: "sd-8" }, "could not be read"],
    [{ ...YES, context_md: "Another thing." }, "not about this run"],
    [{ ...YES, category: "review" }, "no production card"],
    [{ ...YES, status: "pending", answered_by: undefined }, "is pending"],
    [{ ...YES, status: "withdrawn" }, "is withdrawn"],
    [{ ...YES, answered_by: { kind: "role", id: "r" } }, "not answered by a person on the card"],
    [{ ...YES, answered_by: { kind: "user", id: "u", via: "c" } }, "not answered by a person on the card"],
    [{ ...YES, answer_label: "No" }, "not answered Ship or Yes"],
    [{ ...YES, answer_label: "Shipping can wait" }, "not answered Ship or Yes"],
    [{ ...YES, answer_label: undefined }, "not answered Ship or Yes"],
    [{ ...YES, resolved_at: Date.now() - 61 * 86_400_000 }, "older than 60 days"],
    [{ ...YES, resolved_at: undefined }, "older than 60 days"],
  ] as [any, string][]) {
    const r = await held(prod, ["key-move", "switch", "VAULT_KEY_SOURCE"], why, { decision });
    expect([r.calls, prod.asked]).toEqual(["", []]);
  }
  for (const yes of ["", "sd-", "7", "--json"]) await held(prod, ["connectionKeyRotation:run", '{"dry":false}'], "name the decision with the yes", { yes });
  // The way back stays open when the yes has grown old, and not without one.
  const old = { ...YES, resolved_at: Date.now() - 90 * 86_400_000 };
  expect((await move(prod, ["key-move", "back", "VAULT_KEY_SOURCE"], { decision: old })).code).toBe(0);
  prod.writes = 0;
  await held(prod, ["key-move", "back", "VAULT_KEY_SOURCE"], "not answered Ship or Yes", { decision: { ...old, answer_label: "No" } });
  expect((await move(prod, ["key-move", "state"], { decision: { ...YES, answer_text: "but slowly" } })).err).toContain("came with a note");
}, MANY_RUNS_MS);

test("key-move sends only the key service's own file, and takes it back while nothing uses it", async () => {
  const good = keyFile();
  const link = `${good}-link`;
  symlinkSync(good, link);
  const prod = production(OLD);
  const two = JSON.stringify({ keys: [{ kid: KEY_ID(2) }, { kid: KEY_ID(3) }] });
  for (const [file, why] of [
    [link, "cannot be opened"], [`${good}-none`, "cannot be opened"], [keyFile({}, 0o644), "mode 600"], [listFile(""), "missing"],
    [keyFile({ VAULT_RECOVERY_PUBLIC_KEY: undefined }), "missing"], [keyFile({ GITHUB_APP_KMS_KEY_ARN: undefined }), "missing"],
    [keyFile({}, undefined, "JWKS='x'\n"), "something else"], [keyFile({}, undefined, `VAULT_KMS_KEY_ARN='${HELD.VAULT_KMS_KEY_ARN}'\n`), "twice"],
    [keyFile({}, undefined, "JWT_PRIVATE_KEY=x\n"), "is not NAME="], [keyFile({ VAULT_KMS_KEY_ARN: "elsewhere" }), "does not look like one"],
    [keyFile({ SIGN_IN_JWKS: JSON.stringify({ keys: [{ kid: KEY_ID(3) }] }) }), "signing key alone"], [keyFile({ SIGN_IN_JWKS: two }), "signing key alone"], [keyFile({ SIGN_IN_JWKS: '{"keys":[{x}]}' }), "signing key alone"],
  ] as const) expect((await held(prod, ["key-move", "send", file], why)).calls).toBe("");
  expect((await move(prod, ["key-move", "send", good])).code).toBe(0);
  for (const [name, value] of Object.entries(HELD)) expect(prod.value(name)).toBe(value);
  // A new access key goes in alone; another key does not take the place of one in use.
  prod.aged("SIGN_IN_KMS_KEY_ARN", 20);
  const fresh = keyFile({ VAULT_KMS_SECRET_ACCESS_KEY: "d".repeat(40) });
  expect((await move(prod, ["key-move", "send", fresh])).out).toMatch(/^set VAULT_KMS_SECRET_ACCESS_KEY, 40 characters, fingerprint [0-9a-f]{12}\n$/);
  expect(prod.env.get("SIGN_IN_KMS_KEY_ARN")!.at).toBeLessThan(Date.now() - 19 * 86_400_000);
  prod.writes = 0;
  await held(prod, ["key-move", "send", keyFile({ VAULT_KMS_KEY_ARN: HELD.GITHUB_APP_KMS_KEY_ARN })], "set to another one");
  prod.env.set("SIGN_IN_KEY_SOURCE", { value: "kms", at: 0 });
  await held(prod, ["key-move", "unsend"], "take it back first");
  prod.env.delete("SIGN_IN_KEY_SOURCE");
  prod.stored = [{ done: true, needs_older: 2, unreadable: 0 }];
  await held(prod, ["key-move", "unsend"], "2 stored values are still under the key service");
  prod.stored = [{ done: true, needs_older: 0, unreadable: 0 }];
  expect((await move(prod, ["key-move", "unsend"])).code).toBe(0);
  expect([...prod.env.keys()].sort()).toEqual([...Object.keys(OLD), "SIGN_IN_JWKS"].sort());
}, MANY_RUNS_MS);

test("key-move turns a switch on when its key answers, and off while the old key is there", async () => {
  for (const [name, proves, old] of [["VAULT_KEY_SOURCE", "vault", "CONNECTION_SECRETS_KEY"], ["SIGN_IN_KEY_SOURCE", "sign-in", "JWKS"], ["SIGN_IN_KEY_SOURCE", "sign-in", "JWT_PRIVATE_KEY"], ["GITHUB_APP_KEY_SOURCE", "github-app", "GITHUB_APP_PRIVATE_KEY"]] as const) {
    const prod = production({ ...OLD, ...HELD });
    prod.service = { ok: false, reason: "AccessDeniedException" };
    await held(prod, ["key-move", "switch", name], `does not answer for ${proves}: AccessDeniedException`);
    prod.service = { ok: true, checked: ["vault", "sign-in", "github-app"].filter((c) => c !== proves) };
    await held(prod, ["key-move", "switch", name], `does not answer for ${proves}`);
    prod.service.checked.push(proves);
    await held(prod, ["key-move", "switch", name], "nothing was changed", { log: false });
    const on = await move(prod, ["key-move", "switch", name]);
    expect([on.code, on.out, prod.value(name)]).toEqual([0, `${name} is on\n`, "kms"]);
    expect(on.calls).toContain(`"fn":"key-move:switch","args_json":"{\\"setting\\":\\"${name}\\",\\"decision\\":\\"sd-7\\",\\"at\\":\\"`);
    prod.writes = 0;
    const kept = prod.env.get(old)!;
    if (old === "JWKS") prod.env.set(old, { value: NO_KEYS, at: 0 }); else prod.env.delete(old);
    await held(prod, ["key-move", "back", name], `${old} has been retired`);
    prod.env.set(old, kept);
    // The way back does not wait for the access log.
    expect((await move(prod, ["key-move", "back", name], { log: false })).code).toBe(0);
    expect(prod.value(name)).toBeUndefined();
  }
  const prod = production({ ...OLD, ...HELD, ...ALL_ON });
  const refuse = ["key-move", "switch", "SIGN_IN_OLD_REFRESH_TOKENS"];
  prod.aged("SIGN_IN_KMS_KEY_ARN", 13);
  await held(prod, refuse, "stand for 14 days");
  prod.aged("SIGN_IN_KMS_KEY_ARN", 15);
  await held(prod, refuse, "JWKS has to be retired first");
  prod.env.set("JWKS", { value: NO_KEYS, at: Date.now() });
  expect((await move(prod, refuse)).code).toBe(0);
  expect(prod.value("SIGN_IN_OLD_REFRESH_TOKENS")).toBe("refuse");
  prod.writes = 0;
  await held(prod, ["key-move", "switch", "JWT_PRIVATE_KEY"], "no switch of this run");
  await held(prod, ["key-move", "back", "SITE_URL"], "no switch of this run");
}, MANY_RUNS_MS);

test("key-move takes an old key away only once its conditions hold, saved first, and puts it back", async () => {
  const dir = folder();
  const prod = production({ ...OLD, ...HELD, ...ALL_ON });
  for (const [name, by] of [["CONNECTION_SECRETS_KEY", "VAULT_KEY_SOURCE"], ["JWKS", "SIGN_IN_KEY_SOURCE"], ["GITHUB_APP_PRIVATE_KEY", "GITHUB_APP_KEY_SOURCE"]] as const) {
    const args = ["key-move", "retire", name, join(dir, name)];
    prod.env.delete(by);
    await held(prod, args, `${by} is not on`);
    prod.env.set(by, { value: "kms", at: Date.now() - 6.9 * 86_400_000 });
    await held(prod, args, "on for 6.9 days, and 7 are needed");
    prod.aged(by, 7.1);
    const { service } = prod;
    prod.service = { ok: false, reason: "no answer" };
    await held(prod, args, "does not answer");
    prod.service = service;
    if (name === "CONNECTION_SECRETS_KEY") {
      const { stored } = prod;
      for (const bad of [{ safe_to_remove: false, needs_older: 3, unreadable: 0 }, { safe_to_remove: true, target: "env", needs_older: 0, unreadable: 0 }]) {
        prod.stored = [{ target: "kms", done: false, next: { table: "users", cursor: null, places: {} } }, { target: "kms", done: true, ...bad }];
        await held(prod, args, "does not say safe_to_remove");
      }
      prod.stored = stored;
      const recovery = prod.env.get("VAULT_RECOVERY_PUBLIC_KEY")!;
      prod.env.delete("VAULT_RECOVERY_PUBLIC_KEY");
      await held(prod, args, "no recovery key is set");
      prod.env.set("VAULT_RECOVERY_PUBLIC_KEY", recovery);
    }
    expect(existsSync(join(dir, name))).toBe(false);
    const r = await move(prod, args);
    expect([r.code, prod.value(name)]).toEqual([0, name === "JWKS" ? NO_KEYS : undefined]);
    expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(dir, name), "utf-8")).values[name]).toBe(OLD[name]);
    prod.writes = 0;
    await held(prod, ["key-move", "retire", name, join(dir, "again")], "retired already");
  }
  expect(prod.value("CONNECTION_SECRETS_KEY_PREVIOUS")).toBeUndefined();
  const jwt = ["key-move", "retire", "JWT_PRIVATE_KEY", join(dir, "JWT_PRIVATE_KEY")];
  await held(prod, jwt, "JWKS has to be retired for 1 day first");
  prod.aged("JWKS", 1.1);
  expect((await move(prod, jwt)).code).toBe(0);
  // Every one goes back as it was, and only over what this run left.
  for (const name of ["JWT_PRIVATE_KEY", "JWKS", "GITHUB_APP_PRIVATE_KEY", "CONNECTION_SECRETS_KEY"]) {
    expect((await move(prod, ["key-move", "restore", name, join(dir, name)])).code).toBe(0);
    prod.writes = 0;
    const again = await move(prod, ["key-move", "restore", name, join(dir, name)]);
    expect([again.code, again.out, prod.writes]).toEqual([0, expect.stringContaining("production has it already"), 0]);
    const back = prod.env.get(name)!;
    prod.env.set(name, { value: "something newer", at: 0 });
    await held(prod, ["key-move", "restore", name, join(dir, name)], "has been set since");
    prod.env.set(name, back);
  }
  for (const [name, value] of Object.entries(OLD)) expect(prod.value(name)).toBe(value);
}, MANY_RUNS_MS);

test("key-move puts back nothing but what it saved, and saves to nowhere it could be lost or published", async () => {
  const dir = folder();
  const prod = production({ ...OLD, ...HELD, ...ALL_ON });
  const file = join(dir, "kept");
  expect((await move(prod, ["key-move", "retire", "GITHUB_APP_PRIVATE_KEY", file])).code).toBe(0);
  prod.writes = 0;
  const kept = JSON.parse(readFileSync(file, "utf-8"));
  const other = { ...kept, values: { GITHUB_APP_PRIVATE_KEY: OLD.GITHUB_APP_PRIVATE_KEY!.replace("A", "B") } };
  const more = { ...kept, values: { ...kept.values, SITE_URL: "https://example.test" } };
  for (const changed of [other, more, { ...kept, seal: undefined }, { ...kept, at: "2026-01-01" }]) await held(prod, ["key-move", "restore", "GITHUB_APP_PRIVATE_KEY", listFile(JSON.stringify(changed))], "not what this run saved");
  await held(prod, ["key-move", "restore", "JWT_PRIVATE_KEY", file], "holds no saved JWT_PRIVATE_KEY");
  await held(prod, ["key-move", "restore", "GITHUB_APP_PRIVATE_KEY", listFile(JSON.stringify(kept), 0o644)], "mode 600");
  await held(prod, ["key-move", "restore", "SITE_URL", file], "no key this run takes away");
  await held(prod, ["key-move", "retire", "SITE_URL", join(dir, "x")], "no old key of this run");
  await held(prod, ["key-move", "retire", "JWKS", file], "there already");
  await held(prod, ["key-move", "retire", "JWKS", join(dir, "none/x")], "not there");
  mkdirSync(join(dir, "repo/.git"), { recursive: true });
  mkdirSync(join(dir, "repo/deep"));
  await held(prod, ["key-move", "retire", "JWKS", join(dir, "repo/deep/x")], "inside a checkout");
  expect(readdirSync(dir).sort()).toEqual(["kept", "repo"]);
}, MANY_RUNS_MS);

test("key-move replaces the mail key with one that can only send, and can", async () => {
  const dir = folder();
  const prod = production(OLD);
  const args = (key: string, to = "old") => ["key-move", "replace", "RESEND_API_KEY", listFile(`${key}\n`), join(dir, to)];
  await held(prod, args("not a key"), "does not hold a Resend key alone");
  await held(prod, args(OLD.RESEND_API_KEY!), "set already");
  prod.resend = () => "full";
  await held(prod, args(NEW_MAIL), "does not say that the new key may only send");
  prod.resend = (key) => (key === NEW_MAIL ? "elsewhere" : "full"); // may only send, and not from codecast's domain
  await held(prod, args(NEW_MAIL), "cannot send codecast's mail (HTTP 403)");
  expect(readdirSync(dir)).toEqual([]);
  prod.resend = (key) => (key === NEW_MAIL ? "sending" : "full");
  const r = await move(prod, args(NEW_MAIL));
  expect([r.code, prod.value("RESEND_API_KEY")]).toEqual([0, NEW_MAIL]);
  expect(r.out).toContain("production's own check: sending");
  expect(new Set(prod.mail)).toEqual(new Set(["delivered@resend.dev"]));
  expect((await move(prod, ["key-move", "restore", "RESEND_API_KEY", join(dir, "old")])).code).toBe(0);
  expect(prod.value("RESEND_API_KEY")).toBe(OLD.RESEND_API_KEY);
  prod.env.set("RESEND_API_KEY", { value: "re_inventedThirdKey_0123456789", at: 0 });
  prod.writes = 0;
  await held(prod, ["key-move", "restore", "RESEND_API_KEY", join(dir, "old")], "has been set since");
  // The address the check sends from is the one codecast sends from.
  const { EMAIL_FROM } = await import("../convex/emails/send");
  expect(readFileSync(join(import.meta.dir, "key-move.mjs"), "utf-8")).toContain(`const MAIL_FROM = "${EMAIL_FROM}";`);
}, MANY_RUNS_MS);

test("key-move puts the old mail key back by itself when production's own check fails, and says which key is there", async () => {
  const print = (v: string) => new Bun.CryptoHasher("sha256").update(v).digest("hex").slice(0, 12);
  const mail = "RESEND_API_KEY", old = OLD[mail]!;
  const run = async (trip: (prod: Production) => void) => {
    const prod = production(OLD), to = join(folder(), "old");
    trip(prod);
    const args = ["key-move", "replace", mail, listFile(NEW_MAIL), to];
    const r = await move(prod, args);
    expect(r.code).toBe(2);
    return { prod, to, args, ...r };
  };
  // The check says something else, or nothing.
  for (const [trip, why] of [
    [(p: Production) => { let asked = 0; p.resend = (key) => (key !== NEW_MAIL ? "full" : ++asked > 2 ? "full" : "sending"); }, "says full"],
    [(p: Production) => { p.trip = (path) => (path === "mailKey:kind" ? "dropped" : undefined); }, "gave no answer"],
  ] as const) {
    const r = await run(trip);
    expect(r.err).toContain(why);
    expect(r.err).toContain(`The old mail key was put back. Production now has ${mail}, ${old.length} characters, fingerprint ${print(old)}`);
    expect([r.prod.value(mail), r.prod.writes]).toEqual([old, 2]);
    // The same command goes through once the check answers.
    r.prod.trip = () => undefined;
    r.prod.resend = (key) => (key === NEW_MAIL ? "sending" : "full");
    expect([(await move(r.prod, r.args)).code, r.prod.value(mail)]).toEqual([0, NEW_MAIL]);
  }
  // Putting it back is refused: production is known to have the new one.
  let writes = 0;
  const refusedBack = await run((p) => { p.trip = (path) => (path === "mailKey:kind" ? "dropped" : path === WRITE && ++writes === 2 ? "refused" : undefined); });
  expect(refusedBack.prod.value(mail)).toBe(NEW_MAIL);
  expect(refusedBack.err).toContain(`Production now has the new mail key, ${mail}, ${NEW_MAIL.length} characters, fingerprint ${print(NEW_MAIL)}`);
  // Nothing can be read any more.
  const blind = await run((p) => blindAfter(p, 1));
  expect(blind.err).not.toContain("Production now has");
  expect([blind.prod.value(mail), blind.prod.writes]).toEqual([NEW_MAIL, 1]); // and nothing is written blind
  for (const r of [refusedBack, blind]) expect(r.err).toContain(`packages/convex/run.sh key-move restore ${mail} '${r.to}'`);
  expect(blind.err).toContain("It cannot be told which mail key production now has.");
  // Whichever it has, the command it named ends with the old one.
  for (const has of [old, NEW_MAIL]) {
    blind.prod.trip = () => undefined;
    blind.prod.env.set(mail, { value: has, at: 0 });
    expect([(await move(blind.prod, ["key-move", "restore", mail, blind.to])).code, blind.prod.value(mail)]).toEqual([0, old]);
  }
  // Refused at once: the old key never left, and nothing is written twice.
  const never = await run((p) => { p.trip = (path) => (path === WRITE ? "refused" : undefined); });
  expect([never.prod.value(mail), never.prod.writes, never.err.includes("Production still has the old mail key")]).toEqual([old, 0, true]);
  // Somebody else's key is not written over.
  const third = "re_inventedThirdKey_0123456789";
  const other = await run((p) => { let n = 0; p.trip = (path) => { if (path === WRITE) n++; else if (n) p.env.set(mail, { value: third, at: 0 }); return undefined; }; });
  expect([other.prod.value(mail), other.prod.writes, other.err.includes("another mail key")]).toEqual([third, 1, true]);
}, MANY_RUNS_MS);

test("key-move never puts an old mail key back by itself once the new one is proven, or over what it did not write", async () => {
  const mail = "RESEND_API_KEY", old = OLD[mail]!, dir = folder();
  const args = (to: string) => ["key-move", "replace", mail, listFile(NEW_MAIL), join(dir, to)];
  const noCheck = (path: string) => (path === "mailKey:kind" ? "dropped" as const : undefined);
  const prod = production(OLD);
  expect((await move(prod, args("a"))).code).toBe(0);
  expect(statSync(join(dir, "a.proven")).mode & 0o777).toBe(0o600);
  // The old key is deleted at Resend, and the same command runs again on a bad moment.
  prod.resend = (key) => (key === NEW_MAIL ? "sending" : "dead");
  prod.trip = noCheck;
  prod.writes = 0;
  const again = await held(prod, args("a"), "was proven in production before");
  expect(again.err).toContain("Production still has the new mail key");
  // Nor may a person put a dead key back without knowing.
  prod.trip = () => undefined;
  await held(prod, ["key-move", "restore", mail, join(dir, "a")], "Resend does not say that the saved key still works");
  // Put back by a person while it lived, then replaced once more: proven stays proven.
  prod.resend = (key) => (key === NEW_MAIL ? "sending" : "full");
  expect((await move(prod, ["key-move", "restore", mail, join(dir, "a")])).code).toBe(0);
  expect(JSON.parse(readFileSync(join(dir, "a.replaced"), "utf-8")).values[mail]).toBe(NEW_MAIL); // what it took the place of
  prod.trip = noCheck;
  expect([(await move(prod, args("a"))).code, prod.value(mail)]).toEqual([2, NEW_MAIL]);

  // Not proven, and this command did not write it: it was a run before that could not tell.
  const later = production(OLD);
  blindAfter(later, 1);
  expect((await move(later, args("b"))).code).toBe(2);
  later.trip = noCheck;
  later.writes = 0;
  await held(later, args("b"), "did not write");
  expect(later.value(mail)).toBe(NEW_MAIL);

  // Written by this command, and the old key is dead at Resend already.
  const dead = production(OLD);
  dead.trip = noCheck;
  dead.resend = (key) => (key === NEW_MAIL ? "sending" : "dead");
  const r = await move(dead, args("c"));
  expect([r.code, dead.value(mail), dead.writes, r.err.includes("does not say that the old key still works")]).toEqual([2, NEW_MAIL, 1, true]);

  // Somebody sets a third key while the check runs.
  const third = "re_inventedThirdKey_0123456789";
  const beside = production(OLD);
  beside.trip = (path) => { if (path !== "mailKey:kind") return undefined; beside.env.set(mail, { value: third, at: 0 }); return "dropped"; };
  const b = await move(beside, args("d"));
  expect([b.code, beside.value(mail), beside.writes, b.err.includes("nothing was put back")]).toEqual([2, third, 1, true]);
  // The record belongs to its file: a new file beside an old record is refused.
  writeFileSync(join(dir, "e.proven"), "");
  await held(production(OLD), args("e"), "record of another");
}, MANY_RUNS_MS);

test("key-move waits out a change that had no answer, and says that it can still land", async () => {
  const mail = "RESEND_API_KEY", old = OLD[mail]!;
  const args = () => ["key-move", "replace", mail, listFile(NEW_MAIL), join(folder(), "old")];
  // It lands while the tool still reads: seen, checked, and nothing goes back.
  const soon = production(OLD);
  soon.trip = (path) => (path === WRITE ? 400 : undefined);
  const s = await move(soon, args());
  expect([s.code, soon.value(mail), soon.writes]).toEqual([0, NEW_MAIL, 1]);
  // It lands after the tool gave up: it wrote nothing over it, and named the command that shows it.
  const late = production(OLD);
  late.trip = (path) => (path === WRITE ? 6_000 : undefined);
  const l = await move(late, args());
  expect([l.code, late.value(mail), late.writes]).toEqual([2, old, 0]);
  expect(l.err).toContain("2 minutes");
  expect(l.err).toMatch(/can still land.*packages\/convex\/run\.sh key-move state`/);
  while (!late.writes) await Bun.sleep(100);
  expect(late.value(mail)).toBe(NEW_MAIL);
  expect((await move(late, ["key-move", "state"])).code).toBe(0);
  // The putting back is itself late: it is not said to have failed for good.
  const back = production(OLD);
  let writes = 0;
  back.trip = (path) => (path === "mailKey:kind" ? "dropped" : path === WRITE && ++writes === 2 ? 6_000 : undefined);
  const b = await move(back, args());
  expect([b.code, b.err.includes("Production now has the new mail key"), b.err.includes("can still land")]).toEqual([2, true, true]);
}, MANY_RUNS_MS);

test("key-move writes only over what it judged", async () => {
  const dir = folder();
  /** At the nth read of the settings somebody else has just changed one. */
  const beside = (prod: Production, n: number, name: string, value: string | null) => {
    let reads = 0;
    prod.trip = (path) => { if (path === READ && ++reads === n) value === null ? prod.env.delete(name) : prod.env.set(name, { value, at: 0 }); return undefined; };
  };
  const all = { ...OLD, ...HELD, ...ALL_ON };
  for (const [i, [args, name, value, from]] of ([
    [["retire", "CONNECTION_SECRETS_KEY", "SAVE"], "CONNECTION_SECRETS_KEY", "somebody-elses-new-key-0123456789-0123456", all],
    [["retire", "CONNECTION_SECRETS_KEY", "SAVE"], "VAULT_KEY_SOURCE", null, all],
    [["retire", "GITHUB_APP_PRIVATE_KEY", "SAVE"], "GITHUB_APP_KMS_KEY_ARN", null, all],
    [["switch", "VAULT_KEY_SOURCE"], "VAULT_KMS_SECRET_ACCESS_KEY", "e".repeat(40), { ...OLD, ...HELD }],
    [["back", "SIGN_IN_KEY_SOURCE"], "JWT_PRIVATE_KEY", null, all],
    [["unsend"], "GITHUB_APP_KEY_SOURCE", "kms", { ...OLD, ...HELD }],
    [["send", "FILE"], "VAULT_KMS_KEY_ARN", "arn:other", OLD],
    [["replace", "RESEND_API_KEY", "MAIL", "SAVE"], "RESEND_API_KEY", "re_inventedThirdKey_0123456789", OLD],
  ] as [string[], string, string | null, Record<string, string>][]).entries()) {
    const prod = production(from), before = prod.env.size;
    beside(prod, 2, name, value);
    const file = join(dir, `s${i}`);
    await held(prod, ["key-move", ...args.map((a) => (a === "SAVE" ? file : a === "FILE" ? keyFile() : a === "MAIL" ? listFile(NEW_MAIL) : a))], `${name} was changed by somebody else in the meantime`);
    expect(Math.abs(prod.env.size - before)).toBeLessThanOrEqual(1);
  }
  // `restore`, the same.
  const prod = production(all), kept = join(dir, "kept");
  expect((await move(prod, ["key-move", "retire", "JWKS", kept])).code).toBe(0);
  prod.writes = 0;
  beside(prod, 2, "JWKS", "somebody else's");
  await held(prod, ["key-move", "restore", "JWKS", kept], "JWKS was changed by somebody else in the meantime");
  // In the moment left between the last look and the write: seen afterwards, and said.
  const gap = production(all);
  gap.trip = (path) => { if (path === WRITE) gap.env.delete("VAULT_KEY_SOURCE"); return undefined; };
  const r = await move(gap, ["key-move", "retire", "CONNECTION_SECRETS_KEY", join(dir, "gap")]);
  expect([r.code, r.err.includes("VAULT_KEY_SOURCE was changed by somebody else at the same moment")]).toEqual([2, true]);
  expect(JSON.parse(readFileSync(join(dir, "gap"), "utf-8")).values.CONNECTION_SECRETS_KEY).toBe(OLD.CONNECTION_SECRETS_KEY);
}, MANY_RUNS_MS);

test("key-move takes nothing away while a stored value opens under no key, and shows how many", async () => {
  const dir = folder(), lost = { places: { "secrets.value": { unreadable: 2 }, "users.github_access_token": { unreadable: 1 } } };
  const prod = production({ ...OLD, ...HELD });
  prod.stored = [{ target: "legacy", done: true, needs_older: 0, unreadable: 3, ...lost }];
  await held(prod, ["key-move", "unsend"], "3 stored values open under no key (secrets.value 2, users.github_access_token 1)");
  prod.stored = [{ target: "legacy", done: true, needs_older: 0 }];
  await held(prod, ["key-move", "unsend"], "open under no key");
  prod.stored = [{ target: "legacy", done: true, needs_older: 0, unreadable: 0, places: { "secrets.value": { changed: 1 } } }];
  await held(prod, ["key-move", "unsend"], "1 stored value was being written");
  for (const [name, value] of Object.entries(ALL_ON)) prod.env.set(name, { value, at: 0 });
  prod.env.set("JWKS", { value: NO_KEYS, at: 0 });
  prod.stored = [{ target: "kms", done: true, needs_older: 0, unreadable: 3, safe_to_remove: false, ...lost }];
  for (const name of ["CONNECTION_SECRETS_KEY", "JWT_PRIVATE_KEY", "GITHUB_APP_PRIVATE_KEY"]) await held(prod, ["key-move", "retire", name, join(dir, name)], "3 stored values open under no key");
  prod.env.set("JWKS", { value: OLD.JWKS!, at: 0 });
  await held(prod, ["key-move", "retire", "JWKS", join(dir, "JWKS")], "3 stored values open under no key");
  expect(readdirSync(dir)).toEqual([]);
}, MANY_RUNS_MS);

test("one verb at a time on a machine: the next is refused at once, and told by whom", async () => {
  const home = folder(), lock = join(home, ".codecast/key-move.lock"), env = { HOME: home };
  const prod = production({ ...OLD, ...HELD });
  const on = ["key-move", "switch", "VAULT_KEY_SOURCE"], off = ["key-move", "back", "VAULT_KEY_SOURCE"], run = ["connectionKeyRotation:run", '{"dry":false}'];
  // While the first one reads, the others are started, from checkouts of their own.
  const others: Awaited<ReturnType<typeof move>>[] = [];
  const slow = production({ ...OLD, ...HELD });
  slow.trip = (path) => (path === WRITE ? 800 : undefined); // it waits for an answer meanwhile
  const running = move(slow, on, { env });
  for (let i = 0; i < 300 && !existsSync(lock); i++) await Bun.sleep(10);
  await Bun.sleep(100);
  expect(JSON.parse(readFileSync(lock, "utf-8"))).toMatchObject({ what: "switch VAULT_KEY_SOURCE", decision: "sd-7" });
  for (const args of [on, off, run]) others.push(await move(prod, args, { env }));
  for (const r of others) {
    expect([r.code, prod.writes]).toEqual([2, 0]);
    expect(r.err).toMatch(/held by switch VAULT_KEY_SOURCE \(pid \d+, sd-7, since \d{4}-.*\)/);
  }
  expect(others[2]!.calls).not.toContain("npx convex run connectionKeyRotation:run");
  // Reading needs no lock.
  expect((await move(prod, ["key-move", "state"], { env })).code).toBe(0);
  expect([(await running).code, slow.value("VAULT_KEY_SOURCE")]).toEqual([0, "kms"]);
  expect([(await move(prod, on, { env })).code, prod.value("VAULT_KEY_SOURCE")]).toEqual([0, "kms"]);
  expect((await move(prod, run, { env })).calls).toContain("npx convex run connectionKeyRotation:run");
  // One that was killed leaves its lock: its change may be half way, so a person looks first. The way back is no exception.
  writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 1, what: "retire JWKS", decision: "sd-7", at: "2026-12-30T00:00:00.000Z" }));
  prod.writes = 0;
  const left = await held(prod, off, "retire JWKS", { env });
  expect(left.err).toContain("no longer runs");
  expect(left.err).toMatch(/key-move state`, then delete/);
  writeFileSync(lock, "");
  await held(prod, off, "left no name", { env });
  rmSync(lock);
  // Taken away under a verb that runs: it writes nothing more.
  const taken = production({ ...OLD, ...HELD });
  let seen = 0;
  taken.trip = (path) => { if (path === READ && ++seen === 2) rmSync(lock); return undefined; };
  await held(taken, on, "its lock is gone", { env });
  // The old exception is no more, and no landing is waited for.
  expect(readFileSync(join(REPO, "packages/convex/run.sh"), "utf-8")).not.toMatch(/repo lease|NO_LEASE/);
}, MANY_RUNS_MS);

test("key-move returns to the App's old key only when GitHub says it still takes it", async () => {
  const name = "GITHUB_APP_PRIVATE_KEY", file = join(folder(), "app"), off = ["key-move", "back", "GITHUB_APP_KEY_SOURCE"], restore = ["key-move", "restore", name, file];
  const prod = production({ ...OLD, ...HELD, ...ALL_ON });
  const NO = [["refused", "HTTP 401"], ["down", "HTTP 503"], [{ id: 5 }, "another App"]] as const;
  for (const [said, why] of NO) {
    prod.github = () => said as any;
    const r = await held(prod, off, "GitHub does not say that it still takes the old App key");
    expect(r.err).toContain(why);
  }
  const id = prod.env.get("GITHUB_APP_ID")!;
  prod.env.delete("GITHUB_APP_ID");
  await held(prod, off, "GitHub does not say");
  prod.env.set("GITHUB_APP_ID", id);
  // Taking it away needs no such answer.
  expect((await move(prod, ["key-move", "retire", name, file])).code).toBe(0);
  prod.writes = 0;
  for (const [said] of NO) { prod.github = () => said as any; await held(prod, restore, "GitHub does not say"); }
  prod.github = () => ({ id: 7700077 });
  prod.asked = [];
  expect([(await move(prod, restore)).code, prod.value(name), prod.asked.includes("github")]).toEqual([0, OLD[name], true]);
  expect([(await move(prod, off)).code, prod.value("GITHUB_APP_KEY_SOURCE")]).toEqual([0, undefined]);
  // The other ways back do not ask it.
  prod.github = () => "down";
  expect((await move(prod, ["key-move", "back", "VAULT_KEY_SOURCE"])).code).toBe(0);
}, MANY_RUNS_MS);

test("key-move does not send a settings file older than what production was given last", async () => {
  const prod = production(OLD), first = keyFile();
  expect((await move(prod, ["key-move", "send", first])).code).toBe(0);
  const second = keyFile({ VAULT_KMS_ACCESS_KEY_ID: "B".repeat(20), VAULT_KMS_SECRET_ACCESS_KEY: "e".repeat(40) });
  utimesSync(second, new Date(), new Date(Date.now() + 1000));
  expect((await move(prod, ["key-move", "send", second])).code).toBe(0);
  prod.writes = 0;
  const r = await held(prod, ["key-move", "send", first], "is older than");
  expect(r.err).toContain("VAULT_KMS_ACCESS_KEY_ID and VAULT_KMS_SECRET_ACCESS_KEY");
  expect(prod.value("VAULT_KMS_SECRET_ACCESS_KEY")).toBe("e".repeat(40));
  // Sending the newest once more is no trouble, whatever its age.
  utimesSync(second, new Date(0), new Date(0));
  expect([(await move(prod, ["key-move", "send", second])).code, prod.writes]).toEqual([0, 0]);
  // What is not set there is no reason to refuse.
  prod.env.delete("VAULT_RECOVERY_PUBLIC_KEY");
  expect((await move(prod, ["key-move", "send", second])).code).toBe(0);
}, MANY_RUNS_MS);

test("key-move unsend waits 35 minutes after the switch went off, by production's own log", async () => {
  const prod = production({ ...OLD, ...HELD });
  prod.stored = [{ target: "legacy", done: true, needs_older: 0, unreadable: 0 }];
  prod.changed = [{ name: "SITE_URL", ago: 1 }, { name: "VAULT_KEY_SOURCE", ago: 20 }];
  await held(prod, ["key-move", "unsend"], "VAULT_KEY_SOURCE was changed 20 minutes ago, and 35 are needed");
  prod.trip = (path) => (path.includes("DeploymentEvents") ? "dropped" : undefined);
  await held(prod, ["key-move", "unsend"], "This command changed nothing");
  prod.trip = () => undefined;
  prod.changed = [{ name: "SITE_URL", ago: 1 }, { name: "VAULT_KEY_SOURCE", ago: 36 }];
  expect((await move(prod, ["key-move", "unsend"])).code).toBe(0);
}, MANY_RUNS_MS);

test("key-move judges each wait before it looks at what is stored, however long that look takes", async () => {
  const crossing = (values: Record<string, string>, late: (prod: Production) => void) => {
    const prod = production(values);
    const seen = { scans: 0 };
    prod.trip = (path) => { if (path === "connectionKeyRotation:check") { seen.scans++; late(prod); } return undefined; };
    return { prod, seen };
  };
  // Minute 28 when it starts, minute 36 when the look is over: a value written in between was not seen.
  const off = crossing({ ...OLD, ...HELD }, (prod) => { prod.changed = [{ name: "VAULT_KEY_SOURCE", ago: 36 }]; });
  off.prod.stored = [{ target: "legacy", done: true, needs_older: 0, unreadable: 0 }];
  off.prod.changed = [{ name: "VAULT_KEY_SOURCE", ago: 28 }];
  await held(off.prod, ["key-move", "unsend"], "VAULT_KEY_SOURCE was changed 28 minutes ago, and 35 are needed");
  expect(off.seen.scans).toBe(0);
  for (const [name, by, before, after, why] of [
    ["CONNECTION_SECRETS_KEY", "VAULT_KEY_SOURCE", 6.99, 7.01, "has been on for 7.0 days, and 7 are needed"],
    ["JWKS", "SIGN_IN_KEY_SOURCE", 6.99, 7.01, "has been on for 7.0 days, and 7 are needed"],
    ["GITHUB_APP_PRIVATE_KEY", "GITHUB_APP_KEY_SOURCE", 6.99, 7.01, "has been on for 7.0 days, and 7 are needed"],
    ["JWT_PRIVATE_KEY", "JWKS", 0.99, 1.01, "JWKS has to be retired for 1 day first"],
  ] as const) {
    const { prod, seen } = crossing({ ...OLD, ...HELD, ...ALL_ON, ...(by === "JWKS" ? { JWKS: NO_KEYS } : {}) }, (p) => p.aged(by, after));
    prod.aged(by, before);
    await held(prod, ["key-move", "retire", name, join(folder(), "kept")], why);
    expect([name, seen.scans]).toEqual([name, 0]);
  }
}, MANY_RUNS_MS);

/** Every verb that writes, from a production where it is due, and what stands there once it is done. */
const WRITES: [string[], Record<string, string>, Record<string, string | undefined>][] = [
  [["send", "FILE"], OLD, HELD],
  [["unsend"], { ...OLD, ...HELD }, { VAULT_KMS_KEY_ARN: undefined, SIGN_IN_JWKS: HELD.SIGN_IN_JWKS }],
  [["switch", "VAULT_KEY_SOURCE"], { ...OLD, ...HELD }, { VAULT_KEY_SOURCE: "kms" }],
  [["back", "VAULT_KEY_SOURCE"], { ...OLD, ...HELD, ...ALL_ON }, { VAULT_KEY_SOURCE: undefined }],
  [["retire", "CONNECTION_SECRETS_KEY", "SAVE"], { ...OLD, ...HELD, ...ALL_ON }, { CONNECTION_SECRETS_KEY: undefined, CONNECTION_SECRETS_KEY_PREVIOUS: undefined }],
  [["retire", "JWKS", "SAVE"], { ...OLD, ...HELD, ...ALL_ON }, { JWKS: NO_KEYS }],
  [["restore", "JWKS", "SAVED"], { ...OLD, ...HELD, ...ALL_ON }, { JWKS: OLD.JWKS }],
];
for (const [verb, values, after] of WRITES) {
  test(`key-move ${verb.slice(0, 2).join(" ").replace(" FILE", "")} says what production has when the change or its reading fails, and can be run again`, async () => {
    const begin = async () => {
      const prod = production(values), dir = folder();
      if (verb.includes("unsend")) prod.stored = [{ done: true, needs_older: 0, unreadable: 0 }];
      if (verb.includes("SAVED")) expect((await move(prod, ["key-move", "retire", verb[1]!, join(dir, "kept")])).code).toBe(0);
      prod.writes = 0;
      return { prod, args: ["key-move", ...verb.map((v) => (v === "FILE" ? keyFile() : v === "SAVE" || v === "SAVED" ? join(dir, "kept") : v))] };
    };
    const has = (prod: Production) => Object.fromEntries(Object.keys(after).map((n) => [n, prod.value(n)]));
    const finish = async (prod: Production, args: string[]) => {
      prod.trip = () => undefined;
      for (let i = 0; i < 2; i++) expect([(await move(prod, args)).code, has(prod)]).toEqual([0, after]);
      expect(prod.writes).toBe(1); // once in all, however often it is run
    };
    await Promise.all([
      // Made, and no read answers: it says that it cannot tell.
      (async () => {
        const { prod, args } = await begin();
        blindAfter(prod, 1);
        const r = await move(prod, args);
        expect([r.code, r.err.includes("It cannot be told whether production has the change"), r.err.includes(SAFE)]).toEqual([2, true, true]);
        await finish(prod, args);
      })(),
      // Not made: it reads, and says that production is as it was.
      (async () => {
        const { prod, args } = await begin();
        const before = has(prod);
        prod.trip = (path) => (path === WRITE ? "dropped" : undefined);
        const r = await move(prod, args);
        expect([r.code, has(prod), r.err.includes("Production now has"), r.err.includes(SAFE), /can still land.*key-move state`/.test(r.err)]).toEqual([2, before, true, true, true]);
        await finish(prod, args);
      })(),
      // Made, and only the answer was lost: the read proves it.
      (async () => {
        const { prod, args } = await begin();
        prod.trip = (path) => (path === WRITE ? "lost" : undefined);
        expect([(await move(prod, args)).code, has(prod)]).toEqual([0, after]);
        await finish(prod, args);
      })(),
      // One read that fails is asked again.
      (async () => {
        const { prod, args } = await begin();
        let wrote = false, failed = false;
        prod.trip = (path) => { if (path === WRITE) wrote = true; else if (wrote && !failed) { failed = true; return "dropped"; } return undefined; };
        expect([(await move(prod, args)).code, failed]).toEqual([0, true]);
        await finish(prod, args);
      })(),
      // Production answers nothing at all: nothing was sent, and it says so.
      (async () => {
        const { prod, args } = await begin();
        prod.trip = () => "dropped";
        await held(prod, args, "This command changed nothing");
      })(),
    ]);
  }, MANY_RUNS_MS);
}

test("key-move goes on from its own saved file, and from no other", async () => {
  const prod = production({ ...OLD, ...HELD, ...ALL_ON }), file = join(folder(), "kept");
  const retire = ["key-move", "retire", "CONNECTION_SECRETS_KEY", file];
  prod.trip = (path) => (path === WRITE ? "dropped" : undefined);
  expect((await move(prod, retire)).code).toBe(2);
  prod.trip = () => undefined;
  // Its conditions are asked again.
  prod.aged("VAULT_KEY_SOURCE", 1);
  await held(prod, retire, "7 are needed");
  prod.aged("VAULT_KEY_SOURCE", 30);
  // What stands there now is not what was saved.
  const { CONNECTION_SECRETS_KEY: key, CONNECTION_SECRETS_KEY_PREVIOUS: previous } = Object.fromEntries(prod.env);
  prod.env.set("CONNECTION_SECRETS_KEY_PREVIOUS", { value: "newer-than-the-file-by-somebody-else-0123", at: 0 });
  await held(prod, retire, "CONNECTION_SECRETS_KEY_PREVIOUS has been set since");
  prod.env.set("CONNECTION_SECRETS_KEY_PREVIOUS", previous!);
  // Another production's file, or one that was changed.
  const kept = JSON.parse(readFileSync(file, "utf-8"));
  await held(prod, [...retire.slice(0, 3), listFile(JSON.stringify({ ...kept, seal: "0".repeat(64) }))], "not what this run saved");
  await held(prod, [...retire.slice(0, 3), listFile("half a fi")], "there already");
  expect(prod.env.get("CONNECTION_SECRETS_KEY")).toEqual(key);
  expect((await move(prod, retire)).code).toBe(0);
}, MANY_RUNS_MS);

test("key-move state shows what is set and since when, and nothing of it", async () => {
  const prod = production({ ...OLD, ...HELD, VAULT_KEY_SOURCE: "kms", SITE_URL: "https://example.test" }, 3);
  prod.env.set("JWKS", { value: NO_KEYS, at: Date.now() });
  const r = await move(prod, ["key-move", "state"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("VAULT_KEY_SOURCE: on, since 3.0 days\nSIGN_IN_KEY_SOURCE: not set\n");
  expect(r.out).toContain("JWKS: empty, since 0.0 days\n");
  expect(r.out).toMatch(/^CONNECTION_SECRETS_KEY, 44 characters, fingerprint [0-9a-f]{12}, since 3\.0 days$/m);
  expect(r.out).not.toContain("SITE_URL");
  expect(prod.writes).toBe(0);
}, MANY_RUNS_MS);
