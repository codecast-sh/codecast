// What a cloud start says it copies and what it says stays: one list each, no file on both.
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cloudCopyPlan, planLaptopSeed } from "./transfer";
import { git, write } from "./transfer.testkit";

test("a guessed setup file is copied and not said to stay; a start that moved leaves it", async () => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cloud-copy-plan-")));
  try {
    git(repo, "init", "-q", "--initial-branch=main");
    write(repo, "app.txt", "app\n");
    git(repo, "add", "app.txt");
    git(repo, "-c", "user.name=Cloud Test", "-c", "user.email=cloud@test.local", "-c", "commit.gpgsign=false", "commit", "-qm", "start");
    write(repo, ".env", "PORT=3000\n");
    write(repo, ".envrc", "export A=1\n");
    write(repo, "deploy.pem", "x\n");
    const { skipped } = await planLaptopSeed(repo);
    expect(skipped!.map((s) => s.path).sort()).toEqual([".env", ".envrc", "deploy.pem"]);
    const plan = cloudCopyPlan(repo, skipped);
    expect(plan.files).toEqual([".env"]);
    expect(plan.stays.map((s) => s.path).sort()).toEqual([".envrc", "deploy.pem"]);
    const moved = cloudCopyPlan(repo, skipped, { namedOnly: true });
    expect(moved.files).toEqual([]);
    expect(moved.stays.map((s) => s.path).sort()).toEqual([".env", ".envrc", "deploy.pem"]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}, 60_000);

test("a file the setup list names in a folder named like a credential is copied, and only its neighbours stay", async () => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cloud-copy-plan-")));
  try {
    git(repo, "init", "-q", "--initial-branch=main");
    write(repo, ".codecast/workspace.toml", '[setup]\ncopy = [".aws/config"]\n');
    git(repo, "add", ".codecast/workspace.toml");
    git(repo, "-c", "user.name=Cloud Test", "-c", "user.email=cloud@test.local", "-c", "commit.gpgsign=false", "commit", "-qm", "start");
    write(repo, ".aws/config", "x\n");
    write(repo, ".aws/credentials", "x\n");
    const { skipped } = await planLaptopSeed(repo);
    const plan = cloudCopyPlan(repo, skipped);
    expect(plan.files).toContain(".aws/config");
    expect(plan.stays).toEqual([{ path: ".aws/credentials", reason: "credential" }]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}, 60_000);
