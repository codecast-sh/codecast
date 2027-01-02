import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  KnownValueStore,
  buildMatcher,
  collectFromDockerConfig,
  collectFromDotenv,
  collectFromEnv,
  collectFromKeyValueLines,
  collectFromNetrc,
  envFilesIn,
  qualifiesAsKnownValue,
  redactKnownValues,
  redactWithMatcher,
  whenVaultSettled,
  setKnownValuesForTest,
} from "./knownValueRedaction.js";
import { redactionValuesOf } from "@codecast/shared/contracts/secrets";
import { redactSecrets } from "./secretRedaction.js";
import { vaultRedactionSource } from "./secrets/redactionSource.js";
import { digestFeed } from "./test-helpers/vaultFeed.js";

const values = (list: Array<{ value: string }>) => list.map((v) => v.value);

afterEach(() => setKnownValuesForTest(null));

const emptyHome = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kv-vault-"));
  return { home, configDir: path.join(home, ".codecast") };
};

describe("length floors", () => {
  test("8 chars minimum for mixed values", () => {
    expect(qualifiesAsKnownValue("a1b2c3d")).toBe(false);
    expect(qualifiesAsKnownValue("a1b2c3d4")).toBe(true);
  });
  test("12 for all digits", () => {
    expect(qualifiesAsKnownValue("12345678901")).toBe(false);
    expect(qualifiesAsKnownValue("123456789012")).toBe(true);
  });
  test("16 for letters only", () => {
    expect(qualifiesAsKnownValue("development")).toBe(false);
    expect(qualifiesAsKnownValue("postgres_user_name")).toBe(true);
  });
  test("paths never qualify", () => {
    expect(qualifiesAsKnownValue("/private/tmp/com.apple.launchd.x9/Listeners")).toBe(false);
  });
});

describe("collectors", () => {
  test("env: secret-named variables only, AUTHOR is not AUTH, URL passwords from any variable", () => {
    const got = collectFromEnv({
      MY_SERVICE_TOKEN: "tok_9f8e7d6c5b4a",
      GITHUB_AUTH: "abc123def456",
      GIT_AUTHOR_NAME: "Someone Long Name",
      HOME: "/Users/x",
      DATABASE_URL: "postgres://app:hunter2hunter2@db.internal/app",
    });
    expect(values(got)).toEqual(["tok_9f8e7d6c5b4a", "abc123def456", "hunter2hunter2", "hunter2hunter2"]);
  });

  test("dotenv: secret names, generated-looking values, URL passwords; plain config stays", () => {
    const got = collectFromDotenv([
      "# comment",
      "export SESSION_SECRET='s3cr3t-value-here'",
      'WEIRD_ID="q8Z2mW9xL4vT7nB1"',
      "NEXT_PUBLIC_URL=https://example.com/app",
      "NODE_ENV=development",
      "REDIS_URL=redis://default:p4ssw0rdRedis@cache:6379",
      "PLAIN=abc # trailing comment",
    ].join("\n"));
    expect(values(got)).toEqual(["s3cr3t-value-here", "q8Z2mW9xL4vT7nB1", "p4ssw0rdRedis", "p4ssw0rdRedis"]);
    expect(got[0].name).toBe("SESSION_SECRET");
  });

  test("netrc", () => {
    expect(values(collectFromNetrc("machine api.example.com\n  login me\n  password n3tRcPassw0rd\n"))).toEqual(["n3tRcPassw0rd"]);
  });

  test("aws credentials", () => {
    const got = collectFromKeyValueLines("[default]\naws_access_key_id = AKIAEXAMPLEKEY12345\naws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCY\nregion = us-east-1\n", "=", /^aws_(?:access_key_id|secret_access_key|session_token)$/i);
    expect(values(got)).toEqual(["AKIAEXAMPLEKEY12345", "wJalrXUtnFEMI/K7MDENG/bPxRfiCY"]);
  });

  test("npmrc scoped auth token", () => {
    const got = collectFromKeyValueLines("registry=https://registry.npmjs.org/\n//registry.npmjs.org/:_authToken=npm_aB3dE5fG7hJ9kL1m\n", "=", /^_auth$/);
    expect(values(got)).toEqual(["npm_aB3dE5fG7hJ9kL1m"]);
    expect(got[0].name).toBe("authToken");
  });

  test("gh hosts.yml", () => {
    const got = collectFromKeyValueLines("github.com:\n    user: me\n    oauth_token: gho_xyzXYZ0123456789\n    git_protocol: ssh\n", ":");
    expect(values(got)).toEqual(["gho_xyzXYZ0123456789"]);
  });

  test("docker config: auth blob and its decoded password", () => {
    const auth = Buffer.from("me:d0ckerPassw0rd!").toString("base64");
    const got = collectFromDockerConfig(JSON.stringify({ auths: { "ghcr.io": { auth } } }));
    expect(values(got)).toEqual([auth, "d0ckerPassw0rd!"]);
  });

  test("only .env and .env.* files, templates excluded", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kv-envfiles-"));
    for (const f of [".env", ".env.local", ".env.production", ".env.example", ".env.sample", ".envrc", "env"]) fs.writeFileSync(path.join(dir, f), "");
    expect(envFilesIn(dir).map((f) => path.basename(f)).sort()).toEqual([".env", ".env.local", ".env.production"]);
  });
});

describe("matcher", () => {
  test("replaces exact occurrences with a named marker", () => {
    const m = buildMatcher([{ value: "zq7Kp2Lm9Xw4", name: "MY_TOKEN" }]);
    expect(redactWithMatcher("token is zq7Kp2Lm9Xw4, again zq7Kp2Lm9Xw4.", m)).toBe(
      "token is [redacted:known:MY_TOKEN], again [redacted:known:MY_TOKEN].",
    );
  });

  test("longest first when one value contains another", () => {
    const m = buildMatcher([{ value: "abcd1234" }, { value: "abcd1234efgh5678", name: "LONG" }]);
    expect(redactWithMatcher("x abcd1234efgh5678 y abcd1234 z", m)).toBe("x [redacted:known:LONG] y [redacted:known] z");
  });

  test("values below the floors are ignored", () => {
    const m = buildMatcher([{ value: "short1" }, { value: "development" }, { value: "12345678" }]);
    expect(m.size).toBe(0);
    expect(redactWithMatcher("short1 development 12345678", m)).toBe("short1 development 12345678");
  });

  test("the word a program writes for a missing value is no secret, whoever stored it", () => {
    const m = buildMatcher([{ value: "undefined", name: "zz-key", vault: true }, { value: "[object Object]", name: "TOKEN" }]);
    expect(m.size).toBe(0);
    expect(redactWithMatcher("write CONNECT_TIMEOUT undefined:undefined", m)).toBe("write CONNECT_TIMEOUT undefined:undefined");
  });

  test("a bare site address under a credential's name is configuration; one with a path, query or login is not", () => {
    const kept = (url: string) => buildMatcher(collectFromDotenv(`BETTER_AUTH_URL=${url}`)).size;
    for (const url of ["https://app.acme.dev", "http://localhost:3000/"]) expect(kept(url)).toBe(0);
    for (const url of ["https://hooks.acme.dev/T0/x9Kq2", "https://app.acme.dev/?k=x9Kq2", "https://ana:x9Kq2-pw7@app.acme.dev"]) expect(kept(url)).toBeGreaterThan(0);
  });

  test("idempotent, and through redactSecrets", () => {
    setKnownValuesForTest([{ value: "opaque-Pw-7731xyz", name: "DB_PASS" }]);
    const once = redactSecrets("connect with opaque-Pw-7731xyz now");
    expect(once).toBe("connect with [redacted:known:DB_PASS] now");
    expect(redactSecrets(once)).toBe(once);
    expect(redactKnownValues(once)).toBe(once);
  });

  test("a value that stands in any name's marker is not looked for, and another with the same encoded form keeps its own name", () => {
    const m = buildMatcher([{ value: "billing_key9", name: "OTHER" }, { value: "opaque-Pw-7731xyz", name: "acme_billing_key9_live" }, { value: "a+b/c-Q7731", name: "FIRST", vault: true }]);
    expect(redactWithMatcher("billing_key9 opaque-Pw-7731xyz a%2Bb%2Fc-Q7731", m)).toBe("billing_key9 [redacted:known:acme_billing_key9_live] [redacted:known:FIRST]");
    expect(m.size).toBe(2);
  });

  test("loading grows with the number of values, not with its square", () => {
    const load = (n: number) => {
      const many = Array.from({ length: n }, (_, i) => ({ name: `demo${i}`, value: `made-up-${i}-Start-55qz71`, vault: true as const }));
      // The fastest of a few: a busy machine slows some of them down, never speeds one up.
      return Math.min(...Array.from({ length: 4 }, () => {
        const t0 = performance.now();
        expect(buildMatcher(many).size).toBe(n);
        return performance.now() - t0;
      }));
    };
    load(5_000); // warm up
    // Four times the values: about 4 times the time, and about 16 when each value is searched for on its own.
    expect(load(20_000) / load(5_000)).toBeLessThan(10);
  }, 60_000);

  test("pass-through when no store is active", () => {
    expect(redactKnownValues("opaque-Pw-7731xyz")).toBe("opaque-Pw-7731xyz");
  });

  test("a 200 KB message costs about as much with 500 known values as with one", () => {
    const rand = (n: number) => Array.from({ length: n }, () => "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"[Math.floor(Math.random() * 56)]).join("");
    const known = Array.from({ length: 500 }, (_, i) => ({ value: `${rand(11 + (i % 40))}7`, name: `V${i}` }));
    const m = buildMatcher(known);
    const filler = "const result = await fetch(url, { headers }); // ordinary transcript text\n";
    let text = "";
    while (text.length < 200_000) text += filler + (Math.random() < 0.05 ? known[Math.floor(Math.random() * 500)].value : "");
    const one = buildMatcher(known.slice(0, 1));
    const took = (matcher: typeof m) => {
      const t0 = performance.now();
      redactWithMatcher(text, matcher);
      return performance.now() - t0;
    };
    took(m), took(one); // warm up
    // In turns, so a busy machine slows both; the fastest of each is its own cost. About 1 time, and about 470 when each
    // value is searched for on its own (2026-12-30). A fixed limit in ms failed on a loaded CI machine.
    const pairs = Array.from({ length: 10 }, () => [took(m), took(one)]);
    expect(Math.min(...pairs.map(([all]) => all)) / Math.min(...pairs.map(([, single]) => single))).toBeLessThan(10);
    const out = redactWithMatcher(text, m);
    for (const { value } of known) expect(out.includes(value)).toBe(false);
  });
});

describe("store", () => {
  test("collects from HOME files, codecast config, env and a tracked cwd's .env; refreshes on change", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "kv-home-"));
    const configDir = path.join(home, ".codecast");
    const repo = path.join(home, "repo");
    fs.mkdirSync(configDir);
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, "sub"));
    fs.mkdirSync(path.join(home, ".aws"));
    fs.writeFileSync(path.join(home, ".netrc"), "machine x login me password netrcPw-112233\n");
    fs.writeFileSync(path.join(home, ".aws", "credentials"), "[default]\naws_secret_access_key = awsSecret/998877abc\n");
    fs.writeFileSync(path.join(home, "unlisted.txt"), "password = neverReadMe-445566\n");
    fs.writeFileSync(path.join(configDir, "provider-keys.json"), JSON.stringify({ anthropic: "provKey-55443322" }));
    // Built at runtime so no credential-looking literal sits in the source. The 7 is there because a short value of letters only is not redacted.
    const proxyValue = `proxy-7${crypto.randomUUID().slice(0, 8)}`;
    fs.writeFileSync(path.join(configDir, "access-headers.json"), JSON.stringify({ version: 1, servers: { "https://convex.example.com": [{ name: "X-Proxy-Token", value: proxyValue }] } }));
    const certPassphrase = `cert-7${crypto.randomUUID().slice(0, 8)}`;
    fs.writeFileSync(path.join(configDir, "client-certs.json"), JSON.stringify({ version: 1, servers: { "https://convex.example.com": { p12: "/keys/me.p12", passphrase: certPassphrase } } }));
    fs.writeFileSync(path.join(repo, ".env"), "SERVICE_PASSWORD=repoEnvPw-776655\n");

    const store = new KnownValueStore({
      home,
      configDir,
      env: () => ({ CI_TOKEN: "envTok-13579bdf" }),
      codecastSecrets: () => ["codecastSecret-24680"],
    });
    try {
      store.rebuild();
      const text = "netrcPw-112233 awsSecret/998877abc neverReadMe-445566 provKey-55443322 repoEnvPw-776655 envTok-13579bdf codecastSecret-24680";
      expect(redactKnownValues(text)).toBe(
        "[redacted:known:netrc] [redacted:known:aws_secret_access_key] neverReadMe-445566 [redacted:known:anthropic-key] repoEnvPw-776655 [redacted:known:CI_TOKEN] [redacted:known:codecast]",
      );
      // An access proxy credential in a transcript never syncs either.
      expect(redactKnownValues(`sent ${proxyValue}`)).toBe("sent [redacted:known:X-Proxy-Token]");
      // So does the passphrase of a client certificate's key, and nothing else in that file (paths) is a secret.
      expect(redactKnownValues(`typed ${certPassphrase} for /keys/me.p12`)).toBe("typed [redacted:known:client-cert-passphrase] for /keys/me.p12");

      // A session in a subdirectory picks up the git root's .env immediately.
      store.trackCwd(path.join(repo, "sub"));
      expect(redactKnownValues("repoEnvPw-776655")).toBe("[redacted:known:SERVICE_PASSWORD]");

      fs.writeFileSync(path.join(repo, ".env"), "SERVICE_PASSWORD=rotatedPw-000111\n");
      store.rebuild();
      expect(redactKnownValues("rotatedPw-000111 repoEnvPw-776655")).toBe("[redacted:known:SERVICE_PASSWORD] repoEnvPw-776655");
    } finally {
      store.stop();
    }
  });

  // A daemon tracks every cwd any transcript ever recorded (thousands for a
  // heavy Claude user). Listing all of them again on each new cwd, and every
  // minute on the event loop, froze one person's daemon for 3585s of an hour
  // (2026-11-02, readdirSync under files()).
  test("tracking many cwds lists each directory once, and the periodic relist never blocks the loop", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "kv-many-"));
    const configDir = path.join(home, ".codecast");
    fs.mkdirSync(configDir);
    const cwds = Array.from({ length: 300 }, (_, i) => path.join(home, `wt-${i}`));
    for (const dir of cwds) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(cwds[7], ".env"), "API_TOKEN=wtSeven-tok-998877\n");

    const lists = spyOn(fs, "readdirSync");
    const store = new KnownValueStore({ home, configDir, env: () => ({}), cwds: () => cwds });
    try {
      store.rebuild();
      // Only the first listing is guaranteed synchronous. A slow read defers
      // subsequent directories, so track the immediate redaction fixture first.
      store.trackCwd(cwds[7]);
      for (const cwd of cwds) store.trackCwd(cwd);
      // One listing per new directory, not one per directory per new cwd (was 45,150).
      expect(lists.mock.calls.length).toBeLessThanOrEqual(cwds.length);
      expect(redactKnownValues("wtSeven-tok-998877")).toBe("[redacted:known:API_TOKEN]");

      lists.mockClear();
      fs.writeFileSync(path.join(cwds[200], ".env.local"), "DB_PASSWORD=wt200-pw-445566\n");
      fs.rmSync(cwds[7], { recursive: true });
      await store.refreshDirs();
      expect(lists.mock.calls.length).toBe(0);
      expect(redactKnownValues("wt200-pw-445566 wtSeven-tok-998877")).toBe("[redacted:known:DB_PASSWORD] wtSeven-tok-998877");
    } finally {
      lists.mockRestore();
      store.stop();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("vault values", () => {
  const fixedVault = (list: Array<{ name: string; value: string }>) => ({ values: () => list, refresh: async () => false });

  test("a Vault value skips the shape floors but keeps a small minimum, and a Vault name beats an env name for the same value", () => {
    const store = new KnownValueStore({
      ...emptyHome(),
      env: () => ({ STRIPE_TOKEN: "sk_vault_9f8e7d6c5b4a", OTHER_TOKEN: "correcthorse" }),
      vault: fixedVault([
        { name: "stripe", value: "sk_vault_9f8e7d6c5b4a" },
        { name: "pin", value: "1234" },
        { name: "word", value: "correcthorse" },
        { name: "digits", value: "8675309" },
      ]),
    });
    try {
      const m = store.rebuild();
      expect(m.size).toBe(3);
      expect(redactKnownValues("sk_vault_9f8e7d6c5b4a 1234 correcthorse 8675309")).toBe("[redacted:known:stripe] 1234 [redacted:known:word] [redacted:known:digits]");
    } finally {
      store.stop();
    }
  });

  test("a value with a quote, a backslash or a newline is caught once a tool call's input is JSON-stringified, once or twice", () => {
    setKnownValuesForTest([
      { value: 'pa"ss\\w0rd-77', name: "db", vault: true },
      { value: "first-line-Xy7\nsecond-line-Zq9", name: "cert", vault: true },
    ]);
    try {
      const input = { command: `psql --password='pa"ss\\w0rd-77'`, content: "first-line-Xy7\nsecond-line-Zq9" };
      const once = redactSecrets(JSON.stringify(input));
      expect(once).not.toContain("w0rd-77");
      expect(once).not.toContain("second-line-Zq9");
      expect(once).toContain("[redacted:known:db]");
      expect(once).toContain("[redacted:known:cert]");
      expect(redactSecrets(JSON.stringify({ input: JSON.stringify(input) }))).not.toMatch(/w0rd-77|second-line-Zq9/);
    } finally {
      setKnownValuesForTest(null);
    }
  });

  test("a Vault login's password is caught inside a Basic auth header, a base64url token and a percent-encoded URL", () => {
    const password = "zz-Tr0ub4dor&3xx";
    setKnownValuesForTest([{ value: password, name: "zz-login", vault: true }]);
    const basic = (user: string) => Buffer.from(`${user}:${password}`).toString("base64");
    // Each username length puts the password at another byte offset inside the encoding.
    for (const user of ["zzbot", "zzbot1", "zzbot12"]) {
      const out = redactKnownValues(redactSecrets(`> Authorization: Basic ${basic(user)}`));
      expect(out).toContain("[redacted:known:zz-login]");
      expect(out).not.toContain(basic(user).slice(12, -4));
      const url = Buffer.from(`${user}:${password}`).toString("base64url");
      expect(redactKnownValues(`token=${url}`)).toContain("[redacted:known:zz-login]");
    }
    const out = redactKnownValues(redactSecrets("https://zzbot:zz-Tr0ub4dor%263xx@example.com/x"));
    expect(out).toContain("[redacted:known:zz-login]");
    expect(out).not.toContain("Tr0ub4dor");
    setKnownValuesForTest([{ value: "zz/Pw0rd=9xq", name: "zz-slash", vault: true }]);
    for (const url of ["https://u:zz%2FPw0rd%3D9xq@h/x", "https://u:zz%2fPw0rd%3d9xq@h/x"]) {
      expect(redactKnownValues(url)).toBe("https://u:[redacted:known:zz-slash]@h/x");
    }
  });
  test("an encoded form shorter than 8 chars is not matched, and a value outside the Vault gets no encoded forms", () => {
    const short = buildMatcher([{ value: "ab", name: "x", vault: true }, { value: "pin123", name: "pin", vault: true }]);
    expect(redactWithMatcher(Buffer.from("pin").toString("base64"), short)).toBe("cGlu");
    const env = buildMatcher([{ value: "zq7Kp2Lm9Xw4", name: "key" }]);
    const encoded = Buffer.from("zq7Kp2Lm9Xw4").toString("base64");
    expect(redactWithMatcher(encoded, env)).toBe(encoded);
  });
  test("a Vault value inside a marker is dropped, so a second pass changes nothing", () => {
    const m = buildMatcher([{ value: "redacted", name: "a", vault: true }, { value: "stripe-test", name: "stripe-test", vault: true }, { value: "zq7Kp2Lm9Xw4", name: "key" }]);
    expect(m.size).toBe(1);
    const once = redactWithMatcher("zq7Kp2Lm9Xw4 redacted stripe-test", m);
    expect(redactWithMatcher(once, m)).toBe(once);
  });
  test("end to end: a transcript line holding a Vault value syncs with the secret's name", async () => {
    let version = "team:a=1";
    let values = [{ name: "prod-db", value: "opaque-Db-Pw-7731xyz" }];
    const fetch = (async (url: string) =>
      url.endsWith("/redaction-version") ? Response.json({ version }) : Response.json(digestFeed(version, values))) as unknown as typeof globalThis.fetch;
    const store = new KnownValueStore({
      ...emptyHome(),
      env: () => ({}),
      vault: vaultRedactionSource({ endpoint: () => ({ siteUrl: "https://b.test", apiToken: "t" }), fetch }),
    });
    try {
      store.rebuild();
      await store.refreshVault();
      const line = JSON.stringify({ type: "user", message: { content: "psql -p opaque-Db-Pw-7731xyz" } });
      expect(redactSecrets(line)).toBe(JSON.stringify({ type: "user", message: { content: "psql -p [redacted:known:prod-db]" } }));

      // A rotation reaches the matcher on the next tick.
      version = "team:a=2";
      values = [{ name: "prod-db", value: "rotated-Db-Pw-000111" }];
      await store.refreshVault();
      expect(redactSecrets("rotated-Db-Pw-000111")).toBe("[redacted:known:prod-db]");
    } finally {
      store.stop();
    }
  });

  test("callers that waited on one Vault poll share one build, and a tick that changed nothing keeps the matcher", async () => {
    let held = [{ name: "prod-db", value: "opaque-Db-Pw-7731xyz" }];
    let land: (changed: boolean) => void = () => {};
    const store = new KnownValueStore({
      ...emptyHome(),
      env: () => ({}),
      vault: { values: () => held, refresh: () => new Promise<boolean>((r) => { const prev = land; land = (c) => { prev(c); r(c); }; }) },
    });
    try {
      const first = store.rebuild();
      expect(store.rebuild()).toBe(first);

      const waiting = Array.from({ length: 20 }, () => store.refreshVault());
      held = [{ name: "prod-db", value: "rotated-Db-Pw-000111" }];
      const installs = spyOn(store as any, "install");
      land(true);
      await Promise.all(waiting);
      expect(installs).toHaveBeenCalledTimes(1);
      expect(store.rebuild()).not.toBe(first);
      expect(redactKnownValues("opaque-Db-Pw-7731xyz rotated-Db-Pw-000111")).toBe("opaque-Db-Pw-7731xyz [redacted:known:prod-db]");

      // A new name for the same value is a change too: the marker carries it.
      held = [{ name: "prod-db-old", value: "rotated-Db-Pw-000111" }];
      store.rebuild();
      expect(redactKnownValues("rotated-Db-Pw-000111")).toBe("[redacted:known:prod-db-old]");
    } finally {
      store.stop();
    }
  });

  test("a refresh still in flight when the store stops installs nothing", async () => {
    let land: (changed: boolean) => void = () => {};
    const store = new KnownValueStore({
      ...emptyHome(),
      env: () => ({}),
      vault: { values: () => [{ name: "late", value: "late-Value-Pw-445566" }], refresh: () => new Promise<boolean>((r) => (land = r)) },
    });
    store.start();
    expect(redactKnownValues("late-Value-Pw-445566")).toBe("[redacted:known:late]");
    const pending = store.refreshVault();
    store.stop();
    land(true);
    await pending;
    expect(redactKnownValues("late-Value-Pw-445566")).toBe("late-Value-Pw-445566");
  });
});

// A build blocks the daemon's loop for about a second at 28,000 values, and twenty readers of one change once ran twenty.
describe("one build per change of the Vault", () => {
  const secret = (n: number) => `made-up-Pw-${n}-xq7731`;
  const hidden = (n: number) => redactKnownValues(`see ${secret(n)} here`) === `see [redacted:known:s${n}] here`;
  /** The real Vault source on a made-up server whose answers wait for `release` while `hold` is on. */
  const setup = () => {
    const server = { version: 1, secrets: [1], fail: false, hold: false, waiting: [] as Array<() => void> };
    const release = () => { server.hold = false; for (const go of server.waiting.splice(0)) go(); };
    // A server from before the digests: the values come here, so each change is a build.
    const fetch = (async (url: string) => {
      if (url.endsWith("/redaction-digests")) return new Response(null, { status: 404 });
      const answer = { version: String(server.version), values: server.secrets.map((n) => ({ name: `s${n}`, value: secret(n) })) };
      if (server.hold) await new Promise<void>((r) => server.waiting.push(r));
      if (server.fail) throw new Error("offline");
      return Response.json(url.endsWith("/redaction-version") ? { version: answer.version } : answer);
    }) as unknown as typeof globalThis.fetch;
    // Each installed matcher is one build.
    let builds = 0;
    const during: { of: (() => void) | null } = { of: null };
    const store = new KnownValueStore({
      ...emptyHome(),
      env: () => { during.of?.(); return {}; },
      vault: vaultRedactionSource({ endpoint: () => ({ siteUrl: "https://b.test", apiToken: "t" }), fetch }),
    });
    const inner = store as any;
    const install = inner.install.bind(store);
    inner.install = (...args: unknown[]) => { builds++; install(...args); };
    const change = (...secrets: number[]) => { server.version++; server.secrets = secrets; };
    return { server, store, change, release, during, builds: () => builds, reset: () => { builds = 0; } };
  };

  test("twenty callers, one change: one build, and each resolves with the new value in force", async () => {
    const t = setup();
    try {
      await t.store.refreshVault();
      t.change(1, 2);
      t.reset();
      const seen = await Promise.all(Array.from({ length: 20 }, () => t.store.refreshVault().then(() => hidden(2) && hidden(1))));
      expect(seen).toEqual(Array(20).fill(true));
      expect(t.builds()).toBe(1);
    } finally { t.store.stop(); }
  });

  test("twenty callers, no change: no build", async () => {
    const t = setup();
    try {
      await t.store.refreshVault();
      t.reset();
      await Promise.all(Array.from({ length: 20 }, () => t.store.refreshVault()));
      expect(t.builds()).toBe(0);
      expect(hidden(1)).toBe(true);
    } finally { t.store.stop(); }
  });

  test("a second change while the first is being read is not lost, and its caller waits for it", async () => {
    const t = setup();
    try {
      await t.store.refreshVault();
      t.change(1, 2);
      t.reset();
      t.server.hold = true;
      const first = t.store.refreshVault().then(() => hidden(2));
      await Promise.resolve();
      const held = t.server.waiting.length;
      t.change(1, 2, 3);
      const later = Array.from({ length: 5 }, () => t.store.refreshVault().then(() => hidden(2) && hidden(3)));
      expect(held).toBe(1);
      t.release();
      expect(await first).toBe(true);
      expect(await Promise.all(later)).toEqual(Array(5).fill(true));
      expect(t.builds()).toBeLessThanOrEqual(2);
    } finally { t.store.stop(); }
  });

  test("a change that lands while a build runs gets a build of its own", async () => {
    const t = setup();
    try {
      await t.store.refreshVault();
      t.change(1, 2);
      let next: Promise<boolean> | null = null;
      t.during.of = () => { t.during.of = null; t.change(1, 2, 3); next = t.store.refreshVault().then(() => hidden(3)); };
      await t.store.refreshVault();
      expect(hidden(2)).toBe(true);
      expect(await next!).toBe(true);
    } finally { t.store.stop(); }
  });

  test("a poll that fails keeps every value in force, and the next one brings the change", async () => {
    const t = setup();
    try {
      await t.store.refreshVault();
      t.change(1, 2);
      t.reset();
      t.server.fail = true;
      await Promise.all([t.store.refreshVault(), t.store.refreshVault()]);
      expect([t.builds(), hidden(1), hidden(2)]).toEqual([0, true, false]);
      t.server.fail = false;
      await t.store.refreshVault();
      expect([t.builds(), hidden(1), hidden(2)]).toEqual([1, true, true]);
    } finally { t.store.stop(); }
  });

  test("a build that throws keeps every value in force, and the next poll builds again though nothing moved since", async () => {
    const t = setup();
    try {
      await t.store.refreshVault();
      t.change(1, 2);
      t.during.of = () => { throw new Error("made up"); };
      await t.store.refreshVault();
      expect([hidden(1), hidden(2)]).toEqual([true, false]);
      t.during.of = null;
      await t.store.refreshVault();
      expect([hidden(1), hidden(2)]).toEqual([true, true]);
    } finally { t.store.stop(); }
  });

  test("every value already in the list is redacted at each moment of a refresh: polling, building, after", async () => {
    const t = setup();
    try {
      t.server.secrets = [1, 2];
      await t.store.refreshVault();
      t.change(1, 2, 3);
      t.server.hold = true;
      const moments: boolean[] = [];
      const look = () => moments.push(hidden(1) && hidden(2));
      t.during.of = look;
      const pending = t.store.refreshVault();
      look();
      t.release();
      await pending;
      look();
      expect(moments).toEqual([true, true, true]);
    } finally { t.store.stop(); }
  });

  test("a rebuild with the same values keeps the matcher; a changed value, name or removal makes a new one", async () => {
    let env: Record<string, string> = { A_TOKEN: "zq7Kp2Lm9Xw4", B_TOKEN: "vb8Rt3Nn5Yc6" };
    const store = new KnownValueStore({ ...emptyHome(), env: () => env });
    try {
      const first = store.rebuild();
      expect(store.rebuild()).toBe(first);
      env = { A_TOKEN: "zq7Kp2Lm9Xw4", B_TOKEN: "vb8Rt3Nn5Yc7" };
      expect(store.rebuild()).not.toBe(first);
      expect(redactKnownValues("vb8Rt3Nn5Yc7 vb8Rt3Nn5Yc6")).toBe("[redacted:known:B_TOKEN] vb8Rt3Nn5Yc6");
      env = { A_TOKEN: "zq7Kp2Lm9Xw4", C_TOKEN: "vb8Rt3Nn5Yc7" };
      store.rebuild();
      expect(redactKnownValues("vb8Rt3Nn5Yc7")).toBe("[redacted:known:C_TOKEN]");
      env = { A_TOKEN: "zq7Kp2Lm9Xw4" };
      store.rebuild();
      expect(redactKnownValues("vb8Rt3Nn5Yc7 zq7Kp2Lm9Xw4")).toBe("vb8Rt3Nn5Yc7 [redacted:known:A_TOKEN]");
    } finally { store.stop(); }
  });

  test("a store started again after a stop builds afresh", async () => {
    const t = setup();
    await t.store.refreshVault();
    t.store.stop();
    expect(hidden(1)).toBe(false);
    t.store.start();
    try { expect(hidden(1)).toBe(true); } finally { t.store.stop(); }
  });
});

describe("Vault values the redactor once dropped", () => {
  // Generated, so no token-shaped literal sits in the repo.
  const b64 = (n: number, seed: number) => Array.from({ length: n }, (_, i) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"[(i * 7 + seed * 13 + ((i * i) % 11)) % 64]).join("");
  const fromVault = (name: string, ...args: Parameters<typeof redactionValuesOf>) =>
    buildMatcher(redactionValuesOf(...args).map((value) => ({ value, name, vault: true as const })));

  test("a 14 KB kubeconfig: cat of the whole file and a grep of one line both come out redacted", () => {
    const token = b64(1200, 4);
    const keyData = b64(6000, 5);
    const content = ["apiVersion: v1", "users:", "- name: admin", "  user:", `    certificate-authority-data: ${b64(7000, 6)}`, `    token: ${token}`, `    client-key-data: ${keyData}`].join("\n");
    const m = fromVault("zz-kube", "file", { content });
    const cat = redactWithMatcher(content, m);
    for (const v of [token.slice(0, 40), keyData.slice(100, 140)]) expect(cat).not.toContain(v);
    expect(redactWithMatcher(`    token: ${token}`, m)).toBe("    token: [redacted:known:zz-kube]");
  });

  test("a key over 8192 characters is redacted printed whole and from any piece boundary on", () => {
    const value = b64(10_000, 7);
    const m = fromVault("zz-long", "key", { value });
    expect(redactWithMatcher(`KEY=${value}`, m)).not.toMatch(/[A-Za-z0-9+\/]{64}/);
    expect(redactWithMatcher(value.slice(640, 2000), m)).not.toContain(value.slice(704, 800));
  });

  test("a stored list of paths leaves each path readable and is redacted printed whole", () => {
    const secret = b64(24, 10);
    const content = `services/backend\npackages/web/src\n${secret}`;
    const m = fromVault("zz-paths", "file", { content });
    expect(redactWithMatcher("open services/backend/src/index.ts", m)).toBe("open services/backend/src/index.ts");
    expect(redactWithMatcher(`cat: ${content}`, m)).toBe("cat: [redacted:known:zz-paths]");
    expect(redactWithMatcher(`line 3: ${secret}`, m)).toBe("line 3: [redacted:known:zz-paths]");
  });

  test("one printed line of a multi-line key is redacted", () => {
    const [a, b] = [b64(30, 8), b64(30, 9)];
    const m = fromVault("zz-k", "key", { value: `${a}\n${b}` });
    expect(redactWithMatcher(`line 2: ${b}`, m)).toBe("line 2: [redacted:known:zz-k]");
  });
});

describe("a session folder that hangs on open", () => {
  const setup = () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "kv-stuck-"));
    const dir = (name: string, secret: string) => {
      const d = path.join(home, name);
      fs.mkdirSync(d);
      fs.writeFileSync(path.join(d, ".env"), `SERVICE_PASSWORD=${secret}\n`);
      return d;
    };
    return { home, configDir: path.join(home, ".codecast"), dir };
  };
  const hang = (ms: number) => { const until = Date.now() + ms; while (Date.now() < until); };

  test("one slow read stops synchronous reads, and a background read still picks the folder up", async () => {
    const { home, configDir, dir } = setup();
    const [a, b] = [dir("a", "stuckPwOne-112233"), dir("b", "stuckPwTwo-445566")];
    const store = new KnownValueStore({ home, configDir, env: () => ({}) });
    const real = fs.readdirSync;
    const read = spyOn(fs, "readdirSync").mockImplementation(((p: string) => { hang(600); return real(p); }) as never);
    try {
      store.trackCwd(a);
      expect(read).toHaveBeenCalledTimes(1);
      store.trackCwd(b);
      expect(read).toHaveBeenCalledTimes(1);
      expect(redactKnownValues("stuckPwTwo-445566")).toBe("stuckPwTwo-445566");
      await store.refreshDirs();
      store.rebuild();
      expect(redactKnownValues("stuckPwTwo-445566")).toBe("[redacted:known:SERVICE_PASSWORD]");
    } finally {
      read.mockRestore();
      store.stop();
    }
  });

  test("a read that fails keeps the folder's secrets redacted, and a folder that is gone drops them", async () => {
    const { home, configDir, dir } = setup();
    const a = dir("a", "keptPwValue-778899");
    const store = new KnownValueStore({ home, configDir, env: () => ({}) });
    try {
      store.trackCwd(a);
      const read = spyOn(fs.promises, "readdir").mockRejectedValue(Object.assign(new Error("interrupted"), { code: "EINTR" }));
      await store.refreshDirs();
      read.mockRestore();
      store.rebuild();
      expect(redactKnownValues("keptPwValue-778899")).toBe("[redacted:known:SERVICE_PASSWORD]");

      fs.rmSync(a, { recursive: true });
      await store.refreshDirs();
      store.rebuild();
      expect(redactKnownValues("keptPwValue-778899")).toBe("keptPwValue-778899");
    } finally {
      store.stop();
    }
  });

  test("a rebuild lists a folder once, and a new .env arrives with the next background read", async () => {
    const { home, configDir, dir } = setup();
    const a = dir("a", "firstPwValue-123123");
    const store = new KnownValueStore({ home, configDir, env: () => ({}) });
    const read = spyOn(fs, "readdirSync");
    try {
      store.trackCwd(a);
      store.rebuild();
      expect(read.mock.calls.filter(([p]) => p === a).length).toBe(1);
      fs.writeFileSync(path.join(a, ".env.local"), "OTHER_PASSWORD=laterPwValue-456456\n");
      store.rebuild();
      expect(redactKnownValues("laterPwValue-456456")).toBe("laterPwValue-456456");
      await store.refreshDirs();
      store.rebuild();
      expect(redactKnownValues("laterPwValue-456456")).toBe("[redacted:known:OTHER_PASSWORD]");
    } finally {
      read.mockRestore();
      store.stop();
    }
  });
});

// A daemon starts without the Vault's values; what syncs waits for its first poll. Every value is made up.
describe("the first Vault poll after a start", () => {
  const VALUE = "made-up-Start-55qz71";
  type Answer = (route: string, call: number) => Promise<Response> | Response;
  const boot = (answer: Answer, opts: { endpoint?: () => { siteUrl: string; apiToken: string; paused?: boolean } | null; warnMs?: number } = {}) => {
    let calls = 0;
    const warnings: string[] = [];
    const fetch = (async (url: string) => answer(url.split("/").pop()!, ++calls)) as unknown as typeof globalThis.fetch;
    const store = new KnownValueStore({
      ...emptyHome(), env: () => ({}), warn: (l) => warnings.push(l),
      settle: { retryMs: 5, warnMs: opts.warnMs ?? 60_000, warnAgainMs: 20 },
      vault: vaultRedactionSource({ endpoint: opts.endpoint ?? (() => ({ siteUrl: "https://b.test", apiToken: "t" })), fetch }),
    });
    return { store, warnings };
  };
  const ok = (route: string, values = [{ name: "demo", value: VALUE }]) => Response.json(route === "redaction-version" ? { version: "1" } : digestFeed("1", values));
  const waiting = async (store: KnownValueStore, ms = 60) => {
    let done = false;
    void store.whenVaultSettled().then(() => { done = true; });
    await Bun.sleep(ms);
    return !done && store.vaultWait() !== null;
  };
  test("a caller waits for a slow poll and finds its values in force", async () => {
    const { store } = boot(async (r) => { await Bun.sleep(40); return ok(r); });
    try {
      store.start();
      expect(store.vaultWait()).not.toBeNull();
      await store.whenVaultSettled();
      expect(redactKnownValues(VALUE)).toBe("[redacted:known:demo]");
      expect(store.vaultWait()).toBeNull();
    } finally { store.stop(); }
  });
  test("however long polls fail it waits, tries again, and says why in plain words", async () => {
    let up = false;
    const { store, warnings } = boot((r) => up ? ok(r) : new Response("secret detail", { status: 503 }), { warnMs: 10 });
    try {
      store.start();
      expect(await waiting(store)).toBe(true);
      expect(store.vaultWait()!.error).toBe("the server answered with an error (HTTP 503)");
      up = true;
      await store.whenVaultSettled();
      expect(redactKnownValues(VALUE)).toBe("[redacted:known:demo]");
      expect(warnings.length).toBeGreaterThan(2); // the first line, at least one more, and the last
      expect(warnings[0]).toMatch(/syncing has waited \d+s for the Vault list; last error: the server answered/);
      expect(warnings.at(-1)).toMatch(/Vault list loaded after \d+s; syncing goes on/);
      expect(warnings.join()).not.toContain("secret detail");
    } finally { store.stop(); }
  });

  test("a timeout, no connection and a paused endpoint keep it waiting too", async () => {
    const timeout = Object.assign(new Error("x"), { name: "TimeoutError" });
    for (const [answer, paused, error] of [
      [() => { throw timeout; }, false, "the server did not answer in time"],
      [() => { throw new TypeError("offline"); }, false, "the server could not be reached"],
      [ok, true, "this machine's sign-in was refused"],
    ] as Array<[Answer, boolean, string]>) {
      const { store } = boot(answer, { endpoint: () => ({ siteUrl: "https://b.test", apiToken: "t", paused }) });
      store.start();
      expect(await waiting(store)).toBe(true);
      expect(store.vaultWait()!.error).toBe(error);
      store.stop();
    }
  });

  test("an empty list, no sign-in, a refused token and a server without the Vault are answers", async () => {
    for (const [answer, endpoint] of [
      [(r: string) => ok(r, [])],
      [ok, () => null],
      [() => new Response("{}", { status: 401 })],
      [() => new Response("{}", { status: 404 })],
    ] as Array<[Answer, (() => null)?]>) {
      const { store, warnings } = boot(answer, { endpoint });
      store.start();
      await store.whenVaultSettled();
      expect(store.vaultWait()).toBeNull();
      expect(warnings).toEqual([]);
      store.stop();
    }
    await whenVaultSettled(); // nor does a process with no store wait
  });

  test("a store stopped while it waits lets nothing through", async () => {
    let up = false;
    const { store } = boot((r) => { if (!up) throw new TypeError("offline"); return ok(r); });
    store.start();
    store.stop();
    up = true;
    expect(await waiting(store)).toBe(true);
  });
});
