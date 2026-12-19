import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRepoIconReporter, newSentStore, repoIconHash, type RepoIconDeps, type RepoIconSend, type SentRecord, type SentStore } from "./guess.js";
import { rgbaPng } from "../test-helpers/pngFixtures.js";
import { pointCodecastDir } from "../test-helpers/codecastDir.js";

const png = (n: number): Uint8Array => rgbaPng(8, 8, () => [n, 0, 0, 255]);
// A remote with credentials, built at run time so the source holds no user:password URL for a secret scanner to flag.
const withCredentials = (userinfo: string, rest: string): string => `https://${userinfo}@${rest}`;

const memoryStore = (): SentStore => {
  const rows: Record<string, SentRecord> = {};
  return { get: (k) => rows[k], set: (k, v) => void (rows[k] = v), delete: (k) => void delete rows[k], getAll: () => rows };
};

function harness(overrides: Partial<RepoIconDeps> & { icons?: Record<string, Uint8Array | null> } = {}) {
  const sent: RepoIconSend[] = [];
  const state = { clock: 1_000_000, finds: 0, icons: overrides.icons ?? {} as Record<string, Uint8Array | null> };
  const store = memoryStore();
  const reporter = createRepoIconReporter({
    allowed: overrides.allowed ?? (() => true),
    find: overrides.find ?? (async (root) => { state.finds++; const bytes = state.icons[root]; return bytes ? { png: bytes, source: "favicon.png" } : null; }),
    send: overrides.send ?? (async (p) => { sent.push(p); }),
    now: () => state.clock,
    sent: overrides.sent ?? (() => store),
  });
  return { reporter, sent, state, store };
}

describe("repo icon reporter", () => {
  test("sends the guess once, keyed by the normalized remote", async () => {
    const { reporter, sent } = harness({ icons: { "/dev/x": png(1) } });
    await reporter.note("/dev/x", "git@GitHub.com:Acme/X.git");
    expect(sent).toHaveLength(1);
    expect(sent[0].repo_key).toBe("github.com/acme/x");
    expect(sent[0].hash).toBe(repoIconHash(png(1)));
    expect(Buffer.from(sent[0].png, "base64")).toEqual(Buffer.from(png(1)));
  });
  test("the payload holds the repo key, the hash and the image, and nothing of the remote", async () => {
    const { reporter, sent } = harness({ icons: { "/a": png(1) } });
    await reporter.note("/a", "git@github.com:acme/x.git");
    expect(sent).toHaveLength(1);
    expect(Object.keys(sent[0]).sort()).toEqual(["hash", "png", "repo_key"]);
    expect(sent[0]).not.toHaveProperty("remote_url");
  });
  test("a sign-in in a remote, however it is spelled, never leaves the machine", async () => {
    const secret = ["pw", "sentinel", "value"].join("-");
    const bare = ["x-access-token", secret].join(":");
    const remotes: Array<[string, string | null]> = [
      [withCredentials(bare, "github.com/acme/x.git"), "github.com/acme/x"],
      [withCredentials(secret, "github.com/acme/x.git"), "github.com/acme/x"],
      [withCredentials(["user", `p@${secret}`].join(":"), "github.com/acme/x.git"), "github.com/acme/x"],
      [`ssh://${["user", secret].join(":")}@github.com/acme/x.git`, "github.com/acme/x"],
      [`https://github.com/acme/x.git?access_token=${secret}`, "github.com/acme/x"],
      [`https://github.com/acme/x.git?x=1#${secret}`, "github.com/acme/x"],
      [`${["user", secret].join(":")}@github.com:acme/x.git`, "github.com/acme/x"],
      // A password with a slash cannot be told from the path: no remote at all, so nothing is sent.
      [withCredentials(["user", `p/${secret}`].join(":"), "github.com/acme/x.git"), null],
      [`${["user", `p/${secret}`].join(":")}@github.com:acme/x.git`, null],
      [withCredentials(["user", `p?${secret}`].join(":"), "github.com/acme/x.git"), null],
    ];
    for (const [remote, key] of remotes) {
      const { reporter, sent } = harness({ icons: { "/a": png(1) } });
      await reporter.note("/a", remote);
      expect(sent.map((s) => s.repo_key)).toEqual(key ? [key] : []);
      for (const payload of sent) expect(Object.keys(payload).sort()).toEqual(["hash", "png", "repo_key"]);
      expect(JSON.stringify(sent)).not.toContain(secret);
      expect(JSON.stringify(sent)).not.toContain("p@");
    }
  });
  test("a `?` or `#` in a password sends nothing of it", async () => {
    const secret = ["pw", "sentinel", "value"].join("-");
    const remotes = [
      [`user:${secret}?`, "host.com:o/r"].join("@"),
      [`user:p?${secret}`, "host.com:o/r"].join("@"),
      [`user:p#${secret}`, "host.com:o/r"].join("@"),
      [`https://u:1/${secret}?`, "github.com/o/r"].join("@"),
    ];
    for (const remote of remotes) {
      const { reporter, sent } = harness({ icons: { "/a": png(1) } });
      await reporter.note("/a", remote);
      expect(sent).toEqual([]);
      expect(JSON.stringify(sent)).not.toContain(secret);
    }
  });
  test("a repo with no match, and a checkout with no remote, send nothing", async () => {
    const { reporter, sent } = harness({ icons: { "/dev/none": null, "/dev/x": png(1) } });
    await reporter.note("/dev/none", "https://github.com/acme/none");
    await reporter.note("/dev/x", undefined);
    await reporter.note("/dev/x", "/srv/git/x.git");
    expect(sent).toHaveLength(0);
  });
  test("the hash gate: a second checkout of the repo with the same image sends nothing, whichever way its remote is spelled, a new image does", async () => {
    const { reporter, sent } = harness({ icons: { "/a": png(1), "/b": png(1), "/c": png(2), "/d": png(1) } });
    await reporter.note("/a", "https://github.com/acme/x");
    await reporter.note("/b", "https://github.com/acme/x");
    await reporter.note("/d", "git@github.com:acme/x.git");
    expect(sent).toHaveLength(1);
    await reporter.note("/c", "https://github.com/acme/x");
    expect(sent.map((s) => s.hash)).toEqual([repoIconHash(png(1)), repoIconHash(png(2))]);
  });
  test("a checkout already looked at is not scanned again within a day, but is after", async () => {
    const { reporter, state } = harness({ icons: { "/a": null } });
    await reporter.note("/a", "https://github.com/acme/x");
    await reporter.note("/a", "https://github.com/acme/x");
    expect(state.finds).toBe(1);
    state.clock += 25 * 60 * 60 * 1000;
    await reporter.note("/a", "https://github.com/acme/x");
    expect(state.finds).toBe(2);
  });
  test("a folder the person keeps out is never read or sent", async () => {
    const { reporter, sent, state } = harness({ icons: { "/secret": png(1) }, allowed: (r) => r !== "/secret" });
    await reporter.note("/secret", "https://github.com/acme/private");
    expect(sent).toHaveLength(0);
    expect(state.finds).toBe(0);
  });
  test("a server that does not know the call pauses sends for an hour and never throws", async () => {
    let calls = 0;
    const { reporter, state } = harness({ icons: { "/a": png(1), "/b": png(2) }, send: async () => { calls++; throw new Error("[Request ID: 1] Server Error Could not find public function for 'projects:reportRepoIcon'"); } });
    await reporter.note("/a", "https://github.com/acme/a");
    await reporter.note("/b", "https://github.com/acme/b");
    expect(calls).toBe(1);
    state.clock += 61 * 60 * 1000;
    await reporter.note("/b", "https://github.com/acme/b");
    expect(calls).toBe(2);
  });
  test("an error that only says something was not found does not pause sends", async () => {
    for (const message of ["Repository not found", "user does not exist", "Not Found"]) {
      let calls = 0;
      const { reporter } = harness({ icons: { "/a": png(1), "/b": png(2) }, send: async () => { calls++; throw new Error(message); } });
      await reporter.note("/a", "https://github.com/acme/a");
      await reporter.note("/b", "https://github.com/acme/b");
      expect(calls).toBe(2);
    }
  });
  test("a failed send is retried at the next sight of the checkout", async () => {
    let fail = true;
    const received: RepoIconSend[] = [];
    const { reporter } = harness({ icons: { "/a": png(1) }, send: async (p) => { if (fail) throw new Error("timeout"); received.push(p); } });
    await reporter.note("/a", "https://github.com/acme/a");
    fail = false;
    await reporter.note("/a", "https://github.com/acme/a");
    expect(received).toHaveLength(1);
  });
  test("the event loop turns between two repos, before each icon is decoded", async () => {
    const turns = { n: 0 };
    let stop = false;
    const spin = (): void => { turns.n++; if (!stop) setImmediate(spin); };
    setImmediate(spin);
    const seen: number[] = [];
    const { reporter } = harness({ find: async () => { seen.push(turns.n); return null; } });
    await Promise.all(["/a", "/b", "/c"].map((root, i) => reporter.note(root, `https://github.com/acme/r${i}`)));
    stop = true;
    expect(seen).toHaveLength(3);
    expect(seen[0]).toBeGreaterThan(0);
    expect(seen[1]).toBeGreaterThan(seen[0]);
    expect(seen[2]).toBeGreaterThan(seen[1]);
  });
  test("at the cap the repo sent longest ago makes room", async () => {
    const { reporter, sent, state, store } = harness({ icons: { "/new": png(9) } });
    for (let i = 0; i < 200; i++) store.set(`github.com/acme/r${i}`, { hash: "h", at: 10 + i });
    store.set("github.com/acme/oldest", { hash: "h", at: 1 });
    await reporter.note("/new", "https://github.com/acme/new");
    expect(sent).toHaveLength(1);
    expect(Object.keys(store.getAll())).toHaveLength(200);
    expect(store.get("github.com/acme/oldest")).toBeUndefined();
    expect(store.get("github.com/acme/new")).toEqual({ hash: repoIconHash(png(9)), at: state.clock });
  });
});

describe("repo icons sent before a restart", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-icon-sent-"));
    pointCodecastDir(dir);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  // A fresh accessor over the same file is what the next daemon process builds.
  const daemon = () => {
    const sentStore = newSentStore();
    const sent: RepoIconSend[] = [];
    const reporter = createRepoIconReporter({ allowed: () => true, find: async () => ({ png: png(1), source: "favicon.png" }), send: async (p) => { sent.push(p); }, now: () => 5_000_000, sent: sentStore });
    return { reporter, sent, flush: () => sentStore().flushSync() };
  };

  test("a new reporter over the same store does not send an icon the server already took, but sends a changed one", async () => {
    const first = daemon();
    await first.reporter.note("/a", "https://github.com/acme/x");
    expect(first.sent).toHaveLength(1);
    first.flush();
    expect(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, "repo-icon-sent.json"), "utf-8")))).toEqual(["github.com/acme/x"]);

    const second = daemon();
    await second.reporter.note("/a", "https://github.com/acme/x");
    await second.reporter.note("/b", "git@github.com:acme/x.git");
    expect(second.sent).toHaveLength(0);
    await second.reporter.note("/c", "https://github.com/acme/y");
    expect(second.sent.map((s) => s.repo_key)).toEqual(["github.com/acme/y"]);
  });
  test("the record of sent repos is readable by its owner only", async () => {
    const umask = process.umask(0);
    // A record an earlier version left with the umask's mode.
    fs.writeFileSync(path.join(dir, "repo-icon-sent.json"), "{}", { mode: 0o644 });
    try {
      const d = daemon();
      await d.reporter.note("/a", "https://github.com/acme/private-repo");
      d.flush();
      if (process.platform !== "win32") expect(fs.statSync(path.join(dir, "repo-icon-sent.json")).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(umask);
    }
  });
  test("a damaged record is dropped and the icon is sent again", async () => {
    fs.writeFileSync(path.join(dir, "repo-icon-sent.json"), JSON.stringify({ "github.com/acme/x": "oops", "github.com/acme/z": { hash: 5 } }));
    const d = daemon();
    await d.reporter.note("/a", "https://github.com/acme/x");
    expect(d.sent).toHaveLength(1);
  });
});
