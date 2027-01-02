// The setup script against a stand-in `aws` that keeps what it is sent. The
// import is undone with the wrapping key's private half, as KMS would.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

setDefaultTimeout(60_000);
const made: string[] = [];
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

const pair = (bits: number) => generateKeyPairSync("rsa", { modulusLength: bits });
const spki = (key: KeyObject) => key.export({ format: "der", type: "spki" }).toString("base64");
const id = (n: number) => `${String(n).repeat(8)}-0000-0000-0000-000000000000`;
const wrapping = pair(4096);
const signing = pair(2048);

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kms-setup-"));
  made.push(dir);
  mkdirSync(join(dir, "aws-kept"));
  const app = pair(2048);
  writeFileSync(join(dir, "app.pem"), app.privateKey.export({ format: "pem", type: "pkcs1" })); // as GitHub hands it out
  writeFileSync(join(dir, "app-public"), spki(app.publicKey));
  writeFileSync(join(dir, "sign-public"), spki(signing.publicKey));
  writeFileSync(join(dir, "wrap-public"), spki(wrapping.publicKey));
  writeFileSync(join(dir, "aws"), `#!/bin/bash
D=${dir}; echo "$*" >> $D/calls
for a in "$@"; do case "$a" in fileb://*) cp "\${a#fileb://}" "$D/aws-kept/$(basename "$a")";; esac; done
case "$*" in
  *get-caller-identity*) echo 000000000000 ;;
  *list-aliases*github-app*) [ -e $D/app-made ] && echo ${id(3)} || echo None ;;
  *list-aliases*) echo None ;;
  *create-key*EXTERNAL*) touch $D/app-made; echo ${id(3)} ;;
  *create-key*SIGN_VERIFY*) echo ${id(2)} ;;
  *create-key*) echo ${id(1)} ;;
  *describe-key*) [ -e $D/aws-kept/material ] && echo Enabled || echo PendingImport ;;
  *get-parameters-for-import*) printf '%s\\t%s\\n' "$(cat $D/wrap-public)" "$(printf a-token | base64)" ;;
  *get-public-key*${id(3)}*) cat $D/app-public ;;
  *get-public-key*) cat $D/sign-public ;;
  *list-access-keys*) echo 0 ;;
  *create-access-key*) printf 'INVENTEDACCESSKEY001\\tinventedsecretinventedsecretinventedsecr\\n' ;;
esac
`);
  chmodSync(join(dir, "aws"), 0o755);
  const run = (...more: string[]) => {
    const r = spawnSync("bash", [join(import.meta.dir, "vault-kms-setup.sh"), "--profile", "p", "--account", "0".repeat(12), "--ip", "192.0.2.1", "--alarm-email", "a@example.test", "--env-file", join(dir, "env"), ...more], { encoding: "utf-8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  return { dir, app, run, calls: () => (existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf-8") : "") };
}

/** What KMS does with the import: the AES key out of the first 512 bytes, then the material under it. */
function unwrapped(file: string): string {
  const r = spawnSync("node", ["-e", `
    const c = require("crypto"), b = require("fs").readFileSync(process.argv[1]);
    const aes = c.privateDecrypt({ key: require("fs").readFileSync(0, "utf8"), padding: c.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, b.subarray(0, 512));
    const d = c.createDecipheriv("id-aes256-wrap-pad", aes, Buffer.from("a65959a6", "hex"));
    process.stdout.write(Buffer.concat([d.update(b.subarray(512)), d.final()]).toString("base64"));`, file], { input: wrapping.privateKey.export({ format: "pem", type: "pkcs8" }) as string, encoding: "utf-8" });
  return r.stdout;
}

test("without --apply it prints every policy and the key's fingerprint, and makes nothing", () => {
  const { dir, app, run, calls } = setup();
  const r = run("--github-app-key", join(dir, "app.pem"));
  expect(r.code).toBe(0);
  expect(calls().trim().split("\n")).toHaveLength(1);
  const github = spawnSync("bash", ["-c", `openssl rsa -in ${join(dir, "app.pem")} -pubout -outform DER 2>/dev/null | openssl sha256 -binary | openssl base64`], { encoding: "utf-8" }).stdout.trim(); // GitHub's own recipe
  expect(r.out).toContain(`SHA256:${github}`);
  const policies = [...r.out.matchAll(/^\{ "Version"[^]*?^\] \}$/gm)].map((m) => JSON.parse(m[0]));
  expect(policies).toHaveLength(3);
  const [, sign, third] = policies.map((p) => p.Statement);
  expect(third[1]).toEqual({ ...sign[1], Sid: "BackendGitHubApp" });
  expect(third[1].Action).toBe("kms:Sign");
  expect(third[1].Condition.IpAddress).toEqual({ "aws:SourceIp": "192.0.2.1/32" });
  expect(third[0].Action.filter((a: string) => !sign[0].Action.includes(a))).toEqual(["kms:GetParametersForImport", "kms:ImportKeyMaterial", "kms:DeleteImportedKeyMaterial"]);
});

test("imports the App's key wrapped, once, and writes its address beside the others", () => {
  const { dir, app, run, calls } = setup();
  const r = run("--github-app-key", join(dir, "app.pem"), "--apply");
  expect([r.code, r.out]).toEqual([0, r.out]);
  const der = app.privateKey.export({ format: "der", type: "pkcs8" });
  expect(unwrapped(join(dir, "aws-kept/material"))).toBe(der.toString("base64"));
  expect(readFileSync(join(dir, "aws-kept/token"), "utf-8")).toBe("a-token");
  expect(readFileSync(join(dir, "aws-kept/material")).includes(der.subarray(100, 200))).toBe(false);
  const env = readFileSync(join(dir, "env"), "utf-8");
  expect(statSync(join(dir, "env")).mode & 0o777).toBe(0o600);
  expect([...env.matchAll(/^([A-Z_]+)='/gm)].map((m) => m[1]).sort()).toEqual(["GITHUB_APP_KMS_KEY_ARN", "SIGN_IN_JWKS", "SIGN_IN_KMS_KEY_ARN", "VAULT_KMS_ACCESS_KEY_ID", "VAULT_KMS_KEY_ARN", "VAULT_KMS_SECRET_ACCESS_KEY"]);
  expect(env).toContain(`GITHUB_APP_KMS_KEY_ARN='arn:aws:kms:us-east-1:000000000000:key/${id(3)}'`);
  const filters = calls().split("\n").filter((c) => c.includes("put-metric-filter"));
  expect(filters).toHaveLength(5);
  expect(filters.find((f) => f.includes("elsewhere"))).toContain(`$.resources[0].ARN = "arn:aws:kms:us-east-1:000000000000:key/${id(2)}" || $.resources[0].ARN = "arn:aws:kms:us-east-1:000000000000:key/${id(3)}")`);
  expect(filters.find((f) => f.includes("--filter-name changed"))).toContain("ImportKeyMaterial");
  for (const f of filters) expect(f.split("--filter-pattern ")[1].split(" --metric")[0].length).toBeLessThanOrEqual(1024); // the most CloudWatch takes
  const secret = app.privateKey.export({ format: "pem", type: "pkcs1" }).toString().split("\n")[3];
  expect(calls() + r.out).not.toContain(secret);
  rmSync(join(dir, "env"));
  expect(run("--github-app-key", join(dir, "app.pem"), "--apply").code).toBe(0);
  expect(calls().match(/import-key-material/g)).toHaveLength(1);
  // Another key under the same alias is not taken for this one.
  rmSync(join(dir, "env"));
  writeFileSync(join(dir, "app.pem"), pair(2048).privateKey.export({ format: "pem", type: "pkcs1" }));
  const other = run("--github-app-key", join(dir, "app.pem"), "--apply");
  expect([other.code, existsSync(join(dir, "env"))]).toEqual([1, false]);
  expect(other.out).toContain("holds another key");
});

test("without the App's key there is no third one, and a file that holds none is refused", () => {
  const { dir, run, calls } = setup();
  expect(run("--apply").code).toBe(0);
  expect(readFileSync(join(dir, "env"), "utf-8")).not.toContain("GITHUB_APP");
  expect(calls()).not.toContain("EXTERNAL");
  rmSync(join(dir, "env"));
  writeFileSync(join(dir, "app.pem"), "not a key");
  expect(run("--github-app-key", join(dir, "app.pem"), "--apply").code).toBe(2);
  expect(run("--github-app-key", "").code).toBe(2);
});
