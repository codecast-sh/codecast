/**
 * A host's own AWS profiles (`cast hosts logins <host> --aws-profile <name>`).
 *
 * Without the setting the aws login is the laptop's whole ~/.aws. With it the
 * host gets the named profiles alone, each under its own name, the first also
 * as `default` because the code that wakes and reaches hosts calls aws without
 * a profile. Everything else in ~/.aws stays here: the sections are rebuilt
 * from their parsed settings, so a commented-out key does not travel either.
 *
 * All or nothing: when one named profile cannot be sent, none is, and the
 * whole folder is never sent in its place.
 */

export interface AwsProfileSetting {
  /** The profiles the host gets, the first also as its `default`; null once a person undid the setting. */
  profiles: string[] | null;
  /** codecast's server time when a person made the change. Several machines push to one host and the newest change
   *  wins there; a machine's own clock is never read for it (one ran 24 hours behind on Nov 1). */
  set_at: number;
}

const KEY_FIELDS = ["aws_access_key_id", "aws_secret_access_key", "aws_session_token"] as const;
/** Settings that send aws elsewhere for the keys (a sign-in, a command, another section), none of which travels. */
const ELSEWHERE = ["sso_session", "sso_start_url", "credential_process", "credential_source", "web_identity_token_file", "login_session", "services"];

/** One setting, with the indented lines under it (`s3 =` and its own settings). */
type Settings = Map<string, { value: string; nested: string[] }>;

/** The sections of an aws ini file by profile name. Comments are dropped; sections that are not profiles are left out. */
export function parseAwsSections(text: string | null, file: "config" | "credentials"): Map<string, Settings> {
  const out = new Map<string, Settings>();
  let section: Settings | undefined;
  let last: { indent: number; nested: string[] } | undefined;
  for (const line of (text ?? "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#") || t.startsWith(";")) continue;
    if (t.startsWith("[")) {
      last = undefined;
      const name = profileName(/^\[([^\]]+)\]/.exec(t)?.[1] ?? "", file);
      section = name === undefined ? undefined : out.get(name) ?? new Map();
      if (section) out.set(name!, section);
      continue;
    }
    if (!section) continue;
    const indent = line.length - line.trimStart().length;
    if (last && indent > last.indent) { last.nested.push(t); continue; }
    const m = /^([^\s=:]+)\s*[=:]\s*(.*)$/.exec(t);
    if (!m) { last = undefined; continue; }
    const setting = { value: m[2]!, nested: [] as string[] };
    section.set(m[1]!.toLowerCase(), setting);
    last = { indent, nested: setting.nested };
  }
  return out;
}

/** `[profile x]`, `[profile "x y"]` and `[default]` in config; `[x]` in credentials. */
function profileName(header: string, file: "config" | "credentials"): string | undefined {
  const h = header.trim();
  if (file === "credentials") return h || undefined;
  const m = /^profile\s+(?:"([^"]+)"|'([^']+)'|(.+))$/.exec(h);
  return m ? (m[1] ?? m[2] ?? m[3])!.trim() : h === "default" ? h : undefined;
}

/** Every profile name in the two files, for saying what a host has. Reads headers only, so it takes `grep`ped headers too. */
export function awsProfileNames(config: string | null, credentials: string | null): string[] {
  return [...new Set([...parseAwsSections(credentials, "credentials").keys(), ...parseAwsSections(config, "config").keys()])];
}

export interface AwsProfileFiles { config: string; credentials: string }

function sectionText(header: string, settings: Settings): string {
  const lines = [...settings].flatMap(([k, s]) => [`${k} = ${s.value}`.trimEnd(), ...s.nested.map((n) => `    ${n}`)]);
  return [`[${header}]`, ...lines, ""].join("\n");
}

const configHeader = (name: string) => (name === "default" ? name : /\s/.test(name) ? `profile "${name}"` : `profile ${name}`);

/** The two files holding only `profiles`, or why they cannot be sent. */
export function awsProfileFiles(config: string | null, credentials: string | null, profiles: readonly string[]): AwsProfileFiles | { refused: string } {
  if (!profiles.length) return { refused: "no profile was named" };
  if (profiles.indexOf("default") > 0) return { refused: "the first profile is also written as default, so default itself can only be named first" };
  const conf = parseAwsSections(config, "config");
  const creds = parseAwsSections(credentials, "credentials");
  const refused: string[] = [];
  const out: Array<{ name: string; keys: Settings; rest: Settings }> = [];
  for (const name of profiles) {
    const c = creds.get(name);
    const f = conf.get(name);
    if (!c && !f) { refused.push(`no profile ${name} on this machine`); continue; }
    const all: Settings = new Map([...(f ?? []), ...(c ?? [])]);
    const source = all.get("source_profile")?.value;
    const elsewhere = source && source !== name ? "source_profile" : ELSEWHERE.find((k) => all.has(k));
    if (elsewhere) { refused.push(`profile ${name} gets its keys through ${elsewhere}, which does not travel`); continue; }
    // aws reads a profile's keys from one file, credentials first.
    const from = [c, f].find((s) => s?.get("aws_access_key_id")?.value && s.get("aws_secret_access_key")?.value);
    if (!from) { refused.push(`profile ${name} has no access key of its own`); continue; }
    out.push({
      name,
      keys: new Map(KEY_FIELDS.flatMap((k) => (from.get(k)?.value ? [[k, from.get(k)!] as const] : []))),
      rest: new Map([...all].filter(([k]) => !(KEY_FIELDS as readonly string[]).includes(k))),
    });
  }
  if (refused.length) return { refused: refused.join("; ") };
  if (out[0]!.name !== "default") {
    // Calls that name no profile relied on this machine's default region and output: keep those when the profile has none.
    const rest: Settings = new Map(out[0]!.rest);
    for (const k of ["region", "output"]) {
      const own = conf.get("default")?.get(k);
      if (own && !rest.has(k)) rest.set(k, own);
    }
    out.unshift({ name: "default", keys: out[0]!.keys, rest });
  }
  return {
    credentials: out.map((p) => sectionText(p.name, p.keys)).join("\n"),
    config: out.map((p) => sectionText(configHeader(p.name), p.rest)).join("\n"),
  };
}

/** The setting in a few words, after the list of logins. */
export function describeAwsProfiles(aws: AwsProfileSetting | undefined): string {
  if (!aws?.profiles) return "";
  const [first, ...rest] = aws.profiles;
  return `; aws: only profile${rest.length ? "s" : ""} ${[first === "default" ? first : `${first} (also as default)`, ...rest].join(", ")}`;
}

/** What a host loses, and its `default` with it, when it is given `profiles`. `has` is what it holds now. */
export function awsProfileChange(has: readonly string[], profiles: readonly string[]): { loses: string[]; defaultReplaced: boolean } {
  return { loses: has.filter((n) => n !== "default" && !profiles.includes(n)), defaultReplaced: has.includes("default") && profiles[0] !== "default" };
}

/** The server's clock, from the Date header of its answer. Throws when it cannot be read: a change is never stamped with this machine's clock. */
export async function codecastServerTime(convexUrl: string, get: typeof fetch = fetch): Promise<number> {
  const refuse = (why: string) => new Error(`codecast's server time could not be read (${why}), and it orders this change against other machines'; nothing changed, try again when online`);
  let date: string | null;
  try {
    date = (await get(`${convexUrl.replace(/\/+$/, "")}/version`, { cache: "no-store", signal: AbortSignal.timeout(10_000) })).headers.get("date");
  } catch (err) {
    throw refuse(err instanceof Error ? err.message : String(err));
  }
  const ms = date ? Date.parse(date) : NaN;
  if (!Number.isFinite(ms)) throw refuse("no date in its answer");
  return ms;
}
