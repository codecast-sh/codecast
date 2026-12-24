import { afterEach, beforeEach } from "bun:test";
import { installWindowRoleTracker } from "../lib/desktop";
import { applyVoiceMirror } from "../lib/calls/walkie";
import { useInboxStore } from "../store/inboxStore";

// The desktop shell a web test sees: a bridge whose role pushes and commands
// the test drives, for the files about the window that holds the microphone.

const original = (globalThis as any).window;

export type Shell = {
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
export function shell(over: { host?: boolean; takes?: boolean } = {}): Shell {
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

export const ROLE = { leader: true, appFocused: true, anyInCall: false, peopleWindow: false, callPanel: false, facesOverlay: false };

/** Each test starts and ends with no shell, no host and no call. Call at the top of the file. */
export function cleanShellPerTest(): void {
  beforeEach(() => {
    useInboxStore.getState().setCallState({ roomKey: null, phase: "idle", muted: true, left: null });
  });

  afterEach(() => {
    // Module state outlives this file under `bun test`: the role, the mirror,
    // the store's call slice and the engine's status are all shared with
    // whatever runs next, so each test hands back an app with no shell, no
    // host, no call and a blank walkie.
    useInboxStore.getState().setCallState({ roomKey: null, phase: "idle", muted: true, left: null });
    roleCb?.({ ...ROLE });
    (globalThis as any).window = {};
    applyVoiceMirror({
      walkie: { sending: null, incoming: null, liveRoom: null, unavailable: "not-ready", canReply: false, asr: "live", error: null },
      call: { roomKey: null, phase: "idle", muted: true, micDenied: false, camera: false },
    });
    (globalThis as any).window = original;
  });
}
