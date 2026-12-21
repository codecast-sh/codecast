/**
 * `cast sim`: iOS simulators for agents, the same on a laptop and a cloud Mac.
 *
 * A session acquires one simulator from the machine's pool (sim/pool.ts), and
 * every per-device verb then targets it by default: boot, install, launch,
 * screenshot into the thread, the accessibility tree, tap, type, swipe and the
 * hardware buttons. The daemon shuts down pool simulators nobody holds
 * (sim/reap.ts), and `cast hosts setup` provisions a cloud Mac (sim/provision.ts).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Command } from "commander";
import type { PublishDeps } from "../castApi.js";
import { fmt, icons } from "../colors.js";
import { commandGroup } from "../commandGroupLookup.js";
import { inlineImageMarker } from "../inlineImage.js";
import { spawnSync } from "../proc.js";
import { agentTempPath } from "../tempFiles.js";
import { acquire, acquireNamed, assertOwnedTarget, custodyStatus, heldByCaller, lockDir, poolStatus, readPool, releaseOwnedLock, resolveNamedDevice, writePool, type PoolEntry } from "./pool.js";
import { axe, axeBin, boot, bundleIdOf, DEFAULT_POOL_SIZE, ensurePool, hasSimctl, listDevices, listRuntimes, screenshot, shutdown, simctl, why } from "./simctl.js";
import { describeUi, findElements, formatElement, formatTree, screenPoints, type UiElement } from "./ui.js";
import { CLEAN_STATUS_BAR, PRIVACY_SERVICES, privacyServices, statusBarArgs, type StatusBarOptions } from "./settings.js";
import { startRecording, stopRecording } from "./record.js";
import { noteSimAction } from "./activity.js";
import { toPanel, turned, uprightDegrees } from "./orientation.js";
import { readOrientation, type SimOrientation } from "./pool.js";
import type { InputExpectation } from "./input.js";
import { canonicalUdid } from "./inputTransport.js";

const OK = fmt.success(icons.check);

function die(msg: string, hint?: string): never {
  console.error(`${fmt.error(icons.cross)} ${msg}`);
  if (hint) console.error(fmt.muted(`  ${hint}`));
  process.exit(1);
}

function attempt<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    die((err as Error).message);
  }
}

/** The device a per-device verb acts on: --udid, else the one this session holds. */
let mutationTarget: string | undefined;
function target(udid?: string): string {
  if (mutationTarget) {
    if (udid && canonicalUdid(udid) !== mutationTarget) throw new Error("Input target changed during the operation");
    return mutationTarget;
  }
  if (udid) return canonicalUdid(udid);
  const held = heldByCaller();
  if (held) return held.udid;
  die("this session holds no simulator", "cast sim acquire  (or pass --udid)");
}

function stateLine(e: PoolEntry, booted: Map<string, string>): string {
  const dev = booted.get(e.udid) ?? "missing";
  const lock =
    e.state === "held" ? `held by ${e.owner ?? "pid"} ${e.pid}${e.session ? ` (session ${e.session.slice(0, 8)})` : ""}` :
    e.state === "stale" ? `stale (holder ${e.pid} exited; acquirable)` : "free";
  return `${String(e.index).padEnd(2)} ${e.state === "held" ? "LOCKED" : e.state === "stale" ? "STALE " : "FREE  "}  ${e.udid}  ${e.name.padEnd(16)} ${dev.padEnd(9)} ${fmt.muted(lock)}`;
}

function parseNum(v: string, name: string): number {
  const n = Number(v);
  if (!Number.isFinite(n)) die(`${name} must be a number`);
  return n;
}

function readTextArg(text: string | undefined): string {
  if (text === "-" || text === undefined) return fs.readFileSync(0, "utf-8").replace(/\n$/, "");
  return text;
}

/** Screenshot, scaled to points when the screen size is known, so a position read off it is the coordinate a tap takes. */
function takeShot(udid: string, out?: string): { file: string; scaled: boolean; points?: { width: number; height: number } } {
  const file = path.resolve(out ?? agentTempPath("sim", `sim-${udid.slice(0, 8)}-${Date.now()}.png`));
  screenshot(udid, file);
  if (!axeBin()) return { file, scaled: false };
  let points: { width: number; height: number } | undefined;
  try { points = screenPoints(describeUi(udid).elements); } catch { return { file, scaled: false }; }
  if (!points) return { file, scaled: false };
  // A turned device's capture is its portrait panel; stand it upright first
  // so it matches the interface's points (sim/orientation.ts).
  const degrees = uprightDegrees(readOrientation(udid));
  if (degrees) spawnSync("sips", ["-r", String(degrees), file], { stdio: "ignore" });
  const r = spawnSync("sips", ["-z", String(Math.round(points.height)), String(Math.round(points.width)), file], { stdio: "ignore" });
  return { file, scaled: r.status === 0, points };
}

function pick(elements: UiElement[], query: string, nth?: number): UiElement {
  const hits = findElements(elements, query);
  if (!hits.length) die(`nothing on screen matches "${query}"`, "cast sim ui  to see the elements");
  if (nth !== undefined) {
    const hit = hits[nth - 1];
    if (!hit) die(`only ${hits.length} element(s) match "${query}"`);
    return hit;
  }
  if (hits.length > 1) {
    console.error(`${hits.length} elements match "${query}"; pass --nth <n>:`);
    hits.slice(0, 12).forEach((h, i) => console.error(`  ${formatElement({ ...h, depth: 0 }, i + 1)}`));
    process.exit(1);
  }
  return hits[0];
}

/**
 * Interface points (what a shot and `ui` show) on the panel axe touches, for a
 * turned device; unchanged when it stands upright, so the common case costs no
 * extra describe-ui. `pts` is x,y pairs.
 */
function onPanel(udid: string, pts: number[]): number[] {
  const o = readOrientation(udid);
  if (o === 1) return pts;
  const ui = screenPoints(attempt(() => describeUi(udid)).elements);
  if (!ui) return pts;
  const out: number[] = [];
  for (let i = 0; i + 1 < pts.length; i += 2) {
    const p = toPanel(pts[i], pts[i + 1], o, ui);
    out.push(Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10);
  }
  return out;
}

async function inputOrDie(id: string, args: string[], opts: { expectedLabel?: string; input?: string } = {}): Promise<string> {
  const { runSimInput } = await import("./inputTransport.js");
  const expectedEffect: InputExpectation | undefined = opts.expectedLabel ? { kind: "label", label: opts.expectedLabel } : undefined;
  const result = await runSimInput(id, args, { expectedEffect, input: opts.input });
  if (result.classification.status !== "delivered")
    die(`${result.classification.reason}. Receipt: ${result.receiptPath}`,
      result.stopped ? "Input was NOT replayed. Inspect the receipt; cast sim recover --reboot resets an unresolved guest." : undefined);
  console.error(fmt.muted(`${result.effectObserved ? "Delivered: intended effect observed on two fresh reads" : "Input transport completed"} · ${result.receiptPath}`));
  return result.run?.stdout ?? "";
}

export function registerSimCommand(program: Command, deps: PublishDeps): void {
  const sim = program
    .command("sim")
    .alias("simulator")
    .description(commandGroup("sim").description)
    .addHelpText("after", `
A session acquires one pool simulator and every other verb targets it:

  cast sim acquire               # takes a free simulator, boots it, prints its UDID
  cast sim acquire --name "Codecast 3"  # explicitly claim an existing named device, outside the pool
  cast sim install path/To.app --launch   # prints the bundle id; launches it too
  cast sim shot                  # screenshot into the thread (points: a pixel is a tap coordinate)
  cast sim ui                    # the accessibility tree, each element with its tap point
  cast sim tap --label "Sign in" # or -x 120 -y 640
  cast sim scroll down           # shows what is further down the page
  cast sim release               # done; the daemon shuts idle simulators down`);

  // One operation lock and custody check for both named and pool mutations.
  // Read-only inspection stays available while a durable input stop is present.
  let releaseOperation: (() => void) | undefined;
  const readOnly = new Set(["list", "ui", "shot", "inspect", "doctor", "pool", "reap", "acquire"]);
  const rawReads = new Set(["describe-ui", "displays"]);
  sim.hook("preAction", async (_command, action) => {
    const verb = action.name();
    if (readOnly.has(verb)) return;
    const explicit = action.opts().udid ?? (["boot", "shutdown", "release"].includes(verb) ? action.args[0] : undefined);
    const id = canonicalUdid(assertOwnedTarget(explicit ? canonicalUdid(explicit) : undefined).udid);
    const { lockSimOperation, assertInputReady } = await import("./inputTransport.js");
    releaseOperation = await lockSimOperation(id);
    try {
      assertOwnedTarget(id);
      mutationTarget = id;
      const raw = action.args[0];
      if (verb !== "recover" && verb !== "record" && !(verb === "axe" && rawReads.has(Array.isArray(raw) ? raw[0] : raw)))
        await assertInputReady(id);
    } catch (error) { releaseOperation(); releaseOperation = undefined; mutationTarget = undefined; throw error; }
  });
  sim.hook("postAction", () => { releaseOperation?.(); releaseOperation = undefined; mutationTarget = undefined; });

  sim
    .command("list", { isDefault: true })
    .alias("ls")
    .description("The pool: each simulator, its lock and whether it is booted")
    .option("-q, --quiet", "Only the acquirable UDIDs (free or stale)")
    .option("--json", "Machine-readable")
    .action((o: { quiet?: boolean; json?: boolean }) => {
      const status = custodyStatus();
      if (o.quiet) { for (const e of status) if (e.state !== "held") console.log(e.udid); return; }
      const booted = new Map<string, string>();
      if (hasSimctl()) for (const d of attempt(listDevices)) booted.set(d.udid, d.state);
      if (o.json) { console.log(JSON.stringify(status.map((e) => ({ ...e, device: booted.get(e.udid) ?? null })), null, 2)); return; }
      if (!status.length) { console.log(fmt.muted("  no pool yet: `cast sim acquire` creates one")); return; }
      for (const e of status) console.log(stateLine(e, booted));
      const mine = heldByCaller(status);
      if (mine) console.log(fmt.muted(`  this session holds ${mine.name} (${mine.udid})`));
    });

  sim
    .command("acquire [index]")
    .description("Take a free pool simulator for this session and boot it; prints the UDID")
    .option("--no-boot", "Take the lock only")
    .option("--name <name>", "Claim this uniquely named existing simulator, without adding it to the pool")
    .action(async (index: string | undefined, o: { boot: boolean; name?: string }) => {
      if (index !== undefined && o.name) die("choose a pool index or --name, not both");
      const { lockSimOperation, assertInputReady } = await import("./inputTransport.js");
      const mine = heldByCaller();
      if (mine) {
        if (o.name && mine.name !== o.name) die(`this session already holds ${mine.name}; release it first`);
        const unlock = await lockSimOperation(mine.udid);
        try { assertOwnedTarget(mine.udid); if (o.boot) { await assertInputReady(mine.udid); boot(mine.udid); } }
        finally { unlock(); }
        console.error(fmt.muted(`this session already holds ${mine.name}`));
        console.log(mine.udid);
        return;
      }
      if (o.name) {
        const devices = attempt(listDevices);
        const device = resolveNamedDevice(o.name, devices);
        // Named rota devices must already be out of the pool. This also avoids
        // converting a device while an older daemon's reap snapshot names it.
        if (readPool().some((d) => d.udid.toUpperCase() === device.udid.toUpperCase()))
          die(`${device.name} is registered in the pool; use pool acquire, or remove it from the pool under the rota first`);
        const unlock = await lockSimOperation(device.udid);
        try {
          const got = acquireNamed({ name: o.name, devices });
          if (!got) die(`${device.name} is already held`);
          if (o.boot) { await assertInputReady(device.udid); boot(device.udid); }
          console.log(device.udid);
        } finally { unlock(); }
        return;
      }
      const pool = attempt(() => ensurePool());
      const got = acquire({ pool, preferred: index === undefined ? undefined : parseInt(index, 10) });
      if (!got) die("every simulator in the pool is in use", "cast sim list  shows who holds each; try again in a few minutes");
      if (got.reclaimed) console.error(fmt.muted(`reclaimed a stale lock (holder ${got.reclaimed} exited)`));
      const unlock = await lockSimOperation(got.device.udid);
      try {
      assertOwnedTarget(got.device.udid);
      if (o.boot) {
        console.error(fmt.muted(`booting ${got.device.name}…`));
        await assertInputReady(got.device.udid);
        boot(got.device.udid);
      }
      console.log(got.device.udid);
      } finally { unlock(); }
    });

  sim
    .command("release [udid]")
    .description("Give the simulator back to the pool (default: the one this session holds)")
    .option("--shutdown", "Shut it down too")
    .action((udid: string | undefined, o: { shutdown?: boolean }) => {
      const id = target(udid);
      if (!id) die("this session holds no simulator");
      if (o.shutdown) shutdown(id);
      if (!releaseOwnedLock(id)) die(`simulator ${id} was not locked`);
      console.log(`Released simulator ${id}`);
    });

  sim
    .command("boot [udid]")
    .description("Boot a simulator and wait until it is ready")
    .action((udid?: string) => { const id = target(udid); attempt(() => boot(id)); console.log(`${OK} ${id} booted`); });

  sim
    .command("shutdown [udid]")
    .description("Shut a simulator down")
    .action((udid?: string) => { const id = target(udid); if (!shutdown(id)) die(`could not shut down ${id}`); console.log(`${OK} ${id} shut down`); });

  sim
    .command("install <app> [launchArgs...]")
    .description("Install an .app build (a simulator build) and print its bundle id")
    .option("--udid <udid>", "Target simulator")
    .option("--launch", "Launch it after installing; arguments after the app go to it (--launch -demo)")
    // App arguments look like flags (-demo, -FIRDebugEnabled): passed on, never parsed.
    .allowUnknownOption()
    .action((app: string, launchArgs: string[], o: { udid?: string; launch?: boolean }) => {
      if (launchArgs.length && !o.launch) die(`arguments for the app (${launchArgs.join(" ")}) need --launch`, `cast sim install ${app} --launch ${launchArgs.join(" ")}`);
      const id = target(o.udid);
      const abs = path.resolve(app);
      if (!fs.existsSync(abs)) die(`no such app: ${abs}`);
      const r = simctl(["install", id, abs], { timeoutMs: 600_000 });
      if (!r.ok) die(`install failed: ${why(r)}`);
      const bundle = bundleIdOf(abs);
      console.log(`${OK} installed ${path.basename(abs)}${bundle ? ` (${bundle})` : ""}`);
      if (o.launch && bundle) {
        const l = simctl(["launch", "--terminate-running-process", id, bundle, ...launchArgs]);
        if (!l.ok) die(`launch failed: ${why(l)}`);
        console.log(`${OK} launched ${bundle} (${l.stdout.trim().split(":").pop()?.trim()})`);
      }
    });

  sim
    .command("launch <bundleId> [args...]")
    .description("Launch an installed app (terminating a running copy first); arguments after the bundle id go to the app")
    .option("--udid <udid>", "Target simulator")
    // App arguments look like flags (-demo, -FIRDebugEnabled): passed on, never parsed.
    .allowUnknownOption()
    .action((bundle: string, args: string[], o: { udid?: string }) => {
      const r = simctl(["launch", "--terminate-running-process", target(o.udid), bundle, ...args]);
      if (!r.ok) die(`launch failed: ${why(r)}`);
      console.log(`${OK} launched ${bundle} (pid ${r.stdout.trim().split(":").pop()?.trim()})`);
    });

  sim
    .command("terminate <bundleId>")
    .description("Stop a running app")
    .option("--udid <udid>", "Target simulator")
    .action((bundle: string, o: { udid?: string }) => {
      const r = simctl(["terminate", target(o.udid), bundle]);
      if (!r.ok) die(`terminate failed: ${why(r)}`);
      console.log(`${OK} terminated ${bundle}`);
    });

  sim
    .command("uninstall <bundleId>")
    .description("Remove an app and its data (a fresh install starts from its first screen)")
    .option("--udid <udid>", "Target simulator")
    .action((bundle: string, o: { udid?: string }) => {
      const r = simctl(["uninstall", target(o.udid), bundle]);
      if (!r.ok) die(`uninstall failed: ${why(r)}`);
      console.log(`${OK} uninstalled ${bundle}`);
    });

  sim
    .command("open <url>")
    .description("Open a URL (a deep link, or a page in Safari) on the simulator")
    .option("--udid <udid>", "Target simulator")
    .action((url: string, o: { udid?: string }) => {
      const r = simctl(["openurl", target(o.udid), url]);
      if (!r.ok) die(`openurl failed: ${why(r)}`);
      console.log(`${OK} opened ${url}`);
    });

  sim
    .command("shot")
    .description("Screenshot the simulator into the thread (scaled to points: a pixel position is a tap coordinate)")
    .option("--udid <udid>", "Target simulator")
    .option("-o, --out <file>", "Write the PNG here")
    .option("--share", "Also upload it and print a ![alt](url) that renders anywhere")
    .option("--alt <text>", "Caption for --share")
    .option("--json", "Machine-readable")
    .action(async (o: { udid?: string; out?: string; share?: boolean; alt?: string; json?: boolean }) => {
      const id = target(o.udid);
      const shot = attempt(() => takeShot(id, o.out));
      let url: string | undefined;
      if (o.share) {
        const { uploadOne } = await import("../imageCommand.js");
        const img = await uploadOne(deps, shot.file, o.alt || "simulator screenshot");
        url = img.url;
        if (!o.json) console.log(img.markdown);
      }
      if (o.json) { console.log(JSON.stringify({ udid: id, file: shot.file, points: shot.points ?? null, scaled: shot.scaled, url: url ?? null })); return; }
      console.log(inlineImageMarker(shot.file));
      console.log(fmt.muted(`  ${shot.file}${shot.points ? `  ${shot.points.width}x${shot.points.height} points` : "  device pixels"}`));
    });

  sim
    .command("ui")
    .alias("describe-ui")
    .description("The accessibility tree: each element's type, label and tap point")
    .option("--udid <udid>", "Target simulator")
    .option("-f, --find <text>", "Only elements whose label, value or id matches")
    .option("--all", "Include unnamed layout containers")
    .option("--json", "axe's raw JSON")
    .action((o: { udid?: string; find?: string; all?: boolean; json?: boolean }) => {
      const { raw, elements } = attempt(() => describeUi(target(o.udid)));
      if (o.json) { console.log(JSON.stringify(raw, null, 2)); return; }
      if (o.find) { findElements(elements, o.find).forEach((e, i) => console.log(formatElement({ ...e, depth: 0 }, i + 1))); return; }
      for (const line of o.all ? elements.map((e) => formatElement(e)) : formatTree(elements)) console.log(line);
    });

  sim
    .command("tap")
    .description("Tap a point (-x -y, in points) or an element by its label, value or id")
    .option("--udid <udid>", "Target simulator")
    .option("-x <x>", "X in points")
    .option("-y <y>", "Y in points")
    .option("-l, --label <text>", "The element to tap, by label, value or id")
    .option("--nth <n>", "Which match, when several elements match --label")
    .option("--hold <seconds>", "Hold before releasing (for a long-press menu)")
    .option("--expect-label <label>", "Exact newly visible label proving the effect after a stale display observation")
    .option("--shot", "Screenshot into the thread after the tap")
    .action(async (o: { udid?: string; x?: string; y?: string; label?: string; nth?: string; shot?: boolean; hold?: string; expectLabel?: string }) => {
      if (!o.label && (o.x === undefined || o.y === undefined)) die("pass --label <text>, or both -x and -y in points", 'cast sim tap --label "Sign in"  (cast sim ui lists labels and tap points)');
      const nth = o.nth === undefined ? undefined : parseNum(o.nth, "--nth");
      const id = target(o.udid);
      let x: number, y: number, what: string;
      if (o.label) {
        const el = pick(attempt(() => describeUi(id)).elements, o.label, nth);
        ({ x, y } = el.center);
        what = formatElement({ ...el, depth: 0 });
      } else {
        x = parseNum(o.x!, "-x"); y = parseNum(o.y!, "-y");
        what = `${x},${y}`;
      }
      const at = onPanel(id, [x, y]);
      const { completeTapArgs } = await import("./inputTransport.js");
      await inputOrDie(id, completeTapArgs(at[0], at[1], o.hold === undefined ? undefined : parseNum(o.hold, "--hold")), { expectedLabel: o.expectLabel });
      noteSimAction(id, { kind: "tap", x, y });
      console.log(`${OK} tapped ${what}`);
      if (o.shot) { await new Promise((r) => setTimeout(r, 600)); console.log(inlineImageMarker(attempt(() => takeShot(id)).file)); }
    });

  sim
    .command("type [text]")
    .description("Type text into the focused field (- or no argument reads stdin)")
    .option("--udid <udid>", "Target simulator")
    .option("--expect-label <label>", "Exact newly visible label proving the effect after a stale display observation")
    .action(async (text: string | undefined, o: { udid?: string; expectLabel?: string }) => {
      const body = readTextArg(text);
      const id = target(o.udid);
      await inputOrDie(id, ["type", "--stdin"], { input: body, expectedLabel: o.expectLabel });
      console.log(`${OK} typed ${body.length} character(s)`);
    });

  const DIRECTIONS = ["up", "down", "left", "right"];
  // A finger swipe across the middle of the screen, from where it starts to where it ends.
  const fingerPath = (id: string, finger: string): number[] => {
    const size = screenPoints(attempt(() => describeUi(id)).elements) ?? { width: 390, height: 844 };
    const cx = Math.round(size.width / 2), cy = Math.round(size.height / 2);
    const dy = Math.round(size.height * 0.3), dx = Math.round(size.width * 0.35);
    const dirs: Record<string, number[]> = { up: [cx, cy + dy, cx, cy - dy], down: [cx, cy - dy, cx, cy + dy], left: [cx + dx, cy, cx - dx, cy], right: [cx - dx, cy, cx + dx, cy] };
    return dirs[finger]!;
  };
  const swipeAlong = async (id: string, pts: number[], duration?: string, expectLabel?: string): Promise<void> => {
    const p = onPanel(id, pts);
    await inputOrDie(id, ["swipe", "--start-x", String(p[0]), "--start-y", String(p[1]), "--end-x", String(p[2]), "--end-y", String(p[3]), ...(duration ? ["--duration", duration] : [])], { expectedLabel: expectLabel });
    noteSimAction(id, { kind: "swipe", x: pts[0], y: pts[1], x2: pts[2], y2: pts[3] });
  };

  sim
    .command("scroll [direction]")
    .description("Scroll the screen one page: down shows what is further down, like cast computer scroll")
    .option("--udid <udid>", "Target simulator")
    .option("--direction <dir>", "up | down | left | right (same as the argument)")
    .option("--expect-label <label>", "Exact newly visible label proving the effect after a stale display observation")
    .action(async (dir: string | undefined, o: { udid?: string; direction?: string; expectLabel?: string }) => {
      const scroll = dir ?? o.direction;
      if (!scroll || !DIRECTIONS.includes(scroll)) die(`scroll takes up, down, left or right${scroll ? `, not '${scroll}'` : ""}`, "cast sim scroll down  (shows what is further down the page)");
      const id = target(o.udid);
      // The finger moves against the scroll: scrolling down is a swipe up.
      const finger = { down: "up", up: "down", right: "left", left: "right" }[scroll]!;
      await swipeAlong(id, fingerPath(id, finger), undefined, o.expectLabel);
      console.log(`${OK} scrolled ${scroll}`);
    });

  sim
    .command("swipe")
    .description("Swipe the finger between two points, or across the screen by direction (to scroll, cast sim scroll)")
    .option("--udid <udid>", "Target simulator")
    .option("--direction <dir>", "up | down | left | right: the way the finger moves, so up shows what is further down")
    .option("--start-x <n>").option("--start-y <n>").option("--end-x <n>").option("--end-y <n>")
    .option("--duration <s>", "Seconds")
    .option("--expect-label <label>", "Exact newly visible label proving the effect after a stale display observation")
    .action(async (o: { udid?: string; direction?: string; startX?: string; startY?: string; endX?: string; endY?: string; duration?: string; expectLabel?: string }) => {
      if (o.direction && !DIRECTIONS.includes(o.direction)) die(`--direction is up, down, left or right, not '${o.direction}'`, "it is the way the finger moves; to scroll the page, cast sim scroll down");
      if (!o.direction && [o.startX, o.startY, o.endX, o.endY].some((v) => v === undefined)) die("pass --direction up|down|left|right, or all four of --start-x --start-y --end-x --end-y");
      const id = target(o.udid);
      const pts = o.direction
        ? fingerPath(id, o.direction)
        : [parseNum(o.startX!, "--start-x"), parseNum(o.startY!, "--start-y"), parseNum(o.endX!, "--end-x"), parseNum(o.endY!, "--end-y")];
      await swipeAlong(id, pts, o.duration, o.expectLabel);
      console.log(`${OK} swiped ${pts[0]},${pts[1]} → ${pts[2]},${pts[3]}`);
    });

  sim
    .command("button <name>")
    .description("Press a hardware button: home, lock, side-button, siri, apple-pay")
    .option("--udid <udid>", "Target simulator")
    .option("--expect-label <label>", "Exact newly visible label proving the effect after a stale display observation")
    .action(async (name: string, o: { udid?: string; expectLabel?: string }) => {
      const buttons = ["home", "lock", "side-button", "siri", "apple-pay"];
      if (!buttons.includes(name)) die(`no hardware button '${name}'`, `one of: ${buttons.join(", ")}`);
      const id = target(o.udid);
      await inputOrDie(id, ["button", name], { expectedLabel: o.expectLabel });
      noteSimAction(id, { kind: "button", name });
      console.log(`${OK} pressed ${name}`);
    });

  const ORIENTATIONS: Record<string, SimOrientation> = { portrait: 1, "upside-down": 2, "landscape-left": 3, "landscape-right": 4 };
  const ORIENTATION_NAMES = Object.fromEntries(Object.entries(ORIENTATIONS).map(([k, v]) => [v, k])) as Record<SimOrientation, string>;
  sim
    .command("rotate [to]")
    .description("Turn the device: left or right a quarter turn, or to portrait, landscape-left, landscape-right, upside-down")
    .option("--udid <udid>", "Target simulator")
    .action(async (to: string | undefined, o: { udid?: string }) => {
      const id = target(o.udid);
      const from = readOrientation(id);
      if (!to) { console.log(ORIENTATION_NAMES[from]); return; }
      const next = to === "left" || to === "right" ? turned(from, to) : ORIENTATIONS[to];
      if (!next) die(`rotate takes left, right or one of ${Object.keys(ORIENTATIONS).join(", ")}, not '${to}'`);
      // Loaded here: the stream helper's source rides simstream.ts, and the
      // CLI's boot graph carries no more than a verb needs (bench/bootGraph).
      const { rotateDevice } = await import("./simstream.js");
      const r = await rotateDevice(id, next);
      if ("error" in r) die(r.error);
      console.log(`${OK} ${ORIENTATION_NAMES[next]}`);
    });

  sim
    .command("statusbar [action]")
    .description("Set the status bar for screenshots: 9:41, full bars and battery by default; `clear` restores the live one")
    .option("--udid <udid>", "Target simulator")
    .option("--time <t>", "Clock text, or an ISO date (default 9:41)")
    .option("--battery <n>", "Battery level 0-100 (default 100)")
    .option("--network <type>", "wifi, 4g, lte, 5g, hide, … (default wifi)")
    .option("--wifi <bars>", "Wi-Fi bars 0-3 (default 3)")
    .option("--cell <bars>", "Cellular bars 0-4 (default 4)")
    .option("--carrier <name>", "Carrier name")
    .action((action: string | undefined, o: StatusBarOptions & { udid?: string }) => {
      if (action && action !== "clear" && action !== "clean") die(`statusbar takes clear, or nothing, not '${action}'`, "cast sim statusbar  (clean bar)   cast sim statusbar clear  (the live one)");
      const id = target(o.udid);
      if (action === "clear") {
        const r = simctl(["status_bar", id, "clear"]);
        if (!r.ok) die(`could not clear the status bar: ${why(r)}`);
        return console.log(`${OK} status bar back to live`);
      }
      const built = statusBarArgs(id, o);
      if ("error" in built) die(built.error);
      const r = simctl(built.args);
      if (!r.ok) die(`could not set the status bar: ${why(r)}`);
      console.log(`${OK} status bar set: ${o.time ?? CLEAN_STATUS_BAR.time}, battery ${o.battery ?? CLEAN_STATUS_BAR.batteryLevel}%, ${o.network ?? CLEAN_STATUS_BAR.dataNetwork}`);
    });

  sim
    .command("grant <bundleId> [services...]")
    .description("Grant an app privacy permissions with no prompt: photos, location, microphone, contacts, … (all for every one)")
    .option("--udid <udid>", "Target simulator")
    .option("--revoke", "Deny them instead")
    .option("--reset", "Back to asking on next use")
    .addHelpText("after", `\nServices: ${PRIVACY_SERVICES.join(", ")}\n\n  cast sim grant com.example.app photos location\n  cast sim grant com.example.app all --reset\n\nA running app may be terminated by the change; relaunch it with cast sim launch.`)
    .action((bundle: string, names: string[], o: { udid?: string; revoke?: boolean; reset?: boolean }) => {
      if (!names.length) die("name the services to grant", `cast sim grant ${bundle} photos location  (services: ${PRIVACY_SERVICES.join(", ")})`);
      const parsed = privacyServices(names);
      if ("error" in parsed) die(parsed.error, `services: ${PRIVACY_SERVICES.join(", ")}`);
      const action = o.reset ? "reset" : o.revoke ? "revoke" : "grant";
      const id = target(o.udid);
      for (const service of parsed.services) {
        const r = simctl(["privacy", id, action, service, bundle]);
        if (!r.ok) die(`could not ${action} ${service}: ${why(r)}`);
      }
      const done = { grant: "granted", revoke: "revoked", reset: "reset" }[action];
      console.log(`${OK} ${done} ${parsed.services.join(", ")} for ${bundle}`);
    });

  sim
    .command("record [action] [file]")
    .description("Record the screen to a video: record start, then record stop; or record --seconds <n>")
    .option("--udid <udid>", "Target simulator")
    .option("--seconds <n>", "Record this long in the foreground, then stop")
    .addHelpText("after", `
  cast sim record start            # in the background, while you tap and type
  cast sim record stop             # finishes the file and prints its path
  cast sim record --seconds 8 /tmp/flow.mov`)
    .action(async (action: string | undefined, file: string | undefined, o: { udid?: string; seconds?: string }) => {
      if (action && !["start", "stop"].includes(action)) {
        // `record <file> --seconds n`: the first word is the file.
        file = action;
        action = undefined;
      }
      if (!action && !o.seconds) die("record start, record stop, or record --seconds <n>", "cast sim record start  (then cast sim record stop)");
      const id = target(o.udid);
      if (action === "stop") {
        const r = await stopRecording(id);
        if ("error" in r) die(r.error);
        return console.log(`${OK} ${r.file} (${Math.round(r.bytes / 1024)} KB)`);
      }
      const out = path.resolve(file ?? agentTempPath("sim", `sim-${id.slice(0, 8)}-${Date.now()}.mov`));
      const started = await startRecording(id, out);
      if ("error" in started) die(started.error);
      if (action === "start") return console.log(`${OK} recording to ${out}; \`cast sim record stop\` finishes it`);
      await new Promise((r) => setTimeout(r, parseNum(o.seconds!, "--seconds") * 1000));
      const r = await stopRecording(id);
      if ("error" in r) die(r.error);
      console.log(`${OK} ${r.file} (${Math.round(r.bytes / 1024)} KB)`);
    });

  sim
    .command("axe <args...>")
    .description("Single-dispatch AXe input (key, gesture…) or read-only inspection; retained input/batches are refused")
    .option("--udid <udid>", "Target simulator")
    .option("--expect-label <label>", "Exact newly visible label proving the effect after a stale display observation")
    .allowUnknownOption()
    .action(async (args: string[], o: { udid?: string; expectLabel?: string }) => {
      const id = target(o.udid);
      if (rawReads.has(args[0])) {
        // No target or environment overrides through the passthrough.
        if (args.slice(1).some((arg) => arg !== "--verbose"))
          die("raw inspection permits only --verbose; cast sim ui prints the tree");
        const r = axe([...args, "--udid", id]);
        if (!r.ok) die(why(r));
        process.stdout.write(r.stdout);
        return;
      }
      if (args[0] === "type") {
        if (args.length !== 2 || args[1] !== "--stdin") die("use cast sim type (or cast sim axe type --stdin)");
        process.stdout.write(await inputOrDie(id, args, { input: readTextArg("-"), expectedLabel: o.expectLabel }));
      } else process.stdout.write(await inputOrDie(id, args, { expectedLabel: o.expectLabel }));
    });

  sim.command("inspect")
    .description("Read this session's simulator custody and unresolved input receipt")
    .option("--udid <udid>", "Target simulator")
    .action(async (o: { udid?: string }) => {
      const id = target(o.udid);
      const { inputStopPath } = await import("./inputTransport.js");
      const { readInputStop } = await import("./input.js");
      console.log(JSON.stringify({ custody: assertOwnedTarget(id), stop: readInputStop(inputStopPath(id)) ?? null }, null, 2));
    });

  sim.command("recover")
    .description("Reset an owned simulator's unknown input epoch; never replay the input")
    .option("--udid <udid>", "Target simulator")
    .requiredOption("--reboot", "Confirm loss of unsaved guest state")
    .action(async (o: { udid?: string }) => {
      const id = target(o.udid);
      const { recoverInput, axeRecoveryPaths, withAxeInputLease } = await import("./recovery.js");
      const { inputStopPath, foundationTempDir, readDisplay, requireAxeVersion } = await import("./inputTransport.js");
      requireAxeVersion();
      const result = await recoverInput({ udid: id, stopPath: inputStopPath(id), paths: axeRecoveryPaths(id, foundationTempDir()) }, {
        assertOwned: () => { assertOwnedTarget(id); },
        readDisplay,
        shutdown: (udid) => { if (!shutdown(udid)) throw new Error("Simulator shutdown failed; input remains stopped"); },
        readState: (udid) => listDevices().find((d) => d.udid === udid)?.state,
        boot,
        withCommonLease: withAxeInputLease,
      });
      console.log(JSON.stringify(result, null, 2));
    });

  sim
    .command("reap")
    .description("Shut down pool simulators nobody holds or uses (the daemon runs this every few minutes)")
    .option("--grace <secs>", "Orphan age before shutdown", "600")
    .action(async (o: { grace: string }) => {
      const { reapIdleSimulators } = await import("./reap.js");
      const r = reapIdleSimulators({ graceSecs: parseInt(o.grace, 10), log: (m) => console.log(`[${new Date().toISOString().slice(0, 19).replace("T", " ")}] ${m}`) });
      if (!r.reaped.length && !r.struck.length && !r.cleared.length) console.log(fmt.muted("  nothing to reap"));
    });

  sim
    .command("pool")
    .description("Show or set this machine's pool (~/.codecast/sim/pool.json)")
    .option("--set <devices>", "Comma-separated UDID or UDID=Name entries")
    .option("--create <n>", `Create n codecast iPhones (default ${DEFAULT_POOL_SIZE}) when there is no pool`)
    .action((o: { set?: string; create?: string }) => {
      if (o.set) {
        const devices = o.set.split(",").map((s) => s.trim()).filter(Boolean).map((e) => { const [udid, ...n] = e.split("="); return { udid, name: n.join("=") || udid }; });
        writePool(devices);
      } else if (o.create) {
        attempt(() => ensurePool(parseInt(o.create!, 10)));
      }
      for (const d of readPool()) console.log(`${d.udid}  ${d.name}`);
      console.log(fmt.muted(`  locks in ${lockDir()}`));
    });

  sim
    .command("doctor")
    .description("What this machine has for simulators: Xcode, runtimes, axe, pool")
    .action(() => {
      const xcode = spawnSync("xcode-select", ["-p"], { encoding: "utf-8" }).stdout?.trim();
      console.log(`xcode:    ${xcode || "none"}${hasSimctl() ? "" : "  (no simctl: install Xcode)"}`);
      if (hasSimctl()) {
        const rts = attempt(listRuntimes).filter((r) => r.available);
        console.log(`runtimes: ${rts.map((r) => r.name).join(", ") || "none (xcodebuild -downloadPlatform iOS)"}`);
      }
      console.log(`axe:      ${axeBin() ?? "missing (brew install cameroncooke/axe/axe)"}`);
      console.log(`pool:     ${readPool().length} simulator(s), locks in ${lockDir()}`);
    });
}
