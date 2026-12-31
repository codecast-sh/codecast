import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCiConfig } from "@codecast/shared/contracts/ciConfig";
import { SlotExecutor } from "./executor";

test("a cold slot requires provisioned Bun for typecheck and rejects unknown versions even on disk", () => {
  const read = (file: string) => readFileSync(join(import.meta.dir, "../../../..", file), "utf8");
  const version = read(".github/workflows/ci.yml").match(/bun-version: "([\d.]+)"/)![1]!;
  const setup = read("scripts/ci/ci-pool-hosts.sh");
  expect(setup.split("\n").some(line => line.startsWith(`install_bun ${version} `) && / [0-9a-f]{64}$/.test(line))).toBe(true);
  const parsed = parseCiConfig({});
  if ("problems" in parsed) throw new Error(parsed.problems.join("; "));
  const opt = mkdtempSync(join(tmpdir(), "slot-bun-"));
  try {
    const config = { ...parsed.config, host: { ...parsed.config.host, opt } };
    const executor = new SlotExecutor(config, 0, "test", "test", () => {});
    expect(() => executor.bunBin(version)).toThrow("rerun CI pool setup");
    const provision = (v: string) => {
      const bin = join(opt, "bun", v, "bin");
      mkdirSync(bin, { recursive: true });
      symlinkSync(process.execPath, join(bin, "bun"));
      return bin;
    };
    for (const v of [version, setup.match(/^BUN_VERSION=([\d.]+)$/m)![1]!]) {
      const bin = provision(v);
      expect(executor.bunBin(v)).toBe(bin);
    }
    provision("9.9.9");
    expect(() => executor.bunBin("9.9.9")).toThrow("unsupported");
  } finally {
    rmSync(opt, { recursive: true, force: true });
  }
});
