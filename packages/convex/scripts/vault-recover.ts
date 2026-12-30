// The way back when the key service is gone for good (docs/architecture/vault.md
// "If the key service is lost"): from an export of the database and the
// offline recovery key, every sealed value is sealed again under a new
// CONNECTION_SECRETS_KEY.
//
//   bun scripts/vault-recover.ts --export <dir> --recovery-key <private.pem> --new-key-file <file> --out <replacements.jsonl>
//
// `--export` holds one JSON-lines file per table, `<table>.jsonl` or
// `<table>/documents.jsonl` as `convex export` lays them out; `data_keys` must
// be among them. `--new-key-file` holds the new CONNECTION_SECRETS_KEY alone.
// Each line written is the argument of `connectionKeyRotation:replace`, sealed:
// no plain value, and no key, is printed or written. Runs offline.
import { constants, createPrivateKey, privateDecrypt, type KeyObject } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openWithDataKey, seal, sealedParts } from "../convex/lib/sealed";

type Row = Record<string, any> & { _id: string };
export type Replacement = { table: string; id: string; field: string; expected: string; next: string };

/** The recovery key's private half. A file it cannot read stops here: later, every value would be counted as lost. */
export function readRecoveryKey(pem: string): KeyObject {
  try {
    return createPrivateKey(pem);
  } catch {
    throw new Error(/ENCRYPTED/.test(pem) ? "the recovery key is still under its passphrase: remove it first (docs/architecture/vault.md)" : "the recovery key file does not hold a private key");
  }
}

/** Every data key a recovery copy opens, by its wrapped form. */
export function recoverDataKeys(rows: Row[], recoveryKey: KeyObject): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  for (const row of rows) {
    if (row.purpose !== "value" || !row.recovery) continue;
    try {
      out.set(row.wrapped, new Uint8Array(privateDecrypt({ key: recoveryKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(row.recovery, "base64url"))));
    } catch {
      // Under another recovery key: its values are counted as lost.
    }
  }
  return out;
}

function* sealedFields(value: any, path: string[] = []): Generator<{ field: string; stored: string }> {
  if (typeof value === "string") {
    if (sealedParts(value)?.wrapped) yield { field: path.join("."), stored: value };
  } else if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) yield* sealedFields(v, [...path, k]);
  }
}

/** Every key-service value of these tables, sealed again under the new deployment key set in the environment. */
export async function reseal(tables: Record<string, Row[]>, keys: Map<string, Uint8Array>): Promise<{ replacements: Replacement[]; lost: Record<string, number> }> {
  const replacements: Replacement[] = [];
  const lost: Record<string, number> = {};
  for (const [table, rows] of Object.entries(tables)) {
    for (const row of rows) {
      for (const { field, stored } of sealedFields(row)) {
        const { wrapped, place } = sealedParts(stored)!;
        const raw = keys.get(wrapped!);
        const plain = raw ? await openWithDataKey(stored, raw) : null;
        if (plain === null) lost[`${table}.${field}`] = (lost[`${table}.${field}`] ?? 0) + 1;
        else replacements.push({ table, id: row._id, field, expected: stored, next: await seal(null, plain, place) });
      }
    }
  }
  return { replacements, lost };
}

if (import.meta.main) {
  const arg = (name: string) => {
    const value = process.argv[process.argv.indexOf(name) + 1];
    if (!process.argv.includes(name) || !value) throw new Error(`missing ${name}`);
    return value;
  };
  const dir = arg("--export");
  const recoveryKey = readRecoveryKey(readFileSync(arg("--recovery-key"), "utf8"));
  const newKey = readFileSync(arg("--new-key-file"), "utf8").trim();
  const out = arg("--out");
  if (newKey.length < 32) throw new Error("the new key is shorter than 32 characters");
  process.env.VAULT_KEY_SOURCE = "env";
  process.env.CONNECTION_SECRETS_KEY = newKey;
  const tables: Record<string, Row[]> = {};
  for (const entry of readdirSync(dir)) {
    const file = entry.endsWith(".jsonl") ? join(dir, entry) : join(dir, entry, "documents.jsonl");
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    const table = entry.replace(/\.jsonl$/, "");
    if (table === "data_keys" || text.includes("k1.")) tables[table] = text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  }
  if (!tables.data_keys) throw new Error("the export has no data_keys table");
  const keys = recoverDataKeys(tables.data_keys, recoveryKey);
  const { data_keys: _, ...rest } = tables;
  const { replacements, lost } = await reseal(rest, keys);
  writeFileSync(out, replacements.map((r) => JSON.stringify(r) + "\n").join(""), { mode: 0o600 });
  console.log(JSON.stringify({ data_keys: tables.data_keys.length, opened: keys.size, resealed: replacements.length, lost }, null, 2));
}
