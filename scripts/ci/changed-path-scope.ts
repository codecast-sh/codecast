#!/usr/bin/env bun
// Classifies the files a pull request or a push to main touches into areas, then derives one
// boolean per CI job from those areas. `.github/workflows/ci.yml` reads the
// booleans from `code_paths` and gates each job on its own.
//
// Why: a docs-only pull request used to start the whole matrix — build,
// typecheck, lint and three test jobs (ct-49562).
//
// Anything this file does not recognise turns every flag true, so a new
// top-level directory runs the full matrix until someone maps it here. A false
// is a claim that nothing the job covers changed, and only the mappings below
// can make that claim.

export const AREAS = [
  "cli",
  // packages/evals, the eval home. Its own area rather than part of "cli":
  // web tests read its token files, so folding it into "cli" would make every
  // cli change run the web suite.
  "evals",
  "web",
  "convex",
  "shared",
  // The vendored @platform mirror. Its own area rather than a corner of
  // "shared", so the job that tests it and checks it for drift can gate on
  // just that mirror (ct-49675).
  "platform",
  "electron",
  "mobile",
  "extension",
  // packages/playground: its own Vite shell and its own Convex deployment. It
  // is built and typechecked by the root jobs; nothing else imports it.
  "playground",
  // infra/: host and worker config and code. No gated job reads it. Its own
  // tests run in test-always on every change.
  "infra",
  "docs",
] as const;

export type Area = (typeof AREAS)[number];

// Which areas make each ci.yml job worth running. A job runs when any of its
// areas changed.
//
// For the package test jobs, the areas are what the job's test files reach:
// every file they import, directly or through other files (convex imports
// web's line helpers, web imports electron's window registry through the
// store), and every package directory they
// read off disk (scripts/ci/test-reach.ts computes it). A job does not have to
// list every area some file of it reaches: a test file that reaches outside
// its job's areas runs in the ungated `test-always` job on every change, along
// with every guard and ratchet test (scripts/ci/always-run-tests.ts). So these
// lists trade cost, not safety. An area belongs here when many of the job's
// files reach it; one that only a few files reach is cheaper left to
// test-always.
//
// The other jobs follow what they execute: `lint` lints packages/web only,
// `typecheck` filters to cli + web (with the sim program) + mobile +
// convex + evals + playground, and `build` builds web, cli, the extensions and playground.
export const JOB_AREAS: Record<string, Area[]> = {
  // About 750 of 1,220 web test files reach convex and 680 reach electron.
  "test-web": ["web", "convex", "electron", "shared", "platform"],
  // About 480 of 620 convex test files import web code through convex source.
  "test-convex": ["convex", "web", "shared", "platform"],
  // The web bundle pulls in convex and electron source the same way its tests
  // do (see test-web).
  build: ["cli", "web", "convex", "shared", "electron", "extension", "playground", "platform"],
  // The cli program's rootDir is the repo root and it imports the convex
  // generated api, so a convex change can break the cli typecheck too. The web
  // program reaches electron's window registry.
  typecheck: ["cli", "evals", "web", "mobile", "convex", "shared", "electron", "playground", "platform"],
  // Also runs the eval home's unit tests. About 160 files import convex, and
  // about 60 reach a README under docs/ through decisionKit.ts. About 180
  // reach the browser extension, which the CLI carries for cloud hosts
  // (browser/hostExtension.ts reads packages/browser-extension/shipped.mjs).
  "test-cli": ["cli", "evals", "convex", "docs", "shared", "platform", "extension"],
  // The mirror's own job: its package tests, and the drift check. Every other
  // job lists "platform" too, because the mirror is a dependency of all of
  // them and is its own area, not part of "shared".
  "test-platform": ["platform"],
  // The shell requires @platform/desktop. The installed-apps tests read their
  // contracts from the other side: tiers.json is generated from
  // shared/contracts/pageApp.ts, and the sandboxed preload test runs convex's
  // castData client in a real Electron renderer, which test-always cannot host.
  "test-electron": ["electron", "convex", "shared", "platform"],
  // The mobile guards, which walk the native bundle's import graph with cli's
  // bench walker, run in test-always on every change.
  "test-mobile": ["mobile", "web", "convex", "electron", "shared", "platform"],
  // The head of people prompt test reads its spec from docs/. The suite's
  // tree-wide files (the doc references guard and the max lines ratchet) run
  // in test-always on every change.
  "test-shared": ["shared", "docs", "platform"],
  lint: ["web"],
};

export const GATED_JOBS = Object.keys(JOB_AREAS);

/**
 * Jobs that report without gating: outside `verify`, `continue-on-error`, and
 * so free to be red while a feature is still landing. They reuse a gated job's
 * flag rather than earning one, because the areas that make a job worth running
 * do not change when the job stops being required.
 *
 * `computer-macos` builds and exercises the `cast computer` helper, which needs
 * a Mac and a Swift toolchain, and runs the cli test files whose cases skip
 * anywhere but darwin. It becomes a gate — moved into JOB_AREAS and into
 * verify — after ten green runs in a row (ct-49523).
 */
export const ADVISORY_JOBS = ["computer-macos"];

/** The `code_paths` output name carrying a job's gate. */
export function jobFlag(job: string): string {
  return `run_${job.replace(/-/g, "_")}`;
}

const AREA_PREFIXES: Array<[Exclude<Area, "docs">, string[]]> = [
  ["cli", ["packages/cli/"]],
  // The eval home (docs/architecture/evals-home.md). Its unit tests run as a
  // step of test-cli.
  ["evals", ["packages/evals/"]],
  ["web", ["packages/web/"]],
  ["convex", ["packages/convex/"]],
  ["shared", ["packages/shared/"]],
  // The vendored mirror is its own area: a change to it runs the platform
  // tests and the manifest drift check, which "shared" alone never did
  // (ct-49675).
  ["platform", ["platform/"]],
  ["electron", ["packages/electron/"]],
  ["mobile", ["packages/mobile/"]],
  ["extension", ["packages/browser-extension/", "packages/vscode-extension/"]],
  ["playground", ["packages/playground/"]],
  ["infra", ["infra/"]],
];

const DOCS_FILES = new Set([
  "README.md",
  "CHANGELOG.md",
  "CONTRIBUTING.md",
  "CLAUDE.md",
  "AGENTS.md",
  "LICENSE",
  // Read by scripts/ci/quarantine.guard.test.ts, which the ungated ci-contract
  // job runs on every change.
  "QUARANTINE.md",
  ".github/CODEOWNERS",
  ".github/pull_request_template.md",
]);

// plans/ holds generated reports that code cites but no test reads.
const DOCS_PREFIXES = ["docs/", "plans/", ".github/ISSUE_TEMPLATE/"];

function isDocsPath(file: string): boolean {
  return DOCS_FILES.has(file) || DOCS_PREFIXES.some((prefix) => file.startsWith(prefix));
}

const PLUGIN_PREFIXES = [".claude-plugin/", "plugins/"];

/** The area a path belongs to, or null when nothing here claims it. */
export function areaOf(file: string): Area | null {
  if (PLUGIN_PREFIXES.some((prefix) => file.startsWith(prefix))) return file.endsWith(".md") ? "docs" : "cli";
  for (const [area, prefixes] of AREA_PREFIXES) {
    if (prefixes.some((prefix) => file.startsWith(prefix))) return area;
  }
  return isDocsPath(file) ? "docs" : null;
}

/**
 * Paths that make the vendored mirror worth re-checking on top of whatever area
 * they belong to. The mirror's package set is derived from the workspace
 * manifests: scripts/vendor-platform.sh reads the `@platform` dep lines out of
 * every package.json under packages. Adopting a package there is what makes the
 * mirror wrong, and the mirror check is the only thing that catches the
 * adoption landing without a re-vendor (ct-49675).
 */
export function touchesPlatform(file: string): boolean {
  return file.startsWith("platform/") || /^packages\/[^/]+\/package\.json$/.test(file);
}

export function touchesComputer(file: string): boolean {
  return file.startsWith("packages/cli/src/computer/")
    || file.startsWith("packages/cli/native/computer-use-")
    || file.startsWith("packages/cli/scripts/computer-");
}

/**
 * The computer helper's gate. Fails closed like classifyChangedPaths: an empty
 * diff is a missing base or a failed git command far more often than a real
 * no-op, so it runs the helper lane rather than skipping it.
 */
export function computerScope(files: string[]): boolean {
  const paths = files.map((file) => file.trim()).filter(Boolean);
  return paths.length === 0 || paths.some(touchesComputer);
}

/**
 * The message-injection path: the most fragile code in the daemon. A change to
 * it runs the injection suites as an extra step of test-cli (ct-49536).
 */
const INJECTION_PATHS = new Set([
  "packages/cli/src/daemon.ts",
  "packages/cli/src/tmuxPaste.ts",
  "packages/shared/contracts/agentClients.ts",
]);

export function touchesInjection(file: string): boolean {
  return INJECTION_PATHS.has(file);
}

/** The injection suites' gate. Fails closed on an empty diff, like computerScope. */
export function injectionScope(files: string[]): boolean {
  const paths = files.map((file) => file.trim()).filter(Boolean);
  return paths.length === 0 || paths.some(touchesInjection);
}

export type Scope = {
  /** Every area and job flag, in emit order. */
  flags: Record<string, boolean>;
  /** Why the classifier ran everything, empty when it filtered. */
  forcedBy: string[];
};

export function classifyChangedPaths(files: string[]): Scope {
  const paths = files.map((file) => file.trim()).filter(Boolean);
  const forcedBy: string[] = [];

  // Why fail closed: an empty diff is far more likely a broken checkout, a
  // missing merge base or a push with no usable `before` than a genuine no-op, and a wrong false
  // silently drops a gate the branch protection thinks it ran.
  if (paths.length === 0) forcedBy.push("empty diff");

  const areas = new Set<Area>();
  for (const file of paths) {
    const area = areaOf(file);
    if (touchesPlatform(file)) areas.add("platform");
    if (area === null) {
      forcedBy.push(file);
      continue;
    }
    areas.add(area);
  }

  const forced = forcedBy.length > 0;
  const flags: Record<string, boolean> = {};
  for (const area of AREAS) flags[area] = forced || areas.has(area);
  for (const [job, jobAreas] of Object.entries(JOB_AREAS)) {
    flags[jobFlag(job)] = forced || jobAreas.some((area) => areas.has(area));
  }
  return { flags, forcedBy };
}

export function formatScope(scope: Scope): string {
  return Object.entries(scope.flags)
    .map(([name, value]) => `${name}=${value ? "true" : "false"}`)
    .join("\n");
}

if (import.meta.main) {
  const stdin = await Bun.stdin.text();
  const files = stdin.split("\n");
  if (process.argv.includes("--computer-only")) {
    console.log(`run_test_computer=${computerScope(files)}`);
  } else if (process.argv.includes("--injection-only")) {
    console.log(`run_test_injection=${injectionScope(files)}`);
  } else {
    const scope = classifyChangedPaths(files);
    if (scope.forcedBy.length > 0) {
      console.error(`Running every job — unclassified input: ${scope.forcedBy.join(", ")}`);
    }
    console.log(formatScope(scope));
  }
}
