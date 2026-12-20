// `cast line deploy` against production's real sha (ct-114502). Synthetic data, shaped like Dec 18-19: production ran
// 149e059b78 with 58 commits on main waiting while every deploy failed at Gate, and the stage said every fix was live.
import { describe, expect, test } from "bun:test";
import { formatStage, type DeployStageReply } from "./lineDeploy";

const NOW = Date.UTC(2026, 11, 19, 8, 0);
const stage = (production: DeployStageReply["production"]): DeployStageReply => ({
  project: { _id: "p1", short_id: "pj-1", title: "Agent Quality" },
  deploy: { command: "./deploy.sh --sha $sha", target: "production", trigger: "person" },
  device_id: "dev", root: "/repo", waiting: [], open: null, production,
});
const behind = {
  target: "production", repository: "acme/app", live_sha: "149e059b78aa", read_at: NOW - 3 * 60_000, behind: 58, head_sha: "4edb813222bb", failed: 29,
  failures: [{ short_id: "dp-7224", sha: "4edb813222bb", at: NOW - 3_600_000, reason: "Stopped at Gate: Run dp-7224 ended: failed (ci=success evals=failure deploy=skipped)" }],
};

describe("the stage against production", () => {
  test("production behind main with failed deploys: it says so and names them, never that every fix is live", () => {
    const realNow = Date.now;
    Date.now = () => NOW;
    try {
      const text = formatStage(stage(behind));
      expect(text).not.toContain("every shipped fix is live");
      expect(text).toContain("production runs 149e059b78, read 3 min ago: 58 commits behind main (4edb813222).");
      expect(text).toContain("29 deploys failed since it went live, the newest 1:");
      expect(text).toContain("  dp-7224  4edb813222  Stopped at Gate: Run dp-7224 ended: failed (ci=success evals=failure deploy=skipped)");
      expect(text).toContain("No shipped fix is waiting to go out.");
    } finally {
      Date.now = realNow;
    }
  });

  test("every fix is live only when production runs main's last commit for it and nothing failed", () => {
    expect(formatStage(stage({ ...behind, behind: 0, failed: 0, failures: [] }))).toContain("Nothing is waiting to go out: every shipped fix is live.");
    expect(formatStage(stage({ ...behind, behind: null, failed: 0, failures: [] }))).toContain("which is not a commit on acme/app's main as codecast has read it");
    // A backend older than this names no target: the stage claims nothing about production.
    expect(formatStage(stage(undefined))).toContain("No shipped fix is waiting to go out.");
  });
});
