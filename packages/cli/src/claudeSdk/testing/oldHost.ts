// A Claude SDK host as versions before 1.1.766 ran it, for tests of what a daemon on newer code keeps of it: it speaks
// the host protocol, and when its session ends it deletes its spec and state, held machine or not. Run as
// `bun oldHost.ts _claude-sdk-host <spec.json>`, so the daemon recognises the process as the host of that spec. The
// session ends on a stop request or on SIGUSR2 (Claude exiting by itself); a send is acknowledged and ends a turn.
// While a file `<spec>.mute` exists it answers nothing, as a host too loaded to reply.

import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { sdkHostPaths, writeFileAtomic } from "../paths.js";
import { encodeFrame, frameReader, type ClientFrame, type HostFrame, type SdkHostState } from "../protocol.js";

const specPath = process.argv[3]!;
const spec = JSON.parse(fs.readFileSync(specPath, "utf-8")) as { sessionId: string; conversationId?: string };
const paths = sdkHostPaths(spec.sessionId, path.dirname(specPath));
const clients = new Set<net.Socket>();
let state: SdkHostState = {
  sessionId: spec.sessionId,
  claudeSessionId: spec.sessionId,
  conversationId: spec.conversationId ?? null,
  pid: process.pid,
  status: "idle",
  init: { version: "2.1.300" } as SdkHostState["init"],
  pending: [],
  lastError: null,
  activity: { status: "idle", ts: Math.floor(Date.now() / 1000), sessionBoundary: true },
  startedAt: Date.now(),
};
const persist = () => writeFileAtomic(paths.state, JSON.stringify(state));
const broadcast = (frame: HostFrame) => { for (const c of clients) if (!c.destroyed) c.write(encodeFrame(frame)); };
const changed = (next: Partial<SdkHostState>) => {
  state = { ...state, ...next };
  persist();
  broadcast({ type: "state", state });
};
let turns = 0;

let ending = false;
function end(reason: string): void {
  if (ending) return;
  ending = true;
  console.log(`claude exited: ${reason}`);
  changed({ status: "stopped", exitReason: reason });
  broadcast({ type: "exit", reason });
  setTimeout(() => {
    for (const c of clients) c.end();
    server.close();
    fs.rmSync(paths.socket, { force: true });
    fs.rmSync(paths.spec, { force: true });
    fs.rmSync(paths.plist, { force: true });
    fs.rmSync(paths.state, { force: true });
    process.exit(0);
  }, 200);
}

const server = net.createServer((socket) => {
  clients.add(socket);
  socket.on("close", () => clients.delete(socket));
  socket.on("error", () => clients.delete(socket));
  socket.on("data", frameReader<ClientFrame>((frame) => {
    if (fs.existsSync(`${specPath}.mute`)) return;
    const reply = (ok = true, data?: unknown) => { if ((frame as { id?: string }).id) socket.write(encodeFrame({ type: "reply", id: (frame as { id: string }).id, ok, ...(data === undefined ? {} : { data }) })); };
    switch (frame.op) {
      case "hello":
        socket.write(encodeFrame({ type: "state", state }));
        return reply();
      case "send": {
        turns++;
        reply(true, { uuid: frame.uuid ?? `u${turns}` });
        const now = Math.floor(Date.now() / 1000);
        changed({ status: "working", activity: { status: "thinking", ts: now } });
        setTimeout(() => changed({ status: "idle", activity: { status: "idle", ts: now, turnCompletedAt: now, message: `turn ${turns}` } }), 50);
        return;
      }
      case "stop":
        reply();
        return end("stopped");
      default:
        return reply();
    }
  }));
});
server.listen(paths.socket, () => {
  persist();
  console.log(`old host ${process.pid} up for ${spec.sessionId}`);
});
process.on("SIGUSR2", () => end("claude exited"));
process.on("SIGTERM", () => end("stopped"));
