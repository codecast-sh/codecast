import { describe, expect, test } from "bun:test";
import { normalizeRemoteAddress, withNormalizedRemotes } from "./remoteUrl";

const PART = "p".repeat(20);

describe("normalizeRemoteAddress", () => {
  test("https user:pass loses the userinfo", () => {
    expect(normalizeRemoteAddress(`https://alice:${PART}@github.com/o/r.git`)).toBe("https://github.com/o/r.git");
  });

  test("a lone user is dropped", () => {
    expect(normalizeRemoteAddress(`https://${PART}@github.com/o/r`)).toBe("https://github.com/o/r");
    expect(normalizeRemoteAddress(`https://x-access:${PART}@github.com/o/r`)).toBe("https://github.com/o/r");
  });

  test("an unescaped @ inside the userinfo does not leave part of it behind", () => {
    expect(normalizeRemoteAddress("https://bob:pa@ss@gitlab.example.com:8443/o/r")).toBe("https://gitlab.example.com:8443/o/r");
  });

  test("an @ in the path is not userinfo", () => {
    expect(normalizeRemoteAddress("https://host/o/r@main")).toBe("https://host/o/r@main");
  });

  test("scp-style ssh keeps its form", () => {
    expect(normalizeRemoteAddress("git@github.com:o/r.git")).toBe("git@github.com:o/r.git");
  });

  test("ssh:// keeps its user and loses what follows a colon", () => {
    expect(normalizeRemoteAddress("ssh://git@github.com/o/r.git")).toBe("ssh://git@github.com/o/r.git");
    expect(normalizeRemoteAddress("ssh://git:hunter2@host/o/r")).toBe("ssh://git@host/o/r");
  });

  test("plain URLs and paths come back as the same string", () => {
    for (const url of ["https://github.com/o/r", "HTTPS://GitHub.com/O/R.git", "/srv/git/r.git", "file:///srv/r", ""]) {
      expect(normalizeRemoteAddress(url)).toBe(url);
    }
  });
});

describe("withNormalizedRemotes", () => {
  test("strips every address field, including a folder move's", () => {
    const dirty = `https://u:${PART}@host/o/r`;
    const out = withNormalizedRemotes({
      git_remote_url: dirty,
      remote_url: dirty,
      other: dirty,
      folder_move: { from_git_remote_url: dirty, to_git_remote_url: "git@host:o/r" },
    });
    expect(out).toEqual({
      git_remote_url: "https://host/o/r",
      remote_url: "https://host/o/r",
      other: dirty,
      folder_move: { from_git_remote_url: "https://host/o/r", to_git_remote_url: "git@host:o/r" },
    });
  });

  test("returns the same reference when nothing needed stripping", () => {
    const clean = { git_remote_url: "https://host/o/r", folder_move: { to_git_remote_url: "git@host:o/r" } };
    expect(withNormalizedRemotes(clean)).toBe(clean);
    expect(withNormalizedRemotes(undefined)).toBe(undefined);
  });
});
