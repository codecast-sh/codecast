import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { constants, generateKeyPairSync, privateDecrypt } from "node:crypto";
import { arnOf, fakeKms, MASTER, memoryCtx, OTHER_MASTER, type FakeKms } from "../keyService.testkit";
import { isKeyServiceHost, KeyServiceError } from "./keyService";
import { forgetDataKeys, openAsNow, openSealed, openToken, readyToSeal, seal, sealedAsNow, sealOr, sealToken, workspaceDigest, type Place } from "./sealed";

const PLACE: Place = { scope: "team:a", table: "secrets", row: "r1", field: "value" };
setDefaultTimeout(30_000);
let kms: FakeKms;
beforeEach(() => { kms = fakeKms(); });
afterEach(() => kms.restore());

const refusal = async (work: Promise<unknown>) => await work.then(() => null, (e) => e);
const away = () => new Response("{}", { status: 503 });

describe("under the key service", () => {
  test("a value opens where it was sealed and nowhere else", async () => {
    const enc = await seal(memoryCtx(), "a value é 値", PLACE);
    expect(enc).toStartWith("k1.");
    expect(enc).not.toContain("a value");
    expect(await openSealed(enc, PLACE)).toBe("a value é 値");
    for (const moved of [{ scope: "team:b" }, { table: "mod_secrets" }, { row: "r2" }, { field: "other" }]) {
      expect(await openSealed(enc, { ...PLACE, ...moved })).toBeNull();
    }
  });

  test("the place, the wrapped key and the text are all authenticated", async () => {
    const enc = await seal(memoryCtx(), "value", PLACE);
    const other = (await seal(memoryCtx(), "value", { ...PLACE, row: "r2" })).split(".");
    const parts = enc.split(".");
    for (const i of [1, 2, 3, 4]) {
      const mixed = parts.map((p, k) => (k === i ? other[k] : p)).join(".");
      expect(await openSealed(mixed, PLACE)).toBeNull();
    }
    expect(await openSealed(parts.slice(0, 4).join("."), PLACE)).toBeNull();
    expect(await openSealed("k1.e30.x.x.x", PLACE)).toBeNull();
  });

  test("a wrapped key is asked for under its workspace's name, so another workspace's name does not open it", async () => {
    const enc = await seal(memoryCtx(), "value", PLACE);
    expect(kms.calls).toEqual([{ action: "GenerateDataKey", context: { app: "codecast", workspace: "team:a", purpose: "value" }, key: arnOf(MASTER) }]);
    forgetDataKeys();
    const [v, , ...rest] = enc.split(".");
    const head = Buffer.from(JSON.stringify([MASTER, "team:b", "secrets", "r1", "value"])).toString("base64url");
    expect(await openSealed([v, head, ...rest].join("."), { ...PLACE, scope: "team:b" })).toBeNull();
    expect(kms.calls.at(-1)).toMatchObject({ action: "Decrypt", context: { workspace: "team:b" } });
  });

  test("one data key per workspace, kept wrapped, and one question for many values", async () => {
    const ctx = memoryCtx();
    const encs = await Promise.all(["one", "two", "three"].map((v, i) => seal(ctx, v, { ...PLACE, row: `r${i}` })));
    await seal(ctx, "four", PLACE);
    await seal(ctx, "elsewhere", { ...PLACE, scope: "team:b" });
    expect(ctx.rows.map((r) => r.scope)).toEqual(["team:a", "team:b"]);
    for (const plain of kms.plain) expect(JSON.stringify([ctx.rows, encs])).not.toContain(Buffer.from(plain, "base64").toString("base64url"));
    forgetDataKeys();
    kms.calls.length = 0;
    const wrapped = new Set(encs.map((e) => e.split(".")[2]));
    expect(await Promise.all(encs.map((e, i) => openSealed(e, { ...PLACE, row: `r${i}` })))).toEqual(["one", "two", "three"]);
    expect(kms.calls).toHaveLength(wrapped.size);
  });

  test("a key service that is away stores nothing, opens nothing and says so, never that the value is damaged", async () => {
    process.env.CONNECTION_SECRETS_KEY = "a-local-key-that-must-not-be-used";
    const enc = await seal(memoryCtx(), "value", PLACE);
    forgetDataKeys();
    for (const fail of [away, () => { throw new Error("network"); }, () => new Response(JSON.stringify({ __type: "AccessDeniedException" }), { status: 400 }), () => new Response("{}")]) {
      kms.fail = fail;
      const ctx = memoryCtx();
      let legacy = 0;
      for (const work of [() => seal(ctx, "v", PLACE), () => openSealed(enc, PLACE), () => readyToSeal(ctx, "team:a"), () => workspaceDigest(ctx, "v", "team:a"), () => sealOr(ctx, "v", PLACE, () => { legacy++; return "v"; })]) {
        const error = await refusal(work());
        expect(error).toBeInstanceOf(KeyServiceError);
        expect(error.message).toContain("nothing was saved or opened");
      }
      expect(ctx.rows).toEqual([]);
      expect(legacy).toBe(0);
    }
    // And a failure is not remembered.
    kms.fail = undefined;
    expect(await openSealed(enc, PLACE)).toBe("value");
  });

  test("a passing failure is asked again; a refusal is not", async () => {
    let left = 2;
    kms.fail = () => { if (!--left) kms.fail = undefined; return away(); };
    expect(await openSealed(await seal(memoryCtx(), "v", PLACE), PLACE)).toBe("v");
    kms.calls.length = 0;
    kms.fail = () => new Response(JSON.stringify({ __type: "AccessDeniedException" }), { status: 400 });
    expect((await refusal(seal(memoryCtx(), "v", PLACE))).code).toBe("AccessDeniedException");
    expect(kms.calls).toHaveLength(1);
  });

  test("the recovery copy opens with the offline key alone; without the setting there is none, and a wrong setting stores nothing", async () => {
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    process.env.VAULT_RECOVERY_PUBLIC_KEY = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
    const ctx = memoryCtx();
    await seal(ctx, "v", PLACE);
    const raw = privateDecrypt({ key: pair.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(ctx.rows[0].recovery, "base64url"));
    expect(raw.toString("base64")).toBe(kms.plain[0]);
    delete process.env.VAULT_RECOVERY_PUBLIC_KEY;
    const bare = memoryCtx();
    await seal(bare, "v", PLACE);
    expect(bare.rows[0].recovery).toBeUndefined();
    process.env.VAULT_RECOVERY_PUBLIC_KEY = "nonsense";
    const none = memoryCtx();
    expect(await refusal(seal(none, "v", PLACE))).toBeInstanceOf(KeyServiceError);
    expect(none.rows).toEqual([]);
  });

  test("when the master key is replaced, old values open through the previous one and are no longer as now", async () => {
    const enc = await seal(memoryCtx(), "v", PLACE);
    expect(sealedAsNow(enc)).toBe(true);
    process.env.VAULT_KMS_KEY_ARN = arnOf(OTHER_MASTER);
    process.env.VAULT_KMS_KEY_ARN_PREVIOUS = arnOf(MASTER);
    forgetDataKeys();
    expect(sealedAsNow(enc)).toBe(false);
    expect(await openSealed(enc, PLACE)).toBe("v");
    delete process.env.VAULT_KMS_KEY_ARN_PREVIOUS;
    forgetDataKeys();
    expect((await refusal(openSealed(enc, PLACE))).message).toContain(MASTER);
  });

  test("two first writes at once agree on one key", async () => {
    const ctx = memoryCtx();
    const [a, b] = await Promise.all([seal(ctx, "a", PLACE), seal(ctx, "b", PLACE)]);
    expect(ctx.rows).toHaveLength(1);
    expect(a.split(".")[2]).toBe(b.split(".")[2]);
    expect(await openSealed(b, PLACE)).toBe("b");
  });

  test("a digest compares only within its workspace and only under this key", async () => {
    const ctx = memoryCtx();
    const digest = await workspaceDigest(ctx, "same", "team:a");
    expect(digest).toMatch(/^k1:[0-9a-f]{32}$/);
    expect(await workspaceDigest(ctx, "same", "team:a")).toBe(digest);
    expect(await workspaceDigest(ctx, "same", "team:b")).not.toBe(digest);
    expect(ctx.rows.every((r) => r.purpose === "digest")).toBe(true);
  });
});

describe("the setting", () => {
  test("unset keeps the old way of writing and still opens sealed values", async () => {
    const enc = await seal(memoryCtx(), "v", PLACE);
    delete process.env.VAULT_KEY_SOURCE;
    expect(await sealToken(memoryCtx(), "a-token", PLACE)).toBe("a-token");
    expect(await openSealed(enc, PLACE)).toBe("v");
    expect(sealedAsNow(enc)).toBe(false);
    expect(await workspaceDigest(memoryCtx(), "v", "team:a")).toBeNull();
    expect(await refusal(seal(memoryCtx(), "v", PLACE))).toBeInstanceOf(KeyServiceError);
  });

  test("one it does not know refuses to write rather than keep the old way", async () => {
    process.env.VAULT_KEY_SOURCE = "KMS ";
    process.env.CONNECTION_SECRETS_KEY = "k";
    expect(await refusal((async () => sealToken(memoryCtx(), "a-token", PLACE))())).toBeInstanceOf(KeyServiceError);
  });

  test("env seals the same way under the deployment's own key, with no key service", async () => {
    process.env.VAULT_KEY_SOURCE = "env";
    process.env.CONNECTION_SECRETS_KEY = "old";
    const enc = await seal(null, "v", PLACE);
    expect(enc).toStartWith("e1.");
    expect(await openSealed(enc, PLACE)).toBe("v");
    expect(await openSealed(enc, { ...PLACE, row: "r2" })).toBeNull();
    // Replacing that key: the previous one still opens it, and it counts as not moved yet.
    process.env.CONNECTION_SECRETS_KEY = "new";
    expect(await openSealed(enc, PLACE)).toBeNull();
    process.env.CONNECTION_SECRETS_KEY_PREVIOUS = "old";
    expect(await openSealed(enc, PLACE)).toBe("v");
    expect(await openAsNow(enc, PLACE)).toBeNull();
    expect(kms.calls).toEqual([]);
    delete process.env.CONNECTION_SECRETS_KEY;
    expect(await refusal(seal(null, "v", PLACE))).toBeInstanceOf(KeyServiceError);
  });
});

describe("a stored token", () => {
  test("opens where it is sent; one from before opens as it is; a damaged one is never sent", async () => {
    const stored = await sealToken(null, "xo" + "xb-1", PLACE);
    expect(stored).toStartWith("k1.");
    expect(await openToken(stored, PLACE)).toBe("xo" + "xb-1");
    expect(await openToken("gh" + "o_plain", PLACE)).toBe("gh" + "o_plain");
    expect(await refusal(openToken(`${stored.slice(0, -4)}AAAA`, PLACE))).toBeInstanceOf(KeyServiceError);
  });
});

test("the key service's hosts, and only those", () => {
  for (const host of ["kms.us-east-1.amazonaws.com", "kms-fips.us-east-1.amazonaws.com", "kms.us-east-1.api.aws", "kms.cn-north-1.amazonaws.com.cn", "vpce-1.kms.us-east-1.vpce.amazonaws.com"]) expect([host, isKeyServiceHost(host)]).toEqual([host, true]);
  for (const host of ["s3.amazonaws.com", "kms.example.com", "amazonaws.com", "mykms.example.amazonaws.com.evil.io"]) expect([host, isKeyServiceHost(host)]).toEqual([host, false]);
});
