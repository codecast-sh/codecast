// ct-110840: a machine without tmux cannot take inbox messages or remote
// session control, yet the only thing that says so is a status notice that
// one Dismiss hides for 30 days. The setup model every opt-in surface reads
// (sidebar checklist, setup nudge) has no tmux step at all, so after that
// dismiss nothing reminds the person of the fix, and the nudge asks for a
// team, an invite and a shared repo first.
//
// The facts below name tmux the way the daemon reports it (`has_tmux` on the
// user, `cli_platform` for the install command).
import { describe, expect, test } from "bun:test";
import { pickSetupNudge, setupSteps, type SetupFacts } from "../setupProgress";

const now = 1_000_000_000_000;

const facts = (over: Record<string, unknown> = {}): SetupFacts =>
  ({
    connected: true,
    team: null,
    agentFeatures: { on: 0, total: 5 },
    notifications: "granted",
    desktopOffered: false,
    ...over,
  }) as SetupFacts;

const tmuxStep = (f: SetupFacts) => setupSteps(f).find((s) => String(s.key) === "tmux");

describe("missing tmux in first-run setup", () => {
  test("the checklist carries an undone tmux step, with the install command, while tmux is missing", () => {
    const step = tmuxStep(facts({ hasTmux: false, platform: "darwin" }));
    expect(step).toBeDefined();
    expect(step?.done).toBe(false);
    expect(step?.state).toContain("brew install tmux");
  });

  test("the nudge asks for tmux before team, invite and share", () => {
    const steps = setupSteps(facts({ hasTmux: false, platform: "linux" }));
    expect(String(pickSetupNudge(steps, {}, now)?.key)).toBe("tmux");
  });

  test("dismissing the tmux-missing notice does not drop the tmux step from setup", () => {
    const steps = setupSteps(facts({ hasTmux: false, platform: "darwin" }));
    expect(String(pickSetupNudge(steps, { tmux_missing: now - 1000 }, now)?.key)).toBe("tmux");
  });

  test("once tmux is installed the step is gone, and people with tmux see no change", () => {
    expect(tmuxStep(facts({ hasTmux: true, platform: "darwin" }))).toBeUndefined();
    expect(String(pickSetupNudge(setupSteps(facts({ hasTmux: true })), {}, now)?.key)).toBe("team");
  });
});
