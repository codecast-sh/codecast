/**
 * Manifest resolver: merges detection defaults with the user's
 * .codecast/workspace.toml override (if any).
 *
 * Merge semantics (lowest → highest precedence):
 *   1. Detection defaults
 *   2. .codecast/workspace.toml file
 *
 * Per-field rules:
 *   - setup.copy: a written list replaces detection, `copy = []` included,
 *     which copies none; a missing key keeps detection's list.
 *   - setup.{share,install,generate,migrate}: file replaces detection per field
 *     if non-empty, else detection is kept. (Replace, not append — explicit lists
 *     mean "this is the full set"; otherwise users couldn't remove a
 *     misdetected step.)
 *   - ports / services / env: per-key merge. File's keys override detection's
 *     keys with the same name; detection's other keys are preserved.
 *   - teardown.run: file replaces detection if present.
 *   - detected: detection's value is preserved unless the file explicitly
 *     overrides it (rare; mostly a diagnostic label).
 *
 * Env-var overrides (e.g., CODECAST_WORKSPACE_*) are intentionally out of
 * scope for v1 — see plan.
 */

import * as path from "node:path";
import { AGENT_CONTEXT_ROOTS, collectProjectContext } from "../cloud/mirror/discovery.js";
import { readLocalConfig } from "../config/readLocalConfig.js";
import { detectProject } from "./detect.js";
import { DEFAULT_BROWSER, MANIFEST_REL_PATH, parseManifest } from "./manifest.js";
import { setupMayFill } from "./share.js";
import { startersAtHand, withStartersAtHand } from "./starter.js";
import type { BrowserSpec, SetupSpec, WorkspaceManifest } from "./types.js";

export { MANIFEST_REL_PATH };

/**
 * Resolve the merged workspace manifest for a repo.
 * Reads detection + .codecast/workspace.toml; returns the merged result,
 * with the project's untracked agent-config files (CLAUDE.local.md, an
 * untracked skill, .claude/settings.local.json, …) appended to setup.copy at
 * file granularity so a worktree — local or cloud — starts with them.
 */
export function resolveManifest(repoRoot: string, inputRoot = repoRoot): WorkspaceManifest {
  const detected = detectProject(repoRoot);
  if (inputRoot !== repoRoot) {
    // The input root is the checkout files are taken from, so its copy and
    // share lists are the ones that describe real paths on this machine.
    const fromInput = detectProject(inputRoot);
    detected.setup.copy = fromInput.setup.copy;
    detected.setup.share = fromInput.setup.share;
  }
  const file = parseManifest(path.join(inputRoot, MANIFEST_REL_PATH));
  const merged = withAgentConfigCopies(mergeManifests(detected, file), inputRoot ?? repoRoot, { isInputRoot: inputRoot !== repoRoot });
  // Last, after the agent files: a starter path any manifest at hand names (the input root's, this checkout's,
  // its main checkout's) is never copied, whichever list put it there.
  return withStartersAtHand(merged, startersAtHand([inputRoot, repoRoot], [merged]));
}

export const AGENT_CONFIG_COPY_CANDIDATES: readonly string[] = [
  ...AGENT_CONTEXT_ROOTS, "CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "AGENTS.override.md", "GEMINI.md", ".mcp.json",
];

export function withAgentConfigCopies(
  manifest: WorkspaceManifest,
  root: string,
  opts: { isInputRoot: boolean; warn?: (m: string) => void },
): WorkspaceManifest {
  // Agent context only: without it the walk copies every untracked .md file and everything under a docs/ or
  // scripts/ folder, so another session's work in progress landed in every new worktree (ct-102042).
  const context = collectProjectContext({ root, includeTracked: opts.isInputRoot, agentContextOnly: true, includeAncestors: false, withinRoot: true, tolerateMissing: true, config: readLocalConfig() });
  for (const skipped of context.skipped) opts.warn?.(`agent config ${skipped.path} skipped: ${skipped.reason}`);
  const existing = manifest.setup.copy;
  const additions = context.files.filter((f) => f.scope === "project")
    .map((f) => f.relativePath)
    .filter((rel) => !existing.some((entry) => entry === rel || rel.startsWith(`${entry.replace(/\/+$/, "")}/`)));
  return additions.length ? { ...manifest, setup: { ...manifest.setup, copy: [...existing, ...additions] } } : manifest;
}

/** Pure merge of two manifests (used by resolveManifest and by tests). */
export function mergeManifests(
  base: WorkspaceManifest,
  override: WorkspaceManifest | null,
): WorkspaceManifest {
  const replaceArrayIfNonEmpty = <T>(o: T[], b: T[]): T[] =>
    o.length > 0 ? o : b;
  // A detected directory is shared only when no setup command that will run may fill it (share.ts); one the file lists stays.
  const withDetectedShare = (setup: SetupSpec): SetupSpec =>
    ({ ...setup, share: setup.share.filter((rel) => !setupMayFill([...setup.install, ...setup.generate, ...setup.migrate], rel)) });
  if (!override) return { ...base, setup: withDetectedShare(base.setup) };

  // copy: the parser marks a written key (copyWritten), so a written list wins
  // whole, `copy = []` included: the project copies none. A missing key keeps
  // detection's list. The marker is not carried into the result, so a resolved
  // manifest and the records saved from one keep their shape.
  //
  // The other lists cannot tell a written [] from a missing key: parseManifest
  // gives [] for both, and an empty list keeps detection's value. A project
  // that wants to silence one of those steps sets a no-op like ["true"].
  // resolver.test.ts covers both meanings.
  const setup: SetupSpec = {
    copy: override.setup.copyWritten ? override.setup.copy : replaceArrayIfNonEmpty(override.setup.copy, base.setup.copy),
    share: replaceArrayIfNonEmpty(override.setup.share, base.setup.share),
    install: replaceArrayIfNonEmpty(override.setup.install, base.setup.install),
    generate: replaceArrayIfNonEmpty(override.setup.generate, base.setup.generate),
    migrate: replaceArrayIfNonEmpty(override.setup.migrate, base.setup.migrate),
    ...((override.setup.starter ?? base.setup.starter) ? { starter: override.setup.starter ?? base.setup.starter } : {}),
  };

  const host = override.host ?? base.host;
  const ship = override.ship ?? base.ship;
  const run = override.run ?? base.run;
  return {
    ...(host ? { host } : {}),
    ...(run ? { run } : {}),
    ...(ship ? { ship } : {}),
    // Detection never maps secrets, so the file's [vault] is the whole map.
    ...(override.vault ? { vault: override.vault } : {}),
    setup: override.setup.share.length > 0 ? setup : withDetectedShare(setup),
    ports: { ...base.ports, ...override.ports },
    services: { ...base.services, ...override.services },
    env: { ...base.env, ...override.env },
    teardown: {
      run: replaceArrayIfNonEmpty(override.teardown.run, base.teardown.run),
    },
    ...(override.verify?.command ? { verify: override.verify } : base.verify ? { verify: base.verify } : {}),
    browser: mergeBrowser(base.browser, override.browser),
    backend: override.backend !== "local" ? override.backend : base.backend,
    detected: override.detected ?? base.detected,
  };
}

/**
 * Browser merge rule: file beats detection field-by-field, but only for fields
 * the file actually changed from the default. Otherwise detection wins.
 */
function mergeBrowser(base: BrowserSpec, override: BrowserSpec): BrowserSpec {
  // If override matches the default (means user didn't write [browser]), keep base.
  if (
    override.enabled === DEFAULT_BROWSER.enabled &&
    override.headless === DEFAULT_BROWSER.headless &&
    override.cdpPort.base === DEFAULT_BROWSER.cdpPort.base &&
    override.cdpPort.range === DEFAULT_BROWSER.cdpPort.range
  ) {
    return base;
  }
  // Otherwise the file wins outright — its values are an explicit user choice.
  return override;
}
