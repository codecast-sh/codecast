import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { getFunctionName } from "convex/server";
import { talkToggleProps, usePushToTalk, walkieKeyState } from "../../hooks/useWalkie";
import { canPopOutCall, sendVoiceCommand, voiceHostElsewhere } from "../desktop";
import { applyVoiceMirror, bindWalkie, endBurst, getWalkieStatus, onHostExpand, runVoiceCommand, walkieCallState } from "../calls/walkie";
import { bindConvex, joinCall, leaveCall, startHuddle } from "../calls/callManager";
import { onHostAway, resetVoiceHostPulseForTests } from "../voiceHostPulse";
import { useInboxStore } from "../../store/inboxStore";
import { ROLE, cleanShellPerTest, shell, type Shell } from "../../test-helpers/voiceHostShell";

cleanShellPerTest();

// ct-118197: the call window reloaded itself and never came back. The shell
// still answered "taken" to every Start and Join, for 22 hours, and nothing
// happened and nothing said so.
describe("a host that stopped answering", () => {
  const mirror = (at: number | undefined, call: Record<string, unknown> = {}) =>
    applyVoiceMirror({
      at,
      walkie: { sending: null, incoming: null, liveRoom: null, unavailable: null, canReply: false, asr: "live", error: null },
      call: { roomKey: null, phase: "idle", muted: true, micDenied: false, camera: false, speaking: [], ...call },
    });
  const ROOM = "dm:a:b";
  let silent: Array<string | null> = [];
  let stop = () => {};

  beforeEach(() => {
    resetVoiceHostPulseForTests();
    silent = [];
    stop = onHostAway((cmd) => silent.push(cmd));
  });
  afterEach(() => {
    stop();
    resetVoiceHostPulseForTests();
  });

  it("Join is carried out in this window, and says what happened", async () => {
    const s = shell();
    s.role({ ...ROLE, voiceWindow: true, callPanel: true });
    mirror(100);
    await joinCall(ROOM, { intent: "deliberate" });
    expect(s.commands.map((c) => c[0])).toEqual(["joinCall"]);
    // No connection in a test, so the join here fails: on screen, with the
    // room on it, rather than nowhere.
    expect(useInboxStore.getState().call).toMatchObject({ roomKey: ROOM, phase: "error", error: "Could not reach the huddle" });
    expect(walkieCallState().roomKey).toBe(ROOM);
    expect(silent).toEqual(["joinCall"]);
    // The call is this window's: no other window is raised or handed it.
    expect(s.shown).toBe(0);
    expect(canPopOutCall()).toBe(false);
  }, 10_000);

  it("Start is too, and the next press does not wait again", async () => {
    const s = shell();
    s.role({ ...ROLE, voiceWindow: true });
    mirror(100);
    await startHuddle({ roomKey: ROOM, toUserIds: ["b"] });
    expect(useInboxStore.getState().call).toMatchObject({ roomKey: ROOM, phase: "error" });
    const before = Date.now();
    await startHuddle({ roomKey: ROOM, toUserIds: ["b"] });
    expect(Date.now() - before).toBeLessThan(500);
    expect(s.commands).toHaveLength(1);
  }, 10_000);

  it("a replay of the dead host's last mirror is not an answer", async () => {
    const s = shell();
    s.role({ ...ROLE, voiceWindow: true });
    mirror(100);
    const sent = sendVoiceCommand("joinCall", [ROOM, {}]);
    mirror(100);
    expect(await sent).toBe(false);
  }, 10_000);

  it("a host that answers keeps the call, and an older one is taken at the shell's word", async () => {
    const s = shell();
    s.role({ ...ROLE, voiceWindow: true });
    mirror(100);
    const sent = sendVoiceCommand("joinCall", [ROOM, {}]);
    mirror(101);
    expect(await sent).toBe(true);
    mirror(undefined);
    expect(await sendVoiceCommand("joinCall", [ROOM, {}])).toBe(true);
    // An older host is sent no stamp it would not understand.
    expect(s.commands[1]).toEqual(["joinCall", [ROOM, {}]]);
    expect(silent).toEqual([]);
  });

  it("the host coming back takes over only once the call here is done", async () => {
    const s = shell();
    s.role({ ...ROLE, voiceWindow: true });
    mirror(100);
    expect(await sendVoiceCommand("joinCall", [ROOM, {}])).toBe(false);
    useInboxStore.getState().setCallState({ roomKey: ROOM, phase: "connected" });
    mirror(200);
    expect(voiceHostElsewhere()).toBe(false);
    expect(walkieCallState()).toMatchObject({ roomKey: ROOM, phase: "connected" });
    useInboxStore.getState().setCallState({ roomKey: null, phase: "idle" });
    expect(voiceHostElsewhere()).toBe(true);
  }, 10_000);

  // A press the person took back while it waited must never open a microphone.
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** A server that records what it is asked and seats nobody. */
  const server = () => {
    const asked: string[] = [];
    const ask = async (fn: any) => {
      asked.push(getFunctionName(fn));
      throw new Error("no seat in a test");
    };
    bindConvex({ query: async () => null, mutation: ask, action: ask } as any);
    bindWalkie({ query: async () => null, mutation: ask, action: ask } as any);
    return asked;
  };
  const noServer = () => {
    bindConvex(null as any);
    bindWalkie(null as any);
  };

  /** The talk key as a surface draws it now: its state, and a click on it. */
  const talkKey = () => {
    let state = "";
    let click = () => {};
    renderToString(createElement(function Key() {
      const ptt = usePushToTalk(ROOM, () => "chan");
      state = walkieKeyState(ptt);
      click = () => talkToggleProps(ptt).onClick({ preventDefault() {}, stopPropagation() {} } as any);
      return null;
    }));
    return { state, click };
  };

  it("a talk key clicked off before anyone answers never opens the microphone", async () => {
    const s = shell();
    s.role({ ...ROLE, voiceWindow: true });
    const asked = server();
    let opened = 0;
    const { callConfig, teams } = useInboxStore.getState() as any;
    const calls = { callConfig, teams } as any;
    const devices = Object.getOwnPropertyDescriptor(globalThis.navigator, "mediaDevices");
    Object.defineProperty(globalThis.navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => { opened += 1; throw new Error("no mic"); }, enumerateDevices: async () => [], addEventListener() {}, removeEventListener() {} },
    });
    try {
      mirror(100);
      useInboxStore.setState({ callConfig: { enabled: true }, teams: [{ _id: "t1", features: { calls: true } }] } as any);
      const rows = () => Object.values((useInboxStore.getState() as any).chatMessages).filter((m: any) => m.channel_id === "chan" && m.voice).length;
      const before = rows();
      expect(talkKey().state).toBe("idle");
      talkKey().click();
      await wait(300);
      // On from the click, so the next click is the one that turns it off.
      expect(talkKey().state).toBe("opening");
      expect(rows()).toBe(before + 1);
      talkKey().click();
      await wait(50);
      expect(talkKey().state).toBe("idle");
      await wait(3_000);
      expect(opened).toBe(0);
      expect(asked).toEqual([]);
      expect(s.commands.map((c) => c[0])).toEqual(["startBurst", "endBurst"]);
      // Its bubble goes, and the person hears why nothing was sent.
      expect(rows()).toBe(before);
      expect(getWalkieStatus().error).toContain("didn't answer");
    } finally {
      useInboxStore.setState(calls);
      if (devices) Object.defineProperty(globalThis.navigator, "mediaDevices", devices);
      else delete (globalThis.navigator as any).mediaDevices;
      noServer();
    }
  }, 10_000);

  it("End before anyone answers cancels the Start", async () => {
    const s = shell();
    s.role({ ...ROLE, voiceWindow: true });
    const asked = server();
    const seated: Array<string | null> = [];
    const off = onHostAway((_cmd, here) => seated.push(here));
    try {
      mirror(100);
      const start = startHuddle({ roomKey: ROOM, toUserIds: ["b"] });
      await wait(300);
      expect(walkieCallState()).toMatchObject({ roomKey: ROOM, phase: "ringing_out" });
      const end = leaveCall(ROOM);
      expect(walkieCallState().phase).toBe("idle");
      await Promise.all([start, end]);
      expect(asked).not.toContain("calls:joinRoom");
      expect(useInboxStore.getState().call.phase).toBe("idle");
      // Nothing opened here, so nothing says it did.
      expect(seated).toEqual([null]);
    } finally {
      off();
      noServer();
    }
  }, 10_000);

  it("a Start shows while it waits, and pressing it again is one join", async () => {
    const s = shell();
    s.role({ ...ROLE, voiceWindow: true });
    const asked = server();
    try {
      mirror(100);
      const began = Date.now();
      const first = startHuddle({ roomKey: ROOM, toUserIds: ["b"] });
      await wait(1_000);
      expect(walkieCallState()).toMatchObject({ roomKey: ROOM, phase: "ringing_out" });
      await Promise.all([first, startHuddle({ roomKey: ROOM, toUserIds: ["b"] })]);
      // The second press waits out the first one's time, not its own.
      expect(Date.now() - began).toBeLessThan(3_900);
      expect(asked.filter((name) => name === "calls:joinRoom")).toHaveLength(1);
    } finally {
      noServer();
    }
  }, 10_000);

  it("a press the host answers never shows as waiting", async () => {
    const s = shell();
    s.role({ ...ROLE, voiceWindow: true });
    mirror(100);
    const start = startHuddle({ roomKey: ROOM, toUserIds: ["b"] });
    mirror(101);
    await start;
    await wait(250);
    expect(walkieCallState().phase).toBe("idle");
  });

  // The burst has no call until its microphone opens, and the host can come
  // back inside that gap.
  for (const [how, lose, back] of [
    ["the slow host answers late", (s: Shell) => (s.role({ ...ROLE, voiceWindow: true }), mirror(100)), () => mirror(200)],
    ["the shell has its host again", (s: Shell) => s.role({ ...ROLE, voiceWindow: false }), (s: Shell) => (s.role({ ...ROLE, voiceWindow: true }), mirror(200))],
  ] as Array<[string, (s: Shell) => void, (s: Shell) => void]>) {
    it(`a burst opening its microphone here ends here when ${how}`, async () => {
      const s = shell();
      const { callConfig, teams } = useInboxStore.getState() as any;
      const devices = Object.getOwnPropertyDescriptor(globalThis.navigator, "mediaDevices");
      let asks = 0;
      const track: any = { kind: "audio", readyState: "live", enabled: true, stop() {}, clone: () => track, addEventListener() {}, removeEventListener() {}, getSettings: () => ({}) };
      Object.defineProperty(globalThis.navigator, "mediaDevices", {
        configurable: true,
        value: { getUserMedia: async () => { asks += 1; await wait(400); return { getAudioTracks: () => [track], getTracks: () => [track] }; }, enumerateDevices: async () => [], addEventListener() {}, removeEventListener() {} },
      });
      const asked: string[] = [];
      const ask = async (fn: any) => {
        const name = getFunctionName(fn);
        asked.push(name);
        if (name === "chat:startVoiceBurst") return { message_id: "m1" };
        throw new Error("no seat in a test");
      };
      bindConvex({ query: async () => null, mutation: ask, action: ask } as any);
      bindWalkie({ query: async () => null, mutation: ask, action: ask } as any);
      useInboxStore.setState({ callConfig: { enabled: true }, teams: [{ _id: "t1", features: { calls: true } }] } as any);
      try {
        lose(s);
        talkKey().click();
        for (let i = 0; i < 80 && !asks; i++) await wait(50);
        expect(asks).toBe(1);
        back(s);
        expect(talkKey().state).toBe("opening");
        expect(voiceHostElsewhere()).toBe(false);
        await wait(600);
        s.commands.length = 0;
        talkKey().click();
        for (let i = 0; i < 80 && getWalkieStatus().sending; i++) await wait(50);
        expect(getWalkieStatus().sending).toBeNull();
        expect(s.commands).toEqual([]);
        // Landed or thrown away by the window that recorded it.
        for (let i = 0; i < 60 && !asked.some((n) => /VoiceBurst$/.test(n) && n !== "chat:startVoiceBurst"); i++) await wait(50);
        expect(asked.some((n) => /VoiceBurst$/.test(n) && n !== "chat:startVoiceBurst")).toBe(true);
        expect(useInboxStore.getState().call.muted).toBe(true);
      } finally {
        await endBurst();
        // An engine keeps its microphone warm for the next press.
        track.readyState = "ended";
        useInboxStore.getState().setCallState({ roomKey: null, phase: "idle", muted: true, error: null });
        useInboxStore.setState({ callConfig, teams } as any);
        if (devices) Object.defineProperty(globalThis.navigator, "mediaDevices", devices);
        else delete (globalThis.navigator as any).mediaDevices;
        noServer();
      }
    }, 15_000);
  }

  it("a call opened here while the shell had no host stays here when the host returns", async () => {
    const s = shell();
    s.role({ ...ROLE, voiceWindow: false });
    // The shell wrote the call window off, so nothing is sent and nothing waits.
    await joinCall(ROOM, { intent: "deliberate" });
    expect(s.commands).toEqual([]);
    useInboxStore.getState().setCallState({ roomKey: ROOM, phase: "connected", muted: false });
    s.role({ ...ROLE, voiceWindow: true, callPanel: true });
    mirror(200);
    expect(voiceHostElsewhere()).toBe(false);
    expect(walkieCallState()).toMatchObject({ roomKey: ROOM, phase: "connected", muted: false });
    // Over, and the call window has it again.
    useInboxStore.getState().setCallState({ roomKey: null, phase: "idle", muted: true });
    expect(voiceHostElsewhere()).toBe(true);
  });

  it("the host answers before it acts, and drops a press the sender gave up on", async () => {
    const s = shell({ host: true });
    const published: any[] = [];
    let expanded = 0;
    s.bridge.voiceMirror = (p: any) => published.push(p);
    onHostExpand(() => (expanded += 1));
    await runVoiceCommand("expandCall", [{ answerBy: Date.now() + 1_000 }]);
    expect(expanded).toBe(1);
    expect(published).toHaveLength(1);
    expect(typeof published[0].at).toBe("number");
    // Dropped, and still an answer: the window that sent it learns the host lives.
    await runVoiceCommand("expandCall", [{ answerBy: Date.now() - 1 }]);
    expect(expanded).toBe(1);
    expect(published).toHaveLength(2);
    onHostExpand(null);
  });

  it("a host in a call ends it and mutes it however late it reads the press", async () => {
    shell({ host: true });
    const asked = server();
    const late = { answerBy: Date.now() - 1 };
    const call = () => useInboxStore.getState().call;
    try {
      useInboxStore.getState().setCallState({ roomKey: ROOM, phase: "connected", muted: false });
      await runVoiceCommand("setMuted", [true, {}, late]);
      expect(call().muted).toBe(true);
      // Opening the microphone is not closing one.
      await runVoiceCommand("setMuted", [false, {}, late]);
      expect(call().muted).toBe(true);
      await runVoiceCommand("leaveCall", [ROOM, true, late]);
      expect(call().phase).toBe("idle");
      // Holding none, a late End would take the seat of the window that gave up.
      asked.length = 0;
      await runVoiceCommand("leaveCall", [ROOM, true, late]);
      expect(asked).toEqual([]);
    } finally {
      noServer();
    }
  });

  it("a silent host that holds a call keeps it: End still goes there, a Start opens nothing and says so", async () => {
    const s = shell();
    s.role({ ...ROLE, voiceWindow: true, callPanel: true });
    const told: Array<string | null> = [];
    const off = onHostAway((_cmd, call) => told.push(call));
    const asked = server();
    try {
      mirror(100, { roomKey: ROOM, phase: "connected", muted: false });
      await sendVoiceCommand("setMuted", [true, {}]);
      expect(voiceHostElsewhere()).toBe(true);
      expect(walkieCallState()).toMatchObject({ roomKey: ROOM, phase: "connected" });
      await startHuddle({ roomKey: "dm:a:c", toUserIds: ["c"] });
      await leaveCall(ROOM);
      expect(s.commands.map((c) => c[0])).toEqual(["setMuted", "startHuddle", "leaveCall"]);
      expect(told).toEqual([null, "nowhere", null]);
      expect(asked).toEqual([]);
    } finally {
      off();
      noServer();
    }
  }, 15_000);
});
