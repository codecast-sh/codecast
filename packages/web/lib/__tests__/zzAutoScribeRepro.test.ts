import { afterAll, expect, mock, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { ConnectionState } from "livekit-client";
import { replaceGlobals } from "../../test-helpers/globals";
import { useInboxStore } from "../../store/inboxStore";

const realLivekit = { ...await import("livekit-client") };
afterAll(() => { mock.module("livekit-client", () => realLivekit); });
class FakeRoom {
  static made: FakeRoom[] = [];
  state: ConnectionState = ConnectionState.Disconnected;
  private handlers = new Map<string, Array<(...args: any[]) => void>>();
  remoteParticipants = new Map<string, any>();
  localParticipant = {
    identity: "me", name: "Me", metadata: undefined as string | undefined,
    setMicrophoneEnabled: async () => {},
    publishTrack: async (t: any) => ({ muted: false, track: t, mute: async () => {} }),
    getTrackPublication: () => undefined,
  };
  constructor() { FakeRoom.made.push(this); }
  on(event: string, cb: (...args: any[]) => void) { const l = this.handlers.get(event) ?? []; l.push(cb); this.handlers.set(event, l); return this; }
  off() { return this; }
  emit(event: string, ...args: any[]) { for (const cb of this.handlers.get(event) ?? []) cb(...args); }
  removeAllListeners() { this.handlers.clear(); return this; }
  async connect() { this.state = ConnectionState.Connected; }
  async disconnect() { this.state = ConnectionState.Disconnected; }
}
mock.module("livekit-client", () => ({ ...realLivekit, Room: FakeRoom }));

const callManager = await import("../calls/callManager");
const restoreDocument = replaceGlobals({ document: {
  createElement: () => ({ style: {}, dataset: {} as any, appendChild() {}, remove() {} }),
  body: { appendChild() {} },
} });
afterAll(restoreDocument);

const mutations: string[] = [];
const convex = {
  mutation: async (fn: any, args: any) => {
    const name = getFunctionName(fn);
    mutations.push(name);
    if (name.endsWith("heartbeat")) return { ok: true };
    if (name === "transcripts:start") return { transcript_id: "t1", existing: true, role: "scribe", elapsed_ms: 0 };
    return { room_key: args?.room_key };
  },
  action: async () => ({ url: "wss://sfu.example", token: "tok" }),
  query: async () => ({}),
};
const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

test("a deliberate join then autoScribe sends transcripts.start", async () => {
  callManager.bindConvex(convex as any);
  await callManager.joinCall("dm:me:them", { intent: "deliberate" });
  await settle();
  console.log("phase", useInboxStore.getState().call.phase, "deliberate", callManager.isDeliberateRoom("dm:me:them"));
  callManager.autoScribe("dm:me:them");
  await settle();
  console.log(mutations);
  expect(mutations).toContain("transcripts:start");
  await callManager.leaveCall();
});
