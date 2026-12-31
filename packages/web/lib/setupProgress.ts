// How far a person has opted into codecast, as one ordered list of steps.
// Every opt-in surface (the sidebar meter, its checklist, the nudge strip)
// reads this one model, so a step is "done" by the same rule everywhere and
// the order of what we ask for is declared once.
//
// The order is by value: data (sign-in cohorts, 2026-10-06) says people stay
// when a teammate is on codecast with them and a repo flows to the team, so
// those come right after connecting a computer.

import { isPermissionActionable, permissionHint, type PermissionReadiness } from "./osPermissions";

export type SetupStepKey =
  | "connect"
  | "team"
  | "invite"
  | "share_repo"
  | "share_full"
  | "agents"
  | "notifications"
  | "phone"
  | "team_features"
  | "desktop";

export type SetupStep = {
  key: SetupStepKey;
  label: string;
  /** A glance-sized state for the row: "1 of 6 on", "just you". Only a step no
   *  press here can finish says more: where to finish it. */
  state: string;
  done: boolean;
  /** The team a team step is about: where it was done, else where to do it. */
  teamId?: string;
};

/** How many features are on, and how many were turned off on purpose. */
export type SetupFeatureCount = { on: number; declined: number; total: number };

/** Every feature has an answer: one turned off on purpose is not left to do. */
function featuresAnswered(c: SetupFeatureCount): boolean {
  return c.total > 0 && c.on + c.declined >= c.total;
}

export type SetupTeamFacts = {
  _id: string;
  name: string;
  member_count?: number;
  shared_project_count?: number;
  /** The member's own level is full (lib/teamVisibility). */
  sharesFull: boolean;
  isAdmin: boolean;
  /** Team features on, of those a new team starts with. */
  features: SetupFeatureCount;
};

export type SetupFacts = {
  connected: boolean;
  /** Every team the person is on, the one they work in now first. */
  teams: SetupTeamFacts[];
  agentFeatures: SetupFeatureCount;
  /** On this device. */
  notifications: PermissionReadiness;
  /** Absent until the line is live. */
  phonePaired?: boolean;
  /** The desktop app, on some machine, has been allowed to notify them. */
  notifiedElsewhere: boolean;
  /** The desktop app is offered on this device and has never been used. */
  desktopOffered: boolean;
};

export function setupSteps(f: SetupFacts): SetupStep[] {
  const steps: SetupStep[] = [];
  steps.push({ key: "connect", label: "Connect your computer", state: f.connected ? "Connected" : "Not connected", done: f.connected });

  // A team step is about the person, not the workspace they are in: done on
  // any of their teams is done. Undone, it acts on the first team that can take it.
  const teamStep = (
    key: SetupStepKey,
    label: string,
    done: (t: SetupTeamFacts) => boolean,
    state: (t: SetupTeamFacts) => string,
    canTake: (t: SetupTeamFacts) => boolean = () => true,
  ) => {
    const finished = f.teams.find(done);
    const t = finished ?? f.teams.find(canTake) ?? f.teams[0];
    steps.push({ key, label, state: t ? state(t) : "Needs a team", done: !!finished, teamId: t?._id });
  };
  const members = (t: SetupTeamFacts) => t.member_count ?? 1;
  const repos = (t: SetupTeamFacts) => t.shared_project_count ?? 0;

  steps.push({ key: "team", label: "Start or join a team", state: f.teams[0]?.name ?? "Solo", done: f.teams.length > 0 });
  teamStep("invite", "Invite a teammate", (t) => members(t) >= 2, (t) => (members(t) <= 1 ? "Just you" : `${members(t)} people`));
  teamStep("share_repo", "Share a repo with the team", (t) => repos(t) >= 1, (t) => (repos(t) === 0 ? "None shared" : `${repos(t)} shared`));
  teamStep(
    "share_full",
    "Show teammates whole sessions",
    (t) => t.sharesFull && members(t) >= 2,
    (t) => (members(t) <= 1 ? "Needs a teammate" : t.sharesFull ? "Full" : "Partial"),
    (t) => members(t) >= 2,
  );
  steps.push({
    key: "agents",
    label: "Turn on agent features",
    state: `${f.agentFeatures.on} of ${f.agentFeatures.total} on`,
    done: featuresAnswered(f.agentFeatures),
  });
  if (f.notifications !== "n/a" && f.notifications !== "unknown") {
    const here = f.notifications === "granted";
    steps.push({
      key: "notifications",
      label: "Get notified when agents need you",
      // Blocked in a browser, no press can turn them on: the row carries the remedy.
      state: here
        ? "On"
        : f.notifiedElsewhere
          ? "On in the Mac app"
          : (!isPermissionActionable(f.notifications) && permissionHint("notifications", f.notifications)) || "Off",
      done: here || f.notifiedElsewhere,
    });
  }
  if (f.phonePaired !== undefined) {
    steps.push({ key: "phone", label: "Text with codecast", state: f.phonePaired ? "Paired" : "Not paired", done: f.phonePaired });
  }
  if (f.teams.some((t) => t.isAdmin)) {
    teamStep(
      "team_features",
      "Turn on team features",
      (t) => t.isAdmin && featuresAnswered(t.features),
      (t) => `${t.features.on} of ${t.features.total} on`,
      (t) => t.isAdmin,
    );
  }
  if (f.desktopOffered) {
    steps.push({ key: "desktop", label: "Install the Mac app", state: "Browser", done: false });
  }
  return steps;
}

/** The step each step needs done first: an invite needs a team, full
 *  sharing needs someone to share with. */
const NEEDS: Partial<Record<SetupStepKey, SetupStepKey>> = {
  invite: "team",
  share_repo: "team",
  team_features: "team",
  share_full: "invite",
};

export function stepReady(steps: SetupStep[], step: SetupStep): boolean {
  const need = NEEDS[step.key];
  return !need || !!steps.find((s) => s.key === need)?.done;
}

/** The first step the person can take now. */
export function nextStep(steps: SetupStep[]): SetupStep | null {
  return steps.find((s) => !s.done && stepReady(steps, s)) ?? null;
}

/** The steps that are worth a strip across the top of the app, in order:
 *  the ones that turn codecast from a personal log into the team's view. */
export const NUDGE_STEPS: SetupStepKey[] = ["team", "invite", "share_repo", "agents"];

const DAY = 24 * 60 * 60 * 1000;
/** Each dismiss of a step's strip holds longer: 3 days, a week, three weeks,
 *  then two months. The strip keeps asking, more quietly each time. */
export const NUDGE_SNOOZES = [3 * DAY, 7 * DAY, 21 * DAY, 60 * DAY];

export function nudgeSnoozeKey(key: SetupStepKey) {
  return `setup_nudge_${key}` as const;
}
export function nudgeCountKey(key: SetupStepKey) {
  return `setup_nudge_${key}_n` as const;
}

type DismissBag = Record<string, unknown> | undefined;

export function nudgeSnoozedUntil(dismissed: DismissBag, key: SetupStepKey): number {
  const at = Number(dismissed?.[nudgeSnoozeKey(key)] ?? 0);
  if (!at) return 0;
  const n = Math.max(1, Number(dismissed?.[nudgeCountKey(key)] ?? 1));
  return at + NUDGE_SNOOZES[Math.min(n, NUDGE_SNOOZES.length) - 1];
}

/** The one step the strip asks for now: the first undone nudge step that is
 *  not snoozed. A step waits for the ones before it (an invite needs a team). */
export function pickSetupNudge(steps: SetupStep[], dismissed: DismissBag, now = Date.now()): SetupStep | null {
  const connect = steps.find((s) => s.key === "connect");
  if (!connect?.done) return null;
  for (const key of NUDGE_STEPS) {
    const step = steps.find((s) => s.key === key);
    if (!step || step.done || !stepReady(steps, step)) continue;
    if (nudgeSnoozedUntil(dismissed, key) > now) return null;
    return step;
  }
  return null;
}

/** Hiding the sidebar meter once held for a week; a press from then still runs out. */
export const METER_SNOOZE_MS = 7 * DAY;

export function meterHidden(dismissed: DismissBag, now = Date.now()): boolean {
  if (dismissed?.setup_meter_dismissed) return true;
  const at = Number(dismissed?.setup_meter ?? 0);
  return at > 0 && now - at < METER_SNOOZE_MS;
}

/** Each Mac's desktop app keeps its own answer, so two Macs that differ never
 *  overwrite each other; notified is any of them saying yes. */
const MAC_NOTIFIES = "mac_notifies_";
export function macNotifiesKey(deviceId: string) {
  return `mac_notifies_${deviceId}` as const;
}
export function notifiedOnAnyMac(dismissed: DismissBag): boolean {
  return Object.entries(dismissed ?? {}).some(([k, v]) => k.startsWith(MAC_NOTIFIES) && v === true);
}
/** What this Mac should store about its own grant, or null when nothing changed. */
export function macNotifiesWrite(dismissed: DismissBag, deviceId: string | null, readiness: PermissionReadiness): boolean | null {
  if (!deviceId || (readiness !== "granted" && readiness !== "off")) return null;
  const on = readiness === "granted";
  return on === (dismissed?.[macNotifiesKey(deviceId)] === true) ? null : on;
}
