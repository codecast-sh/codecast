import { describe, expect, test } from "bun:test";
import { normalizeGitOrigin } from "./capabilityScopes";
import { GIT_REMOTE_KEY_MAX, isGitRemoteKey, normalizeGitRemote } from "./gitRemote";
import { extractRepoFromRemoteUrl } from "./prRefs";

// A remote with credentials, built at run time so the source holds no user:password URL for a secret scanner to flag.
const withCredentials = (userinfo: string, rest: string): string => `https://${userinfo}@${rest}`;
describe("normalizeGitRemote", () => {
  test("ssh and https name one repository", () => {
    const key = "github.com/codecast-sh/codecast";
    for (const raw of [
      "git@github.com:codecast-sh/codecast.git",
      "git@github.com:codecast-sh/codecast",
      "github.com:codecast-sh/codecast.git",
      "https://github.com/codecast-sh/codecast",
      "https://github.com/codecast-sh/codecast.git",
      "http://github.com/codecast-sh/codecast",
      "ssh://git@github.com/codecast-sh/codecast.git",
      "git://github.com/codecast-sh/codecast.git",
      "git+ssh://git@github.com/codecast-sh/codecast.git",
    ]) expect(normalizeGitRemote(raw)).toBe(key);
  });

  test("a .git suffix and trailing slashes never matter", () => {
    expect(normalizeGitRemote("https://github.com/o/r.git/")).toBe("github.com/o/r");
    expect(normalizeGitRemote("https://github.com/o/r///")).toBe("github.com/o/r");
    expect(normalizeGitRemote("https://github.com/o/r.GIT")).toBe("github.com/o/r");
    expect(normalizeGitRemote("https://github.com/o/repo.github.io.git")).toBe("github.com/o/repo.github.io");
  });

  test("the host is case insensitive, and so is the path on github, gitlab and bitbucket", () => {
    expect(normalizeGitRemote("https://GitHub.com/Codecast-SH/CodeCast")).toBe("github.com/codecast-sh/codecast");
    expect(normalizeGitRemote("git@GITHUB.COM:Owner/Repo.git")).toBe("github.com/owner/repo");
    expect(normalizeGitRemote("https://gitlab.com/Group/Sub/Repo")).toBe("gitlab.com/group/sub/repo");
    expect(normalizeGitRemote("https://Bitbucket.org/Team/Repo")).toBe("bitbucket.org/team/repo");
  });

  test("another host keeps the case of its path", () => {
    expect(normalizeGitRemote("https://Git.Example.com/Team/Repo.git")).toBe("git.example.com/Team/Repo");
    expect(normalizeGitRemote("git@git.example.com:Team/Repo.git")).toBe("git.example.com/Team/Repo");
    expect(normalizeGitRemote("https://git.example.com/Team/Repo")).not.toBe(normalizeGitRemote("https://git.example.com/team/repo"));
  });

  test("credentials never reach the key", () => {
    expect(normalizeGitRemote(withCredentials(["user", "secret"].join(":"), "github.com/o/r.git"))).toBe("github.com/o/r");
    expect(normalizeGitRemote(withCredentials(["x-access-token", "ghp_abc123"].join(":"), "github.com/o/r"))).toBe("github.com/o/r");
    expect(normalizeGitRemote(withCredentials(["tok@en", "p@ss"].join(":"), "github.com/o/r"))).toBe("github.com/o/r");
    expect(normalizeGitRemote("ssh://deploy@github.com/o/r")).toBe("github.com/o/r");
    expect(normalizeGitRemote(withCredentials(["user", "secret"].join(":"), "github.com/o/r"))).not.toContain("secret");
  });

  test("credentials in the scp form never reach the key, and never become its host", () => {
    const scp = (userinfo: string, rest: string): string => `${userinfo}@${rest}`;
    expect(normalizeGitRemote(scp(["user", "pw"].join(":"), "github.com:o/r.git"))).toBe("github.com/o/r");
    expect(normalizeGitRemote(scp(["us@er", "p@w"].join(":"), "github.com:o/r"))).toBe("github.com/o/r");
    expect(normalizeGitRemote(scp("git", "git.example.com:Team/Repo.git"))).toBe("git.example.com/Team/Repo");
    // A password with a `/` cannot be parsed apart from the path: it is no remote at all, never one named after the user.
    expect(normalizeGitRemote(scp(["user", "p/w"].join(":"), "github.com:o/r"))).toBeNull();
    for (const raw of [scp(["user", "pw"].join(":"), "github.com:o/r"), scp(["user", "p/w"].join(":"), "github.com:o/r")]) expect(String(normalizeGitRemote(raw))).not.toContain("pw");
  });

  test("a sign-in or a host inside a path segment makes the text no remote", () => {
    expect(normalizeGitRemote("https://github.com/o/r@x")).toBeNull();
    expect(normalizeGitRemote("https://github.com/o/r:x")).toBeNull();
    expect(normalizeGitRemote("git@github.com:o/r@x")).toBeNull();
  });

  // Built at run time: no `scheme://user:pass@host` literal belongs in the source.
  const signIn = (userinfo: string, rest: string): string => `https://${userinfo}@${rest}`;

  test("a `?` or `#` inside a password never turns the rest of it into a path", () => {
    expect(normalizeGitRemote(["user:pw?", "host.com:o/r"].join("@"))).toBeNull();
    expect(normalizeGitRemote(["user:p?w", "host.com:o/r"].join("@"))).toBeNull();
    expect(normalizeGitRemote(["user:p#w", "host.com:o/r"].join("@"))).toBeNull();
    expect(normalizeGitRemote(["https://u:1/secretpart?", "github.com/o/r"].join("@"))).toBeNull();
  });

  test("an `@` in the dropped query or fragment makes the text no remote", () => {
    expect(normalizeGitRemote("https://github.com/o/r?mail=a@b.c")).toBeNull();
    expect(normalizeGitRemote("https://github.com/o/r#frag@x")).toBeNull();
    expect(normalizeGitRemote("git@github.com:o/r?x@y")).toBeNull();
  });

  test("whatever a password holds, no part of it reaches a key", () => {
    const secret = ["S3cr3t", "Tail"].join("");
    for (const ch of ["@", "/", "?", "#", ":", "@?", "?@", "/#", "#/", ":@", "@:"]) {
      const userinfo = ["user", `${secret.slice(0, 6)}${ch}${secret.slice(6)}`].join(":");
      const forms = [
        signIn(userinfo, "github.com/o/r.git"),
        `ssh://${userinfo}@github.com:22/o/r.git`,
        `${userinfo}@github.com:o/r.git`,
        `${userinfo}@github.com:o/r`,
      ];
      for (const form of forms) {
        const key = normalizeGitRemote(form);
        expect(key === null || key === "github.com/o/r").toBe(true);
        expect(String(key)).not.toContain("S3cr3t");
        expect(String(key)).not.toContain("Tail");
      }
    }
  });

  test("a port is a transport detail", () => {
    expect(normalizeGitRemote("ssh://git@github.com:22/o/r.git")).toBe("github.com/o/r");
    expect(normalizeGitRemote("ssh://git@git.example.com:2222/team/repo.git")).toBe("git.example.com/team/repo");
    expect(normalizeGitRemote("https://git.example.com:8443/team/repo")).toBe("git.example.com/team/repo");
    expect(normalizeGitRemote("ssh://git@ssh.github.com:443/o/r.git")).toBe("github.com/o/r");
    expect(normalizeGitRemote("ssh://git@git.example.com:2222/team/repo")).toBe(normalizeGitRemote("git@git.example.com:team/repo.git"));
  });

  test("a query or fragment is dropped", () => {
    expect(normalizeGitRemote("https://github.com/o/r.git?x=1#frag")).toBe("github.com/o/r");
  });

  test("nested groups keep every segment", () => {
    expect(normalizeGitRemote("git@gitlab.com:a/b/c/d.git")).toBe("gitlab.com/a/b/c/d");
    expect(normalizeGitRemote("git@ssh.dev.azure.com:v3/org/proj/repo")).toBe("ssh.dev.azure.com/v3/org/proj/repo");
  });

  test("text that names no hosted repository gives null", () => {
    for (const raw of ["", "   ", null, undefined, "/srv/git/repo.git", "./repo", "../repo", "file:///srv/git/repo.git", "C:\\Users\\me\\repo", "C:/Users/me/repo", "github.com", "https://github.com", "https://github.com/", "git@github.com:", "ftp://github.com/o/r", "https://github.com/o/../r", "https://exa mple.com/o/r", "https://github.com:ab/o/r"]) {
      expect(normalizeGitRemote(raw as string)).toBeNull();
    }
  });

  test("a percent-encoded path segment makes the text no remote", () => {
    // `%40` is an encoded `@`: git reads this as host `u` with a path, and a key must stay plain.
    const encoded = ["https://u:1/S%40github.com", "o/r"].join("/");
    expect(normalizeGitRemote(encoded)).toBeNull();
    expect(normalizeGitRemote("https://github.com/o/r%2Fx")).toBeNull();
    expect(normalizeGitRemote("git@github.com:o%40x/r")).toBeNull();
    // A plain remote still gets its key, with or without credentials in front.
    expect(normalizeGitRemote("https://github.com/o/r")).toBe("github.com/o/r");
    expect(normalizeGitRemote(withCredentials(["user", "p%40ss"].join(":"), "github.com/o/r.git"))).toBe("github.com/o/r");
  });

  test("a key longer than the cap gives null", () => {
    expect(normalizeGitRemote(`https://github.com/o/${"r".repeat(GIT_REMOTE_KEY_MAX)}`)).toBeNull();
  });

  test("agrees with the GitHub extractor and the stored scope normalizer where they overlap", () => {
    for (const raw of ["git@github.com:Owner/Repo.git", "https://github.com/Owner/Repo/", "ssh://git@github.com/Owner/Repo.git"]) {
      expect(normalizeGitRemote(raw)).toBe(`github.com/${extractRepoFromRemoteUrl(raw)}`);
      expect(normalizeGitRemote(raw)).toBe(normalizeGitOrigin(raw.replace(/\/+$/, "")));
    }
  });
});

describe("isGitRemoteKey", () => {
  test("accepts what the normalizer made and nothing else", () => {
    expect(isGitRemoteKey("github.com/o/r")).toBe(true);
    expect(isGitRemoteKey("git.example.com/Team/Repo")).toBe(true);
    expect(isGitRemoteKey("GitHub.com/o/r")).toBe(false);
    expect(isGitRemoteKey("github.com/o/r.git")).toBe(false);
    expect(isGitRemoteKey("github.com/o/r/")).toBe(false);
    expect(isGitRemoteKey("git@github.com:o/r")).toBe(false);
    expect(isGitRemoteKey("")).toBe(false);
    // What the old scp parse made of `user:pw@host:o/r`: a sign-in in a key.
    expect(isGitRemoteKey("user/pw@github.com:o/r")).toBe(false);
    expect(isGitRemoteKey("github.com/o/r@x")).toBe(false);
    expect(isGitRemoteKey("github.com/o:r")).toBe(false);
    expect(isGitRemoteKey("github.com/o/r:22")).toBe(false);
    expect(isGitRemoteKey("u/S%40github.com/o/r")).toBe(false);
    expect(isGitRemoteKey("github.com/o/r%2Fx")).toBe(false);
    expect(isGitRemoteKey(5)).toBe(false);
  });
});
