import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const read = (file: string) => readFileSync(resolve(root, file), "utf8");
const manifest = (file: string) => JSON.parse(read(file));

describe("native typecheck entry points", () => {
  test("local scripts use the shared scheduler for every program", () => {
    expect(manifest("package.json").scripts.typecheck).toBe("cast check --all");
    for (const name of ["cli", "convex", "web", "mobile", "evals", "playground"]) {
      expect(manifest(`packages/${name}/package.json`).scripts.typecheck).toBe(
        `cast check ${name === "web" ? "web sim" : name}`,
      );
    }
  });

  test("CI and local tooling pin a runtime with native incremental checking", () => {
    const setup = Bun.YAML.parse(read(".github/actions/setup-bun/action.yml")) as any;
    expect(manifest("package.json").packageManager).toBe(`bun@${setup.inputs["bun-version"].default}`);
    expect(setup.inputs["bun-version"].default).toBe("1.5.0");
    expect(read("scripts/ci/ci-pool-hosts.sh")).toContain('.packageManager | sub("^bun@"; "")');
    const config = Bun.TOML.parse(read(".codecast/check.toml")) as any;
    expect(config.checker).toBe("bun");
    expect(read(".gitignore").split("\n")).toContain("*.bun-check.tsbuildinfo");
  });
});
