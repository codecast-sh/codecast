// OpenCode 2.x through the serve sidecar, against fake servers for BOTH dialects.
//
// Nothing here ran against a real OpenCode 2.x. The fakes are written from the route definitions and
// handlers in the OpenCode source at v2.5.1 and v2.6.6 (read-only copies, never built or run):
//   - routes, bodies and answers: packages/protocol/openapi.json (identical at both versions for every route used here)
//   - readiness, auth, the web page on unknown paths: packages/server/src/process.ts, middleware/authorization.ts,
//     packages/cli/src/services/web-ui.ts
//   - the directory a request runs in: packages/server/src/location.ts (`x-opencode-directory`)
//   - what a fork keeps: packages/core/src/session.ts (fork) and session/projector.ts (`lt(seq, boundary.seq)` for
//     `before`), new message ids `<event id>_<seq>`
//   - what `resume: false` starts: packages/core/src/session/synthetic.ts (no doorbell, no poke)
//   - events: packages/schema/src/{session-event,permission,event}.ts, and how the TUI's own client reads them
//     (packages/client/src/solid/data.ts)
// The 1.x fake is what the existing opencodeServer.test.ts speaks, plus the cut the codebase records for 1.x's
// `messageID` (convex/conversations.ts, forkFromMessage: strictly before, "verified live").

import { describe, expect, test } from "bun:test";
import { EventEmitter } from "events";
import { PassThrough } from "stream";
import { OpencodeServer, mapOpencodeEvent, parseListeningPort } from "./opencodeServer.js";
import { mapOpencodeEventV2, OpencodeUnsupportedError } from "./opencodeServerDialect.js";

const PARENT = "ses_parent";
const MESSAGES = ["msg_m1", "msg_m2", "msg_m3", "msg_m4", "msg_m5"];

type Kind = "v1" | "v2" | "neither";
interface Fake {
  fetchImpl: typeof fetch;
  calls: { method: string; path: string; headers: Record<string, string>; body?: unknown }[];
  /** model turns the fake was asked to start (a `resume` that is not false, a v1 message without noReply) */
  turns: number;
  /** the inbox of the 2.x fake: items queued, none delivered */
  inbox: string[];
  /** the 2.x fake's health answers before it is ready */
  infoAnswers: number[];
  password: () => string;
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const page = (): Response => new Response("<!doctype html><title>OpenCode</title>", { status: 200, headers: { "content-type": "text/html" } });

function sseResponse(frames: string): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (frames) controller.enqueue(new TextEncoder().encode(frames));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function sessionInfo(id: string, directory: string, fork?: unknown) {
  return { id, projectID: "prj_x", title: "t", location: { directory }, cost: 0, tokens: {}, time: { created: 1, updated: 1 }, ...(fork ? { fork } : {}) };
}

function makeFake(kind: Kind, opts: { frames?: string; info?: number[]; forkBoundary?: unknown; synthetic?: Response } = {}): Fake {
  const fake: Fake = { fetchImpl: undefined as never, calls: [], turns: 0, inbox: [], infoAnswers: [...(opts.info ?? [])], password: () => "" };
  fake.fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const headers = { ...(init?.headers as Record<string, string> | undefined) };
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? structuredClone(JSON.parse(init.body)) : undefined;
    fake.calls.push({ method, path: u.pathname + u.search, headers, body });
    if (headers.authorization !== `Basic ${Buffer.from(`opencode:${fake.password()}`).toString("base64")}`) {
      return json({ _tag: "UnauthorizedError", message: "Authentication required" }, 401);
    }
    const p = u.pathname;
    if (kind === "neither") return p.startsWith("/api/") ? new Response(null, { status: 404 }) : page();

    if (kind === "v1") {
      if (p === "/global/health") return json({ healthy: true, version: "1.18.3" });
      if (p === "/event") return sseResponse(opts.frames ?? "");
      if (p === "/session" && method === "POST") return json({ id: "ses_created", title: "t", directory: u.searchParams.get("directory") });
      if (p === "/session") return json([{ id: PARENT }]);
      if (p === `/session/${PARENT}/fork`) {
        const cut = (body as { messageID?: string } | undefined)?.messageID;
        // 1.x: copies the messages whose id sorts below messageID (strictly before), re-minting every id
        const kept = cut ? MESSAGES.filter((id) => id < cut) : MESSAGES;
        return json({ id: "ses_fork", title: "t (fork #1)", messages: kept.map((_, i) => `msg_f${i}`) });
      }
      if (/^\/session\/[^/]+\/message$/.test(p)) {
        if (!(body as { noReply?: boolean }).noReply) fake.turns++;
        return json({ info: { id: "msg_imported" }, parts: [] });
      }
      return new Response(null, { status: 404 });
    }

    // 2.x: GET /global/health is the web page, whatever the credentials
    if (p === "/global/health") return page();
    if (p === "/api/info") {
      const status = fake.infoAnswers.shift() ?? 200;
      if (status !== 200) return json({ code: "service_starting" }, status);
      return json({ version: "2.5.1", pid: 4242, urls: [], paths: { tmp: "/tmp" } });
    }
    if (p === "/api/event") return sseResponse(opts.frames ?? "");
    if (p === "/api/session" && method === "POST") {
      const dir = (body as { location?: { directory?: string } }).location?.directory ?? "/server/cwd";
      return json({ data: sessionInfo("ses_created", dir) });
    }
    if (p === "/api/session") return json({ data: [sessionInfo(PARENT, "/work")] });
    if (p === `/api/session/${PARENT}/fork`) {
      const before = (body as { before?: string }).before;
      if (before && !MESSAGES.includes(before)) return json({ _tag: "MessageNotFoundError", message: "Message not found" }, 404);
      const boundary = before ? { type: "before", messageID: before } : { type: "through", messageID: MESSAGES[MESSAGES.length - 1] };
      return json({ data: sessionInfo("ses_fork", "/work", { sessionID: PARENT, boundary: opts.forkBoundary ?? boundary }) });
    }
    if (p === `/api/session/${PARENT}/synthetic` || p === "/api/session/ses_created/synthetic") {
      if (opts.synthetic) return opts.synthetic;
      if ((body as { resume?: boolean }).resume !== false) fake.turns++;
      fake.inbox.push((body as { text: string }).text);
      return json({ data: { id: "msg_inbox1", sessionID: "ses_created", type: "synthetic", delivery: "steer", payload: body, time: { created: 1 } } });
    }
    if (/^\/api\/session\/[^/]+\/prompt$/.test(p)) {
      fake.turns++;
      return json({ data: { id: "msg_user" } });
    }
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
  return fake;
}

function fakeChild() {
  const child = new EventEmitter() as any;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.kill = () => {
    if (child.exitCode === null) child.exitCode = 0;
    return true;
  };
  return child;
}

const once = (emitter: EventEmitter, event: string, timeoutMs = 15_000): Promise<unknown[]> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for "${event}"`)), timeoutMs);
    emitter.once(event, (...args) => {
      clearTimeout(timer);
      resolve(args);
    });
  });

/** Start a sidecar against a fake of `kind`: the env codecast gave the child decides the fake's password. */
async function start(kind: Kind, fakeOpts: Parameters<typeof makeFake>[1] = {}, serverOpts: { healthTimeoutMs?: number; announce?: string } = {}) {
  const fake = makeFake(kind, fakeOpts);
  const child = fakeChild();
  const logs: string[] = [];
  let env: Record<string, string | undefined> = {};
  const server = new OpencodeServer({
    log: (m) => logs.push(m),
    spawnFn: ((_bin: string, _args: string[], o: any) => {
      env = o.env;
      fake.password = () => env.OPENCODE_SERVER_PASSWORD ?? "";
      return child;
    }) as any,
    fetchImpl: fake.fetchImpl,
    healthTimeoutMs: serverOpts.healthTimeoutMs ?? 10_000,
    idleTimeoutMs: 0,
  });
  server.on("error", () => {});
  const settled = Promise.race([once(server, "ready"), once(server, "error")]);
  server.start();
  child.stdout.write(`${serverOpts.announce ?? "server listening on http://127.0.0.1:45999"}\n`);
  await settled;
  return { server, fake, child, logs, env: () => env };
}

describe("which API a started server speaks is asked of the server", () => {
  test("a 1.x server answers /global/health and is driven with the 1.x routes", async () => {
    const { server, fake } = await start("v1");
    expect(server.running).toBe(true);
    expect(server.apiVersion).toBe("v1");
    expect(fake.calls.some((c) => c.path === "/api/info")).toBe(false);
    server.stop();
  });

  test("a 2.x server answers /api/info while /global/health is its web page, and is driven with the /api routes", async () => {
    const { server, fake } = await start("v2");
    expect(server.running).toBe(true);
    expect(server.apiVersion).toBe("v2");
    expect(fake.calls.map((c) => c.path)).toContain("/api/info");
    server.stop();
  });

  test("a 2.x server still booting (503 on /api/info) is waited for, not taken for neither", async () => {
    const { server, fake } = await start("v2", { info: [503, 503] });
    expect(server.apiVersion).toBe("v2");
    expect(fake.calls.filter((c) => c.path === "/api/info").length).toBe(3);
    server.stop();
  });

  test("it is asked once per started server, not per call", async () => {
    const { server, fake } = await start("v2");
    const asked = () => fake.calls.filter((c) => c.path === "/api/info" || c.path === "/global/health").length;
    const before = asked();
    await server.listSessions();
    await server.fork(PARENT, { messageID: "msg_m4" });
    await server.createSession({}, { directory: "/work" });
    expect(asked()).toBe(before);
    server.stop();
  });

  test("a server that answers neither is reported with what each route said, killed, and never used", async () => {
    const fake = makeFake("neither");
    const child = fakeChild();
    let pw = "";
    fake.password = () => pw;
    const server = new OpencodeServer({
      log: () => {},
      spawnFn: ((_b: string, _a: string[], o: any) => { pw = o.env.OPENCODE_SERVER_PASSWORD; return child; }) as any,
      fetchImpl: fake.fetchImpl,
      healthTimeoutMs: 400,
      idleTimeoutMs: 0,
    });
    const errored = once(server, "error");
    server.start();
    child.stdout.write("server listening on http://127.0.0.1:45999\n");
    const [e] = await errored;
    expect((e as Error).message).toContain("health check timed out");
    expect((e as Error).message).toContain("neither the 1.x nor the 2.x API");
    expect((e as Error).message).toContain("/api/info 404");
    expect(server.running).toBe(false);
    expect(server.apiVersion).toBeNull();
    expect(child.exitCode).not.toBeNull();
    await expect(server.listSessions()).rejects.toThrow("not ready");
    server.stop();
  });

  test("the 2.x announce line is read, and the port with it", () => {
    expect(parseListeningPort("server listening on http://127.0.0.1:41968")).toBe(41968);
    expect(parseListeningPort("server password abc")).toBeNull();
  });
});

describe("authentication on 2.x", () => {
  test("the password goes to both names OpenCode 2.x reads, so an OPENCODE_PASSWORD of the login shell cannot win", async () => {
    const prior = process.env.OPENCODE_PASSWORD;
    process.env.OPENCODE_PASSWORD = "from-the-login-shell";
    try {
      const { server, env } = await start("v2");
      expect(env().OPENCODE_PASSWORD).toBe(env().OPENCODE_SERVER_PASSWORD!);
      expect(env().OPENCODE_PASSWORD).not.toBe("from-the-login-shell");
      expect(server.running).toBe(true);
      server.stop();
    } finally {
      if (prior === undefined) delete process.env.OPENCODE_PASSWORD;
      else process.env.OPENCODE_PASSWORD = prior;
    }
  });

  test("every request carries it, and it is in no log line and no error", async () => {
    const { server, fake, logs, env } = await start("v2", { synthetic: json({ _tag: "UnauthorizedError", message: "no" }, 401) });
    await server.listSessions();
    const err = await server.appendUserMessage("ses_created", "hello").then(() => "", (e) => String(e.message));
    const expected = `Basic ${Buffer.from(`opencode:${env().OPENCODE_SERVER_PASSWORD}`).toString("base64")}`;
    expect(fake.calls.every((c) => c.headers.authorization === expected)).toBe(true);
    expect(err).toContain("401");
    expect([...logs, err].join("\n")).not.toContain(env().OPENCODE_SERVER_PASSWORD!);
    server.stop();
  });
});

describe("fork on 2.x cuts where the person chose", () => {
  // The person picks m3. convex forks at the message AFTER it (conversations.ts, opencodeForkMessageId = m4) because
  // both dialects keep everything strictly before the id: 1.x's messageID, 2.x's before.
  test("`before` is sent for a cut, and the fork's own record says the cut is before that message", async () => {
    const { server, fake } = await start("v2");
    const forked = await server.fork(PARENT, { messageID: "msg_m4" });
    const call = fake.calls.find((c) => c.path === `/api/session/${PARENT}/fork`)!;
    expect(call.method).toBe("POST");
    expect(call.body).toEqual({ before: "msg_m4" });
    expect(forked).toMatchObject({ id: "ses_fork", parentID: PARENT, directory: "/work" });
    server.stop();
  });

  test("at the tip nothing is sent and the fork is through the newest message", async () => {
    const { server, fake } = await start("v2");
    await server.fork(PARENT);
    expect(fake.calls.find((c) => c.path === `/api/session/${PARENT}/fork`)!.body).toEqual({});
    server.stop();
  });

  test("both dialects keep the same messages for the same id: m1..m3 when m4 is the cut", async () => {
    const kept = async (kind: "v1" | "v2") => {
      const { server, fake } = await start(kind);
      const forked = await server.fork(PARENT, { messageID: "msg_m4" });
      server.stop();
      const body = fake.calls.find((c) => c.path.endsWith("/fork"))!.body as { messageID?: string; before?: string };
      const cut = body.before ?? body.messageID;
      // 2.x: the projector keeps `seq < boundary.seq`. 1.x: ids that sort below messageID.
      return { cut, forked, keptParent: MESSAGES.filter((id) => id < cut!) };
    };
    const v1 = await kept("v1");
    const v2 = await kept("v2");
    expect(v1.cut).toBe("msg_m4");
    expect(v2.cut).toBe("msg_m4");
    expect(v1.keptParent).toEqual(["msg_m1", "msg_m2", "msg_m3"]);
    expect(v2.keptParent).toEqual(v1.keptParent);
  });

  test("a fork that was cut anywhere else is refused, never handed back as the person's fork", async () => {
    for (const boundary of [{ type: "through", messageID: "msg_m4" }, { type: "before", messageID: "msg_m5" }]) {
      const { server } = await start("v2", { forkBoundary: boundary });
      const err = await server.fork(PARENT, { messageID: "msg_m4" }).catch((e) => e);
      expect(err).toBeInstanceOf(OpencodeUnsupportedError);
      expect(String(err.message)).toContain("OpenCode 2.x");
      server.stop();
    }
    const { server } = await start("v2", { forkBoundary: { type: "before", messageID: "msg_m1" } });
    await expect(server.fork(PARENT)).rejects.toThrow("OpenCode 2.x");
    server.stop();
  });

  test("a message the parent does not hold (a compaction summary or a failed banner codecast has an id for) is a clear refusal, and nothing else is created", async () => {
    const { server, fake } = await start("v2");
    const err = await server.fork(PARENT, { messageID: "msg_gone" }).catch((e) => e);
    expect(err).toBeInstanceOf(OpencodeUnsupportedError);
    expect(String(err.message)).toContain("OpenCode 2.x does not know message msg_gone");
    expect(String(err.message)).toContain("404");
    // the only thing asked of the server was the fork: no session was made and nothing was seeded, so the caller can rebuild cleanly
    expect(fake.calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual([`/api/session/${PARENT}/fork`]);
    expect(fake.inbox).toEqual([]);
    server.stop();
  });

  test("a 404 that is not about a message (the whole fork route) keeps its own text", async () => {
    const { server } = await start("v2");
    const err = await server.fork("ses_missing", {}).catch((e) => e);
    expect(err).not.toBeInstanceOf(OpencodeUnsupportedError);
    expect(String(err.message)).toContain("404");
    server.stop();
  });

  test("a fork into another directory is refused in words that name OpenCode 2.x (it has no such route)", async () => {
    const { server, fake } = await start("v2");
    await expect(server.fork(PARENT, { messageID: "msg_m4", directory: "/elsewhere" })).rejects.toThrow("OpenCode 2.x");
    expect(fake.calls.some((c) => c.path.endsWith("/fork"))).toBe(false);
    server.stop();
  });

  test("the copied messages have new ids, and nothing here depends on them: the fork is the id, the cut and the parent", async () => {
    // 2.x names the copies `<event id>_<seq>` (projector.ts forkedID), 1.x re-mints them. The daemon's baseline
    // for the copied history is a COUNT of the fork's messages (seedOpencodeForkSyncBaseline), never an id compare.
    const { server } = await start("v2");
    const forked = await server.fork(PARENT, { messageID: "msg_m4" });
    expect(Object.keys(forked).sort()).toEqual(["directory", "id", "parentID", "projectID", "title"]);
    server.stop();
  });
});

describe("rebuilding a conversation as a 2.x session starts no model turn", () => {
  test("the session is made in the directory, and the history is one synthetic inbox item with resume false", async () => {
    const { server, fake } = await start("v2");
    const created = await server.createSession({ title: "Rebuilt" }, { directory: "/tmp/my project" });
    expect(created).toMatchObject({ id: "ses_created", directory: "/tmp/my project" });
    const create = fake.calls.find((c) => c.path === "/api/session" && c.method === "POST")!;
    expect(create.body).toEqual({ title: "Rebuilt", location: { directory: "/tmp/my project" } });
    // the body's location is what places the session: the create route does not read the directory header
    expect(create.headers["x-opencode-directory"]).toBeUndefined();

    const text = "[Codecast import] the whole history";
    const appended = await server.appendUserMessage("ses_created", text, { directory: "/tmp/my project" });
    expect(appended.info.id).toBe("msg_inbox1");
    const seeded = fake.calls.find((c) => c.path === "/api/session/ses_created/synthetic")!;
    expect(seeded.body).toMatchObject({ text, resume: false });
    expect(seeded.body).not.toHaveProperty("noReply");
    expect(seeded.headers["x-opencode-directory"]).toBeUndefined();
    // what the fake would count as a turn: a resume that is not false, or a prompt
    expect(fake.turns).toBe(0);
    expect(fake.inbox).toEqual([text]);
    server.stop();
  });

  test("a server that refuses the import is an error, not a rebuilt session", async () => {
    const { server } = await start("v2", { synthetic: json({ _tag: "NotFoundError" }, 404) });
    await expect(server.appendUserMessage("ses_created", "x")).rejects.toThrow("404");
    server.stop();
  });

  test("an answer without an item id is refused in words that name OpenCode 2.x", async () => {
    const { server } = await start("v2", { synthetic: json({ data: {} }) });
    await expect(server.appendUserMessage("ses_created", "x")).rejects.toThrow("OpenCode 2.x");
    server.stop();
  });

  test("1.x still seeds with a noReply message, in the directory, and starts no turn", async () => {
    const { server, fake } = await start("v1");
    await server.createSession({ title: "Rebuilt" }, { directory: "/work" });
    await server.appendUserMessage("ses_created", "history", { directory: "/work" });
    const msg = fake.calls.find((c) => c.path.includes("/message"))!;
    expect(msg.path).toBe("/session/ses_created/message?directory=%2Fwork");
    expect(msg.body).toEqual({ noReply: true, parts: [{ type: "text", text: "history" }] });
    expect(fake.turns).toBe(0);
    server.stop();
  });
});

describe("events to work state", () => {
  const ev = (type: string, data: Record<string, unknown>) => ({ id: "evt_1", created: 1, type, data });

  test("2.x: working, idle and failed come out as 1.x's do (a failed turn is idle, like session.error)", () => {
    const state = (type: string, data: Record<string, unknown> = { sessionID: "ses_a" }) => mapOpencodeEventV2(ev(type, data))!.workState;
    expect(state("session.execution.started")).toBe("working");
    expect(state("session.execution.succeeded")).toBe("idle");
    expect(state("session.execution.failed", { sessionID: "ses_a", error: { type: "provider.go-limit", message: "x" } })).toBe("idle");
    expect(state("session.execution.interrupted", { sessionID: "ses_a", reason: "user" })).toBe("idle");
    expect(mapOpencodeEvent({ type: "session.error", properties: { sessionID: "ses_a" } })!.workState).toBe("idle");
    expect(state("permission.asked", { sessionID: "ses_a", action: "bash", resources: [] })).toBe("permission_blocked");
    expect(state("permission.replied", { sessionID: "ses_a", requestID: "per_1", reply: "once" })).toBe("working");
    expect(mapOpencodeEventV2(ev("session.execution.started", { sessionID: "ses_a" }))!.sessionId).toBe("ses_a");
  });

  test("2.x: the deprecated status and idle events still map if a build sends them", () => {
    expect(mapOpencodeEventV2(ev("session.status", { sessionID: "ses_a", status: { type: "busy" } }))!.workState).toBe("working");
    expect(mapOpencodeEventV2(ev("session.status", { sessionID: "ses_a", status: { type: "retry", attempt: 1 } }))!.workState).toBe("working");
    expect(mapOpencodeEventV2(ev("session.status", { sessionID: "ses_a", status: { type: "idle" } }))!.workState).toBe("idle");
    expect(mapOpencodeEventV2(ev("session.idle", { sessionID: "ses_a" }))!.workState).toBe("idle");
  });

  test("an unknown or malformed event does nothing: no work state, no throw", () => {
    for (const type of ["session.retry.scheduled", "session.text.delta", "server.connected", "form.created", "installation.updated", "never.heard.of.it"]) {
      expect(mapOpencodeEventV2(ev(type, { sessionID: "ses_a" }))!.workState).toBeUndefined();
    }
    expect(mapOpencodeEventV2({ type: "session.execution.started" })!.workState).toBe("working");
    expect(mapOpencodeEventV2({ type: "session.execution.started" })!.sessionId).toBeUndefined();
    expect(mapOpencodeEventV2({ type: "session.status", data: { sessionID: "s", status: { type: "mystery" } } })!.workState).toBeUndefined();
    expect(mapOpencodeEventV2({ type: 5 } as never)).toBeNull();
    expect(mapOpencodeEventV2(null as never)).toBeNull();
  });

  test("a 1.x event shape is not read as a 2.x one (and the other way round): each dialect reads its own field", () => {
    expect(mapOpencodeEventV2({ type: "session.error", properties: { sessionID: "ses_a" } })!.workState).toBeUndefined();
    expect(mapOpencodeEvent({ type: "session.execution.started", properties: {}, data: { sessionID: "ses_a" } } as never)!.workState).toBeUndefined();
  });

  test("a 2.x stream drives the server's workState events, and a frame it does not know is skipped", async () => {
    const frames = [
      `data: ${JSON.stringify({ id: "evt_0", created: 1, type: "server.connected", data: { stream: "s1" } })}\n\n`,
      `data: ${JSON.stringify(ev("session.execution.started", { sessionID: "ses_a" }))}\n\n`,
      `data: ${JSON.stringify(ev("session.text.delta", { sessionID: "ses_a", delta: "hi" }))}\n\n`,
      `data: not json\n\n`,
      `data: ${JSON.stringify(ev("session.execution.failed", { sessionID: "ses_a", error: { type: "x", message: "y" } }))}\n\n`,
    ].join("");
    const fake = makeFake("v2", { frames });
    const child = fakeChild();
    const states: [string, string][] = [];
    const server = new OpencodeServer({
      log: () => {},
      spawnFn: ((_b: string, _a: string[], o: any) => { fake.password = () => o.env.OPENCODE_SERVER_PASSWORD; return child; }) as any,
      fetchImpl: fake.fetchImpl,
      healthTimeoutMs: 10_000,
      idleTimeoutMs: 0,
    });
    server.on("workState", (sid: string, state: string) => states.push([sid, state]));
    const idle = new Promise<void>((resolve) => server.on("workState", (_s: string, st: string) => st === "idle" && resolve()));
    server.start();
    child.stdout.write("server listening on http://127.0.0.1:45999\n");
    await idle;
    expect(states).toEqual([["ses_a", "working"], ["ses_a", "idle"]]);
    expect(fake.calls.some((c) => c.path === "/api/event")).toBe(true);
    expect(fake.calls.some((c) => c.path === "/event")).toBe(false);
    server.stop();
  });
});
