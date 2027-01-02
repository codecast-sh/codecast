import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { applyMemberGit, findCheckouts, memberGitDue, type MemberGitDeps } from "./memberGit.js";

// A member who became ready without the app's join (a daemon started by hand
// under their own user, linked by its beat) had no credential helper and kept
// ssh origins (ct-112581). Their own daemon now
// applies the join's git setup to itself.

const COVERED = "git@github.com:acme-co/app.git";
const UNCOVERED = "git@github.com:someone/private-thing.git";

function tempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "member-git-"));
}

const env = (home: string) => ({ HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1" });
const git = (home: string, cwd: string, ...args: string[]) =>
  spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env: env(home) }).stdout.trim();

function checkout(home: string, rel: string, origin: string): string {
  const dir = path.join(home, rel);
  fs.mkdirSync(dir, { recursive: true });
  git(home, dir, "init", "-q");
  git(home, dir, "remote", "add", "origin", origin);
  return dir;
}

function deps(home: string, over: Partial<MemberGitDeps> = {}): MemberGitDeps {
  const bin = path.join(home, ".local", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "cast"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  return {
    platform: "linux",
    marker: { key: "k1", admin: "ubuntu", team: "t1" },
    user: "ada",
    home,
    // The real script, run as this test's user with HOME pointed at the temp home.
    runScript: async (script) => {
      const r = spawnSync("bash", ["-c", script], { encoding: "utf-8", env: { ...env(home), PATH: `${bin}:${env(home).PATH}` }, timeout: 60_000 });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout;
    },
    appOrigin: async (remote) => (remote === COVERED ? "https://github.com/acme-co/app.git" : undefined),
    identity: async () => ({ name: "Ada Member", email: "ada@example.com" }),
    log: () => {},
    ...over,
  };
}

describe("applyMemberGit", () => {
  test("gives a hand-made member the credential helper and moves only App-covered ssh origins to https", async () => {
    const home = tempHome();
    const covered = checkout(home, "work/app", COVERED);
    fs.writeFileSync(path.join(covered, "wip.txt"), "uncommitted\n");
    const uncovered = checkout(home, "work/private-thing", UNCOVERED);
    const pinned = checkout(home, "pinned", COVERED);
    git(home, pinned, "config", "remote.origin.pushurl", COVERED);
    fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
    fs.writeFileSync(path.join(home, ".ssh", "id_ed25519"), "the person's own key\n", { mode: 0o600 });

    const r = await applyMemberGit(deps(home));

    expect(r).toMatchObject({ applied: true, switched: [covered] });
    expect(git(home, covered, "remote", "get-url", "origin")).toBe("https://github.com/acme-co/app.git");
    expect(fs.readFileSync(path.join(covered, "wip.txt"), "utf-8")).toBe("uncommitted\n");
    expect(git(home, uncovered, "remote", "get-url", "origin")).toBe(UNCOVERED);
    expect(git(home, pinned, "config", "--get", "remote.origin.url")).toBe(COVERED);
    expect(git(home, home, "config", "--global", "--get-all", "credential.https://github.com.helper")).toMatch(/cast git-credential$/);
    expect(git(home, home, "config", "--global", "--get", "credential.https://github.com.useHttpPath")).toBe("true");
    // The account's own name, as the join writes it, never the placeholder.
    expect(git(home, home, "config", "--global", "--get", "user.name")).toBe("Ada Member");
    expect(git(home, home, "config", "--global", "--get", "user.email")).toBe("ada@example.com");
    // The person's own key stays, and ssh still offers it beside the device key.
    expect(fs.existsSync(path.join(home, ".ssh", "id_ed25519"))).toBe(true);
    expect(fs.readFileSync(path.join(home, ".ssh", "config"), "utf-8")).toContain("IdentityFile ~/.ssh/id_ed25519");
  }, 120_000);

  test("a second run changes nothing and stacks nothing", async () => {
    const home = tempHome();
    checkout(home, "app", COVERED);
    await applyMemberGit(deps(home));
    // Our helper is removed and re-added on each run, so its line can move; the set of lines cannot.
    const lines = () => fs.readFileSync(path.join(home, ".gitconfig"), "utf-8").split("\n").sort();
    const before = lines();
    expect(await applyMemberGit(deps(home))).toMatchObject({ applied: true, switched: [] });
    expect(lines()).toEqual(before);
  }, 120_000);

  test("an identity the member set themselves survives; the placeholder gives way to the account's", async () => {
    const own = tempHome();
    git(own, own, "config", "--global", "user.name", "Ada at Work");
    git(own, own, "config", "--global", "user.email", "ada@work.example");
    await applyMemberGit(deps(own));
    await applyMemberGit(deps(own));
    expect(git(own, own, "config", "--global", "--get", "user.name")).toBe("Ada at Work");
    expect(git(own, own, "config", "--global", "--get", "user.email")).toBe("ada@work.example");

    // Set in git's XDG global file instead, which ~/.gitconfig would override.
    const xdg = tempHome();
    fs.mkdirSync(path.join(xdg, ".config", "git"), { recursive: true });
    fs.writeFileSync(path.join(xdg, ".config", "git", "config"), "[user]\n\tname = Ada at Work\n\temail = ada@work.example\n");
    await applyMemberGit(deps(xdg));
    // Nothing in ~/.gitconfig shadows it, so git still commits as the member.
    expect(git(xdg, xdg, "config", "--file", path.join(xdg, ".gitconfig"), "--get", "user.email")).toBe("");
    expect(git(xdg, xdg, "config", "--file", path.join(xdg, ".config", "git", "config"), "--get", "user.email")).toBe("ada@work.example");

    const placeholder = tempHome();
    git(placeholder, placeholder, "config", "--global", "user.name", "codecast");
    git(placeholder, placeholder, "config", "--global", "user.email", "codecast@local");
    await applyMemberGit(deps(placeholder));
    expect(git(placeholder, placeholder, "config", "--global", "--get", "user.email")).toBe("ada@example.com");
  }, 120_000);

  test("a person who hides their address later: the identity written from it is replaced, one set to anything else stays", async () => {
    const hidden = { name: "Ada Member", email: "codecast@local", replace_email: "ada@example.com" };
    const written = tempHome();
    git(written, written, "config", "--global", "user.name", "ada");
    git(written, written, "config", "--global", "user.email", "ada@example.com");
    await applyMemberGit(deps(written, { identity: async () => hidden }));
    expect(git(written, written, "config", "--global", "--get", "user.email")).toBe("codecast@local");
    expect(git(written, written, "config", "--global", "--get", "user.name")).toBe("Ada Member");

    const own = tempHome();
    git(own, own, "config", "--global", "user.name", "Ada at Work");
    git(own, own, "config", "--global", "user.email", "ada@work.example");
    await applyMemberGit(deps(own, { identity: async () => hidden }));
    expect(git(own, own, "config", "--global", "--get", "user.email")).toBe("ada@work.example");
  }, 120_000);

  test("once they show their address again, the noreply address hiding wrote gives way to it, whatever login it was built from, and one they set themselves stays through every later run", async () => {
    const noreply = "7+ada@users.noreply.github.com";
    const shown = { name: "Ada Member", email: "ada@example.com" };
    const email = (home: string) => git(home, home, "config", "--global", "--get", "user.email");
    const run = (home: string, identity: { name: string; email: string; replace_email?: string }) => applyMemberGit(deps(home, { identity: async () => identity }));

    const home = tempHome();
    await run(home, shown);
    await run(home, { name: "Ada Member", email: noreply, replace_email: "ada@example.com" });
    expect(email(home)).toBe(noreply);
    await run(home, shown);
    expect(email(home)).toBe("ada@example.com");
    // Their own choice after that is theirs: the daemon starts again and leaves it.
    git(home, home, "config", "--global", "user.email", noreply);
    await run(home, shown);
    await run(home, shown);
    expect(email(home)).toBe(noreply);

    // A person who never hid it and commits under the noreply form keeps it.
    const own = tempHome();
    git(own, own, "config", "--global", "user.name", "Ada");
    git(own, own, "config", "--global", "user.email", noreply);
    await run(own, shown);
    expect(email(own)).toBe(noreply);
  }, 120_000);

  test("a noreply address they set themselves after setting another one stays, even when it is the one hiding wrote before", async () => {
    const noreply = "7+ada@users.noreply.github.com";
    const shown = { name: "Ada Member", email: "ada@example.com" };
    const email = (home: string) => git(home, home, "config", "--global", "--get", "user.email");
    const run = (home: string, identity: { name: string; email: string; replace_email?: string }) => applyMemberGit(deps(home, { identity: async () => identity }));

    const home = tempHome();
    await run(home, shown);
    await run(home, { name: "Ada Member", email: noreply, replace_email: "ada@example.com" });
    expect(email(home)).toBe(noreply);
    // They set their own address, hiding goes off, and the setup runs while theirs is there.
    git(home, home, "config", "--global", "user.email", "ada@work.example");
    await run(home, shown);
    expect(email(home)).toBe("ada@work.example");
    // Then they set the noreply address themselves: the record of ours is gone, so it stays.
    git(home, home, "config", "--global", "user.email", noreply);
    await run(home, shown);
    await run(home, shown);
    expect(email(home)).toBe(noreply);
  }, 120_000);

  test("a settled member is read again every ten minutes, and applied again only when the identity changed", async () => {
    expect(memberGitDue(false, 0, 30 * 60_000)).toBe(false);
    expect(memberGitDue(false, 0, 61 * 60_000)).toBe(true);
    expect(memberGitDue(true, 0, 9 * 60_000)).toBe(false);
    expect(memberGitDue(true, 0, 11 * 60_000)).toBe(true);
    const home = tempHome();
    const shown = { name: "Ada Member", email: "ada@example.com" };
    const first = await applyMemberGit(deps(home, { identity: async () => shown }));
    expect(first.applied && first.identity).toBe(JSON.stringify(shown));
    const never = async () => { throw new Error("must not run"); };
    expect(await applyMemberGit(deps(home, { identity: async () => shown, runScript: never, lastIdentity: JSON.stringify(shown) }))).toEqual({ applied: false, reason: "unchanged" });
    // She hides her address: the next read differs, so the identity is written again.
    const hidden = { name: "Ada Member", email: "codecast@local", replace_email: "ada@example.com" };
    expect((await applyMemberGit(deps(home, { identity: async () => hidden, lastIdentity: JSON.stringify(shown) }))).applied).toBe(true);
    expect(git(home, home, "config", "--global", "--get", "user.email")).toBe("codecast@local");
  }, 120_000);

  test("without the account's name and email it writes nothing, so no commit goes out under the placeholder", async () => {
    const home = tempHome();
    const never = async () => { throw new Error("must not run"); };
    await expect(applyMemberGit(deps(home, { identity: async () => ({ email: "ada@example.com" }), runScript: never }))).rejects.toThrow(/name and email/);
    expect(fs.existsSync(path.join(home, ".gitconfig"))).toBe(false);
  });

  test("does nothing off a team machine or as the box's admin", async () => {
    const home = tempHome();
    const never = async () => { throw new Error("must not run"); };
    expect(await applyMemberGit(deps(home, { marker: null, runScript: never }))).toEqual({ applied: false, reason: "not a team machine" });
    expect(await applyMemberGit(deps(home, { user: "ubuntu", runScript: never }))).toEqual({ applied: false, reason: "the admin user" });
    expect(await applyMemberGit(deps(home, { platform: "darwin", runScript: never }))).toEqual({ applied: false, reason: "not linux" });
  });
});

describe("findCheckouts", () => {
  test("finds checkouts two levels down, not inside one, and skips dot directories", () => {
    const home = tempHome();
    for (const rel of ["a", "work/b", "work/b/nested", ".codecast/c", "x/y/too-deep"]) {
      fs.mkdirSync(path.join(home, rel, ".git"), { recursive: true });
    }
    expect(findCheckouts(home)).toEqual([path.join(home, "a"), path.join(home, "work/b")]);
  });
});
