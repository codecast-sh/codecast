import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEV_SESSION_HEADER, devSessionFile } from "../../shared/contracts/devSession";
import { EventEmitter } from "node:events";
import { REFUSED, adminCheckout, cliIdentity, devSessionHandler, devSignInPlugin, endCalls, refusal as refusalFor, writeDevSession, endOwed, HeldSessions } from "./devSignIn";

const PROD = "https://convex.codecast.sh";
const SECRET = "invented-secret";
const own = { [DEV_SESSION_HEADER]: SECRET };
const ok = { method: "POST", peer: "127.0.0.1", headers: { host: "localhost:3207", "sec-fetch-site": "same-origin", ...own } };
const refusal = (req: Parameters<typeof refusalFor>[0], hosts: string[]) => refusalFor(req, hosts, SECRET);

describe("refusal", () => {
  test("a same-origin page on this machine may take a session", () => {
    expect(refusal(ok, [])).toBeNull();
    expect(refusal({ ...ok, headers: { host: "local.1.codecast.sh", ...own } }, ["local.1.codecast.sh"])).toBeNull();
  });
  test("a local client with this run's secret may take one, and one without it may not", () => {
    expect(refusal({ ...ok, headers: { host: "127.0.0.1:3201", ...own } }, [])).toBeNull();
    for (const given of [undefined, "", "invented-secres", "longer-than-the-secret"]) {
      expect(refusal({ ...ok, headers: { ...ok.headers, [DEV_SESSION_HEADER]: given } }, [])).toContain("secret is missing");
    }
  });
  test("a server that could not keep a secret gives no session", () => {
    expect(refusalFor(ok, [], null)).toContain("secret is missing");
    expect(refusalFor({ ...ok, headers: { ...ok.headers, [DEV_SESSION_HEADER]: "" } }, [], null)).toContain("secret is missing");
  });
  test("a cross-site page may not", () => {
    expect(refusal({ ...ok, headers: { ...ok.headers, "sec-fetch-site": "cross-site" } }, [])).toContain("cross-site");
    expect(refusal({ ...ok, headers: { ...ok.headers, "sec-fetch-site": "same-site" } }, [])).toContain("same-site");
  });
  test("a peer on the LAN may not", () => {
    expect(refusal({ ...ok, peer: "192.168.1.20" }, [])).toBe("not from this machine");
  });
  test("a rebound hostname may not", () => {
    expect(refusal({ ...ok, headers: { ...ok.headers, host: "evil.example:3207" } }, [])).toContain("evil.example");
  });
  test("GET is refused, so a link or an img cannot mint", () => {
    expect(refusal({ ...ok, method: "GET" }, [])).toBe("POST only");
  });
});

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dev-sign-in-"));
}
function checkout(root: string, env: string): void {
  fs.mkdirSync(path.join(root, "packages", "convex"), { recursive: true });
  fs.writeFileSync(path.join(root, "packages", "convex", ".env.local"), env);
  fs.writeFileSync(path.join(root, "packages", "convex", "run.sh"), "");
}

describe("adminCheckout", () => {
  test("this checkout when it holds the key for the web's deployment", () => {
    const root = tmp();
    checkout(root, `CONVEX_SELF_HOSTED_URL=${PROD}\nCONVEX_SELF_HOSTED_ADMIN_KEY=k\n`);
    expect(adminCheckout(root, PROD, null)).toBe(root);
  });
  test("the main checkout behind a worktree that has no env", () => {
    const main = tmp();
    checkout(main, `CONVEX_SELF_HOSTED_URL=${PROD}\nCONVEX_SELF_HOSTED_ADMIN_KEY=k\n`);
    expect(adminCheckout(tmp(), PROD, path.join(main, ".git"))).toBe(main);
  });
  test("none when the env names another deployment", () => {
    const other = tmp();
    checkout(other, "CONVEX_SELF_HOSTED_URL=https://elsewhere\nCONVEX_SELF_HOSTED_ADMIN_KEY=k\n");
    expect(adminCheckout(other, PROD, null)).toBeNull();
  });
  test("for prod without a key in the env, the main checkout's run.sh, which takes the key from the vault", () => {
    const main = tmp();
    checkout(main, "CONVEX_DEPLOYMENT=\n");
    const worktree = tmp();
    checkout(worktree, "CONVEX_DEPLOYMENT=\n");
    expect(adminCheckout(worktree, PROD, path.join(main, ".git"))).toBe(main);
    expect(adminCheckout(worktree, "https://elsewhere", path.join(main, ".git"))).toBeNull();
  });
});

test("the secret lies in a file only its owner can read, also over an older one", () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "dev-session"));
  fs.writeFileSync(devSessionFile(dir, 3207), "old", { mode: 0o644 });
  const file = writeDevSession(3207, SECRET, dir);
  expect(file).toBe(devSessionFile(dir, 3207));
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({ pid: process.pid, secret: SECRET });
});

test("a secret that cannot be saved is a warning, and the server stays up", () => {
  const before = process.env.CODECAST_DIR;
  const taken = path.join(tmp(), "a-file");
  fs.writeFileSync(taken, "");
  process.env.CODECAST_DIR = taken;
  try {
    const http = Object.assign(new EventEmitter(), { address: () => ({ port: 3207 }) });
    const warnings: string[] = [];
    const server = { httpServer: http, config: { logger: { warn: (m: string) => warnings.push(m) } }, middlewares: { use() {} } };
    (devSignInPlugin().configureServer as (s: unknown) => void)(server);
    expect(() => http.emit("listening")).not.toThrow();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("stay signed out");
  } finally {
    if (before === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = before;
  }
});

test("a page that takes no dev session says so before it boots", () => {
  const main = fs.readFileSync(path.join(import.meta.dir, "..", "src", "main.tsx"), "utf-8");
  for (const branch of ["if (isStandaloneSharePath(window.location.pathname)) {", "if (DOCS_SHOTS) {"]) {
    expect(main.slice(main.indexOf(branch) + branch.length).trimStart()).toStartWith("takesNoDevSignIn();");
  }
});

test("cliIdentity reads the user the CLI is signed in as", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ user_id: "u1" }));
  expect(cliIdentity(dir)).toEqual({ userId: "u1", convexUrl: PROD });
  expect(cliIdentity(tmp())).toBeNull();
});

describe("devSessionHandler", () => {
  function call(handler: ReturnType<typeof devSessionHandler>, req = ok) {
    let status = 0;
    let body = "";
    const res = { statusCode: 0, setHeader() {}, end(b: string) { status = this.statusCode; body = b; } };
    const incoming = { method: req.method, headers: req.headers, socket: { remoteAddress: req.peer } };
    return handler(incoming as never, res as never).then(() => ({ status, body: JSON.parse(body) }));
  }
  const minted = { token: "jwt", refreshToken: "ref", user: { _id: "u1" } };
  const base = { secret: () => SECRET, port: () => 3401, get held() { return new HeldSessions(tmp()); } };

  test("mints once for tabs that ask together", async () => {
    let mints = 0;
    const handler = devSessionHandler(() => PROD, () => [], {
      ...base,
      identity: () => ({ userId: "u1", convexUrl: PROD }),
      checkout: () => "/repo",
      mint: async (root, userId) => {
        mints++;
        expect([root, userId]).toEqual(["/repo", "u1"]);
        return minted;
      },
    });
    const [a, b] = await Promise.all([call(handler), call(handler)]);
    expect(a).toEqual({ status: 200, body: { token: "jwt", refreshToken: "ref", user: "u1" } });
    expect(b.status).toBe(200);
    expect(mints).toBe(1);
  });

  test("never mints for a dev server pointed at another deployment", async () => {
    const handler = devSessionHandler(() => "http://127.0.0.1:3210", () => [], {
      ...base,
      identity: () => ({ userId: "u1", convexUrl: PROD }),
      checkout: () => "/repo",
      mint: async () => { throw new Error("must not mint"); },
    });
    const r = await call(handler);
    expect(r.status).toBe(503);
    expect(r.body.error).toContain("signed in to");
  });

  test("a machine without the admin key is told why", async () => {
    const handler = devSessionHandler(() => PROD, () => [], {
      ...base,
      identity: () => ({ userId: "u1", convexUrl: PROD }),
      checkout: () => null,
      mint: async () => minted,
    });
    expect((await call(handler)).body.error).toContain("no admin key");
  });

  test("a mint run.sh refuses is asked for once, and one that merely failed again", async () => {
    for (const [cause, mints] of [[REFUSED, 1], [undefined, 3]] as const) {
      let asked = 0;
      const handler = devSessionHandler(() => PROD, () => [], {
        ...base,
        identity: () => ({ userId: "u1", convexUrl: PROD }),
        checkout: () => "/repo",
        mint: async () => { asked++; throw new Error("sign in on the page itself", { cause }); },
      });
      for (let i = 0; i < 3; i++) expect(await call(handler)).toEqual({ status: 503, body: { error: "minting failed: sign in on the page itself" } });
      // The secret comes first: without it, nothing says what the mint answered.
      expect((await call(handler, { ...ok, headers: { ...ok.headers, [DEV_SESSION_HEADER]: "" } })).status).toBe(403);
      expect(asked).toBe(mints);
    }
  });

  test("a refused request never reaches the mint", async () => {
    const handler = devSessionHandler(() => PROD, () => [], {
      ...base,
      identity: () => { throw new Error("must not read identity"); },
      checkout: () => "/repo",
      mint: async () => minted,
    });
    expect((await call(handler, { ...ok, peer: "10.0.0.5" })).status).toBe(403);
  });

  test("marks each session as this server's, keeps a page on one it holds, and replaces one it does not", async () => {
    const held = new HeldSessions(tmp());
    let n = 0;
    const handler = devSessionHandler(() => PROD, () => [], {
      ...base,
      held,
      identity: () => ({ userId: "u1", convexUrl: PROD }),
      checkout: () => "/repo",
      mint: async (_root, _user, mark) => {
        expect(mark).toEqual({ kind: "dev_server", machine: os.hostname(), port: 3401 });
        return { ...minted, session_id: `s${++n}`, ends_at: Date.now() + 3_600_000 };
      },
    });
    const asking = (session: string) => call(handler, { ...ok, headers: { ...ok.headers, "x-dev-session": session } as typeof ok.headers });
    expect((await call(handler)).body.session).toBe("s1");
    expect(await asking("s1")).toEqual({ status: 200, body: { keep: true } });
    expect((await asking("from-before-the-restart")).body.session).toBe("s2");
    held.sessions[0].endsAt = Date.now();
    expect((await asking("s1")).body.session).toBe("s3");
    expect(held.sessions.map((s) => s.id)).toEqual(["s1", "s2", "s3"]);
  });

  test("a page keeps its session only while cast is signed in to the same account and deployment", async () => {
    let me: { userId: string; convexUrl: string } | null = { userId: "u1", convexUrl: PROD };
    let web = PROD;
    let n = 0;
    const handler = devSessionHandler(() => web, () => [], {
      ...base,
      held: new HeldSessions(tmp()),
      identity: () => me,
      checkout: () => "/repo",
      mint: async (_root, user) => ({ ...minted, user: { _id: user }, session_id: `s${++n}`, ends_at: Date.now() + 3_600_000 }),
    });
    const asking = (session: string) => call(handler, { ...ok, headers: { ...ok.headers, "x-dev-session": session } as typeof ok.headers });
    await call(handler);
    expect((await asking("s1")).body).toEqual({ keep: true });

    me = { userId: "u2", convexUrl: PROD };
    expect((await asking("s1")).body).toMatchObject({ user: "u2", session: "s2" });
    me = null;
    expect(await asking("s2")).toMatchObject({ status: 503, body: { error: expect.stringContaining("not signed in") } });
    me = { userId: "u2", convexUrl: "https://elsewhere" };
    expect(await asking("s2")).toMatchObject({ status: 503, body: { error: expect.stringContaining("signed in to") } });
    // Both moved to the other deployment: the session made for the first is still not this one's.
    web = "https://elsewhere";
    expect((await asking("s2")).body).toMatchObject({ user: "u2", session: "s3" });
  });

  test("a tab that asks after an account switch does not share the mint of the account before", async () => {
    let userId = "u1";
    const handler = devSessionHandler(() => PROD, () => [], {
      ...base,
      held: new HeldSessions(tmp()),
      identity: () => ({ userId, convexUrl: PROD }),
      checkout: () => "/repo",
      mint: async (_root, user) => { await Bun.sleep(5); return { ...minted, user: { _id: user } }; },
    });
    const first = call(handler);
    userId = "u2";
    const [a, b] = await Promise.all([first, call(handler)]);
    expect([a.body.user, b.body.user]).toEqual(["u1", "u2"]);
  });
});

test("stopping ends what the server still holds, each under the mark it was made with", () => {
  const mark = (port: number) => ({ kind: "dev_server" as const, machine: "box", port });
  const calls = endCalls([
    { id: "a", endsAt: 200, root: "/repo", mark: mark(3401) },
    { id: "b", endsAt: 200, root: "/repo", mark: mark(3401) },
    { id: "over", endsAt: 50, root: "/repo", mark: mark(3401) },
    { id: "c", endsAt: 200, root: "/repo", mark: mark(3402) },
  ], 100);
  expect(calls.map((c) => JSON.parse(c.args[2]))).toEqual([
    { session_ids: ["a", "b"], made_by: mark(3401) },
    { session_ids: ["c"], made_by: mark(3402) },
  ]);
  expect(calls[0].args.slice(0, 2)).toEqual(["/repo/packages/convex/run.sh", "verification:endToolSessions"]);
});

test("a stopped server's call to end its sessions outlives the server's whole process group", async () => {
  const root = tmp();
  checkout(root, "");
  // Slower than the server's own exit, as the real call is.
  fs.writeFileSync(path.join(root, "packages/convex/run.sh"), `sleep 0.5; echo "$2" > "${root}/ended.tmp"; mv "${root}/ended.tmp" "${root}/ended"`);
  const held = JSON.stringify({ id: "a", endsAt: Date.now() + 3_600_000, root, mark: { kind: "dev_server", machine: "box", port: 3401 }, for: { userId: "u1", convexUrl: PROD } });
  const script = `const { heldSessions } = await import(${JSON.stringify(path.join(import.meta.dir, "devSignIn.ts"))}); heldSessions().hold(${held}); console.log("up"); setInterval(() => {}, 1000);`;
  const server = spawn(process.execPath, ["--no-env-file", "-e", script], { detached: true, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, CODECAST_DIR: root } });
  await new Promise((resolve) => server.stdout!.once("data", resolve));
  process.kill(-server.pid!, "SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 200));
  process.kill(-server.pid!, "SIGKILL");
  for (let i = 0; i < 50 && !fs.existsSync(path.join(root, "ended")); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  expect(JSON.parse(fs.readFileSync(path.join(root, "ended"), "utf-8"))).toEqual({ session_ids: ["a"], made_by: { kind: "dev_server", machine: "box", port: 3401 } });
}, 20_000);

describe("a session's end that did not work the first time", () => {
  const mark = { kind: "dev_server" as const, machine: "box", port: 3401 };
  const session = (root: string, id = "a") => ({ id, endsAt: Date.now() + 3_600_000, root, mark, for: { userId: "u1", convexUrl: PROD } });
  const owed = (dir: string) => { try { return fs.readdirSync(path.join(dir, "dev-session", "owed")).sort(); } catch { return []; } };
  /** A checkout whose run.sh writes down its calls, prints something it should not, and exits with what the file `code` says. */
  function backend(code: number) {
    const root = tmp();
    checkout(root, "");
    fs.writeFileSync(path.join(root, "code"), String(code));
    fs.writeFileSync(path.join(root, "packages/convex/run.sh"), `echo "$2" >> "${root}/calls"; echo "key-that-must-stay-out" >&2; exit "$(cat "${root}/code")"`);
    return { root, answers: (c: number) => fs.writeFileSync(path.join(root, "code"), String(c)), calls: () => { try { return fs.readFileSync(path.join(root, "calls"), "utf-8").trim().split("\n").map((l) => JSON.parse(l)); } catch { return []; } } };
  }
  const until = async (check: () => boolean) => { for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(50); expect(check()).toBe(true); };
  /** As if the process that wrote them were gone. */
  const orphan = (dir: string) => {
    const gone = Bun.spawnSync(["true"]).pid;
    for (const name of owed(dir)) {
      const file = path.join(dir, "dev-session", "owed", name);
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf-8")), pid: gone }));
    }
  };

  test("refused when the server stops, it is ended by the next one, which says so while it cannot", async () => {
    const [dir, b] = [tmp(), backend(2)];
    const held = new HeldSessions(dir);
    held.hold(session(b.root));
    held.hold(session(b.root, "b"));
    const file = path.join(dir, "dev-session", "owed", "a.json");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    held.stop();
    await until(() => b.calls().length === 1);
    expect(owed(dir)).toEqual(["a.json", "b.json"]);

    // Still this process's own: another server's look leaves them.
    const said: string[] = [];
    await endOwed((l) => said.push(l), dir);
    expect([b.calls().length, said]).toEqual([1, []]);

    orphan(dir);
    await endOwed((l) => said.push(l), dir);
    expect(owed(dir)).toEqual(["a.json", "b.json"]);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("2 sign-ins of an earlier dev server could not be ended (packages/convex/run.sh refuses the call here)");
    expect(said[0]).not.toContain("key-that-must-stay-out");

    b.answers(0);
    await endOwed((l) => said.push(l), dir);
    expect(b.calls().at(-1)).toEqual({ session_ids: ["a", "b"], made_by: mark });
    expect([owed(dir), said.length]).toEqual([[], 1]);
  });

  test("a call that fails is made again after a while, apart from the server", async () => {
    const [dir, b] = [tmp(), backend(1)];
    // The waits between two tries, cut short and written down.
    const bin = tmp();
    fs.writeFileSync(path.join(bin, "sleep"), `#!/bin/sh\necho "$1" >> "${b.root}/waits"; [ "$1" = 300 ] && echo 0 > "${b.root}/code"; exit 0\n`, { mode: 0o755 });
    const before = process.env.PATH;
    process.env.PATH = `${bin}:${before}`;
    try {
      const held = new HeldSessions(dir);
      held.hold(session(b.root));
      held.stop();
    } finally {
      process.env.PATH = before;
    }
    await until(() => owed(dir).length === 0);
    expect(b.calls()).toHaveLength(3);
    expect(fs.readFileSync(path.join(b.root, "waits"), "utf-8").trim().split("\n")).toEqual(["0", "30", "300"]);
  });

  test("one that is over by itself is forgotten without a call", async () => {
    const [dir, b] = [tmp(), backend(0)];
    new HeldSessions(dir).hold({ ...session(b.root), endsAt: Date.now() - 1 });
    await endOwed(() => {}, dir);
    expect([owed(dir), b.calls()]).toEqual([[], []]);
  });

  test("a session minted while the server is told to stop reaches no page and is ended", async () => {
    const [dir, b] = [tmp(), backend(0)];
    const held = new HeldSessions(dir);
    let release = () => {};
    const handler = devSessionHandler(() => PROD, () => [], {
      secret: () => SECRET, port: () => 3401, held,
      identity: () => ({ userId: "u1", convexUrl: PROD }),
      checkout: () => b.root,
      mint: async () => { await new Promise<void>((r) => { release = r; }); return { token: "jwt", refreshToken: "ref", user: { _id: "u1" }, session_id: "late", ends_at: Date.now() + 3_600_000 }; },
    });
    const ask = async () => {
      let status = 0, body = "";
      const res = { statusCode: 0, setHeader() {}, end(t: string) { status = this.statusCode; body = t; } };
      await handler({ method: "POST", headers: ok.headers, socket: { remoteAddress: ok.peer } } as never, res as never);
      return { status, body: JSON.parse(body) };
    };
    const asked = ask();
    await until(() => release.toString() !== "() => {}");
    held.stop();
    release();
    const stopping = { status: 503, body: { error: "this dev server is stopping" } };
    expect(await asked).toEqual(stopping);
    expect(await ask()).toEqual(stopping);
    await until(() => owed(dir).length === 0);
    expect(b.calls()).toEqual([{ session_ids: ["late"], made_by: { ...mark, machine: os.hostname() } }]);
    // The process's own exit after it asks for nothing twice.
    held.stop();
    await Bun.sleep(200);
    expect(b.calls()).toHaveLength(1);
  });
});
