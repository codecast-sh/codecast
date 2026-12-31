// What the voice must keep (dates, word lists, model names, a result's mark)
// and what it must never say (a credential in any shape). Every secret here is
// joined from pieces, so no line of this file is itself one.
import { describe, expect, test } from "bun:test";
import { speakableText } from "./readAloud";

const j = (...p: string[]) => p.join("");

describe("prose that stays as written", () => {
  test("a date keeps its day and month", () => {
    expect(speakableText("Shipped on 12/22/2026 and again 2026-12-22, ratio 10/20/30.")).toBe("Shipped on 12/22/2026 and again 2026-12-22, ratio 10/20/30.");
  });

  test("a list of words with slashes keeps every word", () => {
    expect(speakableText("Grant read/write/execute, use TCP/UDP/ICMP and yes/no/maybe.")).toBe("Grant read/write/execute, use TCP/UDP/ICMP and yes/no/maybe.");
  });

  test("a model name with a date stays", () => {
    expect(speakableText("I switched to claude-sonnet-4-5-20250929 and gpt-4o-mini-tts-2025-12-15.")).toBe("I switched to claude-sonnet-4-5-20250929 and gpt-4o-mini-tts-2025-12-15.");
  });

  test("a path still reads as its last segment", () => {
    expect(speakableText("It lives in /srv/app/lib/readAloud.ts and in ./src/host.ts.")).toBe("It lives in readAloud.ts and in host.ts.");
    expect(speakableText("Edit packages/web/lib/readAloud/host.ts now.")).toBe("Edit host.ts now.");
  });

  test("a list of names with digits and mixed case stays", () => {
    expect(speakableText("Works on Postgres16/MySQL8/SQLite and Chrome/Firefox/Safari17.")).toBe("Works on Postgres16/MySQL8/SQLite and Chrome/Firefox/Safari17.");
    expect(speakableText("Supports GitHub/GitLab/Bitbucket/AzureDevOps2019 and OAuth2/SAML/OpenIDConnect/LDAP.")).toBe("Supports GitHub/GitLab/Bitbucket/AzureDevOps2019 and OAuth2/SAML/OpenIDConnect/LDAP.");
  });

  test("a cross and a check mark of either shape say failed and passed", () => {
    expect(speakableText("- typecheck ✅\n- deploy ❌")).toBe("typecheck passed.\ndeploy failed.");
    expect(speakableText("- typecheck ✓\n- lint ✔\n- deploy ✗\n- docs ✘")).toBe("typecheck passed.\nlint passed.\ndeploy failed.\ndocs failed.");
  });

  test("other pictographs still go", () => {
    expect(speakableText("Shipped \u{1F680} ✨ done")).toBe("Shipped done");
  });
});

describe("a credential is never said", () => {
  const jwt = j("eyJhbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", ".", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U");
  const google = j("ya29", ".", "a0AfH6SMBxQ3kVw9fJ2pLk7Tz8");
  const awsTail = j("wJalrXUtnFEMI", "/", "K7MDENG", "/", "bPxRfiCYEXAMPLEKEY");
  const pass = j("s3cr3t", "pw");

  test.each([
    ["a token with dots", `The token was ${jwt} and it expired.`, [jwt.slice(0, 20), "dozjgNry"]],
    ["a google access token", `It returned ${google} as the token.`, ["a0AfH6", "ya29"]],
    ["a cloud secret cut by slashes", `Key ${awsTail} was exposed.`, ["EXAMPLEKEY", "K7MDENG", "bPxRfi"]],
    ["a token in one-line JSON", `The response was {"access_token":"${j("abcd1234", "efgh5678ijkl")}","user":"bob"} so it works.`, ["abcd1234", "efgh5678"]],
    ["a token after a colon", `${j("token:", "abcd1234efgh5678ijkl9012")} is stale`, ["abcd1234"]],
    ["a query string", `see ${j("x.dev/a?key=", "abcd1234efgh5678ijkl")} now`, ["abcd1234"]],
  ])("%s", (_name, said, forbidden) => {
    const out = speakableText(said);
    for (const f of forbidden) expect(out).not.toContain(f);
    expect(out.length).toBeGreaterThan(0);
  });

  test.each([
    ["https", j("https", "://", "bob", ":", pass, "@", "git.dev", "/org/repo")],
    ["https with a token as the user", j("https", "://", "ghp", "_", "abcdefghijkl", "@", "github.com", "/org/repo")],
    ["a connection string", j("postgres", "://", "admin", ":", pass, "@", "db.internal", ":5432/app")],
    ["a scheme with a plus", j("mongodb", "+srv", "://", "root", ":", pass, "@", "cluster0.example.net")],
    ["no path at all", j("https", "://", "bob", ":", pass, "@", "git.dev")],
  ])("a URL with user info goes entirely: %s", (_name, url) => {
    for (const text of [`Cloned from ${url} today.`, `Cloned from <${url}> today.`, `Cloned from \`${url}\` today.`, `Cloned from [the repo](${url}) today.`]) {
      const out = speakableText(text);
      expect(out).not.toContain("bob");
      expect(out).not.toContain("admin");
      expect(out).not.toContain("root");
      expect(out).not.toContain(pass);
      expect(out).not.toContain("ghp");
      expect(out).toContain("today");
    }
  });

  test("a URL without user info is still its host or link", () => {
    expect(speakableText("See https://codecast.sh/ and https://github.com/codecast-sh/codecast/pull/642.")).toBe("See codecast.sh and link.");
  });
});

describe("a credential cut into short parts is never said", () => {
  const cases: Array<[string, string]> = [
    ["a gitlab token with a hyphen inside", j("glpat-", "aB3dE5fG7h", "-", "kL9mN2pQ7")],
    ["an api key of short runs", j("sk-proj-", "aB3dE5fG7h", "-", "kL9mN2pQ7x", "-", "zY8wV6uT4s")],
    ["a chat token with a short tail", j("xoxb-", "123456789012", "-", "1234567890123", "-", "AbCdEfGhIjKl")],
    ["an id with a uuid inside", j("req-", "8f14e45f", "-", "ceea", "-", "467f", "-", "a0e6", "-", "9d2f1c3b5a7e")],
    ["a hugging face token of letters", j("hf_", "aBcDeFgHiJkLmNoPqRsTuVwXyZaBcDeFgH")],
    ["a github token", j("ghp", "_", "AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEfGh")],
    ["an aws key id", j("AKIA", "IOSFODNN7EXAMPLE")],
    ["a google api key", j("AIzaSy", "D-9tSrke72PouQMnMX", "-a7eZSW0jkFMBWY")],
    ["an anthropic key", j("sk-ant-api03-", "aB3dE5fG7h", "_", "kL9mN2pQ7x", "-", "zY8wV6uT4s", "-", "Qw3Er5Ty7")],
  ];
  test.each(cases)("%s", (_name, secret) => {
    for (const text of [secret, `The key ${secret} was rotated.`, `Use \`${secret}\` now`, `export KEY=${secret}`]) {
      const out = speakableText(text);
      for (let i = 0; i + 8 <= secret.length; i += 4) expect(out).not.toContain(secret.slice(i, i + 8));
    }
    expect(speakableText(`The key ${secret} was rotated.`)).toContain("rotated");
  });

  test("names that look like them stay", () => {
    for (const keep of ["sk-learn", "npm_config", "claude-sonnet-4-5-20250929", "claude-3-7-sonnet-latest-20250219-thinking", "gpt-4o-mini-2024-07-18", "2026-12-22T10:15:30Z", "pre-commit-hooks-2"]) {
      expect(speakableText(`We use ${keep} here.`)).toBe(`We use ${keep} here.`);
    }
  });
});
