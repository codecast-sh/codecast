import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { anonymousUrl, readersOf, remoteReaders } from "./remoteReaders.js";
import { createWipSnapshotStrict, pushWipSnapshot, restoreWipSnapshot, wipRef } from "./wipSnapshot.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "remote-readers-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const asIs = async (host: string) => host;
const answer = (status: number, type = "text/plain") => (async () => new Response("", { status, headers: { "content-type": type } })) as unknown as typeof fetch;
const PUBLIC = answer(200, "application/x-git-upload-pack-advertisement");

test("every way of writing a remote gives the address a stranger would clone", async () => {
  const want = "https://git.test/team/app.git";
  for (const url of ["git@git.test:team/app.git", "git.test:team/app", "ssh://git@git.test:2222/team/app.git", "https://user:token@git.test/team/app", "https://git.test/team/app.git/"]) {
    expect(await anonymousUrl(url, asIs)).toBe(want);
  }
  expect(await anonymousUrl("git@work:team/app.git", async () => "git.test")).toBe(want);
  expect(await anonymousUrl("ssh://git@ssh.github.com:443/team/app.git", asIs)).toBe("https://github.com/team/app.git");
  for (const url of ["/srv/app.git", "../app.git", "file:///srv/app.git"]) expect(await anonymousUrl(url, asIs)).toBe("local");
  expect(await anonymousUrl("odd://git.test/app", asIs)).toBeNull();
});

test("only git's own answer counts as readable, only a sign-in request as private, and the rest is unknown", async () => {
  const at = (f: typeof fetch) => readersOf("https://git.test/team/app", f);
  expect(await at(PUBLIC)).toBe("anyone");
  expect(await at(answer(401))).toBe("signed_in");
  for (const f of [answer(200, "text/html"), answer(403), answer(404), answer(500)]) expect(await at(f)).toBe("unknown");
  expect(await at((async () => { throw new Error("offline"); }) as unknown as typeof fetch)).toBe("unknown");
  expect(await readersOf("git://git.test/app")).toBe("anyone");
});

test("no credential goes with the question", async () => {
  let asked: { url: string; init?: RequestInit } | undefined;
  await readersOf("https://user:token@git.test/team/app", (async (url: string, init?: RequestInit) => { asked = { url, init }; return new Response("", { status: 401 }); }) as unknown as typeof fetch);
  expect(asked!.url).toBe("https://git.test/team/app.git/info/refs?service=git-upload-pack");
  expect(asked!.init!.credentials).toBe("omit");
  expect(asked!.init!.headers).toBeUndefined();
});

describe("a snapshot push", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf-8" }).trim();
  const bare = path.join(dir, "bare.git"), cwd = path.join(dir, "src");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  execFileSync("git", ["init", "-q", "-b", "main", cwd]);
  fs.writeFileSync(path.join(cwd, "a.txt"), "one\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "base");
  const push = async (id: string, fetchImpl?: typeof fetch) => pushWipSnapshot(cwd, { remote: "origin", conversationIds: [id], sha: (await createWipSnapshotStrict(cwd))!.sha, fetchImpl });

  test("stays on this machine for a remote anyone can read, or one that gives no clear answer", async () => {
    git(cwd, "remote", "add", "origin", "https://git.test/team/app");
    expect(await push("a", PUBLIC)).toMatchObject({ ok: false, staysLocal: true, error: "anyone can read this repository without signing in" });
    expect(await push("b", answer(404))).toMatchObject({ ok: false, staysLocal: true, error: "could not tell whether this repository can be read without signing in" });
  });

  test("a second push address anyone can read keeps it here too; a private one alone is pushed to", async () => {
    git(cwd, "remote", "set-url", "origin", bare);
    expect((await push("c")).ok).toBe(true);
    expect(git(bare, "rev-parse", wipRef("c"))).toHaveLength(40);
    git(cwd, "remote", "set-url", "--add", "--push", "origin", bare);
    git(cwd, "remote", "set-url", "--add", "--push", "origin", "https://git.test/team/app");
    expect(await remoteReaders(cwd, "origin", PUBLIC)).toBe("anyone");
    expect((await push("d", PUBLIC)).staysLocal).toBe(true);
    expect(git(bare, "for-each-ref", "--format=%(refname)")).toBe(wipRef("c"));
  });

  test("one pushed before the repository was public is not restored over a newer clone", async () => {
    git(cwd, "config", "--unset-all", "remote.origin.pushurl");
    fs.writeFileSync(path.join(cwd, "a.txt"), "old draft\n");
    expect((await push("e")).ok).toBe(true);
    fs.writeFileSync(path.join(cwd, "a.txt"), "two\n");
    git(cwd, "commit", "-qam", "two, pushed");
    git(cwd, "push", "-q", "origin", "main");
    const clone = path.join(dir, "clone");
    execFileSync("git", ["clone", "-q", "-b", "main", bare, clone]);
    const state = () => [git(clone, "rev-parse", "HEAD"), fs.readFileSync(path.join(clone, "a.txt"), "utf8"), git(clone, "status", "--porcelain")];
    const fresh = state();
    // The clone still reads from the folder; what its address answers is what the push asks too.
    git(clone, "remote", "set-url", "--push", "origin", "https://git.test/team/app");
    expect(await restoreWipSnapshot(clone, { remote: "origin", conversationId: "e", fetchImpl: PUBLIC })).toBeNull();
    expect(state()).toEqual(fresh);
    expect(await restoreWipSnapshot(clone, { remote: "origin", conversationId: "e", fetchImpl: answer(401) })).toMatchObject({ appliedWork: true });
  });

  test("a remote that gives no clear answer is asked again; still none, the clone stays and the caller is told", async () => {
    const clone = path.join(dir, "unclear");
    execFileSync("git", ["clone", "-q", "-b", "main", bare, clone]);
    git(clone, "remote", "set-url", "--push", "origin", "https://git.test/team/app");
    const before = [git(clone, "rev-parse", "HEAD"), git(clone, "status", "--porcelain")];
    const restore = (conversationId: string, fetchImpl: typeof fetch) => restoreWipSnapshot(clone, { remote: "origin", conversationId, fetchImpl, pausesMs: [1, 1] });
    let asked = 0;
    const silent = (async () => { asked++; throw new Error("offline"); }) as unknown as typeof fetch;
    expect(await restore("e", silent)).toEqual({ notRestored: expect.stringContaining(wipRef("e")) });
    expect(asked).toBe(3);
    expect(await restore("none", silent)).toBeNull(); // nothing is there, so nothing is missing
    expect([git(clone, "rev-parse", "HEAD"), git(clone, "status", "--porcelain")]).toEqual(before);
    let first = true;
    const late = (async () => { if (first) { first = false; throw new Error("offline"); } return new Response("", { status: 401 }); }) as unknown as typeof fetch;
    expect(await restore("e", late)).toMatchObject({ appliedWork: true });
    git(clone, "remote", "set-url", "origin", path.join(dir, "gone.git"));
    expect(await restore("e", late)).toEqual({ notRestored: expect.stringContaining("did not answer") });
  });

  test("a restore that fails on this machine says so, and keeps the detail apart for the log", async () => {
    const clone = path.join(dir, "blocked");
    execFileSync("git", ["clone", "-q", "-b", "main", bare, clone]);
    const kept = git(clone, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(clone, "a.txt"), "in the way\n");
    const blocked = await restoreWipSnapshot(clone, { remote: "origin", conversationId: "e", pausesMs: [] });
    expect(blocked).toEqual({ notRestored: expect.stringContaining("could not be checked out here"), detail: expect.any(String) });
    expect(git(clone, "rev-parse", "HEAD")).toBe(kept);
    git(bare, "update-ref", wipRef("foreign"), "main");
    expect(await restoreWipSnapshot(clone, { remote: "origin", conversationId: "foreign", pausesMs: [] })).toEqual({ notRestored: expect.stringContaining("could not be read as a snapshot") });
    const broken = { remote: "origin", conversationId: "e", get pausesMs(): number[] { throw new Error("no space left in /home/someone"); } };
    expect(await restoreWipSnapshot(clone, broken)).toEqual({ notRestored: "restoring it failed on this machine", detail: "no space left in /home/someone" });
  });
});
