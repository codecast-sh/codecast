// runLocal end to end on this machine's paths: the per-Mac opt-in file, a
// real HTTP gate (a fake codecast server answering /cli/imsg/*), and the
// fixture archive on a temp Messages socket. The session id reaches the
// server on every call, a refusal there reads nothing, and Messages off is
// a refusal that names `cast imsg enable`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildFixture } from "@platform/imsg/messages/fixture";
import { localBackend, type MessagesBackend } from "@platform/imsg/messages";
import { serveMessages, type MessagesService } from "@platform/imsg/service";
import { isolateCodecastDir } from "../test-helpers/codecastDir.js";
import { writeImsgSettings } from "./settings.js";
import { fileLedger, runLocal } from "./run.js";
import { ensureImsgWriteToken, imsgWriteTokenPath } from "./writeToken.js";

const home = isolateCodecastDir("cast-imsg-run-");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-imsg-run-msgs-"));
process.env.IMSG_MESSAGES_DIR = dir;
process.env.IMSG_ADDRESSBOOK_DIR = path.join(dir, "none");
const socketPath = path.join(dir, "s.sock");

let service: MessagesService;
let server: ReturnType<typeof Bun.serve>;
const hits: Array<{ path: string; body: any }> = [];
let refuse: string | null = null;
const sent: unknown[] = [];

beforeAll(() => {
  buildFixture(dir);
  const backend: MessagesBackend = { ...localBackend(), send: async (_t, body) => void sent.push(body) };
  // As the helper runs it: sends only for the holder of the starter's token.
  service = serveMessages({ socketPath, backend, writeToken: ensureImsgWriteToken() });
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json();
      const p = new URL(req.url).pathname;
      hits.push({ path: p, body: structuredClone(body) });
      if (refuse) return Response.json({ error: refuse, code: "NOT_PRIVATE" });
      if (p === "/cli/imsg/access") return Response.json({ ok: true });
      if (p === "/cli/imsg/send") return Response.json(body.approval ? { approved: body.approval, key: `k-${body.approval}` } : { needs_approval: "sd-9", message: "needs sd-9" });
      return Response.json({ error: "no route" }, { status: 404 });
    },
  });
});
afterAll(() => {
  service.stop();
  server.stop(true);
  home.restore();
});

const endpoint = () => ({ getCliEndpoint: () => ({ siteUrl: `http://127.0.0.1:${server.port}`, apiToken: "tok" }) });
// The peer check is socket.test.ts's; the in-process service passes it here.
const anyPeer = { peerPid: () => ({ pid: process.pid }), verifyPeer: () => null };
const opts = (session: string | null = "s1") => ({ endpoint: endpoint(), session, socketPath, ledger: fileLedger(path.join(home.dir, "sent")), ...anyPeer });

describe.if(process.platform === "darwin")("runLocal", () => {
  test("a shell in no session is refused before the server is asked", async () => {
    hits.length = 0;
    await expect(runLocal("ls", {}, opts(null))).rejects.toThrow("in none");
    expect(hits).toEqual([]);
  });

  test("Messages off on this Mac is a refusal naming cast imsg enable", async () => {
    await expect(runLocal("ls", {}, opts())).rejects.toThrow("cast imsg enable");
  });

  test("on: the server sees the session, then the archive answers", async () => {
    writeImsgSettings({ enabled: true, enabledAt: 1 });
    hits.length = 0;
    const res = await runLocal("read", { who: "10" }, opts());
    expect(hits).toEqual([{ path: "/cli/imsg/access", body: { api_token: "tok", session_id: "s1" } }]);
    expect(res.messages.length).toBeGreaterThan(2);
  });

  test("a server refusal reads nothing and says why", async () => {
    refuse = "Your team can read this session. Messages may enter only a session nobody but you can read";
    try {
      await expect(runLocal("unread", {}, opts())).rejects.toThrow("Your team can read this session.");
    } finally {
      refuse = null;
    }
  });

  test("send: asks first, then sends once under the approved key", async () => {
    sent.length = 0;
    hits.length = 0;
    const first = await runLocal("send", { who: "10", text: "hi" }, opts());
    expect(first.needs_approval).toBe("sd-9");
    expect(hits.map((h) => h.path)).toEqual(["/cli/imsg/access", "/cli/imsg/send"]);
    expect(hits[1]!.body).toMatchObject({ session_id: "s1", to: "+15551230001", text: "hi" });
    const o = opts();
    expect(await runLocal("send", { who: "10", text: "hi", approval: "sd-9" }, o)).toEqual({ sent: true, to: "+15551230001", approval: "sd-9" });
    await expect(runLocal("send", { who: "10", text: "hi", approval: "sd-9" }, o)).rejects.toThrow("already used");
    expect(sent).toEqual([{ text: "hi" }]);
  });

  test("without the starter's write token the service reads but never sends", async () => {
    sent.length = 0;
    const token = fs.readFileSync(imsgWriteTokenPath(), "utf-8");
    fs.rmSync(imsgWriteTokenPath());
    try {
      expect((await runLocal("ls", {}, opts())).chats.length).toBeGreaterThan(0);
      await expect(runLocal("send", { who: "10", text: "sneaky", approval: "sd-10" }, opts())).rejects.toThrow("sends only for the app that runs it");
      expect(sent).toEqual([]);
    } finally {
      fs.writeFileSync(imsgWriteTokenPath(), token, { mode: 0o600 });
    }
  });
});
