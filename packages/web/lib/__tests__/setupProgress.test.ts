import { describe, expect, test } from "bun:test";
import {
  NUDGE_SNOOZES,
  macNotifiesKey,
  macNotifiesWrite,
  nextStep,
  notifiedOnAnyMac,
  nudgeCountKey,
  nudgeSnoozeKey,
  pickSetupNudge,
  setupSteps,
  type SetupFacts,
} from "../setupProgress";

const team = (over: Partial<SetupFacts["teams"][number]> = {}) => ({
  _id: "t1",
  name: "Acme",
  member_count: 1,
  shared_project_count: 0,
  sharesFull: true,
  isAdmin: true,
  features: { on: 7, declined: 0, total: 7 },
  ...over,
});

const facts = (over: Partial<SetupFacts> = {}): SetupFacts => ({
  connected: true,
  teams: [],
  agentFeatures: { on: 0, declined: 0, total: 5 },
  notifications: "granted",
  notifiedElsewhere: false,
  desktopOffered: false,
  ...over,
});

const keyOf = (s: { key: string } | null) => s?.key ?? null;

describe("setupSteps", () => {
  test("a solo person is asked for a team first, and team steps wait for it", () => {
    const steps = setupSteps(facts());
    expect(keyOf(nextStep(steps))).toBe("team");
    expect(steps.find((s) => s.key === "invite")?.state).toBe("Needs a team");
    expect(steps.find((s) => s.key === "share_full")?.done).toBe(false);
  });

  test("a team of one is not done sharing in full, whatever its level", () => {
    const steps = setupSteps(facts({ teams: [team()] }));
    expect(steps.find((s) => s.key === "share_full")).toMatchObject({ done: false, state: "Needs a teammate" });
    expect(keyOf(nextStep(steps))).toBe("invite");
  });

  test("team features show only for an admin; notifications only where they apply", () => {
    expect(setupSteps(facts({ teams: [team({ isAdmin: false })] })).some((s) => s.key === "team_features")).toBe(false);
    expect(setupSteps(facts({ notifications: "n/a" })).some((s) => s.key === "notifications")).toBe(false);
  });
});

describe("a step already done is not asked for again", () => {
  const step = (f: SetupFacts, key: string) => setupSteps(f).find((s) => s.key === key);
  const bare = team({ _id: "new", name: "New", sharesFull: false, features: { on: 3, declined: 0, total: 7 } });
  const full = team({ _id: "old", name: "Old", member_count: 9, shared_project_count: 2 });

  test("done on any team is done, whichever workspace is open", () => {
    const steps = setupSteps(facts({ teams: [bare, full], agentFeatures: { on: 5, declined: 0, total: 5 } }));
    expect(steps.filter((s) => !s.done)).toEqual([]);
    expect(steps.find((s) => s.key === "team_features")).toMatchObject({ state: "7 of 7 on", teamId: "old" });
  });

  test("undone, a step acts on a team that can take it", () => {
    const joined = team({ _id: "joined", isAdmin: false, member_count: 4, sharesFull: false });
    const f = facts({ teams: [bare, joined] });
    expect(step(f, "share_full")).toMatchObject({ done: false, teamId: "joined", state: "Partial" });
    expect(step(facts({ teams: [joined, bare] }), "team_features")).toMatchObject({ done: false, teamId: "new" });
  });

  test("a feature turned off on purpose is an answer; one never offered is not", () => {
    const at = (declined: number) => facts({
      teams: [team({ features: { on: 5, declined, total: 7 } })],
      agentFeatures: { on: 3, declined, total: 5 },
    });
    expect([step(at(2), "team_features")?.done, step(at(2), "agents")?.done]).toEqual([true, true]);
    expect([step(at(1), "team_features")?.done, step(at(1), "agents")?.done]).toEqual([false, false]);
  });

  test("notifications on in the Mac app count in a browser that blocks them", () => {
    expect(step(facts({ notifications: "off", notifiedElsewhere: true }), "notifications")).toMatchObject({ done: true, state: "On in the Mac app" });
    expect(step(facts({ notifications: "off" }), "notifications")?.done).toBe(false);
  });
});

describe("each Mac keeps its own notification answer", () => {
  test("two Macs that differ settle instead of overwriting each other", () => {
    const bag: Record<string, unknown> = {};
    const macs = [["a", "granted"], ["b", "off"]] as const;
    let writes = 0;
    for (let round = 0; round < 5; round++) {
      for (const [id, readiness] of macs) {
        const write = macNotifiesWrite(bag, id, readiness);
        if (write === null) continue;
        bag[macNotifiesKey(id)] = write;
        writes++;
      }
    }
    expect(writes).toBe(1);
    expect(notifiedOnAnyMac(bag)).toBe(true);
  });

  test("a Mac takes back only its own answer, and says nothing before it knows", () => {
    const bag = { [macNotifiesKey("a")]: true, [macNotifiesKey("b")]: true };
    expect(macNotifiesWrite(bag, "a", "off")).toBe(false);
    expect(notifiedOnAnyMac({ ...bag, [macNotifiesKey("a")]: false })).toBe(true);
    expect(notifiedOnAnyMac({ [macNotifiesKey("a")]: false, [`${macNotifiesKey("a")}:ts`]: 5 })).toBe(false);
    expect(macNotifiesWrite({}, null, "granted")).toBeNull();
    expect(macNotifiesWrite({}, "a", "unknown")).toBeNull();
  });
});

describe("pickSetupNudge", () => {
  const now = 1_000_000_000_000;

  test("asks nothing before a computer is connected", () => {
    expect(pickSetupNudge(setupSteps(facts({ connected: false })), {}, now)).toBeNull();
  });

  test("asks for the first undone step in order", () => {
    expect(keyOf(pickSetupNudge(setupSteps(facts()), {}, now))).toBe("team");
    expect(keyOf(pickSetupNudge(setupSteps(facts({ teams: [team({ member_count: 3 })] })), {}, now))).toBe("share_repo");
    expect(
      keyOf(pickSetupNudge(setupSteps(facts({ teams: [team({ member_count: 3, shared_project_count: 2 })] })), {}, now)),
    ).toBe("agents");
  });

  test("a snoozed step holds the strip back instead of skipping to a later ask", () => {
    const dismissed = { [nudgeSnoozeKey("team")]: now - 1000, [nudgeCountKey("team")]: 1 };
    expect(pickSetupNudge(setupSteps(facts()), dismissed, now)).toBeNull();
  });

  test("each dismiss holds longer", () => {
    const steps = setupSteps(facts());
    const at = (n: number, ago: number) => ({ [nudgeSnoozeKey("team")]: now - ago, [nudgeCountKey("team")]: n });
    expect(pickSetupNudge(steps, at(1, NUDGE_SNOOZES[0] + 1), now)).not.toBeNull();
    expect(pickSetupNudge(steps, at(2, NUDGE_SNOOZES[0] + 1), now)).toBeNull();
    expect(pickSetupNudge(steps, at(2, NUDGE_SNOOZES[1] + 1), now)).not.toBeNull();
    expect(pickSetupNudge(steps, at(9, NUDGE_SNOOZES[2] + 1), now)).toBeNull();
  });
});

test("texting follows notifications only with a live line and never gets a nudge", () => {
  expect(setupSteps(facts()).some((s) => s.key === "phone")).toBe(false);
  for (const phonePaired of [false, true]) {
    const steps = setupSteps(facts({ phonePaired, teams: [team()] }));
    const phone = steps[steps.findIndex((s) => s.key === "notifications") + 1];
    expect(phone).toMatchObject({ key: "phone", label: "Text with codecast", done: phonePaired });
    expect(pickSetupNudge(steps.map((s) => ({ ...s, done: s.key !== "phone" })), {})).toBeNull();
  }
});
