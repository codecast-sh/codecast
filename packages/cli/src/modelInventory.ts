// Per-device model inventory for dynamic clients (opencode, pi, antigravity) — see
// DeviceModelInventory in @codecast/shared/contracts. Each client's own listing
// command is the honest source of what THIS machine can launch (its catalog
// filtered by the API keys / logins present here), so the daemon collects it and
// ships it on the heartbeat. The payload is a few hundred ids (~10KB), so it
// rides the beat only when its hash changes: once after boot, then whenever a
// periodic recollection sees a different set (new login, upgraded client).

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFile } from "./proc.js";
import crypto from "crypto";
import { AGENT_CLIENTS, agyBaseModelIds, type DeviceModelInventory } from "@codecast/shared/contracts";
import { hasBin } from "./doctorClients.js";
import { wholeHostHeld } from "./workspace/treePolicy.js";

const REFRESH_MS = 6 * 60 * 60 * 1000;
const COLLECT_TIMEOUT_MS = 20000;
const MAX_IDS_PER_CLIENT = 800;

/** `opencode models` prints one `provider/model` id per line. */
export function parseOpencodeModels(stdout: string): string[] {
  return stdout.split("\n").map((l) => l.trim()).filter((l) => /^\S+\/\S+$/.test(l));
}

/** `pi --list-models` prints an aligned table: provider, model, then capability
 *  columns. Skip the header row and join the first two columns. */
export function parsePiModels(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter((cols) => cols.length >= 2 && cols[0] !== "provider" && /^[a-z0-9]/.test(cols[0]))
    .map((cols) => `${cols[0]}/${cols[1]}`);
}

export interface AgyModelEntry {
  id: string;
  label: string;
}

const AGY_MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;

/** Parse `agy models` rows: `<id>\t<label>` when piped, or `<id>  <label>` in a
 *  TTY. Skips progress/spinner lines without requiring digits in the id, so
 *  non-numeric ids (`gemini-helium-*`, `gemini-pro-orchestrator*`) survive. */
export function parseAgyModelEntries(stdout: string): AgyModelEntry[] {
  const entries: AgyModelEntry[] = [];
  for (const rawLine of stdout.split("\n")) {
    // Strip leading CR-overwritten spinner frames if stdout ever came from a PTY.
    const line = (rawLine.split("\r").pop() ?? "").trim();
    if (!line) continue;
    let id = "";
    let label = "";
    const tabIdx = line.indexOf("\t");
    if (tabIdx > 0) {
      id = line.slice(0, tabIdx).trim();
      label = line.slice(tabIdx + 1).trim();
    } else {
      const m = /^([a-z0-9][a-z0-9._-]*)\s{2,}(\S.*)$/.exec(line);
      if (m) {
        id = m[1]!;
        label = m[2]!.trim();
      }
    }
    if (id && label && AGY_MODEL_ID_RE.test(id)) {
      entries.push({ id, label });
    }
  }
  return entries;
}

/** `agy models` prints "Fetching available models..." then one
 *  `<id>\t<label>` row per model and effort the signed-in account can use,
 *  best first; the picker takes their base ids. */
export function parseAgyModels(stdout: string): string[] {
  return agyBaseModelIds(parseAgyModelEntries(stdout).map((e) => e.id));
}

/** Label lookup from `agy models` output: every raw variant id (`gemini-4-neon-high`)
 *  AND every base id (`gemini-4-neon`, pointing to its first listed / default-effort
 *  variant label, e.g. `"Gemini Neon (High)"`) mapped to the exact label string
 *  `~/.gemini/antigravity-cli/settings.json`'s `model` key expects. */
export function buildAgyModelLabelMap(entries: readonly AgyModelEntry[]): Record<string, string> {
  const map: Record<string, string> = {};
  const bases = agyBaseModelIds(entries.map((e) => e.id));
  for (const { id, label } of entries) {
    if (!map[id]) map[id] = label;
  }
  for (const base of bases) {
    if (map[base]) continue;
    const variants = entries.filter((e) => e.id === base || e.id.startsWith(`${base}-`));
    // agy puts each Gemini family's server-default effort first (Neon High,
    // Carbon Medium), but lists Claude 5.5 ascending (`-low`, `-medium`, `-high`)
    // even though Claude's own default is `medium` (verified via `agy -p /effort`).
    // Never default a user to `-low` when `-medium` or `-high` exists.
    const first = variants[0];
    const preferred = first?.id.endsWith("-low")
      ? (variants.find((e) => e.id === `${base}-medium`) ?? variants.find((e) => e.id === `${base}-high`) ?? first)
      : first;
    if (preferred) map[base] = preferred.label;
  }
  return map;
}

// `ordered`: the listing's own order is the menu's (agy puts its best model
// first); the path-shaped catalogs are sorted.
const COLLECTORS: { id: "opencode" | "pi" | "antigravity"; args: string[]; parse: (stdout: string) => string[]; ordered?: boolean }[] = [
  { id: "opencode", args: ["models"], parse: parseOpencodeModels },
  { id: "pi", args: ["--list-models"], parse: parsePiModels },
  { id: "antigravity", args: ["models"], parse: parseAgyModels, ordered: true },
];

function run(binary: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { timeout: COLLECT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

let cached: DeviceModelInventory | null = null;
let cachedAgyLabels: Record<string, string> = {};
let lastCollectedAt = 0;
let lastSentHash: string | null = null;
let inFlight = false;

/** Latest mtime of Antigravity auth/settings files whose change signals a
 *  login, account switch, or plan change that may expand `agy models`. */
export function agyInventorySignalMtimeMs(home: string = process.env.HOME || os.homedir()): number {
  const files = [
    path.join(home, ".gemini", "antigravity-unified-session"),
    path.join(home, ".gemini", "antigravity-cli", "settings.json"),
  ];
  let newest = 0;
  for (const file of files) {
    try {
      const m = fs.statSync(file).mtimeMs;
      if (m > newest) newest = m;
    } catch {}
  }
  return newest;
}

/** Collect every installed dynamic client's listing in parallel. Exported for tests/doctor. */
export async function collectModelInventory(): Promise<DeviceModelInventory | null> {
  const clients: DeviceModelInventory["clients"] = {};
  await Promise.all(
    COLLECTORS.map(async (c) => {
      const binary = AGENT_CLIENTS[c.id].binary;
      if (!hasBin(binary)) return;
      try {
        const stdout = await run(binary, c.args);
        if (c.id === "antigravity") {
          const entries = parseAgyModelEntries(stdout);
          if (entries.length > 0) cachedAgyLabels = buildAgyModelLabelMap(entries);
        }
        const unique = [...new Set(c.parse(stdout))];
        const ids = (c.ordered ? unique : unique.sort()).slice(0, MAX_IDS_PER_CLIENT);
        if (ids.length > 0) clients[c.id] = ids;
      } catch {
        // A hung/failed listing just leaves this client out; the next refresh retries.
      }
    }),
  );
  if (Object.keys(clients).length === 0) return null;
  const hash = crypto.createHash("sha1").update(JSON.stringify(clients)).digest("hex").slice(0, 16);
  return { hash, collected_at: Date.now(), clients };
}

/** Kick a background recollection when the cache is stale or when Antigravity's
 *  auth/settings files moved since the last collection (sign-in, plan upgrade).
 *  Called per heartbeat; a fresh result surfaces on the NEXT beat via
 *  pendingModelInventoryPayload. Never on a held host: a client updates itself
 *  when it starts (agy replaced its own program that way), and the server keeps
 *  the last list it was sent. Returns the collection it started, if any. */
export function ensureModelInventoryFresh(home?: string): Promise<void> | undefined {
  if (inFlight) return;
  const ageStale = Date.now() - lastCollectedAt >= REFRESH_MS;
  const authMoved = lastCollectedAt > 0 && agyInventorySignalMtimeMs(home) > lastCollectedAt;
  if (!ageStale && !authMoved) return;
  if (wholeHostHeld()) return;
  inFlight = true;
  return collectModelInventory()
    .then((inv) => {
      lastCollectedAt = Date.now();
      if (inv) cached = inv;
    })
    .finally(() => {
      inFlight = false;
    });
}

/** The inventory to attach to this beat — only when the server hasn't seen it. */
export function pendingModelInventoryPayload(): DeviceModelInventory | undefined {
  return cached && cached.hash !== lastSentHash ? cached : undefined;
}

/** The last inventory collected, sent or not: what an extra server shared `models` is told (servers/shareOut.ts). */
export function currentModelInventory(): DeviceModelInventory | undefined {
  return cached ?? undefined;
}

/** The latest `agy models` id → display-label map collected on this machine,
 *  used to mirror users.default_models.antigravity into settings.json. */
export function currentAgyModelLabels(): Record<string, string> {
  return cachedAgyLabels;
}

/** Record a successful heartbeat delivery so the payload stops riding the beat. */
export function markModelInventorySent(hash: string): void {
  lastSentHash = hash;
}
