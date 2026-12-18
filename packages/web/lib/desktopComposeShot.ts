import { bridge, isElectron } from "./desktop";

// A session from a screenshot (desktop shell: composeShot.js). The shell
// frames a region of the screen and opens the compose popup; the popup's page
// takes the shot here as it paints compose. It rides the bridge's generic app
// channel ("app:compose.takeShot" on the wire), so a shell older than the
// feature rejects the call, which reads as "no shot".

/** A framed region as a PNG data URL, and the app that was in front.
 *  `personal`: the agent box took it, and the session starts as the person's own. */
export type ComposeShot = { image: string; app: string | null; personal?: boolean };

export function takeComposeShot(): Promise<ComposeShot | null> {
  const call = isElectron() ? bridge("call") : undefined;
  if (!call) return Promise.resolve(null);
  return call<ComposeShot | null>("compose.takeShot").then((shot) => (shot?.image ? shot : null)).catch(() => null);
}

type ShotStartStore = {
  setStubTeam: (id: string, team: "mine" | "team") => void;
  setStubVisibility: (id: string, visibility: "private") => void;
  stampStubStart: (id: string, start: { hint: string }) => void;
};

/** How a screenshot starts its session. One from the agent box is the person's
 *  own, seen by nobody else, until they switch it; otherwise the app in front
 *  when it was framed hints at its workspace (ComposeStartRow). */
export function startFromShot(store: ShotStartStore, sid: string, shot: ComposeShot | undefined): void {
  if (shot?.personal) {
    store.setStubTeam(sid, "mine");
    store.setStubVisibility(sid, "private");
  } else if (shot?.app) store.stampStubStart(sid, { hint: shot.app });
}
