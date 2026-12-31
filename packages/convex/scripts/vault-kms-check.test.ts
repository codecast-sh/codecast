// The three questions about the key service in AWS, against a stand-in `aws`.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

setDefaultTimeout(60_000);
const made: string[] = [];
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const id = (n: number) => `${String(n).repeat(8)}-0000-0000-0000-000000000000`;
const arn = (n: number) => `arn:aws:kms:us-east-1:000000000000:key/${id(n)}`;
const SECRET = "inventedsecret".padEnd(40, "x");
const WHERE = ["--profile", "p", "--account", "0".repeat(12)];

function check(args: (dir: string) => string[], cases: string) {
  const dir = mkdtempSync(join(tmpdir(), "kms-check-"));
  made.push(dir);
  writeFileSync(join(dir, "env"), [`VAULT_KMS_KEY_ARN='${arn(1)}'`, `SIGN_IN_KMS_KEY_ARN='${arn(2)}'`, `GITHUB_APP_KMS_KEY_ARN='${arn(3)}'`, `SIGN_IN_JWKS='${JSON.stringify({ keys: [{ kid: id(2) }] })}'`, "VAULT_KMS_ACCESS_KEY_ID='INVENTEDACCESSKEY001'", `VAULT_KMS_SECRET_ACCESS_KEY='${SECRET}'`, `VAULT_RECOVERY_PUBLIC_KEY='${"c".repeat(564)}'`].join("\n"), { mode: 0o600 });
  writeFileSync(join(dir, "aws"), `#!/bin/bash\necho "$* [\${AWS_ACCESS_KEY_ID:-} \${#AWS_SECRET_ACCESS_KEY} \${AWS_REGION:-}]" >> ${dir}/calls\ncase "$*" in\n  *get-caller-identity*) echo 000000000000 ;;\n${cases}\nesac\n`);
  chmodSync(join(dir, "aws"), 0o755);
  const { AWS_PROFILE: _p, AWS_ACCESS_KEY_ID: _a, AWS_SECRET_ACCESS_KEY: _s, ...env } = process.env;
  const r = spawnSync("bash", [join(import.meta.dir, "vault-kms-check.sh"), ...args(dir)], { encoding: "utf-8", env: { ...env, PATH: `${dir}:${process.env.PATH}` } });
  return { code: r.status, out: r.stdout + r.stderr, calls: readFileSync(join(dir, "calls"), "utf-8") };
}

const denied = `echo "An error occurred (AccessDeniedException) when calling the operation" >&2; exit 254`;
test("elsewhere passes only when every key refuses the credential", () => {
  const all = check((d) => ["elsewhere", join(d, "env")], `  *) ${denied} ;;`);
  expect([all.code, all.out]).toEqual([0, "the Vault's key: refused\nthe sign-in key: refused\nthe GitHub App key: refused\n"]);
  expect(all.calls.trim().split("\n")).toHaveLength(3);
  for (const n of [1, 2, 3]) expect(all.calls).toContain(`--key-id ${arn(n)} [INVENTEDACCESSKEY001 40 us-east-1]`);
  expect(all.out + all.calls).not.toContain(SECRET);
  const one = check((d) => ["elsewhere", join(d, "env")], `  *${id(3)}*) echo a-signature ;;\n  *) ${denied} ;;`);
  expect(one.code).toBe(1);
  expect(one.out).toContain("the GitHub App key: ACCEPTED from here");
  // A wrong key or no network is not a refusal of the address.
  const wrong = check((d) => ["elsewhere", join(d, "env")], `  *) echo "An error occurred (UnrecognizedClientException): no" >&2; exit 254 ;;`);
  expect(wrong.code).toBe(1);
  expect(wrong.out).toContain("no answer that says so");
});

test("alarm passes when it was sent to an address somebody confirmed", () => {
  const ask = (confirmed: number, sent: number) => check(() => ["alarm", ...WHERE], `  *list-subscriptions*) echo ${confirmed} ;;\n  *describe-alarm-history*) echo ${sent} ;;`);
  expect(ask(1, 1).code).toBe(0);
  expect(ask(1, 0).out).toContain("was not sent in the last hour");
  expect(ask(0, 1).out).toContain("nobody has confirmed");
  for (const r of [ask(1, 0), ask(0, 1)]) expect(r.code).toBe(1);
});

const result = (action: string, decision: string, missing: string[] = []) => ({ EvalActionName: action, EvalDecision: decision, MissingContextValues: missing });
const answers = (o: Record<string, unknown[] | null>) => `  *list-aliases*) printf '${id(1)}\\t${id(2)}\\n' ;;
  *describe-instances*) printf 'vol-1\\tvol-2\\n' ;;
  *list-users*) printf 'arn:aws:iam::000000000000:user/admin\\tarn:aws:iam::000000000000:user/machines\\n' ;;
  *list-roles*) echo arn:aws:iam::000000000000:role/path/reader ;;
${Object.entries(o).map(([who, rows]) => `  *"source-arn arn:aws:iam::000000000000:${who} "*) ${rows ? `echo '${JSON.stringify({ EvaluationResults: rows })}'` : "exit 254"} ;;`).join("\n")}`;
const NOTHING = [result("ssm:SendCommand", "implicitDeny")];
const ADMIN = [result("kms:PutKeyPolicy", "allowed"), result("ssm:SendCommand", "allowed")];
const who = (o: Record<string, unknown[] | null>) => check(() => ["who", ...WHERE, "--host", "i-0a1", "--allowed", "admin"], answers({ "user/admin": ADMIN, "user/machines": NOTHING, "role/path/reader": NOTHING, ...o }));

test("who passes when only those named can reach the keys", () => {
  const r = who({});
  expect(r.code).toBe(0);
  expect(r.out).toContain("allowed  user/admin: kms:PutKeyPolicy, ssm:SendCommand\n3 users and roles asked, 0 open.");
  const asked = r.calls.split("\n").find((c) => c.includes("user/machines"))!;
  for (const resource of [`key/${id(1)}`, `key/${id(2)}`, "volume/vol-1", "volume/vol-2", "instance/i-0a1", "user/codecast-vault"]) expect(asked).toContain(resource);
});

test("who fails on anybody else, on what depends on a tag, and on one it could not ask about", () => {
  for (const [rows, says] of [
    [[result("ssm:SendCommand", "allowed")], "OPEN     user/machines: ssm:SendCommand"],
    [[{ ...result("ec2:CreateSnapshot", "implicitDeny"), ResourceSpecificResults: [{ EvalResourceDecision: "allowed" }] }], "OPEN     user/machines: ec2:CreateSnapshot"],
    [[result("ssm:SendCommand", "implicitDeny", ["ssm:resourceTag/x"])], "ssm:SendCommand (depends on ssm:resourceTag/x)"],
    [null, "OPEN     user/machines: could not be asked"],
  ] as const) {
    const r = who({ "user/machines": rows as any });
    expect(r.code).toBe(1);
    expect(r.out).toContain(says);
  }
});
