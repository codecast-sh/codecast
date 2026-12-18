/**
 * A host on codecast's account (provider "codecast", `cast cloud`): the EC2
 * calls the host code makes (describe, start, stop) go to the backend's
 * /cli/cast/env-machine route, since this laptop holds no AWS keys for that
 * account. Synchronous, like the aws CLI calls they stand in for, and the
 * describe answer has describe-instances' shape.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "../../proc.js";
import { readAuthConfig, defaultConfigDir } from "../../config/readAuthConfig.js";
import { ec2HourlyUsd, ec2Inspection, ec2State } from "./aws.js";
import type { HostProvider } from "./types.js";

export const CODECAST_MACHINE_PATH = "/cli/cast/env-machine";

export type CodecastMachineOp = "request" | "describe" | "start" | "stop";

export class CodecastMachineError extends Error {
  constructor(message: string, readonly status?: number) { super(message); this.name = "CodecastMachineError"; }
}

export interface CodecastMachineDeps {
  config?: { auth_token?: string; convex_url?: string } | null;
  post?: (url: string, body: string) => { status: number; text: string };
}

/** What accessHeadersNet.ts installs on the process when this machine has access headers: the pairs for a URL's exact origin, or null. Read off a symbol so this provider adds nothing to the boot graph. */
type HeaderLookup = (url: string) => Record<string, string> | null;
const installedLookup = (): HeaderLookup | undefined => (globalThis as any)[Symbol.for("codecast.accessHeaders.lookup")];

/**
 * curl is a child process, so the fetch wrapper does not reach it. A server
 * behind an access proxy gets its pairs from a 0600 file in a private
 * directory (`-H @file`), never from argv, where `ps` would show them, and the
 * file is gone when curl returns. curl follows no redirect without -L.
 */
export function curlPost(url: string, body: string, lookup: HeaderLookup | undefined = installedLookup()): { status: number; text: string } {
  const args = ["-sS", "--max-time", "90", "-X", "POST", "-H", "Content-Type: application/json", "--data-binary", "@-", "-w", "\n%{http_code}"];
  const pairs = lookup?.(url) ?? null;
  let dir: string | undefined;
  try {
    if (pairs) {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-ah-"));
      const file = path.join(dir, "headers");
      fs.writeFileSync(file, Object.entries(pairs).map(([name, value]) => `${name}: ${value}\n`).join(""), { mode: 0o600 });
      args.push("-H", `@${file}`);
    }
    const r = spawnSync("curl", [...args, url], { input: body, encoding: "utf-8", timeout: 100_000, stdio: ["pipe", "pipe", "pipe"] });
    if (r.status !== 0) throw new CodecastMachineError(`could not reach codecast (${(r.stderr ?? "").trim().split("\n").pop() || `curl exit ${r.status}`})`);
    const out = r.stdout ?? "";
    const nl = out.lastIndexOf("\n");
    return { status: Number(out.slice(nl + 1)), text: out.slice(0, nl) };
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** One call to the route for this laptop's machine. Throws with the backend's reason. */
export function codecastMachine(op: CodecastMachineOp, extra: { ssh_public_key?: string } = {}, deps: CodecastMachineDeps = {}): any {
  const config = deps.config === undefined ? readAuthConfig(defaultConfigDir()) : deps.config;
  if (!config?.auth_token || !config.convex_url) throw new CodecastMachineError("not signed in to codecast: cast login");
  const url = `${config.convex_url.replace(".cloud", ".site").replace(/\/$/, "")}${CODECAST_MACHINE_PATH}`;
  const { status, text } = (deps.post ?? curlPost)(url, JSON.stringify({ api_token: config.auth_token, op, ...extra }));
  let body: any;
  try { body = JSON.parse(text); } catch { throw new CodecastMachineError(`codecast answered ${status} with no JSON`, status); }
  if (status >= 400 || body?.error) throw new CodecastMachineError(body?.error ?? `codecast answered ${status}`, status);
  return body;
}

function codecastDescribe(): any {
  return codecastMachine("describe")?.Reservations?.[0]?.Instances?.[0];
}

export const codecastProvider: HostProvider = {
  images: false,
  clones: false,
  resizes: false,
  macOnly: false,
  display: true,
  systemd: true,
  describe: codecastDescribe,
  hourlyUsd: ec2HourlyUsd,
  state: () => ec2State(codecastDescribe()),
  inspect() {
    const inst = codecastDescribe();
    return inst ? ec2Inspection(inst) : { state: "missing" };
  },
  stop() {
    codecastMachine("stop");
  },
  async start(host, hooks) {
    const { bootEc2 } = await import("./ec2Start.js");
    return bootEc2(host, {
      describe: codecastDescribe,
      start: () => { codecastMachine("start"); },
      healSecurityGroup: false,
    }, hooks);
  },
};
