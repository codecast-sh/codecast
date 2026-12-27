import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { signInUrls } from "./readLocalConfig.js";

const selfHosted = { convex_url: "https://convex.example.com", web_url: "https://codecast.example.com" };

describe("signInUrls", () => {
  test("signs in to codecast.sh when nothing names another deployment", () => {
    expect(signInUrls({}, null, {})).toEqual({ convexUrl: "https://convex.codecast.sh", webUrl: "https://codecast.sh" });
    expect(signInUrls({}, {}, {})).toEqual({ convexUrl: "https://convex.codecast.sh", webUrl: "https://codecast.sh" });
  });

  test("keeps the server `cast config` set instead of falling back to codecast.sh", () => {
    expect(signInUrls({}, selfHosted, {})).toEqual({ convexUrl: selfHosted.convex_url, webUrl: selfHosted.web_url });
  });

  test("the environment wins over config.json", () => {
    const env = { CONVEX_URL: "https://convex.env.test", CODE_CHAT_SYNC_WEB_URL: "https://web.env.test" };
    expect(signInUrls({}, selfHosted, env)).toEqual({ convexUrl: "https://convex.env.test", webUrl: "https://web.env.test" });
  });

  test("a managed profile wins over the environment and config.json", () => {
    const profile = { convex_url: "https://convex.managed.test", web_url: "https://web.managed.test" };
    const env = { CONVEX_URL: "https://convex.env.test", CODE_CHAT_SYNC_WEB_URL: "https://web.env.test" };
    expect(signInUrls(profile, selfHosted, env)).toEqual({ convexUrl: profile.convex_url, webUrl: profile.web_url });
  });

  test("resolves each URL on its own", () => {
    expect(signInUrls({}, { web_url: selfHosted.web_url }, { CONVEX_URL: "https://convex.env.test" })).toEqual({
      convexUrl: "https://convex.env.test",
      webUrl: selfHosted.web_url,
    });
  });

  test("empty values fall through to the next source", () => {
    expect(signInUrls({ convex_url: "" }, { convex_url: "", web_url: "" }, { CONVEX_URL: "" })).toEqual({
      convexUrl: "https://convex.codecast.sh",
      webUrl: "https://codecast.sh",
    });
  });
});

// runAuth and runLogin live inside index.ts behind a browser handshake and an
// interactive onboarding, so they are pinned at the source: each resolves its
// server through signInUrls and reads neither module constant, which carry
// only the environment and codecast.sh and once wrote codecast.sh back over a
// self-hosted config.json. Their hints name the same server, never codecast.sh.
describe("cast auth and cast login sign in through signInUrls", () => {
  const indexSrc = fs.readFileSync(path.join(import.meta.dir, "..", "index.ts"), "utf-8");
  const body = (name: string): string => {
    const start = indexSrc.search(new RegExp(`\\n(?:async )?function ${name}\\(`));
    expect(start).toBeGreaterThan(-1);
    return indexSrc.slice(start, indexSrc.indexOf("\n}\n", start));
  };

  for (const name of ["runAuth", "runLogin"]) {
    test(name, () => {
      const src = body(name);
      expect(src).toContain("signInUrls(readManagedProfile(), readConfigToEdit())");
      expect(src).not.toMatch(/\b(?:CONVEX_URL|WEB_URL)\b/);
      expect(src).not.toContain("https://codecast.sh");
    });
  }

  test("authFallbackHint links to the server signed in to", () => {
    const src = body("authFallbackHint");
    expect(src).toContain("${webUrl}/settings/cli");
    expect(src).not.toMatch(/\bWEB_URL\b/);
  });
});
