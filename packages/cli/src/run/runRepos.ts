/**
 * The daemon's pass over the repositories of `cast run` on this machine (~/.codecast/run/repos), at its start: a machine that
 * gets no run has nobody else to switch git's own clean-up off in them. Every run does the same (hostRunner.ts, prep).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { codecastPath } from "../codecastDir.js";
import { noCleanup, switchOffCleanup } from "../gitNoCleanup.js";
import { execFileAsync } from "../proc.js";

export function settleRunRepos(root: string = process.env.CAST_RUN_ROOT || codecastPath("run")): Promise<void> {
  const git = async (args: string[]) => {
    try {
      return { ok: true, out: String((await execFileAsync("git", args, { encoding: "utf-8", timeout: 10_000 })).stdout) };
    } catch {
      return { ok: false, out: "" };
    }
  };
  return switchOffCleanup({ fs, path, settings: noCleanup(), git }, path.join(root, "repos"));
}
