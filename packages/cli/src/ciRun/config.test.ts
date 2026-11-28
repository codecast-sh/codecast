// The two ci.toml files that exist: codecast's own and Union's (the fixture Union adopts), parsed as the runner does.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { jobSecrets, parseCiConfig } from "@codecast/shared/contracts/ciConfig";
import { planCommit } from "@codecast/shared/contracts/ciPlan";
import type { Workflow } from "@codecast/shared/contracts/ciWorkflow";
import { jobHash } from "./run.js";

const parse = (file: string) => {
  const p = parseCiConfig(Bun.TOML.parse(readFileSync(file, "utf-8")));
  if ("problems" in p) throw new Error(p.problems.join("; "));
  return p.config;
};

// Union's ci.yml, read-only, when this machine has a checkout of it.
const UNION_YML = process.env.UNION_CI_YML ?? path.join(process.env.HOME ?? "", "src/union-mobile/.codecast/worktrees/ownci-runner/.github/workflows/ci.yml");

describe("ci.toml", () => {
  test("codecast's own parses: one run per host, four job runners at once, no secrets", () => {
    const c = parse(path.join(import.meta.dir, "../../../../.codecast/ci.toml"));
    expect(c).toMatchObject({ repository: "codecast-sh/codecast", name: "codecast-ci", runs_per_host: 1, parallel_jobs: 4, secrets: {} });
    expect(c.host.mirror).toBe("/srv/ownci/mirror.git");
  });

  test("Union's grants each secret to the jobs own-ci.ts gave it, and keeps runs at one per host", () => {
    const c = parse(path.join(import.meta.dir, "fixtures/union-mobile.ci.toml"));
    expect(c.runs_per_host).toBe(1);
    expect(jobSecrets(c, "prompt-guard").sort()).toEqual(["ANTHROPIC_API_KEY", "GITHUB_TOKEN"]);
    expect(jobSecrets(c, "build-image")).toEqual(["FLY_API_TOKEN"]);
    // The test job gets no real secret: placeholders only, and its own Postgres.
    expect(jobSecrets(c, "test")).toEqual([]);
    expect(c.jobs.test!.services).toEqual(["postgres"]);
    expect(Object.entries(c.secrets).filter(([, s]) => s.public).map(([n]) => n).sort()).toEqual(["AWS_BEDROCK_REGION", "GOOGLE_LOGIN_CLIENT_ID"]);
  });

  test("a wrong ci.toml names every problem", () => {
    const p = parseCiConfig({ runs_per_host: 0, jobs: { x: { steps: [{ name: "a", run: "b" }] }, y: { services: ["nope"] } }, bogus: 1 });
    expect("problems" in p && p.problems).toEqual([
      "unknown key bogus",
      "runs_per_host must be a whole number of at least 1",
      "jobs.x: hand-written steps and their mirrors hash go together",
      "jobs.y.services must name entries of [services]",
    ]);
  });

  test.skipIf(!existsSync(UNION_YML))("against Union's ci.yml: the mirrored jobs' hashes hold, and the push path filter is GitHub's", () => {
    const c = parse(path.join(import.meta.dir, "fixtures/union-mobile.ci.toml"));
    const wf = Bun.YAML.parse(readFileSync(UNION_YML, "utf-8")) as Workflow;
    for (const [job, cfg] of Object.entries(c.jobs)) if (cfg.mirrors) expect([job, jobHash(wf.jobs[job])]).toEqual([job, cfg.mirrors]);
    const facts = { event: "push" as const, repository: "Union-AI/union-mobile", sha: "f".repeat(40), branch: "main" };
    expect(planCommit(wf, c, facts, { changed: [".codecast/line.toml"] }).triggers).toBe(false);
    const plan = planCommit(wf, c, facts, { changed: ["outreach/backend/src/x.ts"] });
    expect(plan.jobs.filter((j) => j.starts).map((j) => j.job)).toEqual(["standalone-backend-lockfile", "vendored-platform", "prompt-guard", "deploy-scripts", "build-image", "test", "pr-evals-enqueue"]);
    expect(plan.jobs.find((j) => j.job === "prompt-guard")!.runs[0]!.counts).toBe(false);
    const landing = planCommit(wf, c, { ...facts, event: "pull_request", pullRequest: { baseSha: "e".repeat(40), headSha: "f".repeat(40), baseRef: "main", headRef: "x" } }, { changed: ["README.md"] });
    expect(landing.jobs.filter((j) => j.starts).map((j) => j.job)).toEqual(["standalone-backend-lockfile", "vendored-platform", "prompt-guard", "deploy-scripts", "test", "pr-evals"]);
    expect(landing.jobs.find((j) => j.job === "prompt-guard")!.runs[0]!.counts).toBe(true);
  });
});
