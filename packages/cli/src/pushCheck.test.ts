// The push question (pushCheck.ts): what a remote answers, and when it is asked. Remotes are local bare repositories.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { askPush, PUSH_CHECK_EVERY_MS, PUSH_CHECK_NO_MS, PUSH_CHECK_RETRY_MS, PushChecks } from "./pushCheck";
import { GitPlaneReporter } from "./gitPlaneReport";

let sandbox = "";
beforeAll(() => { sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cast-pushcheck-"))); });
afterAll(() => { fs.rmSync(sandbox, { recursive: true, force: true }); });
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf-8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });

describe("askPush", () => {
  test("a remote that takes pushes answers yes, by either way of asking, and gets no ref", async () => {
    const origin = path.join(sandbox, "o.git");
    const dir = path.join(sandbox, "c");
    git("init", "-q", "--bare", origin);
    git("clone", "-q", origin, dir);
    git("-C", dir, "commit", "-q", "--allow-empty", "-m", "one");
    expect(await askPush(dir, origin)).toBe(true);
    // Named as an https origin it asks by a dry push; the checkout's own origin stays the local one.
    expect(await askPush(dir, "https://example.test/a/b")).toBe(true);
    expect(git("-C", origin, "for-each-ref").trim()).toBe("");
  });

  test("no access is no; a remote that did not answer says nothing", async () => {
    const says = (stderr: string) => askPush("/x", "git@example.test:a/b.git", async () => { throw Object.assign(new Error("failed"), { stderr }); });
    expect(await says("ERROR: The key you are authenticating with has been marked as read only.")).toBe(false);
    expect(await says("ERROR: Permission to a/b.git denied to c.")).toBe(false);
    expect(await says("fatal: unable to access: The requested URL returned error: 403")).toBe(false);
    expect(await says("ssh: Could not resolve hostname example.test")).toBeUndefined();
  });
});

describe("PushChecks", () => {
  const app = { root: "/src/app", origin: "github.com/a/app", url: "git@github.com:a/app.git" };
  test("asks once a day, sooner after a no or no answer, and keeps the last answer through one", async () => {
    let answer: boolean | undefined = true;
    let asked = 0;
    const checks = new PushChecks(async () => { asked++; return answer; }, () => true);
    const at = async (now: number) => { await checks.run([app], now); return { asked, ok: checks.of(app.origin) }; };
    expect(await at(1)).toEqual({ asked: 1, ok: true });
    expect(await at(PUSH_CHECK_EVERY_MS)).toEqual({ asked: 1, ok: true });
    answer = undefined;
    expect(await at(1 + PUSH_CHECK_EVERY_MS)).toEqual({ asked: 2, ok: true });
    answer = false;
    expect(await at(1 + PUSH_CHECK_EVERY_MS + PUSH_CHECK_RETRY_MS)).toEqual({ asked: 3, ok: false });
    // Given access: seen within the hour the refusal may stand.
    answer = true;
    const no = 1 + PUSH_CHECK_EVERY_MS + PUSH_CHECK_RETRY_MS;
    expect(await at(no + PUSH_CHECK_NO_MS - 1)).toEqual({ asked: 3, ok: false });
    expect(await at(no + PUSH_CHECK_NO_MS)).toEqual({ asked: 4, ok: true });
    expect(PUSH_CHECK_NO_MS).toBeLessThan(3600_000);
  });

  test("asks nothing until the server allows it, and stops when it no longer does", async () => {
    let may = false;
    let asked = 0;
    const checks = new PushChecks(async () => { asked++; may = false; return true; }, () => may);
    await checks.run([app], 1);
    expect(asked).toBe(0);
    may = true;
    await checks.run([app, { ...app, origin: "github.com/a/two" }], 1);
    expect(asked).toBe(1);
  });

  test("the address asked is the one the checkout pushes to, and the answer stands for the repository it fetches from", async () => {
    const dir = path.join(sandbox, "apart");
    git("init", "-q", dir);
    git("-C", dir, "remote", "add", "origin", app.url);
    git("-C", dir, "remote", "set-url", "--push", "origin", "https://github.com/a/app.git");
    const asked: string[] = [];
    const checks = new PushChecks(async (_root, url) => { asked.push(url); return url.startsWith("https:"); }, () => true);
    const reporter = new GitPlaneReporter(checks);
    await reporter.scan([dir], []);
    await checks.run([]);
    expect(asked).toEqual(["https://github.com/a/app.git"]);
    expect(reporter.next(undefined, undefined, false)).toMatchObject([{ root: dir, push_ok: true }]);
  });

  test("a checkout no session works in reports the answer", async () => {
    const dir = path.join(sandbox, "idle");
    git("init", "-q", dir);
    git("-C", dir, "remote", "add", "origin", app.url);
    const checks = new PushChecks(async () => true, () => true);
    const reporter = new GitPlaneReporter(checks);
    await reporter.scan([dir], []);
    await checks.run([]);
    expect(reporter.next(undefined, undefined, false)).toMatchObject([{ root: dir, push_ok: true }]);
  });
});
