// The snippet INSTALLER: codecast's wiring around @platform/snippets.
//
// The engine — section recognition, the in-place hash-stamped rewrite, the fan
// out across instruction files, the atomic write — lives in @platform/snippets
// and is imported here. What stays codecast's: the catalog
// (@codecast/shared/contracts/snippets.ts, one table with the bodies, slugs and
// config keys, re-exported below for the CLI, the daemon and the tests), the
// candidate list getSnippetTargets reads off the agent client registry, and the
// slug wrappers that throw on a typo.
//
// The engine's content hash is byte identical to the one the catalog ships
// (both are FNV-1a over `{"scripts":[<body>]}`), so importing it changes no
// stored hash on any machine and triggers no rewrite pass across the fleet.
//
// This module lives apart from index.ts so the daemon can import it: index.ts
// runs `program.parse()` on import, so daemon.ts cannot import from it. The
// messaging snippet in particular has to be installable from the daemon's own
// startup, so memory-enabled daemons distribute it onto their machine's
// CLAUDE.md autonomously after a self-update — without a `cast` command running.

import { writeHarnessFile } from "./harness.js";
import * as os from "os";
import * as path from "path";
import { readFileSync as fsReadFileSync } from "node:fs";
import {
  type GuidanceMode,
  type SectionSpec,
  BROWSER_SECTION,
  BROWSER_SNIPPET,
  CHAT_SECTION,
  CHAT_SNIPPET,
  MESSAGING_SECTION,
  MESSAGING_SNIPPET,
  PUBLISH_SECTION,
  PUBLISH_SNIPPET,
  REFERENCES_SECTION,
  REFERENCES_SNIPPET,
  readSnippetStamp,
  renderSectionBody,
  snippetByEndMarker,
  snippetBySlug,
  stampSectionBody,
  stripSnippetStamp,
  LOCAL_AGENT_CLIENTS,
  SNIPPET_CATALOG,
} from "@codecast/shared/contracts";
import {
  applySnippet,
  cutOwnedSections,
  findOwnedSections,
  installSectionToFile as installSectionToFileWith,
  installSectionToTargets as installSectionToTargetsWith,
  nodeFs,
  removeSectionFromTargets,
  resolveTargets,
  snippetStale as snippetStaleFor,
  stampSnippet as stampSnippetFor,
  type ResolvedTarget,
  type SnippetInstallResult,
  type TargetCandidate,
} from "@platform/snippets";
import { defaultConfigDir, sharedConfigFile } from "./config/sharedConfig.js";
import { getVersion } from "./update.js";

export {
  BROWSER_SECTION,
  BROWSER_SNIPPET,
  BROWSER_SNIPPET_END,
  CHAT_SECTION,
  CHAT_SNIPPET,
  CHAT_SNIPPET_END,
  MESSAGING_SECTION,
  MESSAGING_SNIPPET,
  MESSAGING_SNIPPET_END,
  PUBLISH_SECTION,
  PUBLISH_SNIPPET,
  PUBLISH_SNIPPET_END,
  REFERENCES_SECTION,
  REFERENCES_SNIPPET,
  REFERENCES_SNIPPET_END,
} from "@codecast/shared/contracts";
export type { SectionSpec };

// The pure string engine, unchanged: `findOwnedSections` reports every block a
// spec owns (a block is ours only when its end marker sits after its heading
// and before the next `## ` heading), `cutOwnedSections` removes them, and
// `applySnippet` refreshes the first one in place so an update never reorders
// the user's file.
export { applySnippet, cutOwnedSections, findOwnedSections };
export type { SnippetInstallResult };

/** One instruction file on this machine. */
export type SnippetTarget = ResolvedTarget;

export function getSnippetTargets(home = process.env.HOME || os.homedir()): SnippetTarget[] {
  // process.env.HOME first, matching the daemon: Bun's os.homedir() answers
  // from getpwuid and ignores $HOME, which breaks every fake-HOME test and any
  // user who genuinely redirects HOME.
  const candidates: TargetCandidate[] = [];

  for (const descriptor of Object.values(LOCAL_AGENT_CLIENTS)) {
    // DECLARED is the gate, not "a dot directory exists": pi has a dot
    // directory on plenty of machines and no verified instruction file, and a
    // directory-driven loop would start writing files nothing reads. ~/.gemini
    // is declared by antigravity, whose agy loads ~/.gemini/GEMINI.md (verified
    // with a planted file), not by the gemini entry. Cursor drops out here too — its registry entry declares only a
    // project-level rules dir, because the user-level ~/.cursor/rules/*.mdc
    // this function used to emit was never loaded by Cursor (ecosystem
    // research); `cast uninstall` keeps its own legacy list to clean those up.
    const declared = descriptor.agentFileTargets?.instructionFile?.user;
    if (!declared) continue;

    // Presence gate: claude is the host CLI's own client and always gets its
    // file; resolveTargets includes any other client only when its config
    // directory already exists, which is the long-standing signal for
    // "installed here". Without it, every machine would grow an
    // ~/.codex/AGENTS.md it never asked for. Enumerating creates nothing on
    // disk — directory creation belongs to the writer.
    candidates.push({ path: declared, always: descriptor.id === "claude" });
  }

  return resolveTargets(candidates, { home, fs: nodeFs });
}

/** The project-level instruction files of the same clients getSnippetTargets
 *  serves (CLAUDE.md, AGENTS.md at the repository root), deduplicated: two
 *  clients that read one AGENTS.md get one target. A client counts as present
 *  under the same rule as there. Whether a write may land in one of these is
 *  not this function's question; projectWrites.ts answers it per file. */
export function getProjectSnippetTargets(root: string, home = process.env.HOME || os.homedir()): SnippetTarget[] {
  const users = new Set(getSnippetTargets(home).map((t) => t.label));
  const seen = new Set<string>();
  const targets: SnippetTarget[] = [];
  for (const descriptor of Object.values(LOCAL_AGENT_CLIENTS)) {
    const file = descriptor.agentFileTargets?.instructionFile;
    if (!file?.user || !file.project || file.format !== "markdown" || !users.has(file.user)) continue;
    const filePath = path.join(root, file.project);
    if (seen.has(filePath)) continue;
    seen.add(filePath);
    targets.push({ filePath, dirPath: path.dirname(filePath), label: file.project });
  }
  return targets;
}

/**
 * Write `spec`'s section into one file, creating its directory if needed.
 *
 * A file whose content already matches is left alone — not rewritten with the
 * same bytes. `refreshEnabledSnippets` (index.ts) reinstalls every enabled
 * section at once, and it runs on `cast update`, on `cast restart`, and on
 * daemon boot after a self-update — so a machine that changed nothing would
 * still rewrite up to ten sections across up to three files. Each write moves
 * the mtime, which wakes every watcher on it: editors, the agents reading
 * CLAUDE.md, anything tailing the file. `installed` still reports the section's
 * state, so callers that print "installed"/"updated" read the same as before.
 *
 * The write itself is atomic and carries no mode, so a CLAUDE.md the user made
 * group-readable keeps its mode across every refresh: we own a section, not the
 * file.
 */
// Every section write goes through the harness writer, so it lands in the
// change history with the action that caused it (harness.ts). Reads and the
// directory check stay on the plain adapter.
function sectionFs(spec: SectionSpec, what = `section:${snippetByEndMarker(spec.endMarker)?.slug ?? "references"}`): typeof nodeFs {
  return {
    readFile: (p) => nodeFs.readFile(p),
    exists: (p) => nodeFs.exists(p),
    mkdir: (p) => nodeFs.mkdir(p),
    writeFile: (p, text) => { writeHarnessFile(p, text, what); },
  };
}

export function installSectionToFile(
  filePath: string,
  dirPath: string,
  spec: SectionSpec,
  snippet: string,
  update: boolean,
): SnippetInstallResult {
  return installSectionToFileWith(sectionFs(spec), { filePath, dirPath }, spec, renderSection(spec, snippet), update);
}

/** Write `spec`'s section into every agent instruction file on this machine.
 *  Unchanged only when NO target needed a write: one stale file out of three is
 *  still a change to this machine. */
export function installSectionToTargets(
  spec: SectionSpec,
  snippet: string,
  update: boolean,
): SnippetInstallResult {
  return installSectionToTargetsWith(sectionFs(spec), getSnippetTargets(), spec, renderSection(spec, snippet), update);
}

/**
 * Put one owned section into one file exactly as given, or cut it with `body:
 * null`, through the same engine and harness writer as every install above.
 * The capability driver's markdown arm and the builtin driver's removal both
 * land here, so a section has one writer whoever wants it. No version stamp
 * and no stub rendering: the caller hands the bytes it decided on, and plan()
 * compared exactly those against the disk. Returns whether the file changed.
 */
export function writeOwnedSection(
  target: { filePath: string; dirPath?: string },
  spec: SectionSpec,
  body: string | null,
  what: string,
): boolean {
  const fsi = sectionFs(spec, what);
  if (body !== null) return !installSectionToFileWith(fsi, target, spec, body, true).unchanged;
  return removeSectionFromTargets(fsi, [target], spec);
}

// ------------------------------------------------------- what actually lands
//
// Both writers pass their body through here, so every install path on the
// machine — `cast install`, the wizard, the daemon's refresh after a self
// update, the capability driver — writes the same two things
// without knowing about either: this binary's version stamped above the end
// marker, and the stub form when the machine is in stub mode.
//
// Keyed off the end marker rather than a slug because the writers are handed
// specs. The shared "Referencing objects" section belongs to no catalog entry;
// it gets the stamp and stays full, which is right — it is nineteen lines and
// serves no `cast guide` topic of its own.

/**
 * The body one write puts on disk: full or stub per `guidanceMode()`, with the
 * running cast version stamped in.
 */
export function renderSection(spec: SectionSpec, snippet: string): string {
  const descriptor = snippetByEndMarker(spec.endMarker);
  if (descriptor && guidanceMode() === "stub") {
    // Through renderSectionBody, not stubSectionBody, so the rule that refuses
    // a stub longer than its own section is applied in one place.
    return renderSectionBody(descriptor, "stub", getVersion());
  }
  return stampSectionBody(snippet, spec.endMarker, getVersion());
}

/**
 * Full sections or stubs on this machine.
 *
 * Read from config.json directly — not through `readAuthConfig` — because a
 * token this machine can no longer decrypt would answer null and silently flip
 * a stub machine back to full sections on the next refresh. The mode is a
 * plain preference; it does not need the token.
 *
 * Default is `full` until `cast decide` settles it (ct-49544).
 */
export function guidanceMode(): GuidanceMode {
  try {
    const raw = JSON.parse(
      fsReadFileSync(sharedConfigFile(defaultConfigDir()), "utf-8"),
    ) as { guidance_mode?: string };
    return raw.guidance_mode === "stub" ? "stub" : "full";
  } catch {
    return "full";
  }
}

// ---------------------------------------------- is the installed text current
//
// The stamp makes a CLAUDE.md self-describing, so `cast doctor` can answer a
// question it could not before: does the guidance an agent reads on this
// machine still match the binary that will run the commands? Drift is decided
// on the text; the stamp is what names the release that wrote the drifted copy,
// which is the part a bare comparison could never report.
//
// The comparison ignores the stamp line itself. The refresh gate is keyed on
// content (snippetStale), so a version bump with no body change rewrites
// nothing, and a section that is merely unstamped — every section installed
// before this shipped — is current text that will pick up its stamp with the
// next real body change. Flagging either would be a warning with no action
// behind it.

export interface GuidanceSectionStatus {
  slug: string;
  /** Which instruction file this row is about. */
  file: string;
  /** `unkeyed`: on disk with no on/off key in config.json, whatever its text. */
  state: "current" | "stale" | "missing" | "unkeyed";
  /** The cast version stamped in the installed section; null before stamps. */
  stamp: string | null;
}

/** One row per enabled snippet per instruction file, plus one per section on
 *  disk that has no key. Pure: doctor reads the
 *  files and hands them in, so this is testable without a HOME. */
export function guidanceSectionStatus(input: {
  files: Array<{ label: string; text: string }>;
  config: object | null | undefined;
  version: string;
  mode: GuidanceMode;
}): GuidanceSectionStatus[] {
  const bag = (input.config ?? {}) as Record<string, unknown>;
  const rows: GuidanceSectionStatus[] = [];
  for (const descriptor of SNIPPET_CATALOG) {
    const section = descriptor.section;
    const key = bag[descriptor.enabledKey];
    if (!section || (key !== true && key !== undefined)) continue;
    const expected = stripSnippetStamp(
      renderSectionBody(descriptor, input.mode, input.version),
    ).trim();
    for (const file of input.files) {
      const blocks = findOwnedSections(file.text, section.spec);
      if (blocks.length === 0) {
        if (key === undefined) continue; // never installed here
        rows.push({ slug: descriptor.slug, file: file.label, state: "missing", stamp: null });
        continue;
      }
      const installed = file.text.slice(blocks[0]!.start, blocks[0]!.end);
      rows.push({
        slug: descriptor.slug,
        file: file.label,
        state: key === undefined ? "unkeyed" : stripSnippetStamp(installed).trim() === expected ? "current" : "stale",
        stamp: readSnippetStamp(installed),
      });
    }
  }
  return rows;
}

export function installBrowserSnippet(update = false): SnippetInstallResult {
  return installSectionToTargets(BROWSER_SECTION, BROWSER_SNIPPET, update);
}

export function installReferencesSnippet(update = false): SnippetInstallResult {
  return installSectionToTargets(REFERENCES_SECTION, REFERENCES_SNIPPET, update);
}

export function installPublishSnippet(update = false): SnippetInstallResult {
  return installSectionToTargets(PUBLISH_SECTION, PUBLISH_SNIPPET, update);
}

export function installChatSnippet(update = false): SnippetInstallResult {
  return installSectionToTargets(CHAT_SECTION, CHAT_SNIPPET, update);
}

export function installMessagingSnippet(update = false): SnippetInstallResult {
  return installSectionToTargets(MESSAGING_SECTION, MESSAGING_SNIPPET, update);
}

// -------------------------------------------------------------- the rewrite key

/** Resolve a slug that a refresh gate or stamp site passed as a literal. A
 *  miss is a typo in that caller, not a runtime condition — swallowing it
 *  would make the snippet silently never refresh (or never stamp, so it
 *  refreshes on every run) — so fail loudly and say where to look. */
function requireSnippet(slug: string, caller: string) {
  const desc = snippetBySlug(slug);
  if (!desc) {
    throw new Error(
      `${caller}: unknown snippet slug "${slug}" — fix the slug at the call site ` +
        `to match SNIPPET_CATALOG (@codecast/shared/contracts/snippets.ts)`,
    );
  }
  return desc;
}

/**
 * Does this machine's config say the installed section differs from the body
 * THIS binary ships? Keyed on a content hash of the body (memory_version →
 * memory_hash), not on the hand-bumped version constants in update.ts, which
 * were wrong in both directions: a body edit with no bump never reinstalled,
 * and a bump with identical bytes rewrote every instruction file on every
 * upgrade. The version constants remain as display values and as a downgrade
 * shadow (stampSnippet).
 *
 * A missing hash — any config written before hashes existed — reads as stale,
 * which costs one reinstall pass that the byte-compare in installSectionToFile
 * turns into zero writes when the text already matches.
 *
 * An unknown slug throws rather than returning false: every caller passes a
 * literal, so a slug the catalog does not know is a typo in a refresh gate —
 * and "false" would mean that snippet silently never refreshes again.
 * `snippetSection` throws for the same reason. False is reserved for a real
 * catalog entry that installs no markdown (orchestration).
 */
export function snippetStale(
  config: object | null | undefined,
  slug: string,
): boolean {
  return snippetStaleFor(config, requireSnippet(slug, "snippetStale"));
}

/**
 * Record what was just installed: the content hash (the actual rewrite key)
 * AND the version constant. The version is a compat shadow — an older CLI
 * compares its own constant against this key, so a downgrade that stopped
 * finding it would rewrite every file on every run. Returns whether the config
 * changed, so callers can skip a pointless write.
 *
 * Unknown slugs throw, like snippetStale: a typo here would silently never
 * stamp, so the paired staleness gate re-runs its install on every pass.
 */
export function stampSnippet(
  config: object,
  slug: string,
  version: string,
): boolean {
  return stampSnippetFor(config, requireSnippet(slug, "stampSnippet"), version);
}
