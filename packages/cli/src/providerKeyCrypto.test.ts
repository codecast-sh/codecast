import { describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  getProviderKeyPublicKey,
  decryptProviderKeyPayload,
  encryptProviderKey,
  applyProviderKeyCommand,
} from "./providerKeyCrypto";
import { readProviderKeyStore } from "./providerKeyStore";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pkc-test-"));
}

describe("provider-key web→daemon crypto", () => {
  it("publishes a raw-uncompressed P-256 public key (65 bytes), stable across calls, private key 0600", () => {
    const dir = tmpDir();
    try {
      const pub = getProviderKeyPublicKey(dir);
      expect(Buffer.from(pub, "base64").length).toBe(65); // 0x04 + 32 + 32
      expect(getProviderKeyPublicKey(dir)).toBe(pub); // persisted, stable
      expect((fs.statSync(path.join(dir, ".provider-key-ecdh")).mode & 0o777).toString(8)).toBe("600");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("round-trips a key sealed to the device's public key (this IS the web→daemon path)", () => {
    const dir = tmpDir();
    try {
      const pub = getProviderKeyPublicKey(dir);
      const payload = encryptProviderKey(pub, "openrouter", "sk-or-v1-secret-xyz");
      expect(payload.provider).toBe("openrouter");
      expect(decryptProviderKeyPayload(dir, payload)).toBe("sk-or-v1-secret-xyz");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a tampered ciphertext (GCM auth tag), so a mutated command can't inject a key", () => {
    const dir = tmpDir();
    try {
      const pub = getProviderKeyPublicKey(dir);
      const payload = encryptProviderKey(pub, "openrouter", "sk-or-real");
      const tampered = { ...payload, ct: Buffer.from("garbage-ciphertext-bytes-here!!").toString("base64") };
      expect(() => decryptProviderKeyPayload(dir, tampered)).toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies a full web→daemon command: encrypt → command args → decrypt → store (set and remove)", async () => {
    const dir = tmpDir();
    try {
      const pub = getProviderKeyPublicKey(dir);
      // The exact args the convex mutation builds for op:"set".
      const setArgs = JSON.stringify({ op: "set", payload: encryptProviderKey(pub, "openrouter", "sk-or-live-key") });
      const setRes = await applyProviderKeyCommand(dir, setArgs);
      expect(setRes.ok).toBe(true);
      expect(readProviderKeyStore(dir)).toEqual({ openrouter: "sk-or-live-key" });
      // op:"remove" (no encryption).
      const rmRes = await applyProviderKeyCommand(dir, JSON.stringify({ op: "remove", provider: "openrouter" }));
      expect(rmRes.ok).toBe(true);
      expect(readProviderKeyStore(dir)).toEqual({});
      // A payload sealed to a different device fails to apply, store untouched.
      const otherDir = tmpDir();
      const forOther = JSON.stringify({ op: "set", payload: encryptProviderKey(getProviderKeyPublicKey(otherDir), "openai", "sk-x") });
      expect((await applyProviderKeyCommand(dir, forOther)).ok).toBe(false);
      expect(readProviderKeyStore(dir)).toEqual({});
      fs.rmSync(otherDir, { recursive: true, force: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a store that cannot be read is changed by neither a set nor a remove, and the error does not quote it", async () => {
    const dir = tmpDir();
    try {
      const damaged = '{"openai":"sk-made-up';
      fs.writeFileSync(path.join(dir, "provider-keys.json"), damaged);
      for (const args of [{ op: "remove", provider: "openai" }, { op: "set", payload: encryptProviderKey(getProviderKeyPublicKey(dir), "openrouter", "sk-new") }]) {
        const res = await applyProviderKeyCommand(dir, JSON.stringify(args));
        expect(res).toEqual({ ok: false, error: expect.stringContaining("not valid JSON") });
        expect(JSON.stringify(res)).not.toContain("sk-");
      }
      expect(fs.readFileSync(path.join(dir, "provider-keys.json"), "utf-8")).toBe(damaged);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the REAL web module (SubtleCrypto) round-trips against the daemon decrypt", async () => {
    // Import the actual web encrypt (not a node re-impl) so a one-sided change to
    // either crypto module breaks this test instead of silently breaking prod.
    // The path is in a variable so the CLI tsconfig (rootDir: src) doesn't try to
    // compile the web module; bun still loads the real one at runtime, so the
    // interop round-trip below is against production web code, not a stub.
    const webCryptoModule = "../../web/lib/providerKeyCrypto";
    const { encryptProviderKey } = await import(webCryptoModule);
    const dir = tmpDir();
    try {
      const pub = getProviderKeyPublicKey(dir);
      const payload = await encryptProviderKey(pub, "openrouter", "sk-or-web-module-interop");
      expect(decryptProviderKeyPayload(dir, payload)).toBe("sk-or-web-module-interop");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a payload sealed to a DIFFERENT device does not decrypt here", () => {
    const a = tmpDir();
    const b = tmpDir();
    try {
      const pubB = getProviderKeyPublicKey(b);
      const forB = encryptProviderKey(pubB, "openai", "sk-for-b");
      // Device A (different private key) can't recover it.
      expect(() => decryptProviderKeyPayload(a, forB)).toThrow();
    } finally {
      fs.rmSync(a, { recursive: true, force: true });
      fs.rmSync(b, { recursive: true, force: true });
    }
  });
});

describe("provider key verification", () => {
  it("stores a key only when the provider's check passes, and reports the account", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pk-verify-"));
    try {
      const seal = async (key: string) => JSON.stringify({ op: "set", provider: "cursor", payload: encryptProviderKey(getProviderKeyPublicKey(dir), "cursor", key) });
      const verify = async (_p: string, k: string) => (k === "crsr_good" ? { ok: true as const, account: "me@x.com" } : { ok: false as const, error: "Cursor rejected this key: Invalid User API Key" });
      expect(await applyProviderKeyCommand(dir, await seal("crsr_bad"), verify)).toEqual({ ok: false, error: "Cursor rejected this key: Invalid User API Key" });
      expect(readProviderKeyStore(dir).cursor).toBeUndefined();
      expect(await applyProviderKeyCommand(dir, await seal("crsr_good"), verify)).toEqual({ ok: true, op: "set", provider: "cursor", account: "me@x.com" });
      expect(readProviderKeyStore(dir).cursor).toBe("crsr_good");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
