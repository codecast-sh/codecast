import { describe, expect, test } from "bun:test";

import {
  AREAS,
  GATED_JOBS,
  areaOf,
  classifyChangedPaths,
  formatScope,
  jobFlag,
  touchesPlatform,
  touchesComputer,
  computerScope,
  touchesInjection,
  injectionScope,
} from "./changed-path-scope";

const flags = (files: string[]) => classifyChangedPaths(files).flags;

describe("areaOf", () => {
  test("maps each package to its area", () => {
    expect(areaOf("packages/cli/src/daemon.ts")).toBe("cli");
    expect(areaOf("packages/evals/src/x.ts")).toBe("evals");
    expect(areaOf("packages/web/components/DiffView.tsx")).toBe("web");
    expect(areaOf("packages/convex/convex/tasks.ts")).toBe("convex");
    expect(areaOf("packages/shared/contracts/agentClients.ts")).toBe("shared");
    expect(areaOf("platform/packages/engine/src/index.ts")).toBe("platform");
    expect(areaOf("platform/vendor-manifest.txt")).toBe("platform");
    expect(areaOf("packages/electron/main.js")).toBe("electron");
    expect(areaOf("packages/playground/src/main.tsx")).toBe("playground");
    expect(areaOf("infra/convex-host/Caddyfile")).toBe("infra");
    expect(areaOf("infra/README.md")).toBe("infra");
    expect(areaOf("packages/mobile/app/index.tsx")).toBe("mobile");
    expect(areaOf("packages/browser-extension/background.js")).toBe("extension");
    expect(areaOf("packages/vscode-extension/src/extension.ts")).toBe("extension");
    expect(areaOf(".claude-plugin/marketplace.json")).toBe("cli");
    expect(areaOf("plugins/codecast-messaging/hooks/hooks.json")).toBe("cli");
    expect(areaOf("plugins/codecast-messaging/scripts/session-start.sh")).toBe("cli");
    expect(areaOf("plugins/codecast-messaging/.claude-plugin/plugin.json")).toBe("cli");
  });

  test("a plugin edit is not an unknown path: it runs the cli areas, not the full matrix", () => {
    const scope = classifyChangedPaths(["plugins/codecast-messaging/hooks/hooks.json", ".claude-plugin/marketplace.json"]);
    expect(scope.forcedBy).toEqual([]);
    expect(scope.flags.cli).toBe(true);
    expect(scope.flags.web).toBe(false);
    expect(classifyChangedPaths(["plugins/codecast-messaging/README.md"]).forcedBy).toEqual([]);
  });

  test("maps prose at the repo root to docs", () => {
    expect(areaOf("README.md")).toBe("docs");
    expect(areaOf("CLAUDE.md")).toBe("docs");
    expect(areaOf("docs/architecture/sync-host.md")).toBe("docs");
    expect(areaOf(".github/ISSUE_TEMPLATE/bug.md")).toBe("docs");
    expect(areaOf("QUARANTINE.md")).toBe("docs");
    expect(areaOf("plans/README.md")).toBe("docs");
    expect(areaOf("plugins/codecast-messaging/README.md")).toBe("docs");
    expect(areaOf("plugins/codecast-messaging/skills/codecast-messaging/SKILL.md")).toBe("docs");
  });

  test("claims nothing it does not recognise", () => {
    expect(areaOf("package.json")).toBeNull();
    expect(areaOf("bun.lock")).toBeNull();
    expect(areaOf(".github/workflows/ci.yml")).toBeNull();
    expect(areaOf("scripts/ci/changed-path-scope.ts")).toBeNull();
    expect(areaOf("scripts/vendor-platform.sh")).toBeNull();
    expect(areaOf("dev.sh")).toBeNull();
    expect(areaOf("nginx.dev.conf.example")).toBeNull();
  });
});

describe("touchesPlatform", () => {
  test("claims the mirror and the manifests the mirror is derived from", () => {
    expect(touchesPlatform("platform/packages/keys/src/index.ts")).toBe(true);
    expect(touchesPlatform("platform/vendor-manifest.txt")).toBe(true);
    expect(touchesPlatform("packages/web/package.json")).toBe(true);
    expect(touchesPlatform("packages/cli/package.json")).toBe(true);
  });

  test("claims nothing else", () => {
    expect(touchesPlatform("packages/web/components/DiffView.tsx")).toBe(false);
    // Only a workspace root manifest declares an @platform dep; one nested
    // inside a package is a fixture or a bundled copy.
    expect(touchesPlatform("packages/cli/src/fixtures/package.json")).toBe(false);
    expect(touchesPlatform("package.json")).toBe(false);
    expect(touchesPlatform("docs/architecture/sync-host.md")).toBe(false);
  });
});

describe("classifyChangedPaths", () => {
  // The jobs one change runs. Each set follows from what the job's files
  // import or read (test-reach.test.ts checks those edges against the tree).
  const ran = (files: string[]) => GATED_JOBS.filter((job) => flags(files)[jobFlag(job)]).sort();

  test("a docs-only change runs the cli and shared suites, which read docs/", () => {
    const result = flags(["docs/architecture/sync-host.md", "README.md"]);
    expect(result.docs).toBe(true);
    expect(ran(["docs/architecture/sync-host.md", "README.md"])).toEqual(["test-cli", "test-shared"]);
    for (const area of AREAS) {
      if (area !== "docs") expect(result[area]).toBe(false);
    }
  });

  // The few web and convex test files that import cli code run in
  // test-always instead.
  test("a cli change runs build, typecheck and the cli tests", () => {
    expect(ran(["packages/cli/src/daemon.ts"])).toEqual(["build", "test-cli", "typecheck"]);
  });

  // convex source imports web code. The cli test files that read web files
  // run in test-always instead.
  test("a web change runs lint and the web, convex and mobile tests", () => {
    expect(ran(["packages/web/components/DiffView.tsx"])).toEqual(
      ["build", "lint", "test-convex", "test-mobile", "test-web", "typecheck"],
    );
  });

  test("a convex change runs the convex, web, cli, mobile and electron tests", () => {
    expect(ran(["packages/convex/convex/tasks.ts"])).toEqual(
      ["build", "test-cli", "test-convex", "test-electron", "test-mobile", "test-web", "typecheck"],
    );
  });

  // The eval home's unit tests are a step of test-cli.
  test("an evals change runs typecheck and the cli tests without forcing every job", () => {
    const scope = classifyChangedPaths(["packages/evals/src/x.ts"]);
    expect(scope.forcedBy).toEqual([]);
    expect(ran(["packages/evals/src/x.ts"])).toEqual(["test-cli", "typecheck"]);
  });

  test("a shared change runs every job that reads shared", () => {
    expect(ran(["packages/shared/contracts/inboxProjection.ts"])).toEqual(
      ["build", "test-cli", "test-convex", "test-electron", "test-mobile", "test-shared", "test-web", "typecheck"],
    );
  });

  // The vendored mirror is a dependency of every package, so a change to it
  // reaches every job that reads it, and the job that tests the mirror itself
  // (ct-49675). Only packages/web has a lint script.
  test("a vendored platform change runs every job but lint", () => {
    const result = flags(["platform/packages/engine/src/store.ts"]);
    expect(result.platform).toBe(true);
    expect(result.shared).toBe(false);
    expect(ran(["platform/packages/engine/src/store.ts"])).toEqual(GATED_JOBS.filter((job) => job !== "lint").sort());
  });

  test("a workspace manifest re-checks the mirror it declares", () => {
    // The mirror's package set is read out of these files, so adopting or
    // dropping an @platform dep here is what makes the mirror wrong.
    const result = flags(["packages/web/package.json"]);
    expect(result.run_test_platform).toBe(true);
    expect(result.web).toBe(true);
    expect(result.run_lint).toBe(true);
  });

  test("changes that cannot touch the mirror leave its job alone", () => {
    expect(flags(["packages/web/components/DiffView.tsx"]).run_test_platform).toBe(false);
    expect(flags(["packages/cli/src/daemon.ts"]).run_test_platform).toBe(false);
    expect(flags(["packages/shared/contracts/agentClients.ts"]).run_test_platform).toBe(false);
    expect(flags(["docs/architecture/sync-host.md"]).run_test_platform).toBe(false);
  });

  test("a mobile change runs the mobile tests and typecheck", () => {
    expect(flags(["packages/mobile/app/index.tsx"]).mobile).toBe(true);
    expect(ran(["packages/mobile/app/index.tsx"])).toEqual(["test-mobile", "typecheck"]);
  });

  // web imports electron's window registry, so an electron change reaches
  // every job that loads web code.
  test("an electron change runs the electron tests and everything that loads web", () => {
    const file = "packages/electron/main.js";
    expect(flags([file]).electron).toBe(true);
    expect(ran([file])).toEqual(["build", "test-electron", "test-mobile", "test-web", "typecheck"]);
  });

  // Nothing imports the playground; the root build and typecheck cover it.
  test("a playground change runs build and typecheck only", () => {
    const scope = classifyChangedPaths(["packages/playground/src/main.tsx"]);
    expect(scope.forcedBy).toEqual([]);
    expect(ran(["packages/playground/src/main.tsx"])).toEqual(["build", "typecheck"]);
  });

  // infra's own tests run in test-always; no gated job reads infra/.
  test("an infra change runs no gated job", () => {
    const scope = classifyChangedPaths(["infra/convex-host/Caddyfile", "infra/README.md"]);
    expect(scope.forcedBy).toEqual([]);
    expect(scope.flags.infra).toBe(true);
    expect(ran(["infra/convex-host/Caddyfile"])).toEqual([]);
  });

  // The CLI carries the extension to cloud hosts (browser/hostExtension.ts),
  // so an extension change runs the cli tests too.
  test("an extension change runs build and the cli tests", () => {
    expect(ran(["packages/browser-extension/background.js"])).toEqual(["build", "test-cli"]);
  });

  // The installed-apps tests read shared's pageApp contract and convex's castData.
  test("the electron tests rerun for the vendored @platform/desktop and the contracts they read", () => {
    expect(flags(["platform/packages/desktop/src/index.js"]).run_test_electron).toBe(true);
    expect(flags(["packages/electron/package.json"]).run_test_electron).toBe(true);
    expect(flags(["packages/web/components/DiffView.tsx"]).run_test_electron).toBe(false);
    expect(flags(["packages/shared/contracts/pageApp.ts"]).run_test_electron).toBe(true);
    expect(flags(["packages/convex/convex/lib/castData.ts"]).run_test_electron).toBe(true);
  });

  test("an empty diff runs everything", () => {
    const result = flags([]);
    for (const area of AREAS) expect(result[area]).toBe(true);
    for (const job of GATED_JOBS) expect(result[jobFlag(job)]).toBe(true);
    expect(classifyChangedPaths([]).forcedBy).toEqual(["empty diff"]);
  });

  test("blank lines from an empty git diff still count as empty", () => {
    expect(flags(["", "  ", "\n"]).run_test_cli).toBe(true);
  });

  test("an unrecognised path runs everything and names itself", () => {
    const scope = classifyChangedPaths(["tools/railway/web.toml"]);
    for (const job of GATED_JOBS) expect(scope.flags[jobFlag(job)]).toBe(true);
    expect(scope.forcedBy).toEqual(["tools/railway/web.toml"]);
  });

  test("a lockfile or workflow change runs everything", () => {
    expect(flags(["bun.lock"]).run_test_web).toBe(true);
    expect(flags([".github/workflows/ci.yml"]).run_test_cli).toBe(true);
    expect(flags(["scripts/ci/changed-path-scope.ts"]).run_build).toBe(true);
  });

  test("one unrecognised path outweighs a pile of docs", () => {
    expect(flags(["README.md", "package.json"]).run_lint).toBe(true);
  });

  test("emits one key=value line per flag", () => {
    const lines = formatScope(classifyChangedPaths(["packages/cli/src/daemon.ts"])).split("\n");
    expect(lines).toContain("cli=true");
    expect(lines).toContain("web=false");
    expect(lines).toContain("run_test_cli=true");
    expect(lines).toContain("run_lint=false");
    expect(lines).toHaveLength(AREAS.length + GATED_JOBS.length);
  });
});

test("the classifier runs as a script and prints the flags", async () => {
  const proc = Bun.spawn(["bun", new URL("./changed-path-scope.ts", import.meta.url).pathname], {
    stdin: new TextEncoder().encode("packages/mobile/app/index.tsx\n"),
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(stdout.split("\n")).toContain("run_test_mobile=true");
  expect(stdout.split("\n")).toContain("run_test_web=false");
});

describe("computer test scope", () => {
  test("runs for computer source, native helpers and verification scripts", () => {
    for (const file of [
      "packages/cli/src/computer/client.ts",
      "packages/cli/src/computer/__fixtures__/fakeHelper.ts",
      "packages/cli/native/computer-use-macos/Package.swift",
      "packages/cli/scripts/computer-verify.ts",
    ]) expect(touchesComputer(file)).toBe(true);
  });

  test("does not run for unrelated CLI, web or documentation changes", () => {
    for (const file of ["packages/cli/src/daemon.ts", "packages/web/index.ts", "docs/README.md", ""])
      expect(touchesComputer(file)).toBe(false);
  });

  // Same fail-closed rule as classifyChangedPaths: an empty diff is a failed
  // git command or a missing base, not a no-op.
  test("an empty diff runs the helper lane, an unrelated one skips it", () => {
    expect(computerScope([])).toBe(true);
    expect(computerScope(["", "  "])).toBe(true);
    expect(computerScope(["packages/cli/src/daemon.ts"])).toBe(false);
    expect(computerScope(["packages/cli/src/daemon.ts", "packages/cli/src/computer/client.ts"])).toBe(true);
  });

  test("the script prints the fail-closed flag on empty input", async () => {
    const proc = Bun.spawn(["bun", new URL("./changed-path-scope.ts", import.meta.url).pathname, "--computer-only"], {
      stdin: new TextEncoder().encode("\n"),
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(stdout.trim()).toBe("run_test_computer=true");
  });
});

describe("injection suite scope", () => {
  test("runs for the daemon, the paste path and the agent client contract", () => {
    for (const file of [
      "packages/cli/src/daemon.ts",
      "packages/cli/src/tmuxPaste.ts",
      "packages/shared/contracts/agentClients.ts",
    ]) expect(touchesInjection(file)).toBe(true);
  });

  test("does not run for other files", () => {
    for (const file of ["packages/cli/src/daemon.test.ts", "packages/cli/src/index.ts", "docs/README.md", ""])
      expect(touchesInjection(file)).toBe(false);
  });

  // Every commit of a push is in the list ci.yml hands over, so an injection
  // change in an earlier commit of a multi-commit push still counts.
  test("an empty diff runs the suites, an unrelated one skips them", () => {
    expect(injectionScope([])).toBe(true);
    expect(injectionScope(["", "  "])).toBe(true);
    expect(injectionScope(["packages/cli/src/index.ts"])).toBe(false);
    expect(injectionScope(["packages/cli/src/index.ts", "packages/cli/src/tmuxPaste.ts"])).toBe(true);
  });

  test("the script prints the flag", async () => {
    const run = async (input: string) => {
      const proc = Bun.spawn(["bun", new URL("./changed-path-scope.ts", import.meta.url).pathname, "--injection-only"], {
        stdin: new TextEncoder().encode(input),
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      return stdout.trim();
    };
    expect(await run("\n")).toBe("run_test_injection=true");
    expect(await run("packages/web/index.ts\n")).toBe("run_test_injection=false");
    expect(await run("packages/cli/src/daemon.ts\n")).toBe("run_test_injection=true");
  });
});
