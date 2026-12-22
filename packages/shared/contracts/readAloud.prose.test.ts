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

  test("the two marks of a result are said as failed and passed", () => {
    expect(speakableText("- typecheck ✅\n- deploy ❌")).toBe("typecheck passed.\ndeploy failed.");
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
