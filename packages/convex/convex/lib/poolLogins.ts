// A pooled account is signed in under the login of the person who shared it, and the copy's profile name is derived from
// that login (pool-mia.cole). The person who draws on it reads both on every screen of their own machines. When the
// sharer hides the login, ONE builder makes the labels that stand in for them, over every machine and share the viewer
// has, and every reader and every resolver goes through it:
//   - a login reads as the sharer's name, a profile as `pool-<name>`, a share that is gone as "a removed shared account"
//   - a label is derived from its share (a hash of the share's id), never from its position among the viewer's shares,
//     so un-sharing one account cannot move another's label onto it. An old label that no longer names a share is refused
//   - a label is never equal to a real profile name or login on any of the viewer's machines, nor to another label
//   - a label that is sent back resolves to the stored name, an exact real name always wins over a label, and a label
//     that now names more than one account is refused, never guessed
//   - a `pool-` name that is no profile of the viewer's machines, no label and no copy of a share they can read stands
//     for nothing any more and reads as removed. An address is masked when it is a known masked login, or when the same
//     text names such a removed copy and the address is not the reader's own. Every login the reader holds themselves
//     (their account's addresses, each profile that is not a pooled copy, their own shares, removed ones too) is theirs
// The stored device rows keep the real values for the daemon.
import type { Doc, Id } from "../_generated/dataModel";
import { emailHidden, loginFor, namerFor } from "./personNaming";

type Pooled = { name?: string; email?: string; pool_share_id?: string };
type Ctx = { db: any };

export const REMOVED_SHARE = "a removed shared account";
export const REMOVED_PROFILE = "pool-removed";
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A profile name a pool copy takes, as `poolProfileName` (accountPool.ts) makes it: the part before the @, with `pool-` in front. */
const derivedName = (login: string): string => `pool-${(login.trim().toLowerCase().split("@")[0] || "").replace(/[^a-z0-9._-]/g, "") || "account"}`.slice(0, 41);
const POOL_TOKEN = /(?<![A-Za-z0-9._+-])pool-[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/gi;
/** The pooled copy names a text holds (`pool-...`). POOL_TOKEN is global and keeps its position, so each read takes a copy of it. */
export function pooledNamesIn(text: string | null | undefined): string[] {
  return text && /pool-/i.test(text) ? (text.match(new RegExp(POOL_TOKEN.source, POOL_TOKEN.flags)) ?? []) : [];
}
const ADDRESS_TOKEN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const stripCount = (lower: string): string => lower.replace(/-\d+$/, "");
const AMBIGUOUS = "That name no longer stands for one account on every machine. Open the account list again and pick the machine.";

/** Six characters that stand for one share: a hash of its id, so the label never depends on which other shares exist. */
export const shareTail = (id: string): string => {
  let h = 0x811c9dc5;
  for (const ch of String(id)) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  return h.toString(36).padStart(7, "0").slice(-6);
};
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 30) || "account";

type Copy = { device: string; name: string; email?: string; shareId: string; ordinal: number };

export class PoolMasks {
  /** raw login (lower case) -> label, and label (lower case) -> raw login */
  private loginLabel = new Map<string, string>();
  private loginRaw = new Map<string, string>();
  /** share id -> login label, and share id -> the profile label of its first copy */
  private byShare = new Map<string, string>();
  private profileByShare = new Map<string, string>();
  /** `${device}\u0000${raw profile name}` -> profile label, and label -> device -> raw profile name */
  private nameLabel = new Map<string, string>();
  private nameRaw = new Map<string, Map<string, string>>();
  readonly realNames = new Set<string>();
  readonly realLogins = new Set<string>();
  /** What a reader may see as it is: the logins of the shares they can read (and their own), the profile names those
   *  shares give a copy, and every label made. Anything else that looks like a pooled copy or a login reads as removed. */
  readonly visibleLogins = new Set<string>();
  readonly visibleNames = new Set<string>();
  private readonly labelNames = new Set<string>([REMOVED_PROFILE]);
  private readonly maskedNames = new Set<string>();

  private readonly swap = new Map<string, string>();
  private readonly swapRx: RegExp | null;
  /** Whether a read must mask what it cannot place. Off only for a reader with no account. */
  readonly strict: boolean;

  constructor(pairs: Array<[string, string]> = [], strict = false) {
    this.strict = strict;
    for (const [raw, label] of pairs) if (!this.swap.has(raw.toLowerCase())) this.swap.set(raw.toLowerCase(), label);
    // A key stands alone: `pool-mia` is not found inside `pool-mia.r`, and a copy the daemon numbered (`pool-mia-2`) is.
    const longest = [...this.swap.keys()];
    this.swapRx = longest.length ? new RegExp(`(?<![A-Za-z0-9._+-])(?:${longest.map(escape).join("|")})(?:-\\d+)?(?![A-Za-z0-9_+-]|\\.[A-Za-z0-9])`, "gi") : null;
  }

  private swapped(hit: string): string {
    const lower = hit.toLowerCase();
    if (this.realNames.has(hit) && !this.maskedNames.has(lower)) return hit; // a profile of the reader's own that only looks like a numbered copy
    const direct = this.swap.get(lower);
    if (direct) return direct;
    const base = this.swap.get(stripCount(lower));
    return base ? `${base}${lower.slice(stripCount(lower).length)}` : hit;
  }
  /** A profile name the reader may read as it is. */
  private knownProfile(name: string): boolean {
    const lower = name.toLowerCase();
    if (this.maskedNames.has(lower)) return false;
    return this.labelNames.has(lower) || this.labelNames.has(stripCount(lower)) || this.realNames.has(name) || this.visibleNames.has(lower) || this.visibleNames.has(stripCount(lower));
  }
  private knownLogin(login: string): boolean {
    const lower = login.trim().toLowerCase();
    return !this.loginLabel.has(lower) && (this.visibleLogins.has(lower) || this.realLogins.has(lower));
  }
  /** A name or login that the reader's own machines, their shares or the labels do not place. */
  private unplaced(raw: string): boolean {
    return this.strict && /^pool-/i.test(raw.trim()) && !this.knownProfile(raw.trim());
  }

  /** Builder use only. */
  register(raw: { logins: Array<[string, string, string]>; names: Array<[string, string, string]>; labels?: Array<[string, string]> }) {
    for (const [shareId, label] of raw.labels ?? []) { this.labelNames.add(label.toLowerCase()); this.profileByShare.set(shareId, label); }
    for (const [shareId, rawLogin, label] of raw.logins) {
      this.byShare.set(shareId, label);
      if (rawLogin) {
        if (!this.loginLabel.has(rawLogin.toLowerCase())) this.loginLabel.set(rawLogin.toLowerCase(), label);
        this.loginRaw.set(label.toLowerCase(), rawLogin);
      }
    }
    for (const [device, rawName, label] of raw.names) {
      this.labelNames.add(label.toLowerCase());
      this.maskedNames.add(rawName.toLowerCase());
      this.nameLabel.set(`${device}\u0000${rawName}`, label);
      const perDevice = this.nameRaw.get(label) ?? new Map<string, string>();
      perDevice.set(device, rawName);
      this.nameRaw.set(label, perDevice);
    }
  }

  get active(): boolean { return this.strict || this.loginLabel.size > 0 || this.nameLabel.size > 0; }

  /** A login as this viewer may read it. */
  email<T extends string | undefined | null>(raw: T): T {
    return (raw ? (this.loginLabel.get(raw.trim().toLowerCase()) ?? raw) : raw) as T;
  }
  /** The label of one share's login, or undefined when this viewer may read it. */
  shareLabel(shareId: string): string | undefined { return this.byShare.get(shareId); }
  /** The profile label of one share's copy, or undefined when this viewer may read the share's login. */
  profileLabel(shareId: string): string | undefined { return this.profileByShare.get(shareId); }
  /** The login of the account a pooled copy is, by its share. */
  login(p: Pooled): string | undefined {
    return (p.pool_share_id && this.byShare.get(p.pool_share_id)) || (p.email ? this.email(p.email) : undefined);
  }
  /** A profile name on one of the viewer's machines (or on any of them when the machine is not known). */
  name<T extends string | undefined | null>(raw: T, device?: string | null): T {
    if (!raw) return raw;
    let shown: string = raw;
    if (device != null) shown = this.nameLabel.get(`${device}\u0000${raw}`) ?? raw;
    else {
      const seen = new Set<string>();
      for (const [k, v] of this.nameLabel) if (k.endsWith(`\u0000${raw}`)) seen.add(v);
      if (seen.size === 1) shown = [...seen][0];
    }
    // A copy of a share that is gone, or one the daemon removed, has no stored label but is the sharer's name all the same.
    if (shown === raw && /^pool-/i.test(raw)) shown = this.swapped(raw);
    if (shown === raw && this.unplaced(raw)) shown = REMOVED_PROFILE;
    return shown as T;
  }
  /** What a session or a review says it ran under: a profile name, a login, or free text holding either. */
  account<T extends string | undefined | null>(raw: T, device?: string | null): T {
    if (!raw) return raw;
    const named = this.name(raw, device);
    if (named !== raw) return named;
    const login = this.email(raw);
    if (login !== raw) return login as T;
    return this.text(raw) as T;
  }
  /** Text about accounts (a recorded action, a refusal, an account command's answer) with every real login and profile
   *  name that was masked replaced, and a pooled copy the reader cannot place read as removed. An address the reader
   *  cannot place goes with it, but only in text that names such a copy: an address alone is left as it is. */
  text<T extends string | undefined | null>(s: T): T {
    if (!s) return s;
    const out: string = this.swapRx ? s.replace(this.swapRx, (hit) => this.swapped(hit)) : s;
    if (!this.strict) return out as T;
    let gone = false;
    const named = out.replace(POOL_TOKEN, (hit) => (this.knownProfile(hit) ? hit : ((gone = true), REMOVED_PROFILE)));
    return (gone ? named.replace(ADDRESS_TOKEN, (hit) => (this.knownLogin(hit) ? hit : REMOVED_SHARE)) : named) as T;
  }
  /** A start error as this viewer may read it: each pooled profile name the way the session's own account reads on its
   *  machine (`name`, so the same label), then what `text` masks of the rest, a login among it. */
  error<T extends string | null | undefined>(s: T, device?: string | null): T {
    return (s ? this.text(s.replace(new RegExp(POOL_TOKEN.source, POOL_TOKEN.flags), (hit) => this.name(hit, device))) : s) as T;
  }
  /** A login recorded beside the profile name it was recorded for: the label when it is masked, removed when the name
   *  is a copy that stands for nothing any more and the login is not the reader's own, else as it is. */
  emailOf<T extends string | undefined | null>(raw: T, name?: string | null): T {
    const shown = this.email(raw);
    return (!raw || shown !== raw || !name || !this.unplaced(name) || this.knownLogin(raw) ? shown : REMOVED_SHARE) as T;
  }

  /** The real login behind a label this viewer was shown, or the value itself. */
  unEmail<T extends string | undefined>(shown: T): T {
    return ((shown && this.loginRaw.get(shown.trim().toLowerCase())) || shown) as T;
  }
  /** The account a label this viewer was shown stands for, on the machine it was shown for: a profile name, else a login. */
  unAccount<T extends string | undefined>(shown: T, device?: string | null): T {
    const name = this.unName(shown, device);
    return name !== shown ? name : this.unEmail(shown);
  }
  /** The real profile name behind a label, on the machine it was shown for, or the value itself. A label is made to differ
   *  from every real name, so a real name is never taken for one. A label that no longer stands for exactly one stored name is refused. */
  unName<T extends string | undefined>(shown: T, device?: string | null): T {
    if (!shown) return shown;
    const perDevice = this.nameRaw.get(shown);
    if (!perDevice) return shown;
    if (device != null) return (perDevice.get(device) ?? shown) as T;
    const raws = new Set(perDevice.values());
    if (raws.size > 1) throw new Error(AMBIGUOUS);
    return ([...raws][0] ?? shown) as T;
  }

  /** A sign-in or token flow row: its login and profile (and a reason that quotes them) as this viewer may read them. */
  flow<F extends { email?: string; profile?: string; reason?: string; url?: string } | undefined | null>(f: F, device?: string | null): F {
    if (!f || !this.active) return f;
    const hidden = !!f.email && this.emailOf(f.email, f.profile) !== f.email;
    return { ...f, ...(f.email ? { email: this.emailOf(f.email, f.profile) } : {}), ...(f.profile ? { profile: this.name(f.profile, device) } : {}), ...(f.reason ? { reason: this.cut(this.text(f.reason)) } : {}), ...(f.url && hidden ? { url: f.url.replace(/([?&])login_hint=[^&#]*(&|(?=#)|$)/i, (_, lead, tail) => (tail === "&" ? lead : "")) } : {}) };
  }
  /** A reason the daemon cut at a length can end inside a login: the stub of one masked login, from its first letters on. */
  private cut(s: string): string {
    const stub = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]*$/.exec(s)?.[0].toLowerCase();
    return stub && [...this.loginLabel.keys()].some((l) => l.startsWith(stub)) ? s.slice(0, s.length - stub.length) + REMOVED_SHARE : s;
  }
  profile<P extends Pooled>(p: P, device?: string | null): P {
    if (!this.active || !p.pool_share_id) return p;
    const login = this.login(p);
    return { ...p, ...(p.email ? { email: login } : {}), ...(p.name ? { name: this.name(p.name, device) } : {}) };
  }
  /** A model pin as this viewer may read it, on the machine its session runs on: the profile it holds and every profile it tried. */
  pin<N extends { profile?: string; tried?: Array<{ profile: string; at: number }> }>(pin: N, device?: string | null): N {
    return { ...pin, ...(pin.profile ? { profile: this.account(pin.profile, device) } : {}), ...(pin.tried ? { tried: pin.tried.map((t) => ({ ...t, profile: this.account(t.profile, device) })) } : {}) };
  }
  /** A recovery decision as stored, with its logins and profile names as this viewer may read them. */
  decision<D extends { target_email?: string; target_name?: string; from_email?: string } | undefined | null>(d: D, device?: string | null): D {
    if (!d || !this.active) return d;
    return { ...d, target_email: this.emailOf(d.target_email, d.target_name), target_name: this.name(d.target_name, device), from_email: this.email(d.from_email) };
  }
}

/** The masks for one viewer over ALL of their machines and every share they can see: the shares behind the copies on
 *  their machines and the shares of their teams, so a list of the pool and a list of their accounts number alike.
 *  `devices`: their machines, when the caller already read them. */
export async function poolMasks(ctx: Ctx, viewerId: Id<"users"> | null, devices?: Machine[]): Promise<PoolMasks> {
  if (!viewerId) return new PoolMasks();
  return buildMasks(ctx, viewerId, viewerId, devices ?? await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", viewerId)).collect());
}

/** The masks a LIVE read of a session uses: enough to label the accounts it names, and nothing a heartbeat rewrites that
 *  it can do without. The names are those of the machines of the session's person (`runnerId`), so what each stands for is
 *  looked up there, whoever reads; whether the reader may read the login behind it is the sharer's setting and the reader's. `devices` rows are rewritten about every 45 seconds per machine, so this reads who their accounts are
 *  from device_account_names, and of the shares only those `names` stand for, with the person who shared each. A name no
 *  machine has is matched to a share of the runner's own or their teams' by the login it was made from, else it reads as
 *  removed. The labels are the ones `poolMasks` makes. */
export async function livePoolMasks(ctx: Ctx, viewerId: Id<"users"> | null, runnerId: Id<"users">, names: Array<string | null | undefined>): Promise<PoolMasks> {
  if (!viewerId) return new PoolMasks();
  const rows: Doc<"device_account_names">[] = await ctx.db.query("device_account_names").withIndex("by_user_device", (q: any) => q.eq("user_id", runnerId)).collect();
  const asked = names.flatMap((n) => (n && isPooledName(n) ? [n.toLowerCase()] : []));
  const machines = rows.map((r) => ({ device_id: r.device_id, cc_accounts: { profiles: r.profiles }, codex_accounts: { profiles: (r.codex_emails ?? []).map((email) => ({ email })) } }));
  return buildMasks(ctx, viewerId, runnerId, machines, asked);
}

type Machine = { device_id: string; codex_accounts?: { profiles?: Array<{ email?: string }> }; cc_accounts?: { active_email?: string; profiles?: Pooled[] & Array<{ name: string }> } };
/** `devices` are the machines of `runnerId`. Only on the reader's own machines is a login there one the reader holds. */
async function buildMasks(ctx: Ctx, viewerId: Id<"users">, runnerId: Id<"users">, devices: Machine[], asked?: string[]): Promise<PoolMasks> {
  const mine = String(viewerId) === String(runnerId);
  const rawOwners = new Map<string, Set<string>>(); // a real profile name -> the shares whose copies carry it ("" for a profile of their own)
  const realLogins = new Set<string>();
  const own = new Set<string>(); // the logins the viewer holds themselves: their account's addresses and every profile that is no pooled copy
  const allCopies: Copy[] = [];
  for (const d of devices) {
    for (const p of d.codex_accounts?.profiles ?? []) if (mine && p.email) own.add(p.email.trim().toLowerCase());
    const perShare = new Map<string, number>();
    const profiles = [...(d.cc_accounts?.profiles ?? [])].sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const p of profiles) {
      const owners = rawOwners.get(p.name.toLowerCase()) ?? new Set<string>();
      owners.add(p.pool_share_id ?? "");
      rawOwners.set(p.name.toLowerCase(), owners);
      if (mine && p.email) realLogins.add(p.email.trim().toLowerCase());
      if (mine && !p.pool_share_id && p.email) own.add(p.email.trim().toLowerCase());
      if (!p.pool_share_id) continue;
      const ordinal = (perShare.get(p.pool_share_id) ?? 0) + 1;
      perShare.set(p.pool_share_id, ordinal);
      allCopies.push({ device: d.device_id, name: p.name, email: p.email, shareId: p.pool_share_id, ordinal });
    }
    if (mine && d.cc_accounts?.active_email) realLogins.add(d.cc_accounts.active_email.trim().toLowerCase());
  }
  const known = new Map<string, any>();
  // A live read keeps to the shares its names stand for: a share's row is quiet, but the row of the person behind it is
  // not. It looks through the runner's and their teams' shares only for a name that is on no machine.
  const wanted = asked && new Set(asked.flatMap((n) => [n, stripCount(n)]));
  const named = new Set(allCopies.filter((c) => wanted?.has(c.name.toLowerCase())).map((c) => c.shareId));
  const copies = wanted ? allCopies.filter((c) => named.has(c.shareId)) : allCopies;
  const placed = !!asked?.every((n) => rawOwners.has(n));
  if (asked && !placed) for (const sh of await ctx.db.query("account_shares").withIndex("by_user_email", (q: any) => q.eq("user_id", runnerId)).collect()) if (wanted!.has(derivedName(sh.email))) known.set(String(sh._id), sh);
  const memberships = placed ? [] : await ctx.db.query("team_memberships").withIndex("by_user_id", (q: any) => q.eq("user_id", runnerId)).collect();
  for (const m of memberships) for (const sh of await ctx.db.query("account_shares").withIndex("by_team", (q: any) => q.eq("team_id", m.team_id)).collect()) if (!wanted || wanted.has(derivedName(sh.email))) known.set(String(sh._id), sh);
  for (const c of copies) if (!known.has(c.shareId)) known.set(c.shareId, await ctx.db.get(c.shareId as Id<"account_shares">).catch(() => null));
  // The reader's own row is a heartbeat's too, so a live read of nothing but their own shares leaves it alone.
  const me = asked && [...known.values()].every((s) => s && String(s.user_id) === String(viewerId)) ? null : await ctx.db.get(viewerId);
  for (const a of [me?.email, ...(me?.alternate_emails ?? [])]) if (a) own.add(a.trim().toLowerCase());

  // One label per share whose login this viewer may not read. A share that is gone while its copy is still on a machine
  // (un-shared, the daemon has not removed the copy yet) is masked too: the login is the sharer's, whoever they were.
  const namer = namerFor(ctx, viewerId);
  type Shared = { id: string; raw: string; base: string };
  const shares: Shared[] = [];
  // What the reader may read as it is: the logins of the shares they can read and the names a copy of each is given.
  const visibleLogins = new Set<string>();
  const visibleNames = new Set<string>();
  const seeShare = (login: string | undefined) => {
    if (!login) return;
    visibleLogins.add(login.trim().toLowerCase());
    visibleNames.add(derivedName(login));
  };
  // On somebody else's machine the reader may meet an account shared with a team they are not on. They are told nothing of
  // it, not even whose it is: it stays out of every list below and reads as removed.
  const apart = new Set<string>();
  const foreign = mine ? [] : [...known].filter(([, s]) => s?.team_id && String(s.user_id) !== String(viewerId) && String(s.user_id) !== String(runnerId));
  if (foreign.length) {
    const rows = await ctx.db.query("team_memberships").withIndex("by_user_id", (q: any) => q.eq("user_id", viewerId)).collect();
    const teams = new Set(rows.map((m: any) => String(m.team_id)));
    for (const [id, s] of foreign) if (!teams.has(String(s.team_id))) apart.add(id);
  }
  for (const [id, share] of known) {
    if (apart.has(id)) continue;
    if (!share) {
      const login = copies.find((c) => c.shareId === id && c.email)?.email ?? "";
      if (login && own.has(login.trim().toLowerCase())) seeShare(login); // their own share, taken back, its copy left on another machine
      else if (copies.some((c) => c.shareId === id)) shares.push({ id, raw: login, base: REMOVED_SHARE });
      continue;
    }
    if (String(share.user_id) === String(viewerId) || own.has(share.email.trim().toLowerCase())) { seeShare(share.email); continue; }
    const label = await loginFor(namer, share.email, await ctx.db.get(share.user_id));
    if (label !== share.email) shares.push({ id, raw: share.email, base: label });
    else seeShare(share.email);
  }
  const strictOnly = () => {
    const masks = new PoolMasks([], true);
    for (const d of devices) for (const p of d.cc_accounts?.profiles ?? []) if (!p.pool_share_id || !apart.has(p.pool_share_id)) masks.realNames.add(p.name);
    for (const l of [...realLogins, ...own]) masks.realLogins.add(l);
    for (const l of visibleLogins) masks.visibleLogins.add(l);
    for (const n of visibleNames) masks.visibleNames.add(n);
    return masks;
  };
  if (!shares.length) return strictOnly();

  // Login labels: `<sharer's name> (<hash of the share id>)`, one per share. The real logins and profile names a label
  // could collide with are skipped by a number, which only a collision of ids can reach.
  const taken = new Set<string>([...rawOwners.keys(), ...realLogins]);
  const loginOf = new Map<string, string>(); // share id -> label
  const baseOf = new Map<string, string>(); // share id -> the name the profile label is made of
  for (const s of shares) {
    const base = `${s.base} (${shareTail(s.id)})`;
    let label = base;
    for (let n = 2; taken.has(label.toLowerCase()); n++) label = `${base} ${n}`;
    taken.add(label.toLowerCase());
    loginOf.set(s.id, label);
    baseOf.set(s.id, s.base === REMOVED_SHARE ? "removed" : s.base);
  }

  // Profile labels: `pool-<name>-<hash of the share id>` (a second copy of one share on a machine -2), free of every other
  // profile's real name and of every label.
  const used = new Set<string>(loginOf.values());
  for (const l of loginOf.values()) used.add(l.toLowerCase());
  const profileOf = new Map<string, string>(); // `${share}#${ordinal}` -> label, the same on every machine
  const maskedShare = new Set(shares.map((s) => s.id));
  for (const c of copies) {
    const key = `${c.shareId}#${c.ordinal}`;
    if (!maskedShare.has(c.shareId) || profileOf.has(key)) continue;
    const base = `pool-${slug(baseOf.get(c.shareId)!)}-${shareTail(c.shareId)}${c.ordinal > 1 ? `-${c.ordinal}` : ""}`;
    const free = (l: string) => !used.has(l) && [...(rawOwners.get(l) ?? [])].every((o) => o === c.shareId);
    let label = base;
    for (let n = 2; !free(label); n++) label = `${base}-${n}`;
    used.add(label);
    profileOf.set(key, label);
  }
  // A share with no copy on any of the viewer's machines (the copy removed, or not yet made) still has the name the daemon
  // would give it, so a stored session, result or pin that kept that name reads as the label.
  for (const s of shares) {
    const key = `${s.id}#1`;
    if (profileOf.has(key)) continue;
    const base = `pool-${slug(baseOf.get(s.id)!)}-${shareTail(s.id)}`;
    let label = base;
    for (let n = 2; used.has(label) || rawOwners.has(label); n++) label = `${base}-${n}`;
    used.add(label);
    profileOf.set(key, label);
  }
  const labelOf = (c: Copy) => profileOf.get(`${c.shareId}#${c.ordinal}`)!;

  const pairs: Array<[string, string]> = [];
  for (const s of shares) if (s.raw) pairs.push([s.raw, loginOf.get(s.id)!]);
  for (const c of copies) if (maskedShare.has(c.shareId)) pairs.push([c.name, labelOf(c)]);
  for (const s of shares) if (s.raw) pairs.push([derivedName(s.raw), profileOf.get(`${s.id}#1`)!]);
  const masks = new PoolMasks(pairs, true);
  for (const d of devices) for (const p of d.cc_accounts?.profiles ?? []) if (!p.pool_share_id || !apart.has(p.pool_share_id)) masks.realNames.add(p.name);
  for (const l of [...realLogins, ...own]) masks.realLogins.add(l);
  for (const l of visibleLogins) masks.visibleLogins.add(l);
  for (const n of visibleNames) masks.visibleNames.add(n);
  masks.register({
    logins: shares.map((s) => [s.id, s.raw, loginOf.get(s.id)!] as [string, string, string]),
    names: copies.filter((c) => maskedShare.has(c.shareId)).map((c) => [c.device, c.name, labelOf(c)] as [string, string, string]),
    labels: shares.map((s) => [s.id, profileOf.get(`${s.id}#1`)!] as [string, string]),
  });
  return masks;
}

const isPooledName = (n: string | null | undefined): boolean => !!n && n.toLowerCase().startsWith("pool-");

type Pin = { profile?: string; tried?: Array<{ profile: string }> } | null | undefined;
/** Every account a session names: the one it runs on, its pin's and those the pin tried. */
export const accountNamesOf = (account: string | null | undefined, pin: Pin): Array<string | null | undefined> => [account, pin?.profile, ...(pin?.tried ?? []).map((t) => t.profile)];

/** Whether an account or pin names a pooled copy at all: a copy's profile name starts with `pool-` and so does its label,
 *  so a session on anything else needs no read of the viewer's devices, memberships or shares. */
export function namesPooledCopy(account: string | null | undefined, pin: Pin): boolean {
  return accountNamesOf(account, pin).some(isPooledName);
}

/** The fields of a session that name the account it runs on. */
export const SESSION_ACCOUNT_FIELDS = ["cc_account", "codex_account", "cc_account_model_pin"] as const;

/** Who reads them: the session's person, and anyone else who may read the session while that person hides nothing. A
 *  person whose row is gone (`owner` null or undefined) hides: nobody else reads. The inbox row, the conversation reads
 *  and the sync log all ask this, with the owner's row. */
export function readsSessionAccount(viewerId: unknown, ownerId: unknown, owner: { hide_email?: boolean | null } | null | undefined): boolean {
  return viewerId != null && (String(viewerId) === String(ownerId) || (!!owner && !emailHidden(owner as any)));
}

/** What anyone who may not read a session's account reads in place of a start error that names one. */
export const ACCOUNT_ERROR_TEXT = "Its saved account cannot be used on this machine";
// The fixed words around the name in every text a failed start puts on the row (the CLI's pinnedAccountProblem and the
// profile launch refusals, the server's profile refusals), so a stored string and an older CLI's are known without the name.
const ACCOUNT_ERROR_SHAPES: readonly RegExp[] = [
  /\b(?:Claude provider|Codex|OpenCode) profile\s+"/,
  /\bno saved account named\b/i,
  /\bis not a profile name\b/i,
  /\baccount\s+"[^"]*"\s+has no launch credential\b/i,
  /\bcc_account\s+"/,
  /\bcast accounts (?:ls|save|token|use)\b/,
];
type AccountNamed = { cc_account?: string | null; codex_account?: string | null; claude_profile?: string | null; codex_profile?: string | null; opencode_profile?: string | null; cc_account_model_pin?: Pin };
/** Every account and profile a session names. */
export const sessionAccountNames = (c: AccountNamed): string[] => [...accountNamesOf(c.cc_account, c.cc_account_model_pin), c.codex_account, c.claude_profile, c.codex_profile, c.opencode_profile].filter((n): n is string => !!n);

/** A session's `session_error` as this reader may read it. Its person, and anyone while that person hides nothing
 *  (readsSessionAccount), read it as stored. Everyone else reads ACCOUNT_ERROR_TEXT when it names an account: it has one of
 *  the known shapes above, names a pooled copy, or quotes (or, for a login, spells) a name the session itself holds. An ordinary error (a missing
 *  checkout, an API error, a refused pane, a safety banner) is theirs unchanged. */
export function sessionErrorFor<E extends string | null | undefined>(error: E, mayReadAccount: boolean, names: ReadonlyArray<string> = []): E | string {
  if (!error || mayReadAccount) return error;
  const lower = error.toLowerCase();
  const named = names.some((n) => !!n && (lower.includes(`"${n.toLowerCase()}"`) || lower.includes(`'${n.toLowerCase()}'`) || (n.includes("@") && lower.includes(n.toLowerCase()))));
  return named || pooledNamesIn(error).length > 0 || ACCOUNT_ERROR_SHAPES.some((rx) => rx.test(error)) ? ACCOUNT_ERROR_TEXT : error;
}

/** What a read of a session says about the account it is pinned to, as this viewer may read it: the profile name and the
 *  profiles the pin tried, a pooled copy of a login its sharer hides reading as its label. The owner's read already holds
 *  the fields, so this only rewrites them; a teammate or co-owner (`access` owner or team) gets them added while the
 *  session's person hides nothing, `owner` being their row when the caller has it. A run that carries a trigger's pin, held
 *  or moved off by a person (`cc_pin_fixed` a boolean), names its accounts to that person only (pinKeptFrom). */
export async function ownerPinOverlay(ctx: Ctx, conversation: { user_id: unknown; owner_device_id?: string | null; cc_account?: string | null; codex_account?: string | null; cc_pin_fixed?: boolean; cc_account_model_pin?: { profile?: string; tried?: Array<{ profile: string; at: number }> } | null; session_error?: string | null }, viewerId: unknown, access: string, owner?: { hide_email?: boolean | null } | null): Promise<Record<string, unknown>> {
  if (viewerId == null) return {};
  const own = String(viewerId) === String(conversation.user_id);
  if (!own) {
    if ((access !== "owner" && access !== "team") || typeof conversation.cc_pin_fixed === "boolean") return {};
    const person = owner === undefined ? await ctx.db.get(conversation.user_id as Id<"users">) : owner;
    if (!readsSessionAccount(viewerId, conversation.user_id, person as any)) return {};
  }
  const pin = conversation.cc_account_model_pin;
  const fields: Record<string, unknown> = {};
  for (const k of SESSION_ACCOUNT_FIELDS) if ((conversation as any)[k] !== undefined) fields[k] = (conversation as any)[k];
  // The read that took the account fields off (conversationForAccess) read the error as a stranger would: its reader gets it back as stored.
  const error = conversation.session_error ?? undefined;
  if (!own && error !== undefined) fields.session_error = error;
  // The masks are made once, for the pooled names of the account fields and of the error, and not at all when it holds none.
  const asked = [...accountNamesOf(conversation.cc_account, pin), ...pooledNamesIn(error)];
  const masks = asked.some(isPooledName) ? await livePoolMasks(ctx, viewerId as Id<"users">, conversation.user_id as Id<"users">, asked) : null;
  if (masks?.active) {
    if (conversation.cc_account) fields.cc_account = masks.account(conversation.cc_account, conversation.owner_device_id);
    if (pin) fields.cc_account_model_pin = masks.pin(pin, conversation.owner_device_id);
    if (error !== undefined) fields.session_error = masks.error(error, conversation.owner_device_id);
  } else if (own) return {};
  return fields;
}

const forGetDoc = new WeakMap<object, Map<string, Promise<PoolMasks>>>();
/** The masks for one reader of one person's machines over some names, made once per memoized read (an inbox recompute
 *  stamps hundreds of rows). With no way to read the machines, a reader is masked as strictly as one who knows nothing. */
function memoMasks(getDoc: { ctx?: Ctx }, viewerId: unknown, runnerId: unknown, names: string[]): Promise<PoolMasks> {
  const memo = forGetDoc.get(getDoc) ?? new Map<string, Promise<PoolMasks>>();
  forGetDoc.set(getDoc, memo);
  const key = `${viewerId}\u0000${runnerId}\u0000${names.map((n) => n.toLowerCase()).sort().join("\u0000")}`;
  if (!memo.has(key)) memo.set(key, getDoc.ctx ? livePoolMasks(getDoc.ctx, viewerId as Id<"users">, runnerId as Id<"users">, names) : Promise.resolve(new PoolMasks([], true)));
  return memo.get(key)!;
}
/** The account an inbox row says it runs under, as the viewer may read it. An account that is no pooled copy costs no
 *  read, and each pooled one is looked up once per memoized read. */
export async function liveAccountLabel(getDoc: { ctx?: Ctx }, viewerId: unknown, conv: { user_id: unknown; cc_account?: string | null; owner_device_id?: string | null }): Promise<string | null> {
  const account = conv.cc_account;
  if (!account || !isPooledName(account)) return account ?? null;
  return (await memoMasks(getDoc, viewerId, conv.user_id, [account])).account(account, conv.owner_device_id);
}

/** A start error its reader gets as stored (sessionErrorFor), with its pooled names, and the logins of a copy the session
 *  runs on, read the way the session's account reads. The masks are made once per memoized read (the account field's own
 *  when the session runs on a pooled copy), over the pooled names of the account and of the error, and not at all when
 *  neither holds one: a session on a plain account whose error names no copy costs no read. */
export async function maskedSessionError(getDoc: { ctx?: Ctx }, viewerId: unknown, conv: { user_id: unknown; owner_device_id?: string | null; cc_account?: string | null }, error: string | null | undefined): Promise<string | null | undefined> {
  const names = [...(conv.cc_account && isPooledName(conv.cc_account) ? [conv.cc_account] : []), ...pooledNamesIn(error)];
  if (!error || !names.length || viewerId == null) return error;
  return (await memoMasks(getDoc, viewerId, conv.user_id, names)).error(error, conv.owner_device_id);
}

/** The account a run reports is the login of the machine that ran it, or a pooled copy's profile name. It goes to the
 *  person whose machine it was and to nobody else, who read "the <machine> account" instead. For that person a pooled
 *  copy of a login they may not read reads as its label. */
export async function accountOfRunFor(ctx: Ctx, viewerId: Id<"users"> | null): Promise<(run: { account?: string | null; claim_device?: string | null }) => string | null> {
  const mine = new Set<string>();
  if (viewerId) for (const d of await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", viewerId)).collect()) mine.add(d.device_id);
  const masks = await poolMasks(ctx, viewerId);
  return (run) => (!run.account ? null : run.claim_device && mine.has(run.claim_device) ? masks.account(run.account, run.claim_device) : `the ${run.claim_device ?? "runner"} account`);
}

/** The account a request names, as the machines store it: what the person sent may be a label they were shown. */
export async function requestedLogin<A extends { profile?: string; email?: string; device_id?: string }>(
  ctx: Ctx,
  viewerId: Id<"users">,
  asked: A,
): Promise<{ masks: PoolMasks; wanted: { profile: A["profile"]; email?: string } }> {
  const masks = await poolMasks(ctx, viewerId);
  return { masks, wanted: { profile: masks.unName(asked.profile, asked.device_id), email: masks.unEmail(asked.email) } };
}
