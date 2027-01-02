import { describe, expect, test } from "bun:test";
import { isAddress, isCardNumber, isRecoveryPhrase, looksGenerated } from "./filePieces";
import { redactionValuesOf } from "./secrets";

// Generated, so no token-shaped literal sits in the repo.
const rng = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), (seed >>> 8) / 0x800000);
const from = (abc: string, n: number, seed: number) => { const r = rng(seed); return Array.from({ length: n }, () => abc[Math.floor(r() * abc.length)]).join(""); };
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const ALNUM = `${LOWER}${LOWER.toUpperCase()}0123456789`;
const pieces = (content: string) => redactionValuesOf("file", { content }).filter((v) => v !== content.trim());
/** Lines around a secret, so the file is a document and not the credential alone. */
const doc = (...lines: string[]) => ["# Notes on the move", "", "services/backend", "The steps are below.", ...lines, "", "docs/guides/welcome.md", "That is all."].join("\n");

describe("what a stored document leaves readable", () => {
  test("prose, headings, paths, separators, markup and code are not secrets", () => {
    const content = [
      "# Passwords", "", "Use a password manager for everything, since default settings help nobody.", "default values are fine", "| Name | Value |", "|------|-------|",
      "----------------------------------------", "services/backend2/src/Index.ts", "/Users/ana/Projects/winter-2026/notes", "packages/web/src/components/Header.tsx",
      "release-2026-12-31-final", "CODECAST_SETTING_NAME", "if you see which of them", "<!doctype html>", '<meta charset="utf-8">',
      "export const token: string | null = null;", "  password: string;", "  apiKey: SecretPayload;", '  auth: "browser",', "const token = await readToken(path);",
      'DIR=$(cd "$(dirname "$0")" && pwd)', "TOKEN=${SERVICE_TOKEN:?missing}", 'API_KEY="$SERVICE_KEY"', 'api_key = os.environ.get("SERVICE_KEY")', "password = getpass.getpass()",
      "name: some-ordinary-long-slug", "STATUS=waiting-for-the-build", "secret: Secret", "secrets:", "  workflow_dispatch:", "on:", "--color-background-strong", "started 2027-01-02T10:00:00Z", "1790723921040",
      "https://api.example.com/v1/things", "ubuntu@203.0.113.7", "ip-172-31-4-20",
    ].join("\n");
    expect(pieces(content)).toEqual([]);
  });

  test("JSON strings under ordinary names, and ids, are not secrets", () => {
    const uuid = "3f2b8c1e-9a4d-4e7f-8b6a-1c2d3e4f5a6b";
    const rows = [{ conversation_id: from("0123456789abcdef", 40, 3), note: "a longer note about the customer", kind: "needs_human_review", run: uuid, at: 1790723921040 }];
    expect(pieces(JSON.stringify(rows, null, 2))).toEqual([]);
    expect(pieces(rows.map((r) => JSON.stringify(r)).join("\n") + "\n{}")).toEqual([]);
  });

  test("a list of record ids is not a list of keys, unless the file names a credential", () => {
    const ids = [1, 2, 3, 4, 5].map((s) => from("0123456789abcdef", 40, s));
    expect(pieces(ids.join("\n"))).toEqual([]);
    expect(pieces(["API tokens", ...ids].join("\n"))).toEqual(ids);
  });

  test("a document over the match limit is not cut into chunks of its text", () => {
    const content = "The quick brown fox waits for the build to finish.\n".repeat(400);
    expect(redactionValuesOf("file", { content })).toEqual([]);
  });
});

describe("what stays redacted wherever it is printed", () => {
  test("generated tokens on a line of their own, of every usual alphabet and length", () => {
    let missed = 0;
    for (let seed = 1; seed <= 400; seed++) {
      for (const [abc, n] of [[ALNUM, 24], [ALNUM, 40], [`${ALNUM}+/`, 40], [`${ALNUM}-_`, 43], ["0123456789abcdef", 32], ["0123456789abcdef", 64], [`${LOWER.toUpperCase()}234567`, 32]] as const) {
        const v = from(abc, n, seed * 31 + n);
        if (!pieces(doc(v)).includes(v)) missed++;
      }
    }
    // 2,800 tokens; a few happen to hold almost no digits.
    expect(missed).toBeLessThan(28);
  });

  test("a value under a credential's name, in dotenv, YAML, INI, JSON and code", () => {
    const v = "winter-horse-9";
    for (const line of [`DB_PASSWORD=${v}`, `export API_TOKEN="${v}"`, `password: ${v}`, `- secret: '${v}'`, `aws_secret_access_key = ${v}`, `const apiKey = "${v}";`, `login(user, password="${v}")`, `{ "client_secret": "${v}", "n": 1 }`]) {
      expect(pieces(doc(line))).toContain(v);
    }
    expect(pieces(JSON.stringify({ tokens: [v, "b"], id: 1 }))).toContain(v);
    expect(pieces(doc("password: winterland"))).toContain("winterland");
  });

  test("a literal assigned to a credential's name, even one that reads like a setting, an email or a word", () => {
    for (const line of ["DB_PASSWORD=WINTER_BLUE_HORSE", "DB_PASSWORD=Winter2027@example.com", "API_TOKEN=BlueWinterBird", "API_TOKEN=winterbird", "export DB_PASSWORD='Hunter(2)x;'"]) {
      const v = line.replace(/^.*?=/, "").replace(/'/g, "");
      for (const text of [`NAME=app\n${line}\n`, doc(line)]) expect(pieces(text)).toContain(v);
    }
    expect(pieces(doc("DB_PASSWORD=$(pass show db)", "API_TOKEN=$SERVICE_TOKEN", "AUTH_MODE=browser", "AUTH_HOST=api.example.com"))).toEqual([]);
  });

  test("a token inside a command, and a password inside a url", () => {
    const v = from(ALNUM, 36, 7);
    expect(pieces(doc(`curl -H "Authorization: Bearer ${v}" https://api.example.com`))).toContain(v);
    expect(pieces(doc("DATABASE_URL=postgres://ana:winterland@db.example.com/app"))).toContain("winterland");
    expect(pieces(doc("run psql postgres://ana:winterland@db/app now"))).toContain("winterland");
  });

  test("the lines under a credential's label, past blank lines", () => {
    const v = "correct-horse-battery-staple";
    for (const label of ["Password:", "# recovery codes", "PIN", "Backup codes:", "wallet passphrase", "## Signing key"]) expect(pieces(doc(label, "", v))).toContain(v);
    expect(pieces(doc("Recovery codes:", "abcd-1234", "efgh-5678"))).toEqual(["abcd-1234", "efgh-5678"]);
  });

  test("a value below its name, in a list, in a note, and spaced inside quotes", () => {
    const v = "winter-horse-9";
    for (const text of [`password: |\n  ${v}`, `password:\n  ${v}`, `passwords:\n  - ${v}`, `Recovery codes:\n1. ${v}`, `**API key:** \`${v}\``, `- Admin password: ${v}`]) expect(pieces(doc(text))).toContain(v);
    expect(pieces(doc('DB_PASSWORD="a; b, c=d"'))).toContain("a; b, c=d");
    expect(pieces(JSON.stringify({ password: "a; b, c=d", n: 1 }))).toContain("a; b, c=d");
  });

  test("a key with its line breaks inside a dotenv value, escaped or real", () => {
    const body = [1, 2].map((s) => from(LOWER, 64, s));
    for (const nl of ["\\n", "\n"]) expect(pieces(doc(`SIGNING="${["-----BEGIN PRIVATE KEY-----", ...body, "-----END PRIVATE KEY-----"].join(nl)}"`))).toEqual(expect.arrayContaining(body));
  });

  test("a long line costs time in proportion to its length", () => {
    const started = performance.now();
    for (const line of ["a".repeat(300_000), "a-".repeat(150_000), `"${"a b ".repeat(75_000)}`, "a.".repeat(150_000)]) pieces(doc(line));
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  test("a key block, a .netrc with a comment, a card, a recovery phrase", () => {
    const body = [1, 2].map((s) => from(LOWER, 64, s));
    expect(pieces(doc("-----BEGIN PRIVATE KEY-----", ...body, "-----END PRIVATE KEY-----"))).toEqual(body);
    expect(pieces("machine api.example.com # staging\n  login ana\n  password p4ss-w\n")).toContain("p4ss-w");
    expect(pieces(doc("4111 1111 1111 1111"))).toEqual(["4111 1111 1111 1111"]);
    const phrase = "abandon ability able about above absent absorb abstract absurd abuse access accident";
    expect(pieces(doc(phrase))).toEqual([phrase]);
  });

  test("a file of two or three lines is taken to be the credential", () => {
    for (const v of ["correct-horse-battery-staple", "abcd/efgh/ijkl/mnop", "qzxkvw/mrtplkjh/bnvcxz", "wallets/correct-horse-battery-staple", "passwords/bluewinterhorse"]) expect(pieces(`docs/guides/welcome.md\n${v}\n`)).toEqual([v]);
    expect(pieces("docs/guides/welcome.md\nservices/backend2/src\n/services/Backend\n")).toEqual([]);
  });
});

test("shapes", () => {
  for (const v of ["packages/web/src/index2.ts", "release-2026-12-31-final-build", "v2026.03.18-f6873f7", "getUserByIdOrThrowError", "3f2b8c1e-9a4d-4e7f-8b6a-1c2d3e4f5a6b"]) expect(looksGenerated(v)).toBe(false);
  for (const v of ["203.0.113.7", "ana@example.com", "api.example.com"]) expect(isAddress(v)).toBe(true);
  for (const v of ["winter-horse", "p@ssw0rd!", "1.2.3"]) expect(isAddress(v)).toBe(false);
  expect(isCardNumber("4111111111111112")).toBe(false);
  expect(isRecoveryPhrase("we can see that the run was stopped and then started over")).toBe(false);
});
