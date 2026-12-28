// What `cast flow run --dry-run` prints: what would run on what, and what only a start can tell. A refusal is said by
// the caller, in the start's own words (flowStartChecks.ts).
import type { FoundFlow } from "./flowFind.js";
import type { StartOutlook } from "./flowStartChecks.js";
import type { previewCheckoutChange, previewSessionChange } from "./workflow/flowChange.js";

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;

export async function printDryRun({ found, cwd, on, task, placed, preview, pass, start }: {
  found: FoundFlow;
  cwd: string;
  /** The change, in words. */
  on: string;
  /** The task it binds to, in words when the start would make one. */
  task: string;
  placed: { device_id: string; name: string; from: string } | null;
  preview: Awaited<ReturnType<typeof previewSessionChange>> | null;
  pass: Awaited<ReturnType<typeof previewCheckoutChange>> | null;
  start: StartOutlook | { refused: string };
}): Promise<void> {
  console.log([bold(found.label), (await import("./flowStagePath.js")).flowStagePath(found, cwd)].filter(Boolean).join(": "));
  console.log(`on ${on}, bound to ${task}`);
  for (const g of pass?.groups ?? []) {
    const who = g.session ? `session ${g.session.id ?? g.session.conversation_id?.slice(0, 7) ?? g.id.slice(2)}${g.session.title ? ` (${g.session.title})` : ""}` : "no session's edit names these";
    console.log(`${who}: ${g.paths.length} file${g.paths.length === 1 ? "" : "s"}, ${dim(g.message)}`);
    for (const f of g.paths) console.log(`  ${f}`);
  }
  for (const h of pass?.held ?? []) console.log(`held out: ${h.path} (${h.why})`);
  if (!("refused" in start) && start.note) console.log(start.note);
  console.log(placed ? `runs on ${placed.name} (${placed.from}), in its checkout of this repository: the change's branch is pushed to origin and fetched there` : "runs on this machine");
  if (preview) {
    console.log(`${preview.paths.length} file${preview.paths.length === 1 ? "" : "s"}:`);
    // A writer is its codecast session's short id; one codecast never synced has only its agent's session id,
    // which names nothing a person can open.
    const writer = (id: string) => (/^[0-9a-f]{8}$/.test(id) ? "another agent session on this machine" : `session ${id}`);
    for (const f of preview.paths) {
      const also = preview.shared.find((s) => s.path === f)?.also;
      console.log(`  ${f}${also ? dim(`  also edited by ${[...new Set(also.map(writer))].join(", ")}`) : ""}`);
    }
    for (const h of preview.held) console.log(`  held out: ${h.path} (${h.why})`);
    for (const l of preview.leftOut) console.log(`  left out: ${l.path} (${l.why})`);
  }
  for (const l of (await import("./workflow/unpushedCommits.js")).unpushedLines((preview ?? pass)?.unpushed)) console.log(l);
  if (!("refused" in start)) {
    for (const w of start.will) console.log(`a start would ${w}`);
    console.log(dim("not checked, since only a start can tell:"));
    for (const u of start.unchecked) console.log(dim(`  ${u}`));
  }
  console.log(dim("Nothing started (--dry-run)."));
}
