// A live session streaming into the open conversation (the harness's
// live-stream workload), base against head: how long single socket frames
// hold the main thread, and what the whole stream costs.
//
//   bun perf/liveStreamAB.ts --base-dir <checkout of the base>            # 6 pairs of 3 runs
//   bun perf/liveStreamAB.ts --base-dir <dir> --pairs 8 --runs 4
//   LIVE_SESSIONS=12000 bun perf/liveStreamAB.ts --base-dir <dir>          # a bigger account
//
// The base is another checkout (a `cast ws acquire` worktree at the base
// commit, with its install). This checkout's bench files are copied into its
// perf/ first, as strobe does for a git ref, so both sides run the same
// workload against their own app code. Blocks are fresh bun processes in
// pairs with the order alternating, like perf/compilerAB.ts. Per run:
//   hold    the longest main-thread hold of one socket frame: the frame's
//           handler and the microtasks it queued, which is what a long
//           animation frame attributes to DOMWebSocket.onmessage
//   frames  the sum of every frame's hold
//   cpu     CPU of the process across the whole stream, so work moved out of
//           the frames into a later task still counts
// Each verdict is the median over pairs of (head - base) of the blocks'
// medians, with a bootstrap 95% interval.
import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Report } from "./harness";

const arg = (name: string, fallback: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const runs = Number(arg("runs", "3"));
const pairs = Number(arg("pairs", "6"));
const WARMUP = 1;
const METRICS = ["hold", "frames", "cpu"] as const;
type Block = Record<(typeof METRICS)[number], number[]> & { kb: number[] };

if (process.argv.includes("--child")) {
  const { reset, run, setup } = await import(join(process.cwd(), "perf/harness.tsx"));
  await setup("live-stream");
  for (let i = 0; i < WARMUP; i++) { await run(); await reset(); }
  const block: Block = { hold: [], frames: [], cpu: [], kb: [] };
  for (let i = 0; i < runs; i++) {
    const before = process.cpuUsage();
    const report: Report = await run();
    const used = process.cpuUsage(before);
    block.cpu.push((used.user + used.system) / 1000);
    block.hold.push(Number(report.detail.holdMs[0]));
    block.frames.push(Number(report.detail.holdTotalMs[0]));
    block.kb.push(Number(report.detail.pushKB[0]));
    await reset();
  }
  console.log(`\n@@block ${JSON.stringify(block)}`);
  process.exit(0);
}

const baseDir = arg("base-dir", "");
if (!baseDir || !existsSync(join(baseDir, "packages/web/store/inboxStore.ts"))) throw new Error("liveStreamAB: --base-dir must name a checkout of the base with its install");
const headWeb = join(import.meta.dir, "..");
const baseWeb = join(baseDir, "packages/web");
for (const f of ["harness.tsx", "liveStreamHarness.tsx", "convexServer.ts", "clocks.ts", "prioritiesHarness.tsx", "liveStreamAB.ts"]) copyFileSync(join(headWeb, "perf", f), join(baseWeb, "perf", f));

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

function block(side: "base" | "head"): Block {
  const cwd = side === "base" ? baseWeb : headWeb;
  for (let attempt = 1; ; attempt++) {
    const child = Bun.spawnSync(["bun", join(cwd, "perf/liveStreamAB.ts"), "--child", "--runs", String(runs)], { cwd, env: process.env, stdout: "pipe", stderr: "pipe" });
    const line = child.stdout.toString().split("\n").find((l) => l.startsWith("@@block "));
    if (child.exitCode === 0 && line) return JSON.parse(line.slice("@@block ".length));
    const why = child.stderr.toString();
    if (attempt === 3) throw new Error(`liveStreamAB: the ${side} block failed ${attempt} times\n${why.slice(-2000)}`);
    process.stderr.write(`  (${side} block failed, trying again: ${why.match(/\w*Error: .*/)?.[0] ?? "no error line"})\n`);
    Bun.sleepSync(3000);
  }
}

function bootstrap(diffs: number[]): [number, number] {
  let seed = 0x2f6e2b1;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
  const medians: number[] = [];
  for (let i = 0; i < 4000; i++) medians.push(median(diffs.map(() => diffs[Math.floor(random() * diffs.length)])));
  medians.sort((a, b) => a - b);
  return [medians[Math.floor(medians.length * 0.025)], medians[Math.floor(medians.length * 0.975)]];
}

const os = await import("node:os");
console.log(`live stream A/B: ${pairs} pairs of blocks, ${runs} runs a block, ${process.env.LIVE_SESSIONS ?? 3000} sessions, load ${os.loadavg()[0].toFixed(1)} on ${os.cpus().length} CPUs`);
const base: Block[] = [];
const head: Block[] = [];
for (let i = 0; i < pairs; i++) {
  if (i % 2 === 0) { base.push(block("base")); head.push(block("head")); } else { head.push(block("head")); base.push(block("base")); }
  process.stderr.write(`  pair ${i + 1}/${pairs}: hold ${median(base[i].hold).toFixed(1)} → ${median(head[i].hold).toFixed(1)} ms, frames ${median(base[i].frames).toFixed(1)} → ${median(head[i].frames).toFixed(1)} ms, cpu ${median(base[i].cpu).toFixed(0)} → ${median(head[i].cpu).toFixed(0)} ms\n`);
}
for (const metric of METRICS) {
  const a = base.map((b) => median(b[metric]));
  const b = head.map((x) => median(x[metric]));
  const diffs = a.map((x, i) => b[i] - x);
  const [lo, hi] = bootstrap(diffs);
  const d = median(diffs);
  const verdict = lo > 0 ? "head is SLOWER" : hi < 0 ? "head is faster" : "no difference";
  console.log(`${metric.padEnd(7)} base ${median(a).toFixed(1)} ms   head ${median(b).toFixed(1)} ms   diff ${d >= 0 ? "+" : ""}${d.toFixed(1)} ms (${((d / median(a)) * 100).toFixed(1)}%)   95% [${lo.toFixed(1)}, ${hi.toFixed(1)}]   ${verdict}`);
}
console.log(`pushed  base ${median(base.flatMap((b) => b.kb)).toFixed(0)} KB   head ${median(head.flatMap((b) => b.kb)).toFixed(0)} KB a run`);
