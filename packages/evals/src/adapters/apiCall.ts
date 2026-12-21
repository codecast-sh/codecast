import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { UsageError } from '@platform/evals/cli';

import { modelCost, postMessages, replyText } from '../../../convex/convex/lib/anthropic';
import { testMode } from '../registry';
import type { SurfaceRequest } from '../surface';

// A call rep posted straight to the Messages API with the evals' own key: the
// body is anthropicBody's, byte for byte what prod sends (thinking off on the
// cheap model included), which a replay through Claude Code cannot match.
// It writes the files a harness --call run writes, so readCallRun reads both.

const KEYCHAIN_SERVICE = 'codecast-evals-anthropic-key';

let cachedKey: string | null | undefined;

/**
 * The evals' API key: CODECAST_EVALS_ANTHROPIC_KEY, else the macOS keychain
 * item, else (off macOS) the Codecast vault's secret of the same name; none in test mode, or when the variable is `none` (calls then go
 * through the harness's Claude Code login, as on a machine with no key).
 * Never ANTHROPIC_API_KEY, which a harness child would read and bill agent
 * reps to.
 */
export function evalsApiKey(): string | null {
  // A test run never reaches the API, whatever key the machine holds.
  if (testMode()) return null;
  if (cachedKey !== undefined) return cachedKey;
  const fromEnv = process.env.CODECAST_EVALS_ANTHROPIC_KEY?.trim();
  if (fromEnv === 'none') return (cachedKey = null);
  if (fromEnv) return (cachedKey = fromEnv);
  return (cachedKey = process.platform === 'darwin' ? keychainKey() : vaultKey());
}

/** How long the vault read may take before the run stops rather than waits. */
const VAULT_MS = 30_000;

/**
 * The key from the Codecast vault, for a Linux host with no keychain, or null
 * when the vault lacks it or cast is not installed. The value comes back on
 * stdout, never through an argument.
 */
export function vaultKey(read: KeychainRead = spawnSync): string | null {
  const r = read('cast', ['vault', 'get', KEYCHAIN_SERVICE, '--team', 'Codecast', '--why', 'eval and prove reps post with the evals key'], { encoding: 'utf8', timeout: VAULT_MS });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
    throw new UsageError(`the vault did not hand over ${KEYCHAIN_SERVICE} within ${VAULT_MS / 1000}s; run again`);
  }
  if (r.status === 3) throw new UsageError(`reading ${KEYCHAIN_SERVICE} from the vault waits on a person's approval (cast vault ls); run again once it is answered`);
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** How long the keychain read may take. A locked login keychain waits on an unlock prompt nobody may see, forever. */
const KEYCHAIN_MS = 20_000;

type KeychainRead = (cmd: string, args: string[], opts: { encoding: 'utf8'; timeout: number }) => Pick<SpawnSyncReturns<string>, 'status' | 'stdout' | 'error'>;

/**
 * The key from the macOS keychain, or null when the item is not there. A read
 * that does not answer stops the run: falling back to the Claude Code login
 * would send a request prod never sends, and the check's own time limit cannot
 * fire while this synchronous read hangs.
 */
export function keychainKey(read: KeychainRead = spawnSync): string | null {
  const r = read('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'], { encoding: 'utf8', timeout: KEYCHAIN_MS });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
    throw new UsageError(`the keychain did not hand over ${KEYCHAIN_SERVICE} within ${KEYCHAIN_MS / 1000}s: the login keychain is likely locked; log in on this Mac once, then run again`);
  }
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** Statuses worth another try: the request was fine, the service was not. */
const RETRY = new Set([429, 500, 502, 503, 504, 529]);

/** One try's limit: a reply that has not arrived whole by then is a hung connection, retried rather than waited on. */
const ATTEMPT_MS = 150_000;

/** Post one call rep into `run`, the way the harness's --call mode leaves it. Resolves to its exit code. */
export async function postCall(req: SurfaceRequest, run: string, apiKey: string): Promise<number> {
  mkdirSync(run, { recursive: true });
  writeFileSync(join(run, 'args.json'), JSON.stringify({ model: req.model, call: true, via: 'messages-api', maxOutputTokens: req.max_tokens }, null, 1) + '\n');
  const started = Date.now();
  let status = 0;
  let data: any = null;
  // Each try's answer and time, so a run shows rate limits and overloads its total time hides.
  const attempts: Array<{ status: number | null; ms: number }> = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
    const tryStarted = Date.now();
    try {
      const res = await postMessages(req, { apiKey, signal: AbortSignal.timeout(ATTEMPT_MS) });
      status = res?.status ?? 0;
      data = res ? await res.json().catch(() => null) : null;
      // A 200 whose body never arrived whole (a timeout or a closed socket mid-read) holds no reply: a failed try, never an empty answer.
      if (status === 200 && !Array.isArray(data?.content)) {
        status = 0;
        data = { error: { message: 'the API answered 200 but its body did not arrive as a message' } };
      }
    } catch (e) {
      status = 0;
      data = { error: { message: e instanceof Error ? e.message : String(e) } };
    }
    attempts.push({ status: status || null, ms: Date.now() - tryStarted });
    if (status === 200 || (status !== 0 && !RETRY.has(status))) break;
  }
  const ok = status === 200;
  const usage = { input_tokens: data?.usage?.input_tokens ?? 0, output_tokens: data?.usage?.output_tokens ?? 0 };
  const costUsd = ok ? modelCost(req.model, usage) : 0;
  const text = ok ? replyText(data) : String(data?.error?.message ?? '');
  writeFileSync(
    join(run, 'out.json'),
    JSON.stringify(
      {
        result: text,
        stop_reason: data?.stop_reason ?? null,
        usage: data?.usage ?? usage,
        total_cost_usd: costUsd,
        is_error: !ok,
        terminal_reason: ok ? 'completed' : 'api_error',
        ...(ok ? {} : { api_error_status: status || null }),
        attempts,
        modelUsage: { [req.model]: { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, costUSD: costUsd } },
      },
      null,
      1,
    ),
  );
  writeFileSync(join(run, 'reply.txt'), text);
  const exitCode = ok ? 0 : 1;
  writeFileSync(join(run, 'exit.txt'), `${exitCode}\n`);
  writeFileSync(join(run, 'took.txt'), `${Math.round((Date.now() - started) / 1000)}s\n`);
  return exitCode;
}
