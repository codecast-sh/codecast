import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeKms, memoryCtx, type FakeKms } from "../convex/keyService.testkit";
import { openSealed, seal } from "../convex/lib/sealed";

let kms: FakeKms;
const dir = mkdtempSync(join(tmpdir(), "vault-recover-"));
afterEach(() => { kms.restore(); rmSync(dir, { recursive: true, force: true }); });

test("an export and the offline key bring every value back under a new key, with nothing plain written", async () => {
  kms = fakeKms();
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  process.env.VAULT_RECOVERY_PUBLIC_KEY = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
  const ctx = memoryCtx();
  const vault = { scope: "team:a", table: "secrets", row: "s1", field: "value" };
  const staged = { scope: "user:u", table: "app_installations", row: "linear", field: "access_token_enc" };
  const value = await seal(ctx, "the vault value", vault);
  const token = await seal(ctx, "the staged token", staged);
  const loose = await seal(null, "a sign-in's token", { ...staged, scope: "github-user:7" }); // its key was never kept
  mkdirSync(join(dir, "export/secret_values"), { recursive: true });
  const write = (name: string, rows: unknown[]) => writeFileSync(join(dir, name), rows.map((r) => JSON.stringify(r) + "\n").join(""));
  write("export/data_keys.jsonl", ctx.rows);
  write("export/secret_values/documents.jsonl", [{ _id: "v1", value_enc: value }]);
  write("export/app_installations.jsonl", [{ _id: "i1", pending_replacement: { access_token_enc: token } }]);
  write("export/users.jsonl", [{ _id: "u1", github_access_token: loose, name: "Ada" }]);
  writeFileSync(join(dir, "rec.pem"), pair.privateKey.export({ type: "pkcs8", format: "pem" }));
  const newKey = "a-new-deployment-key-0123456789abcdef";
  writeFileSync(join(dir, "new"), newKey + "\n");

  const run = Bun.spawnSync(["bun", join(import.meta.dir, "vault-recover.ts"), "--export", join(dir, "export"), "--recovery-key", join(dir, "rec.pem"), "--new-key-file", join(dir, "new"), "--out", join(dir, "out.jsonl")], { env: { PATH: process.env.PATH!, HOME: process.env.HOME! } });
  const said = run.stdout.toString() + run.stderr.toString();
  expect(run.exitCode).toBe(0);
  expect(JSON.parse(run.stdout.toString())).toEqual({ data_keys: 2, opened: 2, resealed: 2, lost: { "users.github_access_token": 1 } });
  const text = readFileSync(join(dir, "out.jsonl"), "utf8");
  for (const plain of ["the vault value", "the staged token", newKey]) expect(said + text).not.toContain(plain);

  const lines = text.trim().split("\n").map((l) => JSON.parse(l));
  expect(lines.map(({ next, ...l }) => l)).toEqual(expect.arrayContaining([
    { table: "secret_values", id: "v1", field: "value_enc", expected: value },
    { table: "app_installations", id: "i1", field: "pending_replacement.access_token_enc", expected: token },
  ]));
  const asked = kms.calls.length;
  process.env.CONNECTION_SECRETS_KEY = newKey;
  const next = (id: string) => lines.find((l) => l.id === id).next;
  expect(await openSealed(next("v1"), vault)).toBe("the vault value");
  expect(await openSealed(next("i1"), staged)).toBe("the staged token");
  expect(kms.calls).toHaveLength(asked);

  // Still under its passphrase, the file stops the run: every value would be counted as lost.
  writeFileSync(join(dir, "locked.pem"), pair.privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "a long passphrase" }));
  const locked = Bun.spawnSync(["bun", join(import.meta.dir, "vault-recover.ts"), "--export", join(dir, "export"), "--recovery-key", join(dir, "locked.pem"), "--new-key-file", join(dir, "new"), "--out", join(dir, "none.jsonl")], { env: { PATH: process.env.PATH!, HOME: process.env.HOME! } });
  expect(locked.exitCode).not.toBe(0);
  expect(locked.stderr.toString()).toContain("still under its passphrase");
  expect(existsSync(join(dir, "none.jsonl"))).toBe(false);
}, 60_000);
