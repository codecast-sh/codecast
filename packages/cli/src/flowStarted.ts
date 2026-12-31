// What `cast flow run` says once its run started: what runs on what, and what the change still lacks.
import type { FoundFlow } from "./flowFind.js";
import { askForSummary, type FlowChange } from "./flowChangeRecord.js";
import type { FrozenChange } from "./workflow/flowChangeFile.js";

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;

export async function printFlowStarted(o: {
  found: FoundFlow; top: string; json: boolean; runId: string;
  /** The change's record, when the run carries it. */
  record: FlowChange | null;
  task: string | null;
  change: FrozenChange | null; worktree: string; freed: string | null; placed: { device_id: string; name: string; from: string } | null;
}): Promise<void> {
  const { found, record, task, change, placed, runId } = o;
  // A person reads the summary first, and only the session that ships the change knows what to say.
  const wanted = record && !record.summary ? askForSummary(record) : null;
  if (o.json) {
    console.log(JSON.stringify({
      run_id: runId, change: record?.short_id ?? null, task, flow: found.slug, branch: change?.branch ?? null, worktree: change ? o.worktree : null, files: change?.paths ?? [], shared: change?.shared ?? [], held: change?.held ?? [],
      ...(change?.left_out?.length ? { left_out: change.left_out } : {}), ...(change?.unpushed?.length ? { unpushed: change.unpushed.map(({ files, ...c }) => ({ ...c, files: files.length })) } : {}),
      ...(o.freed ? { freed: o.freed } : {}), ...(placed ? { device: placed.device_id } : {}),
    }));
    if (wanted) console.error(wanted);
    return;
  }
  const stages = (await import("./flowStagePath.js")).flowStagePath(found, o.top);
  // A task the change is for is named beside it; one that only carries the run is not.
  const on = record ? `${record.short_id}${task && task === record.task ? ` for ${task}` : ""}` : task;
  console.log(`${bold(found.label)} started on ${on}${placed && placed.from !== "picked by codecast" ? ` on ${placed.name}` : ""}${stages ? `: ${stages}` : ""}`);
  const files = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
  if (change?.source === "session") {
    console.log(`  ${files(change.paths.length)} from session ${change.session} on ${change.branch}`);
    for (const s of change.shared) console.log(`  ${s.path} also holds edits from ${s.also.join(", ")}`);
    for (const h of change.held) console.log(`  held out: ${h.path} (${h.why})`);
    for (const l of change.left_out ?? []) console.log(`  left out: ${l.path} (${l.why})`);
  } else if (change?.source === "checkout") {
    console.log(`  ${files(change.paths.length)} from the shared checkout on ${change.branch}`);
    const bySession = new Map<string, number>();
    for (const p of change.paths) { const w = change.writers?.[p]?.session ?? "no session"; bySession.set(w, (bySession.get(w) ?? 0) + 1); }
    for (const [w, n] of bySession) console.log(`  ${w}: ${files(n)}`);
    for (const h of change.held) console.log(`  held out: ${h.path} (${h.why})`);
  } else if (change) console.log(`  on ${change.branch}`);
  for (const l of (await import("./workflow/unpushedCommits.js")).unpushedLines(change?.unpushed)) console.log(`  ${l}`);
  console.log(dim(`  run ${runId} · cast workflow runs ${record ? `--change ${record.short_id}` : `--task ${task}`}`));
  if (wanted) console.log(`\n${wanted}`);
}
