// A cloud start sends the laptop's unpushed commits, so a commit that holds one of the files that stay behind refuses it.
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LEFT_BEHIND_BY_DEFAULT } from "../remote/leaveBehind";
import { planLaptopSeed } from "./transfer";

test("an unpushed commit that holds one refuses the start; the same commit on another branch does not", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cloud-held-commits-")));
  try {
    const [CONVEX] = LEFT_BEHIND_BY_DEFAULT as [string];
    const origin = path.join(dir, "origin.git"), laptop = path.join(dir, "laptop");
    const git = (...args: string[]) => execFileSync("git", ["-C", laptop, "-c", "user.name=Cloud Test", "-c", "user.email=cloud@test.local", "-c", "commit.gpgsign=false", ...args], { encoding: "utf-8", stdio: "pipe" });
    const add = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(laptop, rel)), { recursive: true });
      fs.writeFileSync(path.join(laptop, rel), text);
      git("add", "-f", rel);
    };
    execFileSync("git", ["init", "-q", "--bare", "--initial-branch=main", origin]);
    execFileSync("git", ["init", "-q", "--initial-branch=main", laptop]);
    add("app.txt", "main\n");
    git("commit", "-qm", "start");
    git("remote", "add", "origin", origin);
    git("push", "-q", "origin", "main");

    git("checkout", "-qb", "aside");
    add(CONVEX, "ADMINKEY\n");
    git("commit", "-qm", "oops");
    await expect(planLaptopSeed(laptop)).rejects.toThrow("must stay on this machine");
    git("rm", "-q", CONVEX);
    git("commit", "-qm", "gone");
    await expect(planLaptopSeed(laptop)).rejects.toThrow("no remote has that commit yet");
    git("checkout", "-q", "main");
    expect((await planLaptopSeed(laptop)).source).toBe("checkout");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
