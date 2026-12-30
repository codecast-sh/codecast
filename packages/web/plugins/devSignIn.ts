import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Plugin } from "vite";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { DEV_SESSION_HEADER, DEV_SESSION_PATH, devSessionFile, type DevSessionRecord } from "../../shared/contracts/devSession";

/**
 * Dev servers sign themselves in (ct-101742). Every `cast dev` port is a fresh
 * origin with an empty localStorage, GitHub sign-in cannot return to
 * localhost, and a carried Chrome cookie brings no codecast session (it lives
 * in localStorage), so an agent checking its change used to stop and ask the
 * person to sign in.
 *
 * Serve only: answers POST /__cast/dev-session with a fresh session for the
 * user this machine's `cast` CLI is signed in as, minted with the admin key
 * through packages/convex/run.sh (verification:mintSession, recorded in the
 * access log like every staff run). lib/devSignIn installs it. A machine with neither the key nor a vault that holds it signs in by hand.
 *
 * The session is marked as this server's (machine and port), lasts at most 12
 * hours, and is ended when the server stops (convex verification.ts). A page
 * that comes back with a session this server no longer holds, from before a
 * restart say, gets a new one.
 *
 * The answer signs in to prod, so it goes only to a same-origin
 * page on this machine: a loopback peer (`host: true` also listens on the
 * LAN), a Host this server serves (no DNS rebinding), a browser request from
 * this origin (Sec-Fetch-Site; a cross-site page always sends it), and one that
 * carries this run's secret. A loopback port answers every account on the
 * machine, so the secret is what says the request is this user's: it lies in a
 * file only they can read, and `cast browser open` passes it to the page.
 */

type Minted = { token: string; refreshToken: string; user: { _id: string; email?: string }; session_id?: string; ends_at?: number };
/** What marks a session as this server's (convex lib/toolSessions.ts). */
export type ServerMark = { kind: "dev_server"; machine: string; port: number };
type Identity = { userId: string; convexUrl: string };
/** `for`: the account and deployment it signs in to. */
export type HeldSession = { id: string; endsAt: number; root: string; mark: ServerMark; for: Identity };

const PROD_CONVEX_URL = "https://convex.codecast.sh";
const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Why this request may not have a session, or null when it may. */
export function refusal(
  req: { method?: string; headers: IncomingMessage["headers"]; peer?: string },
  servedHosts: readonly string[],
  secret: string | null,
): string | null {
  if (req.method !== "POST") return "POST only";
  if (!req.peer || !LOOPBACK_PEERS.has(req.peer)) return "not from this machine";
  const host = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
  if (!LOOPBACK_HOSTS.has(host) && !servedHosts.includes(host)) return `not a host this server serves: ${host || "none"}`;
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin") return `a ${site} page may not take a session`;
  const given = Buffer.from(String(req.headers[DEV_SESSION_HEADER] ?? ""));
  const wanted = Buffer.from(secret ?? "");
  if (!wanted.length || given.length !== wanted.length || !timingSafeEqual(given, wanted)) return "this server's secret is missing: open the page with cast browser open <url>";
  return null;
}

const codecastDir = () => process.env.CODECAST_DIR || path.join(os.homedir(), ".codecast");

/** Leave this run's secret where only this user's own programs can read it. */
export function writeDevSession(port: number, secret: string, dir = codecastDir()): string {
  const file = devSessionFile(dir, port);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // A new file each time: a mode only applies to a file being created.
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, secret } satisfies DevSessionRecord), { mode: 0o600, flag: "wx" });
  return file;
}

/** The deployment the web talks to, by lib/convexUrl's rule. */
export function webConvexUrl(raw: string | undefined): string {
  return typeof raw === "string" && /^https?:\/\/[^/\s]+/i.test(raw) ? raw : PROD_CONVEX_URL;
}

/** Who the local `cast` CLI is signed in as (~/.codecast/config.json). */
export function cliIdentity(configDir = codecastDir()): Identity | null {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(configDir, "config.json"), "utf-8"));
    if (typeof cfg.user_id !== "string" || !cfg.user_id) return null;
    return { userId: cfg.user_id, convexUrl: cfg.convex_url || PROD_CONVEX_URL };
  } catch {
    return null;
  }
}

/**
 * The checkout whose run.sh holds the admin key for `convexUrl`: this one, or
 * the main checkout behind this worktree (its packages/convex/.env.local is
 * gitignored, so a fresh worktree has none). For prod, a checkout whose env
 * names no other deployment will do too, main checkout first: run.sh reaches
 * prod by default and takes the key from the vault (scripts/convex-prod-env.sh).
 */
export function adminCheckout(repo: string, convexUrl: string, commonDir = gitCommonDir(repo)): string | null {
  const main = commonDir ? [path.dirname(commonDir)] : [];
  const envOf = (root: string) => {
    try {
      return fs.readFileSync(path.join(root, "packages", "convex", ".env.local"), "utf-8");
    } catch {
      return "";
    }
  };
  const hasRunSh = (root: string) => fs.existsSync(path.join(root, "packages", "convex", "run.sh"));
  const urlOf = (env: string) => env.match(/^CONVEX_SELF_HOSTED_URL=(.*)$/m)?.[1]?.trim();
  for (const root of [repo, ...main]) {
    const env = envOf(root);
    if (urlOf(env) === convexUrl && /^CONVEX_SELF_HOSTED_ADMIN_KEY=./m.test(env) && hasRunSh(root)) return root;
  }
  if (convexUrl !== PROD_CONVEX_URL) return null;
  return [...main, repo].find((root) => hasRunSh(root) && (urlOf(envOf(root)) ?? convexUrl) === convexUrl) ?? null;
}

function gitCommonDir(repo: string): string | null {
  try {
    const out = fs.readFileSync(path.join(repo, ".git"), "utf-8");
    // A worktree's .git is a file: "gitdir: <main>/.git/worktrees/<name>".
    const gitdir = out.match(/^gitdir: (.*)$/m)?.[1]?.trim();
    return gitdir ? path.resolve(gitdir, "..", "..") : null;
  } catch {
    return null;
  }
}

/** run.sh's exit 2: it will not make this call at all, so asking again is no use. */
export const REFUSED = "refused";

const runSh = (root: string) => path.join(root, "packages", "convex", "run.sh");

function mintWithRunSh(root: string, userId: string, mark: ServerMark): Promise<Minted> {
  return new Promise((resolve, reject) => {
    execFile(
      "bash",
      [runSh(root), "verification:mintSession", JSON.stringify({ user_id: userId, made_by: mark })],
      { cwd: root, timeout: 90_000, encoding: "utf-8" },
      (err, stdout, stderr) => {
        if (err) return reject(new Error((stderr || stdout || err.message).trim().split("\n").slice(-3).join(" | "), { cause: err.code === 2 ? REFUSED : undefined }));
        try {
          const minted = JSON.parse(stdout.slice(stdout.indexOf("{"))) as Minted;
          if (!minted.token || !minted.refreshToken) throw new Error("no tokens");
          resolve(minted);
        } catch {
          reject(new Error(`could not read the minted session: ${stdout.slice(0, 200)}`));
        }
      },
    );
  });
}

/** The run.sh calls that end `sessions`: one per checkout and mark, since a server can move to another port. */
export function endCalls(sessions: readonly HeldSession[], now = Date.now()): { root: string; args: string[] }[] {
  const groups = new Map<string, HeldSession[]>();
  for (const s of sessions) {
    if (s.endsAt <= now) continue;
    const key = JSON.stringify([s.root, s.mark]);
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  return [...groups.values()].map((group) => ({
    root: group[0].root,
    args: [runSh(group[0].root), "verification:endToolSessions", JSON.stringify({ session_ids: group.map((s) => s.id), made_by: group[0].mark })],
  }));
}

/**
 * The sessions this process handed out, ended when it exits. Kept on the
 * process, because Vite evaluates this file again when it restarts a server in
 * place. The calls run detached, in a process group of their own: they take
 * seconds, and `cast dev stop` ends this server's whole group. A server that is
 * killed outright ends nothing, and its sessions run out by themselves.
 */
export function heldSessions(): HeldSession[] {
  const store = process as unknown as { __castDevSessions?: HeldSession[] };
  if (store.__castDevSessions) return store.__castDevSessions;
  const held: HeldSession[] = (store.__castDevSessions = []);
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    for (const { root, args } of endCalls(held)) spawn("bash", args, { cwd: root, detached: true, stdio: "ignore" }).unref();
  };
  process.once("exit", end);
  // Vite closes on SIGTERM, which can outlast the wait before `cast dev stop` kills it.
  process.once("SIGTERM", end);
  // These two would end the process with no exit event.
  process.once("SIGINT", () => process.exit(130));
  process.once("SIGHUP", () => process.exit(129));
  return held;
}

/** Time a session must have left to be worth keeping. */
const MIN_LEFT_MS = 60_000;

export type DevSignInDeps = {
  secret: () => string | null;
  identity: () => Identity | null;
  checkout: (convexUrl: string) => string | null;
  mint: (root: string, userId: string, mark: ServerMark) => Promise<Minted>;
  /** The port this server listens on. */
  port: () => number;
  held: HeldSession[];
};

/** The endpoint, apart from Vite so a test can drive it. */
export function devSessionHandler(webUrl: () => string, servedHosts: () => readonly string[], deps: DevSignInDeps) {
  // Tabs that boot together share one mint rather than each starting a run.sh.
  let inflight: { for: Identity; minting: Promise<Minted> } | null = null;
  let refused: Error | null = null;
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const send = (status: number, body: object) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify(body));
    };
    const why = refusal({ method: req.method, headers: req.headers, peer: req.socket.remoteAddress }, servedHosts(), deps.secret());
    if (why) return send(403, { error: why });
    const me = deps.identity();
    if (!me) return send(503, { error: "cast is not signed in on this machine (cast auth)" });
    const url = webUrl();
    if (me.convexUrl !== url) return send(503, { error: `this dev server talks to ${url}, but cast is signed in to ${me.convexUrl}` });
    // A page asking whether the session it kept is still good. One made for an account `cast` has left since is not.
    const kept = req.headers["x-dev-session"];
    const isMine = (s: { for: Identity }) => s.for.userId === me.userId && s.for.convexUrl === me.convexUrl;
    if (kept !== undefined && deps.held.some((s) => s.id === kept && isMine(s) && s.endsAt - Date.now() > MIN_LEFT_MS)) return send(200, { keep: true });
    const root = deps.checkout(url);
    if (!root) return send(503, { error: `no admin key for ${url} on this machine (packages/convex/.env.local)` });
    try {
      if (refused) throw refused;
      const mark: ServerMark = { kind: "dev_server", machine: os.hostname(), port: deps.port() };
      if (!inflight || !isMine(inflight)) {
        const minting = deps.mint(root, me.userId, mark)
          .then((minted) => {
            if (minted.session_id && minted.ends_at) deps.held.push({ id: minted.session_id, endsAt: minted.ends_at, root, mark, for: me });
            return minted;
          })
          .finally(() => { if (inflight?.minting === minting) inflight = null; });
        inflight = { for: me, minting };
      }
      const minted = await inflight.minting;
      send(200, { token: minted.token, refreshToken: minted.refreshToken, user: minted.user._id, session: minted.session_id });
    } catch (e) {
      if ((e as Error).cause === REFUSED) refused = e as Error;
      send(503, { error: `minting failed: ${(e as Error).message}` });
    }
  };
}

export function devSignInPlugin(): Plugin {
  const repo = path.resolve(__dirname, "..", "..", "..");
  let convexUrl = PROD_CONVEX_URL;
  let hosts: readonly string[] = [];
  let fixture = false;
  return {
    name: "codecast-dev-sign-in",
    apply: "serve",
    configResolved(config) {
      fixture = config.env.VITE_DOCS_SHOTS === "1";
      convexUrl = webConvexUrl(config.env.VITE_CONVEX_URL);
      const allowed = config.server.allowedHosts;
      hosts = Array.isArray(allowed) ? allowed.map((h) => h.toLowerCase()) : [];
    },
    configureServer(server) {
      // Fixture mode (plugins/fixtureMode.ts) has no account, so no address that hands out a session.
      if (fixture) return;
      let secret: string | null = null;
      const http = server.httpServer;
      http?.once("listening", () => {
        const at = http.address();
        if (!at || typeof at !== "object") return;
        const mine = randomBytes(32).toString("base64url");
        let file: string;
        try {
          file = writeDevSession(at.port, mine);
        } catch (e) {
          // The server is worth having without it: pages stay signed out.
          return server.config.logger.warn(`[dev sign-in] pages will stay signed out, the secret could not be saved: ${(e as Error).message}`);
        }
        secret = mine;
        http.once("close", () => {
          // Another server may have taken the port, and the file with it.
          try { if ((JSON.parse(fs.readFileSync(file, "utf-8")) as DevSessionRecord).secret === mine) fs.rmSync(file); } catch { /* already gone */ }
        });
      });
      const handle = devSessionHandler(() => convexUrl, () => hosts, {
        secret: () => secret,
        identity: () => cliIdentity(),
        checkout: (url) => adminCheckout(repo, url),
        mint: mintWithRunSh,
        port: () => (server.httpServer?.address() as AddressInfo | null)?.port ?? server.config.server.port ?? 0,
        held: heldSessions(),
      });
      server.middlewares.use(DEV_SESSION_PATH, (req, res) => void handle(req, res));
    },
  };
}
