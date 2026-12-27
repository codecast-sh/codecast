/**
 * A host on codecast's account (provider "codecast", `cast cloud`): the EC2
 * calls the host code makes (describe, start, stop) go to the backend's
 * /cli/cast/env-machine route, since this laptop holds no AWS keys for that
 * account. Synchronous, like the aws CLI calls they stand in for, and the
 * describe answer has describe-instances' shape.
 */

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

/** What accessHeadersNet.ts installs when this machine has a client certificate: where the identity for a URL's exact origin is, or null. */
type CertEntry = { cert: string; key: string; passphrase?: string } | { p12: string; passphrase?: string };
type CertLookup = (url: string) => CertEntry | null;
const installedCertLookup = (): CertLookup | undefined => (globalThis as any)[Symbol.for("codecast.clientCert.lookup")];

/** curl reads a `cert` value as `file[:password]` for every certificate type, so a colon in the file's path is written `\:`. */
const curlCertFile = (file: string) => file.replace(/:/g, "\\:");

/** The curl config lines that present `entry`. curl takes files, so these are the stored paths; a .p12's passphrase rides after a colon (`\:` in a path is a literal colon). */
export function curlCertLines(entry: CertEntry | null): string[] {
  if (!entry) return [];
  if ("p12" in entry) return [`cert = ${quoteForCurlConfig(`${curlCertFile(entry.p12)}:${entry.passphrase ?? ""}`)}`, `cert-type = "P12"`];
  return [`cert = ${quoteForCurlConfig(curlCertFile(entry.cert))}`, `key = ${quoteForCurlConfig(entry.key)}`, ...(entry.passphrase !== undefined ? [`pass = ${quoteForCurlConfig(entry.passphrase)}`] : [])];
}

/** A value inside a curl config's double quotes, where curl reads \\, \" and the \n \r \t escapes. */
export const quoteForCurlConfig = (value: string) =>
  `"${value.replace(/[\\"\n\r\t]/g, (c) => ({ "\\": "\\\\", '"': '\\"', "\n": "\\n", "\r": "\\r", "\t": "\\t" })[c]!)}"`;

/**
 * curl is a child process, so the fetch wrapper does not reach it. Both the
 * request body (it holds the sign-in token) and an access proxy's pairs go to
 * curl as a config on stdin (`-K -`): not in argv, where `ps` would show them,
 * and not in a file, which a Ctrl-C mid-request would leave behind. A client
 * certificate's files and passphrase go the same way. `-q` (it must come
 * first) keeps curl from reading ~/.curlrc, where a `location` line would make
 * it follow a redirect and send the pairs and the token to another host, and
 * `--max-redirs 0` refuses a redirect even so.
 */
export function curlPost(url: string, body: string, lookup: HeaderLookup | undefined = installedLookup(), certLookup: CertLookup | undefined = installedCertLookup()): { status: number; text: string } {
  const pairs = lookup?.(url) ?? null;
  const config = [
    `header = ${quoteForCurlConfig("Content-Type: application/json")}`,
    ...Object.entries(pairs ?? {}).map(([name, value]) => `header = ${quoteForCurlConfig(`${name}: ${value}`)}`),
    ...curlCertLines(certLookup?.(url) ?? null),
    `data-raw = ${quoteForCurlConfig(body)}`,
    "",
  ].join("\n");
  const r = spawnSync("curl", ["-q", "-sS", "--max-redirs", "0", "--max-time", "90", "-X", "POST", "-K", "-", "-w", "\n%{http_code}", url], { input: config, encoding: "utf-8", timeout: 100_000, stdio: ["pipe", "pipe", "pipe"] });
  if (r.status !== 0) throw new CodecastMachineError(`could not reach codecast (${(r.stderr ?? "").trim().split("\n").pop() || `curl exit ${r.status}`})`);
  const out = r.stdout ?? "";
  const nl = out.lastIndexOf("\n");
  return { status: Number(out.slice(nl + 1)), text: out.slice(0, nl) };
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
