import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEV_SESSION_HEADER, devSessionFile } from "../../shared/contracts/devSession";
import { EventEmitter } from "node:events";
import { REFUSED, adminCheckout, cliIdentity, devSessionHandler, devSignInPlugin, refusal as refusalFor, writeDevSession } from "./devSignIn";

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

  test("mints once for tabs that ask together", async () => {
    let mints = 0;
    const handler = devSessionHandler(() => PROD, () => [], {
      secret: () => SECRET,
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
      secret: () => SECRET,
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
      secret: () => SECRET,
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
        secret: () => SECRET,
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
      secret: () => SECRET,
      identity: () => { throw new Error("must not read identity"); },
      checkout: () => "/repo",
      mint: async () => minted,
    });
    expect((await call(handler, { ...ok, peer: "10.0.0.5" })).status).toBe(403);
  });
});
