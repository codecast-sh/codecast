// codecast's own ci.toml and a made-up repository's (fixtures/example.ci.*), parsed and planned as the runner does.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { jobSecrets, parseCiConfig } from "@codecast/shared/contracts/ciConfig";
import { planCommit } from "@codecast/shared/contracts/ciPlan";
import type { Workflow } from "@codecast/shared/contracts/ciWorkflow";
import { jobHash } from "./runRules.js";

const parse = (file: string) => {
  const p = parseCiConfig(Bun.TOML.parse(readFileSync(file, "utf-8")));
  if ("problems" in p) throw new Error(p.problems.join("; "));
  return p.config;
};

const EXAMPLE = path.join(import.meta.dir, "fixtures/example.ci.toml");
const EXAMPLE_YML = path.join(import.meta.dir, "fixtures/example.ci.yml");

describe("ci.toml", () => {
  test("codecast's own parses: two runs per host, sixteen job runners at once, no secrets", () => {
    const c = parse(path.join(import.meta.dir, "../../../../.codecast/ci.toml"));
    expect(c).toMatchObject({ repository: "codecast-sh/codecast", name: "codecast-ci", runs_per_host: 2, parallel_jobs: 16, secrets: {} });
    expect(c.host.mirror).toBe("/srv/ownci/mirror.git");
  });

  test("grants each secret only to the jobs named for it, and keeps runs at one per host", () => {
    const c = parse(EXAMPLE);
    expect(c.runs_per_host).toBe(1);
    expect(jobSecrets(c, "review").sort()).toEqual(["GITHUB_TOKEN", "MODEL_API_KEY"]);
    expect(jobSecrets(c, "evals").sort()).toEqual(["MODEL_API_KEY", "REGION"]);
    // The mirrored test job gets no secret, only its own Postgres.
    expect(jobSecrets(c, "test")).toEqual([]);
    expect(c.jobs.test!.services).toEqual(["postgres"]);
    expect(Object.entries(c.secrets).filter(([, s]) => s.public).map(([n]) => n)).toEqual(["REGION"]);
  });

  test("mirrors takes one hash or a list, and a hand-written step may name the ci.yml step it stands in for", () => {
    const ok = parseCiConfig({ jobs: { t: { mirrors: ["aaaaaaaaaaaa", "bbbbbbbbbbbb"], steps: [{ name: "x", run: "y", ci: "Run x" }] } } });
    expect("config" in ok && ok.config.jobs.t!.mirrors).toEqual(["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
    const bad = parseCiConfig({ jobs: { t: { mirrors: [], steps: [{ name: "x", run: "y", ci: 3 }] } } });
    expect("problems" in bad && bad.problems).toEqual([
      "jobs.t.mirrors must be the 12-hex hash, or a list of them, of the job's ci.yml definition",
      "jobs.t.steps[0].ci must name a ci.yml step",
    ]);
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

  test("against its ci.yml: the mirrored job's hash holds, the push path filter is GitHub's, and a pull request counts what a push only warns on", () => {
    const c = parse(EXAMPLE);
    const wf = Bun.YAML.parse(readFileSync(EXAMPLE_YML, "utf-8")) as Workflow;
    for (const [job, cfg] of Object.entries(c.jobs)) if (cfg.mirrors) expect([cfg.mirrors].flat()).toContain(jobHash(wf.jobs[job]));
    const facts = { event: "push" as const, repository: "acme/app", sha: "f".repeat(40), branch: "main" };
    expect(planCommit(wf, c, facts, { changed: ["docs/readme.md"] }).triggers).toBe(false);
    const push = planCommit(wf, c, facts, { changed: ["app/main.ts"] });
    expect(push.jobs.filter((j) => j.starts).map((j) => j.job)).toEqual(["lint", "test", "review"]);
    expect(push.jobs.find((j) => j.job === "review")!.runs[0]!.counts).toBe(false);
    const pr = planCommit(wf, c, { ...facts, event: "pull_request", pullRequest: { baseSha: "e".repeat(40), headSha: "f".repeat(40), baseRef: "main", headRef: "x" } }, { changed: ["docs/readme.md"] });
    expect(pr.jobs.filter((j) => j.starts).map((j) => j.job)).toEqual(["lint", "test", "review", "evals"]);
    expect(pr.jobs.find((j) => j.job === "review")!.runs[0]!.counts).toBe(true);
  });
});
