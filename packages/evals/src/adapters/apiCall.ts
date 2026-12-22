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

/** The key's name in both homes: the macOS keychain item and the Codecast vault secret. */
const KEY_NAME = 'codecast-evals-anthropic-key';

const VAULT_TIMEOUT_MS = 30_000;
/** `cast vault get`'s exit code for a secret that waits on a person's approval. */
const VAULT_ASK_FIRST = 3;

/** What a finished `cast` run leaves; spawnSync's own result satisfies it. */
export interface CastRun {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

const runCast = (args: string[]): CastRun => spawnSync('cast', args, { encoding: 'utf8', timeout: VAULT_TIMEOUT_MS });

/**
 * The key from the Codecast vault; null when this machine cannot have it (no
 * cast, no access, a secret nobody has filled). A read that waits on a
 * person's approval or never answers throws one line saying so. A command
 * reads the key before its first rep, so the throw stops the run; inside a
 * rep it would only be that rep's crash.
 */
export function vaultKey(run: (args: string[]) => CastRun = runCast): string | null {
  const r = run(['vault', 'get', KEY_NAME, '--team', 'Codecast', '--why', 'run the codecast prompt evals']);
  if (r.status === 0) return r.stdout.trim() || null;
  if (r.status === VAULT_ASK_FIRST) {
    throw new UsageError(`the evals' API key (${KEY_NAME}) waits on a person's approval in the Codecast vault; run this again once it is approved. ${r.stderr.trim().replace(/\s+/g, ' ')}`.trim());
  }
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
    throw new UsageError(`reading the evals' API key (${KEY_NAME}) from the Codecast vault took longer than ${VAULT_TIMEOUT_MS / 1000}s; run this again, or set CODECAST_EVALS_ANTHROPIC_KEY`);
  }
  return null;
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
  const r = read('security', ['find-generic-password', '-s', KEY_NAME, '-w'], { encoding: 'utf8', timeout: KEYCHAIN_MS });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
    throw new UsageError(`the keychain did not hand over ${KEY_NAME} within ${KEYCHAIN_MS / 1000}s: the login keychain is likely locked; log in on this Mac once, then run again`);
  }
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** What a script says when it cannot run without the key. */
export const NO_KEY = "no evals API key: set CODECAST_EVALS_ANTHROPIC_KEY, or put codecast-evals-anthropic-key in the Mac's keychain, elsewhere in the Codecast vault (./evals doctor)";

let cachedKey: string | null | undefined;

/**
 * The evals' API key: CODECAST_EVALS_ANTHROPIC_KEY, else the macOS keychain
 * item on a Mac and the Codecast vault elsewhere; none in test mode, or when
 * the variable is `none` (calls then go through the harness's Claude Code
 * login, as on a machine with no key). Throws a UsageError when the vault
 * read waits on an approval or times out (vaultKey).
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
