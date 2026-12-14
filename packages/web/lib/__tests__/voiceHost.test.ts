import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  getDesktopWindowRole,
  hasVoiceHost,
  installWindowRoleTracker,
  isRoomAnnouncer,
  isVoiceHost,
  sendVoiceCommand,
  voiceHostElsewhere,
} from "../desktop";
import {
  applyVoiceMirror,
  getWalkieStatus,
  observeWalkie,
  onHostExpand,
  refreshWalkie,
  runVoiceCommand,
  startBurst,
  walkieCallState,
} from "../calls/walkie";
import { joinCall, runCallCommand } from "../calls/callManager";
import { bindPrewarmConvex, prewarmBelongsHere, prewarmRoom, prewarmedRoomKey, releasePrewarm } from "../calls/roomPrewarm";
import { expandCall, focusExistingHuddle } from "../calls/huddleWindow";
import { deriveFaceRow, faceRowInputFrom, faceRowInputSig } from "../faces/faceRow";
import { walkieDoorOpen } from "../calls/walkieDoor";
import { useInboxStore } from "../../store/inboxStore";

// ONE MICROPHONE, MANY WINDOWS.
//
// On a desktop with a voice host, the call panel window is persistent and is
// the only renderer that ever joins a room: the walkie's ear, the burst and
// the call all live there, so a burst becoming a call is that window changing
// shape and never a second window joining and evicting the first. Every other
// window is a remote — it sends its gestures there and draws the mirror the
// host sends back. These pin the two sides of that arrangement as the web
// layer sees them: the bridge, the door, the engine as a remote, and the host
// carrying a command out.

const original = (globalThis as any).window;

type Shell = {
  /** Push a window role, the way the shell does. */
  role: (r: any) => void;
  commands: Array<[string, unknown[]]>;
  shown: number;
  bridge: Record<string, unknown>;
};

// The role tracker installs once per module and keeps the first bridge's
// callback, exactly as it does in the app; every shell below pushes through
// that one callback, while the verbs are read off whichever bridge is current.
let roleCb: ((r: any) => void) | null = null;

/** A shell that has a voice host, as the renderer sees it through the bridge. */
function shell(over: { host?: boolean; takes?: boolean } = {}): Shell {
  const s: Shell = { role: (r) => roleCb?.(r), commands: [], shown: 0, bridge: {} };
  s.bridge = {
    isCallPanelWindow: !!over.host,
    voiceHostReady: () => {},
    onWindowRole: (cb: any) => {
      roleCb = cb;
    },
    voiceCommand: async (cmd: string, args: unknown[]) => {
      s.commands.push([cmd, args]);
      return over.takes !== false;
    },
    showCallPanel: async () => {
      s.shown += 1;
      return true;
    },
    reportWindowState: () => {},
  };
  (globalThis as any).window = { __CODECAST_ELECTRON__: s.bridge, addEventListener: () => {}, removeEventListener: () => {} };
  installWindowRoleTracker();
  return s;
}

const ROLE = { leader: true, appFocused: true, anyInCall: false, peopleWindow: false, callPanel: false, facesOverlay: false };

beforeEach(() => {
  useInboxStore.getState().setCallState({ roomKey: null, phase: "idle", muted: true });
});

afterEach(() => {
  // Module state outlives this file under `bun test`: the role, the mirror,
  // the store's call slice and the engine's status are all shared with
  // whatever runs next, so each test hands back an app with no shell, no
  // host, no call and a blank walkie.
  useInboxStore.getState().setCallState({ roomKey: null, phase: "idle", muted: true });
  roleCb?.({ ...ROLE });
  (globalThis as any).window = {};
  applyVoiceMirror({
    walkie: { sending: null, incoming: null, liveRoom: null, unavailable: "not-ready", canReply: false, asr: "live", error: null },
    call: { roomKey: null, phase: "idle", muted: true, micDenied: false, camera: false },
  });
  (globalThis as any).window = original;
});

describe("the bridge: who is the host, and whether one exists", () => {
  it("a browser has no host and is nobody's remote", () => {
    (globalThis as any).window = {};
    expect(isVoiceHost()).toBe(false);
    expect(hasVoiceHost()).toBe(false);
    expect(voiceHostElsewhere()).toBe(false);
  });

  it("the call panel window on a shell with the host verb IS the host", () => {
    shell({ host: true });
    expect(isVoiceHost()).toBe(true);
    expect(hasVoiceHost()).toBe(true);
    expect(voiceHostElsewhere()).toBe(false);
  });

  it("every other window learns of the host from the role push, and becomes a remote", () => {
    const s = shell();
    expect(hasVoiceHost()).toBe(false);
    s.role({ ...ROLE, voiceWindow: true });
    expect(getDesktopWindowRole().voiceWindow).toBe(true);
    expect(hasVoiceHost()).toBe(true);
    expect(voiceHostElsewhere()).toBe(true);
    // A shell that never mentions it (an older build) means "no host", never
    // undefined — and every window keeps its own microphone as before.
    s.role({ ...ROLE });
    expect(hasVoiceHost()).toBe(false);
    expect(voiceHostElsewhere()).toBe(false);
  });

  it("a command is taken or it is not, and the caller is told which", async () => {
    const s = shell();
    expect(await sendVoiceCommand("startBurst", ["c", "dm:a:b"])).toBe(true);
    expect(s.commands).toEqual([["startBurst", ["c", "dm:a:b"]]]);
    (globalThis as any).window = {};
    expect(await sendVoiceCommand("startBurst", ["c", "dm:a:b"])).toBe(false);
  });
});

describe("who sounds the room: the host, whichever window has focus", () => {
  // The shell makes the focused window leader. Clicking into the call window
  // to read its thread made it leader, the main window stood down, and the
  // call window never played the agent's chime: nobody did.
  it("the host sounds the room even when another window leads", () => {
    const s = shell({ host: true });
    s.role({ ...ROLE, leader: false, voiceWindow: true });
    expect(isRoomAnnouncer()).toBe(true);
  });

  it("a window beside the host stays quiet even as leader", () => {
    const s = shell();
    s.role({ ...ROLE, leader: true, voiceWindow: true });
    expect(isRoomAnnouncer()).toBe(false);
  });

  it("with no host, the leader sounds it", () => {
    const s = shell();
    s.role({ ...ROLE, leader: true });
    expect(isRoomAnnouncer()).toBe(true);
    s.role({ ...ROLE, leader: false });
    expect(isRoomAnnouncer()).toBe(false);
  });
});

describe("the door: the host hears for the whole app", () => {
  // The leader clause is what keeps one teammate's burst from arriving as
  // several voices, one per window. With a host, the host is the leader and
  // nobody else is — the shell's notification leader (the buddy list, the
  // focused window) keeps the ring and the knock and gives up the walkie.
  const open = { callsOn: true, atMachine: true, snoozed: false, deviceMuted: false, pref: "team", status: "online" };

  it("opens for the leader and shuts for everybody else", () => {
    expect(walkieDoorOpen({ ...open, leader: true })).toBe(true);
    expect(walkieDoorOpen({ ...open, leader: false })).toBe(false);
  });
});

describe("raising the call from another window", () => {
  it("asks the host to expand a call it holds, even one it has not reported as a huddle", async () => {
    // A walkie that became a call: the host holds the room, but the shell's
    // record of "the call panel hosts a room" can lag or miss it, so the
    // shell's show finds nothing to raise and this window's own call slice is
    // idle. The pop out then did nothing at all. The host is always reachable
    // by command, so the expand goes there.
    const s = shell();
    s.role({ ...ROLE, voiceWindow: true });
    applyVoiceMirror({
      walkie: { ...getWalkieStatus(), sending: null, incoming: null, liveRoom: { key: "dm:a:b", mode: "call", since: 1 } },
      call: { roomKey: "dm:a:b", phase: "connected", muted: false, micDenied: false, camera: false },
    });
    expect(await focusExistingHuddle()).toBe(true);
    expect(s.commands).toEqual([["expandCall", []]]);
  });

  it("the host carries the expand out", async () => {
    let expanded = 0;
    onHostExpand(() => expanded++);
    await runVoiceCommand("expandCall", []);
    onHostExpand(null);
    expect(expanded).toBe(1);
  });

  it("an expand from a door showing the call's chat opens the host's stage on its thread", async () => {
    const s = shell();
    s.role({ ...ROLE, voiceWindow: true });
    expect(await expandCall({ thread: true })).toBe(true);
    expect(s.commands).toEqual([["expandCall", ["thread"]]]);
    const { takeCallThreadRequest } = await import("../calls/callStage");
    takeCallThreadRequest();
    let expanded = 0;
    onHostExpand(() => expanded++);
    await runVoiceCommand("expandCall", ["thread"]);
    onHostExpand(null);
    expect(expanded).toBe(1);
    expect(takeCallThreadRequest()).toBe(true);
  });
});

describe("the engine as a remote", () => {
  it("draws the host's status and call facts off the mirror, not its own idle slice", () => {
    const s = shell();
    s.role({ ...ROLE, voiceWindow: true });
    const sending = {
      channelId: "c1",
      roomKey: "dm:a:b",
      clientId: "burst-1",
      messageId: null,
      startedAt: 1,
      live: true,
      heardLive: true,
      openAt: 2,
      transcript: "",
    };
    applyVoiceMirror({
      walkie: { ...getWalkieStatus(), sending, liveRoom: { key: "dm:a:b", mode: "burst", since: 1 } },
      call: { roomKey: "dm:a:b", phase: "connected", muted: false, micDenied: false, camera: false },
    });
    expect(getWalkieStatus().sending?.clientId).toBe("burst-1");
    // This window's own call slice is idle — the host holds the room — and a
    // key reading it would call the burst "dropped".
    expect(useInboxStore.getState().call.phase).toBe("idle");
    expect(walkieCallState()).toEqual({ roomKey: "dm:a:b", phase: "connected", muted: false, micDenied: false, camera: false, speaking: [], cameras: [], guests: null, onOtherDevice: null, left: null });
    // The room another device of mine took from the host reaches this window
    // too, so its face row stops drawing that seat as a call held here.
    applyVoiceMirror({
      walkie: getWalkieStatus(),
      call: { roomKey: null, phase: "idle", muted: true, micDenied: false, camera: false, speaking: [], onOtherDevice: { roomKey: "dm:a:b", at: 5 } },
    });
    expect(walkieCallState().onOtherDevice).toEqual({ roomKey: "dm:a:b", at: 5 });
  });

  it("takes an End pressed in the host's own window as a hang up here, not my seat on another device", () => {
    // End on the float or the stage is the host's leave: the host notes the
    // room left in its own call slice. The server lists my seat for the
    // leave's round trip after the press, and with no call in any window of
    // this machine that seat reads as another device's, so the main window's
    // header drew "on your other device / Move here" for a few seconds.
    const s = shell();
    s.role({ ...ROLE, voiceWindow: true });
    const at = Date.now();
    applyVoiceMirror({
      walkie: { ...getWalkieStatus(), sending: null, incoming: null, liveRoom: null },
      call: { roomKey: null, phase: "idle", muted: true, micDenied: false, camera: false, speaking: [], left: { roomKey: "team:t1", at } },
    });
    expect(useInboxStore.getState().call.left ?? null).toBe(null);
    // MUTATION CHECK: read `left` from this window's own slice and this is null.
    expect(walkieCallState().left).toEqual({ roomKey: "team:t1", at });
    const input = faceRowInputFrom(useInboxStore.getState(), getWalkieStatus(), null, at);
    const row = deriveFaceRow({
      ...input,
      viewer: { id: "me", name: "Me" },
      roster: [{ _id: "me", name: "Me", presence_state: "active" }, { _id: "ann", name: "Ann", presence_state: "active" }] as any,
      liveRooms: [{ room_key: "team:t1", members: [{ user_id: "me" }, { user_id: "ann" }] }] as any,
      occupancy: { "team:t1": [{ user_id: "me" }, { user_id: "ann" }] } as any,
      seatHeldHere: false,
      now: at + 1_000,
    });
    expect(row.card.kind).toBe("none");
    // A press in this window afterwards is newer, and wins over the host's.
    useInboxStore.getState().setCallState({ left: { roomKey: "dm:a:b", at: at + 5 } });
    expect(walkieCallState().left).toEqual({ roomKey: "dm:a:b", at: at + 5 });
    useInboxStore.getState().setCallState({ left: null });
  });

  it("draws the host's cameras and speakers on its face row, and re-derives when they move", () => {
    // The main window's header row is a remote whenever a host exists. Its
    // own call slice has no camera and nobody speaking, ever, and it holds
    // no tracks: the host holds the room. The row must read all of it from
    // the mirror, in the input and in the signature that decides whether the
    // row is derived again. Without the cameras, the header drew every
    // teammate on the call as a photo while the float drew them as video.
    const s = shell();
    s.role({ ...ROLE, voiceWindow: true });
    const walkie = { ...getWalkieStatus(), sending: null, incoming: null, liveRoom: null };
    const mirror = (camera: boolean, speaking: string[], cameras: string[]) =>
      applyVoiceMirror({ walkie, call: { roomKey: "dm:a:b", phase: "connected", muted: false, micDenied: false, camera, speaking, cameras } });
    mirror(false, [], []);
    const before = faceRowInputSig(useInboxStore.getState(), getWalkieStatus(), null, 0);
    mirror(true, ["ann"], ["me", "ann"]);
    expect(useInboxStore.getState().call.camera).toBe(false);
    expect(useInboxStore.getState().call.speaking).toEqual([]);
    // MUTATION CHECK: read camera and speaking from the store's own call
    // slice in faceRowInputFrom and this reads false and [].
    const input = faceRowInputFrom(useInboxStore.getState(), getWalkieStatus(), null, 0);
    expect(input.call).toMatchObject({ phase: "connected", roomKey: "dm:a:b", camera: true, speaking: ["ann"], cameras: ["me", "ann"] });
    expect(faceRowInputSig(useInboxStore.getState(), getWalkieStatus(), null, 0)).not.toBe(before);
    // A camera alone moving (Ann turns hers off) re-derives the row too.
    const withAnn = faceRowInputSig(useInboxStore.getState(), getWalkieStatus(), null, 0);
    mirror(true, ["ann"], ["me"]);
    expect(faceRowInputSig(useInboxStore.getState(), getWalkieStatus(), null, 0)).not.toBe(withAnn);
    mirror(true, ["ann"], ["me", "ann"]);
    // And the model, fed that input: my camera is my face, and Ann's ring is
    // the speaking one.
    const row = deriveFaceRow({
      ...input,
      viewer: { id: "me", name: "Me" },
      roster: [{ _id: "me", name: "Me", presence_state: "active" }, { _id: "ann", name: "Ann", presence_state: "active" }] as any,
      occupancy: { "dm:a:b": [{ user_id: "me" }, { user_id: "ann" }] } as any,
    });
    expect(row.me?.video).toBe("self");
    expect(row.entries.find((e) => e.id === "ann")?.state).toBe("speaking");
    // MUTATION CHECK: read cameras from this window's (empty) tiles and Ann
    // is a photo here while the float shows her video.
    expect(row.entries.find((e) => e.id === "ann")?.video).toBe("remote");
  });

  it("sends a press to the host with a client id, and paints the bubble here first", async () => {
    const s = shell();
    s.role({ ...ROLE, voiceWindow: true });
    applyVoiceMirror({
      walkie: { ...getWalkieStatus(), sending: null, incoming: null, liveRoom: null },
      call: { roomKey: null, phase: "idle", muted: true, micDenied: false, camera: false },
    });
    await startBurst("chan-1", "dm:a:b");
    expect(s.commands.length).toBe(1);
    const [cmd, args] = s.commands[0];
    expect(cmd).toBe("startBurst");
    expect(args.slice(0, 2)).toEqual(["chan-1", "dm:a:b"]);
    const clientId = String(args[2]);
    expect(clientId.length).toBeGreaterThan(0);
    // A voice message is a message, and a message never waits for a round
    // trip to appear: the stub is in THIS window's store under the same id
    // the host will use, so the server row supersedes both.
    const row = (useInboxStore.getState() as any).chatMessages[clientId];
    expect(row?.channel_id).toBe("chan-1");
    expect(row?.voice?.status).toBe("live");
  });

  it("takes its own bubble back when the host ends a burst the server never saw", async () => {
    // A press paints a stub here under the id the host is told to use. A
    // brushed key the host throws away leaves no server row to supersede it,
    // so the stub would sit in the DM forever as a "live" voice message.
    const s = shell();
    s.role({ ...ROLE, voiceWindow: true });
    const idle = { roomKey: null, phase: "idle", muted: true, micDenied: false, camera: false };
    applyVoiceMirror({ walkie: { ...getWalkieStatus(), sending: null, incoming: null, liveRoom: null }, call: idle });
    await startBurst("chan-2", "dm:a:b");
    const clientId = String(s.commands[s.commands.length - 1][1][2]);
    expect((useInboxStore.getState() as any).chatMessages[clientId]?.voice?.status).toBe("live");
    const sending = { channelId: "chan-2", roomKey: "dm:a:b", clientId, messageId: null, startedAt: 1, live: true, heardLive: false, openAt: null, transcript: "" };
    applyVoiceMirror({ walkie: { ...getWalkieStatus(), sending }, call: idle });
    applyVoiceMirror({ walkie: { ...getWalkieStatus(), sending: null }, call: idle });
    // A beat later, not at once: the server row usually lands first.
    expect((useInboxStore.getState() as any).chatMessages[clientId]).toBeDefined();
    await new Promise((r) => setTimeout(r, 2_200));
    expect((useInboxStore.getState() as any).chatMessages[clientId]).toBeUndefined();
  });

  it("does not listen for itself: a report of live bursts changes nothing here", () => {
    const s = shell();
    s.role({ ...ROLE, voiceWindow: true });
    applyVoiceMirror({
      walkie: { ...getWalkieStatus(), sending: null, incoming: null, liveRoom: null },
      call: { roomKey: null, phase: "idle", muted: true, micDenied: false, camera: false },
    });
    observeWalkie({
      bursts: [{ messageId: "m", channelId: "c", roomKey: "dm:a:b", fromUserId: "u", fromName: "Sam", createdAt: Date.now() }],
      doorOpen: true,
    });
    refreshWalkie();
    expect(getWalkieStatus().incoming).toBeNull();
    expect(getWalkieStatus().liveRoom).toBeNull();
  });

  it("a mirror never lands on the host itself", () => {
    shell({ host: true });
    const before = getWalkieStatus();
    applyVoiceMirror({
      walkie: { ...before, liveRoom: { key: "dm:x:y", mode: "listen", since: 1 } },
      call: { roomKey: "dm:x:y", phase: "connected", muted: false, micDenied: false, camera: false },
    });
    expect(getWalkieStatus().liveRoom).toBe(before.liveRoom);
  });
});

describe("the host carrying a command out", () => {
  it("an unknown command is ignored rather than thrown", async () => {
    shell({ host: true });
    await expect(runVoiceCommand("nonsense", [])).resolves.toBeUndefined();
    await expect(runCallCommand("nonsense", [])).resolves.toBeUndefined();
  });

  it("a deliberate join for another room while talking raises the huddle instead of switching rooms", async () => {
    // What a remote's own join did when a huddle lived in another window: the
    // person is mid-sentence, and a click on a second room must not tear the
    // first one down under them.
    const s = shell({ host: true });
    useInboxStore.getState().setCallState({ roomKey: "dm:a:b", phase: "connected", muted: false });
    await runCallCommand("joinCall", ["dm:c:d", { intent: "deliberate" }]);
    expect(s.shown).toBe(1);
    expect(useInboxStore.getState().call.roomKey).toBe("dm:a:b");
  });
});

describe("a remote never warms a room under the host's identity", () => {
  // One LiveKit identity per person across every window: a DM in the main
  // window warming the room the host is talking in evicted the host, which is
  // "clicking the main window hangs up the call".
  function fakeConvex() {
    const calls: string[] = [];
    const never = new Promise<any>(() => {});
    return {
      calls,
      client: {
        mutation: (_fn: any, args: any) => {
          calls.push(`mutation:${args?.room_key}`);
          return Promise.resolve(null);
        },
        action: (_fn: any, args: any) => {
          calls.push(`action:${args?.room_key}`);
          return never;
        },
      },
    };
  }

  afterEach(() => releasePrewarm());

  it("does not connect from a window that is not the host", () => {
    const s = shell({ host: false });
    s.role({ ...ROLE, voiceWindow: true });
    const c = fakeConvex();
    bindPrewarmConvex(c.client);
    prewarmRoom("dm:me:them");
    expect(prewarmBelongsHere()).toBe(false);
    expect(prewarmedRoomKey()).toBe(null);
    expect(c.calls).toEqual([]);
  });

  it("does not connect while another window on an older shell holds the call", () => {
    const s = shell({ host: false });
    s.role({ ...ROLE, voiceWindow: false, anyInCall: true });
    const c = fakeConvex();
    bindPrewarmConvex(c.client);
    prewarmRoom("dm:me:them");
    expect(c.calls).toEqual([]);
  });

  it("still warms where this window is the one that joins", () => {
    const s = shell({ host: false });
    s.role({ ...ROLE, voiceWindow: false, anyInCall: false });
    const c = fakeConvex();
    bindPrewarmConvex(c.client);
    prewarmRoom("dm:me:them");
    expect(c.calls).toContain("action:dm:me:them");
  });

  it("a Join that asked to switch moves off the current call", async () => {
    // A face card's Join huddle for a teammate in another room: the person
    // chose that room knowing they are on this one.
    const s = shell({ host: true });
    useInboxStore.getState().setCallState({ roomKey: "dm:a:b", phase: "connected", muted: false });
    await runCallCommand("joinCall", ["dm:c:d", { intent: "deliberate", switchRoom: true }]);
    expect(s.shown).toBe(0);
  });

  it("a listen seat the walkie took is not a call: a Join elsewhere goes through", async () => {
    // A teammate's burst seats the host to hear it. Nobody pressed anything,
    // so a Join pressed for a huddle must move the person, not raise the
    // listen seat's panel and do nothing else.
    const s = shell({ host: true });
    observeWalkie({
      bursts: [{ messageId: "m-listen", channelId: "c", roomKey: "dm:a:b", fromUserId: "u", fromName: "Sam", createdAt: Date.now() }],
      doorOpen: true,
    });
    refreshWalkie();
    expect(getWalkieStatus().liveRoom).toMatchObject({ key: "dm:a:b", mode: "listen" });
    useInboxStore.getState().setCallState({ roomKey: "dm:a:b", phase: "connected", muted: true });
    await runCallCommand("joinCall", ["team:core", { intent: "deliberate" }]);
    // MUTATION CHECK: count the listen seat as busy and the panel is shown.
    expect(s.shown).toBe(0);
    observeWalkie({ bursts: [], doorOpen: true });
    refreshWalkie();
  });
});

describe("a Join pressed in a remote window", () => {
  it("draws the room as connecting before the host has answered", async () => {
    // The command crosses windows, the host joins, and only then does its
    // mirror come back. The press must show at once, in the window it was
    // made in, on everything that reads the call.
    const s = shell();
    let answer: (v: boolean) => void = () => {};
    s.bridge.voiceCommand = (cmd: string, args: unknown[]) => {
      s.commands.push([cmd, args]);
      return new Promise<boolean>((r) => { answer = r; });
    };
    s.role({ ...ROLE, voiceWindow: true });
    applyVoiceMirror({
      walkie: { ...getWalkieStatus(), sending: null, incoming: null, liveRoom: null },
      call: { roomKey: null, phase: "idle", muted: true, micDenied: false, camera: false },
    });
    const pressed = joinCall("team:core", { intent: "deliberate" });
    // MUTATION CHECK: drop the paint and this reads idle until the mirror.
    expect(walkieCallState()).toMatchObject({ roomKey: "team:core", phase: "connecting" });
    expect(faceRowInputFrom(useInboxStore.getState(), getWalkieStatus(), null, 0).call).toMatchObject({ roomKey: "team:core", phase: "connecting" });
    answer(true);
    await pressed;
    expect(s.commands.at(-1)).toEqual(["joinCall", ["team:core", { intent: "deliberate" }]]);
    applyVoiceMirror({
      walkie: { ...getWalkieStatus(), sending: null, incoming: null, liveRoom: null },
      call: { roomKey: "team:core", phase: "connected", muted: false, micDenied: false, camera: false },
    });
    expect(walkieCallState()).toMatchObject({ roomKey: "team:core", phase: "connected" });
  });

  it("a Join no host took takes its paint back, leaving the call it was in", async () => {
    const s = shell({ takes: false });
    s.role({ ...ROLE, voiceWindow: true });
    applyVoiceMirror({
      walkie: { ...getWalkieStatus(), sending: null, incoming: null, liveRoom: null },
      call: { roomKey: "dm:a:b", phase: "connected", muted: false, micDenied: false, camera: false },
    });
    await joinCall("team:core", { intent: "deliberate" });
    // MUTATION CHECK: drop the take-back and this reads team:core connecting.
    expect(walkieCallState()).toMatchObject({ roomKey: "dm:a:b", phase: "connected" });
  });

  it("the host answers a Join it declines with a mirror, so the remote's paint is replaced", async () => {
    // On a call, a plain Join for another room raises that call and moves
    // nothing. The remote painted the new room as connecting; only a mirror
    // tells it the host stayed where it was.
    const s = shell({ host: true });
    const mirrors: any[] = [];
    s.bridge.voiceMirror = (m: any) => mirrors.push(m);
    useInboxStore.getState().setCallState({ roomKey: "dm:a:b", phase: "connected", muted: false });
    mirrors.length = 0;
    await runVoiceCommand("joinCall", ["team:core", { intent: "deliberate" }]);
    expect(s.shown).toBe(1);
    // MUTATION CHECK: drop the mirror after joinCall and none is sent.
    expect(mirrors.at(-1)?.call).toMatchObject({ roomKey: "dm:a:b", phase: "connected" });
  });
});
