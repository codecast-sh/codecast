// run.sh while the production key is for deploy.sh alone: whom it refuses, before a key is fetched, and who goes on.
// Nothing here reaches production (run-sh.testkit.ts).
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkout, listFile, made, MAIL, ok, refused, REPO, run, SECOND, sha256, type Identity } from "./run-sh.testkit";

// Cases here start real processes, which a busy machine takes more than bun's five seconds for.
setDefaultTimeout(30_000);

afterAll(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

const WARNED = readFileSync(join(REPO, "packages/convex/run.sh"), "utf-8").match(/^WARNS_ONLY=(\w+)/m)![1]!;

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
