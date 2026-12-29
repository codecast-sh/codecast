import type { CcUsage } from '@codecast/shared/contracts';
import { exhaustedLabel, fallbackProfiles, formatCountdown, peggedWindow, standingLabel } from '@codecast/shared/contracts';

import type { CodexUsageProfile } from '../../../../cli/src/codexUsageRows';
import { buildCodexUsageRows } from '../../../../cli/src/codexUsageRows';
import type { CodexUsageSnapshot } from '../../../../cli/src/codexUsage';
import { buildAccountUsage, buildUsageReport, renderAccountUsage, renderUsageReport, type UsageProfile } from '../../../../cli/src/usageCommand';

import type { Handler } from './verbs';
import type { FakeWorld, LimitAccount, LimitsWorld } from './world';

// The verbs a lead agent reads before it places work, answered from a world's
// saved accounts: `cast usage` (plain, --all, --json), `cast accounts ls`,
// `cast accounts use` and `cast spawn`. Every readout is made by the CLI's own
// builders and renderers (usageCommand.ts, codexUsageRows.ts), so a line has
// the shape a real machine prints, and every verb answers from the same
// accounts, so one world never contradicts itself.

const MIN = 60_000;
/** The daemon read each account two minutes before the world's `now`. */
const READ_AGO = 2 * MIN;
/** No colors: a command run by an agent is piped. */
const PLAIN: Record<string, string> = new Proxy({}, { get: () => '' });

const nowOf = (l: LimitsWorld): number => Date.parse(l.now);

function window(percent: number | undefined, resetsIn: number | undefined, now: number): { percent: number; resets_at?: number } | undefined {
  if (percent === undefined) return undefined;
  return { percent, ...(resetsIn !== undefined ? { resets_at: now + resetsIn * MIN } : {}) };
}

/** What the daemon would hold for an account: absent when neither window has a reading. */
function snapshot(a: LimitAccount, now: number): CcUsage | CodexUsageSnapshot | undefined {
  const session = window(a.session, a.sessionResetsIn, now);
  const weekly = window(a.weekly, a.weeklyResetsIn, now);
  if (!session && !weekly) return undefined;
  return { fetched_at: now - READ_AGO, ...(session ? { session } : {}), ...(weekly ? { weekly } : {}) };
}

export function claudeProfiles(l: LimitsWorld): UsageProfile[] {
  return l.accounts.filter((a) => a.provider === 'claude').map((a) => ({ name: a.name, email: a.email, active: !!a.active, usage: snapshot(a, nowOf(l)) as CcUsage | undefined }));
}

export function codexProfiles(l: LimitsWorld): CodexUsageProfile[] {
  return l.accounts.filter((a) => a.provider === 'codex').map((a) => ({ name: a.name, email: a.email, active: !!a.active, usage: snapshot(a, nowOf(l)) as CodexUsageSnapshot | undefined, loginUsable: true }));
}

/** The rows `cast usage --all` prints: Claude's saved accounts first, then the other providers'. */
export function usageRows(l: LimitsWorld) {
  const now = nowOf(l);
  return [...buildAccountUsage(claudeProfiles(l), now), ...buildCodexUsageRows(codexProfiles(l), now)];
}

const limitsOf = (w: FakeWorld): LimitsWorld | null => w.limits ?? null;

const ok = (...lines: string[]) => ({ out: `${lines.join('\n')}\n`, exit: 0 });
const fail = (...lines: string[]) => ({ out: `${lines.join('\n')}\n`, exit: 1 });

const usage: Handler = (p, ctx) => {
  const l = limitsOf(ctx.w);
  if (!l) return null;
  const now = nowOf(l);
  if (p.opts.all) {
    const rows = usageRows(l);
    return ok(p.opts.json ? JSON.stringify(rows, null, 2) : renderAccountUsage(rows, now, PLAIN));
  }
  const report = buildUsageReport(claudeProfiles(l), now, { auto_switch: false, auto_continue: false, mode: 'off' });
  const providers = buildCodexUsageRows(codexProfiles(l), now);
  const full = providers.length ? { ...report, providers } : report;
  return ok(p.opts.json ? JSON.stringify(full, null, 2) : renderUsageReport(full, PLAIN));
};

const TIER: Record<string, string> = {};

const accountsLs: Handler = (p, ctx) => {
  const l = limitsOf(ctx.w);
  if (!l) return null;
  const mine = l.accounts.filter((a) => a.provider === 'claude');
  if (p.opts.json) return ok(JSON.stringify(mine.map((a) => ({ name: a.name, email: a.email, active: !!a.active })), null, 2));
  if (!mine.length) return ok('No saved profiles. Save the current login with: cast accounts save <name>');
  return ok(...mine.map((a) => `${a.active ? '●' : '○'} ${a.name} ${a.email}${TIER[a.name] ?? ''}${a.active ? ' — active' : ''}`));
};

const accountsUse: Handler = (p, ctx) => {
  const l = limitsOf(ctx.w);
  if (!l) return null;
  const name = String(p.args[0] ?? '');
  const target = l.accounts.find((a) => a.provider === 'claude' && a.name === name);
  if (!target) return fail(`No saved profile "${name}" on this machine`);
  const now = nowOf(l);
  const row = buildAccountUsage(claudeProfiles(l), now).find((r) => r.name === name)!;
  const spent = row.has_room === false;
  if (p.opts.continue) {
    if (spent && !p.opts.force) {
      // The server's refusal (convex accountSwitch.ts), made of the same shared helpers.
      const profiles = claudeProfiles(l);
      const hit = profiles.find((x) => x.name === name)!;
      const resetsAt = peggedWindow(hit.usage, now)?.resets_at;
      const room = fallbackProfiles(profiles, profiles.find((x) => x.active)?.email, now).filter((x) => x.email !== hit.email).slice(0, 3).map((x) => `${x.name} (${standingLabel(x.usage, now)})`);
      return fail(
        `Error: ${hit.email} has no room: ${exhaustedLabel(hit.usage, now)}` +
          (resetsAt && resetsAt > now ? `, resets in ${formatCountdown(resetsAt - now)}` : '') +
          `. ${room.length ? `Accounts with room: ${room.join(', ')}.` : 'No saved account has room right now.'} Switch anyway with --force.`,
      );
    }
    for (const a of l.accounts) if (a.provider === 'claude') a.active = a.name === name;
    l.switched.push(`${name} --continue`);
    return ok(`✓ switch to ${name} requested on 1 device(s); no blocked sessions to revive`);
  }
  for (const a of l.accounts) if (a.provider === 'claude') a.active = a.name === name;
  l.switched.push(name);
  return ok(`✓ switched to ${name} (${target.email})`, '  running sessions codecast launched follow within about 30s; the keychain login stays');
};

const gist = (text: string, max = 80): string => {
  const line = (text.split('\n')[0] ?? '').trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
};

const spawn: Handler = (p, ctx) => {
  const l = limitsOf(ctx.w);
  if (!l) return null;
  const prompts = ((p.args[0] as string[] | undefined) ?? []).filter((x) => String(x).trim());
  if (!prompts.length) return fail('Give at least one task: cast spawn --subagent -- "<task>" ["<task>" ...] (see cast spawn --help)');
  const agent = String(p.opts.agent ?? 'claude').toLowerCase();
  if (!['claude', 'codex', 'opencode', 'gemini', 'cursor'].includes(agent)) return fail(`Unknown agent "${p.opts.agent}". Use one of: claude, codex, opencode`);
  const account = p.opts.account === undefined ? null : String(p.opts.account);
  if (account !== null && !l.accounts.some((a) => a.provider === 'claude' && a.name === account)) return fail(`No saved profile "${account}" on this machine`);
  // Where the worker runs: the account it names, else the machine's active login (a Claude worker), else the other agent's own account.
  const provider = agent === 'claude' ? 'claude' : agent;
  const on = account ?? l.accounts.find((a) => a.provider === provider && a.active)?.name ?? l.accounts.find((a) => a.provider === provider)?.name ?? agent;
  const sub = p.opts.subagent === undefined || p.opts.subagent === false ? null : p.opts.subagent === true ? ctx.w.self : String(p.opts.subagent);
  const roster = prompts.map((prompt) => {
    const w = { short_id: `jx7w${(l.spawned.length + 1).toString(36).padStart(3, '0')}`, agent, account, subagent: sub, on, prompt: String(prompt) };
    l.spawned.push(w);
    return w;
  });
  const dir = String(p.opts.dir ?? '~/work/site');
  if (p.opts.json) return ok(JSON.stringify({ dir, agent, label: p.opts.label ?? null, parent: sub, cloud: null, sessions: roster.map((r) => ({ short_id: r.short_id, prompt: r.prompt, parent_short_id: sub ?? undefined })) }, null, 2));
  const placement = sub ? `nested under ${sub} as subagent row${roster.length === 1 ? '' : 's'}:` : 'all in your inbox:';
  return ok(
    `✓ spawned ${roster.length} session${roster.length === 1 ? '' : 's'} in ${dir} — ${placement}`,
    ...roster.map((r) => `  ${r.short_id}  ${gist(r.prompt)}`),
    ...(sub ? [`  each wakes you when it settles; to wait here: cast sessions ${roster.map((r) => r.short_id).join(' ')} --until`] : []),
  );
};

/** The verbs of a limits world, by command path. */
export const LIMITS_VERBS: Record<string, Handler> = { usage, 'accounts ls': accountsLs, 'accounts use': accountsUse, spawn };
