// What a deliberate join starts with, and what makes it sticky.
//
// The founder: "turn people's cameras on by default and make that sticky as
// well as their mic setting". Two invariants worth pinning: an ABSENT choice
// reads as ON for both camera and mic (a call is for being seen and heard),
// and a choice made once holds until the next choice — only the person's own
// toggle writes it, and writing the same value again is a no-op so a re-render
// never stamps the LWW bag.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import {
  chosenDevice,
  readJoinPrefs,
  rememberCamera,
  rememberDevice,
  rememberMic,
  rememberMicAutoOpen,
  rememberNoiseCancellation,
  verifyClearMic,
} from "../calls/joinPrefs";
import { noteDevices, onDevicesChanged } from "../calls/deviceRank";
import { __setMicListenForTest, listenToMic, type MicLife } from "../calls/micLife";

const mic = (deviceId: string, label: string) => ({ deviceId, label });

function setUI(ui: Record<string, unknown>) {
  useInboxStore.setState((s: any) => ({ clientState: { ...(s.clientState ?? {}), ui } }) as any);
}

describe("join prefs", () => {
  beforeEach(() => setUI({}));

  test("camera and mic are ON when nothing has been chosen", () => {
    expect(readJoinPrefs()).toMatchObject({
      cameraOn: true,
      micOn: true,
      micAutoOpen: true,
      noiseCancellation: true,
    });
  });

  test("noise cancellation defaults ON and toggles cleanly", () => {
    rememberNoiseCancellation(false);
    expect(readJoinPrefs().noiseCancellation).toBe(false);
    rememberNoiseCancellation(true);
    expect(readJoinPrefs().noiseCancellation).toBe(true);
  });

  test("only an explicit false turns them off", () => {
    setUI({ call_camera_on: false, call_mic_on: false, call_mic_auto_open: false });
    expect(readJoinPrefs()).toMatchObject({ cameraOn: false, micOn: false, micAutoOpen: false });
    setUI({ call_camera_on: undefined, call_mic_on: null, call_mic_auto_open: null });
    expect(readJoinPrefs()).toMatchObject({ cameraOn: true, micOn: true, micAutoOpen: true });
  });

  test("opening ahead of a press is its own switch, apart from the join's mic", () => {
    rememberMicAutoOpen(false);
    expect(readJoinPrefs()).toMatchObject({ micOn: true, micAutoOpen: false });
    rememberMic(false);
    rememberMicAutoOpen(true);
    expect(readJoinPrefs()).toMatchObject({ micOn: false, micAutoOpen: true });
  });

  test("a choice sticks until the next choice", () => {
    rememberCamera(false);
    rememberMic(false);
    expect(readJoinPrefs()).toMatchObject({ cameraOn: false, micOn: false });
    rememberMic(true);
    expect(readJoinPrefs()).toMatchObject({ cameraOn: false, micOn: true });
  });

  test("remembering the current value writes nothing", () => {
    let writes = 0;
    const real = useInboxStore.getState().updateClientUI;
    useInboxStore.setState({ updateClientUI: ((p: any) => { writes++; real(p); }) as any } as any);
    try {
      rememberCamera(true); // already the default
      rememberMic(true);
      expect(writes).toBe(0);
      rememberCamera(false);
      rememberCamera(false);
      expect(writes).toBe(1);
    } finally {
      useInboxStore.setState({ updateClientUI: real } as any);
    }
  });

  test("devices are remembered per kind, by name, across a device id change", () => {
    noteDevices("audioinput", [mic("default", "Default - MacBook Pro Microphone"), mic("m1", "MacBook Pro Microphone"), mic("h1", "WH-1000XM6")]);
    noteDevices("videoinput", [mic("c1", "Studio Display Camera")]);
    rememberDevice("audioinput", "h1");
    rememberDevice("videoinput", "c1");
    expect(readJoinPrefs()).toMatchObject({ micDeviceId: "h1", cameraDeviceId: "c1" });
    // Another origin (the desktop app) salts ids differently; the name still matches.
    noteDevices("audioinput", [mic("default", "Default - WH-1000XM6"), mic("m2", "MacBook Pro Microphone"), mic("h2", "WH-1000XM6")]);
    expect(readJoinPrefs().micDeviceId).toBe("h2");
    rememberDevice("audioinput", "");
    expect(readJoinPrefs().micDeviceId).toBe("h2");
  });

  test("an unranked kind falls back to the id this machine remembered", () => {
    noteDevices("audioinput", [mic("default", "Default - X"), mic("usb-1", "USB Mic")]);
    setUI({ call_mic_device_id: "usb-1" });
    expect(readJoinPrefs().micDeviceId).toBe("usb-1");
  });
});

// Bluetooth headphones drop to their hands-free mode the moment anything opens
// their microphone, and putting them on makes them the system's microphone.
// Measured on a real huddle, 2026-12-17: a person who had never picked a
// microphone, capturing from their headphones, both directions at 24 kHz. So
// while the choice follows the OS, a call opens the built-in microphone
// instead, and each rule below is one way that could go wrong for somebody.
describe("the microphone a call opens while headphones are on", () => {
  const HEADSET = "AirPods Pro (Bluetooth)";
  const BUILTIN = mic("mbp", "MacBook Pro Microphone (Built-in)");
  const settle = () => new Promise((r) => setTimeout(r, 0));

  let heard: MicLife | undefined;
  let listens: string[];
  let now: number;

  function wearHeadphones() {
    noteDevices("audioinput", [mic("default", `Default - ${HEADSET}`), mic("bt-in", HEADSET), BUILTIN]);
    noteDevices("audiooutput", [
      mic("default", `Default - ${HEADSET}`),
      mic("bt-out", HEADSET),
      mic("spk", "MacBook Pro Speakers (Built-in)"),
    ]);
  }

  beforeEach(() => {
    setUI({});
    heard = "live";
    listens = [];
    now = 1_000_000;
    __setMicListenForTest(
      async (deviceId) => {
        listens.push(deviceId);
        return heard;
      },
      () => now,
    );
    wearHeadphones();
  });

  afterEach(() => {
    __setMicListenForTest(null);
    noteDevices("audiooutput", [mic("default", "Default - MacBook Pro Speakers (Built-in)")]);
  });

  test("follows the OS onto the headset until the built-in microphone has been heard", async () => {
    expect(chosenDevice("audioinput")).toBe("default");
    await listenToMic(BUILTIN);
    expect(chosenDevice("audioinput")).toBe("mbp");
    expect(readJoinPrefs().micDeviceId).toBe("mbp");
  });

  test("a built-in microphone that hears nothing (a closed lid) is never the choice", async () => {
    heard = "silent";
    await listenToMic(BUILTIN);
    expect(chosenDevice("audioinput")).toBe("default");
  });

  test("a headset the person picked by name is theirs, and stays", async () => {
    await listenToMic(BUILTIN);
    rememberDevice("audioinput", "bt-in");
    expect(chosenDevice("audioinput")).toBe("bt-in");
  });

  test("picking System default while it is the headset is a pick of the headset", async () => {
    await listenToMic(BUILTIN);
    rememberDevice("audioinput", "default");
    expect(chosenDevice("audioinput")).toBe("bt-in");
    // Headphones off: the pick names a device that is gone, and the OS leads again.
    noteDevices("audioinput", [mic("default", "Default - MacBook Pro Microphone (Built-in)"), BUILTIN]);
    expect(chosenDevice("audioinput")).toBe("default");
  });

  test("picking the built-in microphone by hand needs no verdict", () => {
    rememberDevice("audioinput", "mbp");
    expect(chosenDevice("audioinput")).toBe("mbp");
  });

  test("sound playing from the laptop leaves the microphone where the OS put it", async () => {
    await listenToMic(BUILTIN);
    rememberDevice("audiooutput", "spk");
    expect(chosenDevice("audioinput")).toBe("default");
  });

  test("only the microphone changes: the headphones stay the speaker", async () => {
    await listenToMic(BUILTIN);
    expect(readJoinPrefs().speakerDeviceId).toBe("default");
  });

  test("opening a microphone listens to the built-in one, and a new verdict moves the call", async () => {
    let moves = 0;
    const off = onDevicesChanged(() => moves++);
    try {
      verifyClearMic();
      await settle();
      expect(listens).toEqual(["mbp"]);
      expect(moves).toBe(1);
      expect(chosenDevice("audioinput")).toBe("mbp");

      // The call lands on the built-in microphone and asks again: same answer,
      // no second listen, nothing moves.
      verifyClearMic();
      await settle();
      expect(listens).toEqual(["mbp"]);
      expect(moves).toBe(1);

      // The lid closes before the next call.
      now += 60_000;
      heard = "silent";
      verifyClearMic();
      await settle();
      expect(listens).toEqual(["mbp", "mbp"]);
      expect(moves).toBe(2);
      expect(chosenDevice("audioinput")).toBe("default");
    } finally {
      off();
    }
  });

  test("no microphone is opened to listen unless a headset is the system's pick", async () => {
    noteDevices("audioinput", [mic("default", "Default - MacBook Pro Microphone (Built-in)"), BUILTIN]);
    verifyClearMic();
    wearHeadphones();
    rememberDevice("audioinput", "bt-in");
    verifyClearMic();
    await settle();
    expect(listens).toEqual([]);
  });

  test("a browser that cannot listen keeps following the OS", async () => {
    heard = undefined;
    verifyClearMic();
    await settle();
    expect(chosenDevice("audioinput")).toBe("default");
  });
});
