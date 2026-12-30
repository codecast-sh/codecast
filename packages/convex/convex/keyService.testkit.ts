// A stand-in for AWS KMS behind `fetch`: it checks each request's signature
// with node's own crypto, answers GenerateDataKey, Decrypt and Sign, and gives
// a data key back only for the encryption context it was made with.
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { forgetDataKeys } from "./lib/sealed";

export const MASTER = "11111111-2222-3333-4444-555555555555";
export const OTHER_MASTER = "99999999-2222-3333-4444-555555555555";
export const SIGN_KEY = "77777777-2222-3333-4444-555555555555";
export const APP_KEY = "88888888-2222-3333-4444-555555555555";
export const arnOf = (id: string) => `arn:aws:kms:us-east-1:000000000000:key/${id}`;
const ACCESS_KEY = "test-access-key-id";
const SECRET_KEY = "test-secret-access-key";
const VARS = ["VAULT_KEY_SOURCE", "VAULT_KMS_KEY_ARN", "VAULT_KMS_KEY_ARN_PREVIOUS", "VAULT_KMS_ACCESS_KEY_ID", "VAULT_KMS_SECRET_ACCESS_KEY", "VAULT_RECOVERY_PUBLIC_KEY", "SIGN_IN_KEY_SOURCE", "SIGN_IN_KMS_KEY_ARN", "SIGN_IN_JWKS", "GITHUB_APP_KEY_SOURCE", "GITHUB_APP_KMS_KEY_ARN", "CONVEX_SITE_URL", "CONNECTION_SECRETS_KEY", "CONNECTION_SECRETS_KEY_PREVIOUS"];

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const mac = (key: string | Buffer, s: string) => createHmac("sha256", key).update(s).digest();

function signedRight(url: URL, headers: Headers, body: string): boolean {
  const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/kms\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(headers.get("authorization") ?? "");
  if (!m || m[1] !== ACCESS_KEY) return false;
  const [, , day, region, names, signature] = m;
  const lines = names.split(";").map((n) => `${n}:${n === "host" ? url.host : headers.get(n)}`);
  const canonical = ["POST", "/", "", ...lines, "", names, sha(body)].join("\n");
  const key = mac(mac(mac(mac(`AWS4${SECRET_KEY}`, day), region), "kms"), "aws4_request");
  return mac(key, ["AWS4-HMAC-SHA256", headers.get("x-amz-date"), `${day}/${region}/kms/aws4_request`, sha(canonical)].join("\n")).toString("hex") === signature;
}

export type FakeKms = {
  calls: { action: string; context: Record<string, string>; key: string }[];
  /** Answer every request with this instead; undefined works again. */
  fail?: () => Response;
  /** Plain data keys handed out, to look for where they must not be. */
  plain: string[];
  /** The public half of the GitHub App's key. */
  appKey: KeyObject;
  restore: () => void;
};

/** Point the key service at the stand-in and everything else at `other`. */
export function fakeKms(other?: (url: string, init?: RequestInit) => Promise<Response>): FakeKms {
  const real = globalThis.fetch;
  const before = VARS.map((k) => [k, process.env[k]] as const);
  const made = new Map<string, { key: string; context: string; plain: string }>();
  const no = (type: string, status = 400) => new Response(JSON.stringify({ __type: `com.amazonaws.kms#${type}`, message: "no" }), { status });
  const signer = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const app = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kms: FakeKms = {
    calls: [],
    appKey: app.publicKey,
    plain: [],
    restore() {
      globalThis.fetch = real;
      for (const [k, v] of before) if (v === undefined) delete process.env[k];
      else process.env[k] = v;
      forgetDataKeys();
    },
  };
  for (const k of VARS) delete process.env[k];
  Object.assign(process.env, { VAULT_KEY_SOURCE: "kms", VAULT_KMS_KEY_ARN: arnOf(MASTER), VAULT_KMS_ACCESS_KEY_ID: ACCESS_KEY, VAULT_KMS_SECRET_ACCESS_KEY: SECRET_KEY });
  forgetDataKeys();
  // The public half and the address are set; SIGN_IN_KEY_SOURCE is the test's to switch.
  process.env.CONVEX_SITE_URL ??= "https://site.example.test"; // a real backend always has it
  process.env.SIGN_IN_KMS_KEY_ARN = arnOf(SIGN_KEY);
  process.env.SIGN_IN_JWKS = JSON.stringify({ keys: [{ ...signer.publicKey.export({ format: "jwk" }), alg: "RS256", use: "sig", kid: SIGN_KEY }] });
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = new URL(String(input?.url ?? input));
    if (!url.host.startsWith("kms.")) {
      if (other) return await other(url.href, init);
      throw new Error(`unexpected request to ${url.host}`);
    }
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body));
    const action = headers.get("x-amz-target")!.replace("TrentService.", "");
    kms.calls.push({ action, context: body.EncryptionContext, key: body.KeyId });
    if (kms.fail) return kms.fail();
    if (!signedRight(url, headers, String(init?.body))) return no("InvalidSignatureException");
    if (action === "Sign") {
      const pair = { [arnOf(SIGN_KEY)]: signer, [arnOf(APP_KEY)]: app }[body.KeyId as string];
      if (!pair || body.SigningAlgorithm !== "RSASSA_PKCS1_V1_5_SHA_256" || body.MessageType !== "RAW") return no("AccessDeniedException");
      return Response.json({ KeyId: body.KeyId, Signature: sign("sha256", Buffer.from(body.Message, "base64"), pair.privateKey).toString("base64") });
    }
    if (body.KeyId === arnOf(SIGN_KEY) || body.KeyId === arnOf(APP_KEY)) return no("AccessDeniedException");
    const context = JSON.stringify(Object.entries(body.EncryptionContext).sort());
    if (action === "GenerateDataKey") {
      const plain = randomBytes(32).toString("base64");
      const blob = randomBytes(60).toString("base64");
      made.set(blob, { key: body.KeyId, context, plain });
      kms.plain.push(plain);
      return Response.json({ KeyId: body.KeyId, Plaintext: plain, CiphertextBlob: blob });
    }
    const held = made.get(body.CiphertextBlob);
    if (!held || held.context !== context) return no("InvalidCiphertextException");
    if (held.key !== body.KeyId) return no("IncorrectKeyException");
    return Response.json({ KeyId: body.KeyId, Plaintext: held.plain });
  }) as any;
  return kms;
}

/** An action's ctx that keeps data keys in memory. */
export function memoryCtx() {
  const rows: any[] = [];
  const find = (a: any) => rows.find((r) => r.scope === a.scope && r.purpose === a.purpose && r.master === a.master);
  const pick = (r: any) => (r ? { master: r.master, wrapped: r.wrapped } : null);
  return {
    rows,
    runQuery: async (_ref: any, a: any) => pick(find(a)),
    runMutation: async (_ref: any, a: any) => pick(find(a) ?? (rows.push(a), a)),
  };
}
