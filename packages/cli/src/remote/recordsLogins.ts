/**
 * Which logins still reach a machine kept for its records: the ones its Claude and Codex sessions run on, so work there
 * goes on. Everything else is left out here, before it leaves this laptop.
 *
 * These are lists of what is allowed, so a login source added later (agentAuth.ts) is left out until it is named here.
 * A login left out is no longer sent and is not named as gone either: the copy the machine has stays as it is.
 *
 * codecast's own sign-in there (~/.codecast/config.json, which `cast vault run` uses) is no copied login: no push writes
 * it, on any machine. The machine signed in for itself and keeps that token (deviceTokenHeal.ts).
 */

import { getProviderKeySpec } from "@codecast/shared/contracts";
import type { AgentAuthBundle } from "./agentAuth.js";
import type { AgentAuthPushOutcome } from "./agentAuthOutcome.js";

const FILES: readonly string[] = ["~/.codex/auth.json"];
/** Theirs only where Claude or Codex runs through Amazon Bedrock, which the machine itself says (renewOnly.py.ts). */
const BEDROCK_FILES: readonly string[] = ["~/.aws/credentials", "~/.aws/config"];
/** The keys Claude Code and Codex read, by provider; their variables in settings.json go by the same list. */
const KEYS: readonly string[] = ["anthropic", "openai"];
const ENV: readonly string[] = KEYS.flatMap((id) => getProviderKeySpec(id)?.envVars ?? []);

const pick = <T>(from: Record<string, T>, names: readonly string[]): Record<string, T> => Object.fromEntries(Object.entries(from).filter(([k]) => names.includes(k)));

export interface RecordsBundles {
  /** What is sent. `asksBedrock` has the machine say whether it needs `aws` as well. */
  logins: AgentAuthBundle & { asksBedrock?: true };
  /** This laptop's AWS login alone, sent only once the machine has said so. */
  aws?: AgentAuthBundle;
  /** Whether a login that is not for this machine was left out. */
  leftOut: boolean;
}

/** `bundle` as a machine kept for its records gets it. */
export function loginsForRecords(bundle: AgentAuthBundle): RecordsBundles {
  const { claudeEnv, awsPin, files, ...rest } = bundle;
  const bare = { ...rest, absent: [], codexTrustPaths: [] };
  const aws = files.filter((f) => BEDROCK_FILES.includes(f.path));
  const env = claudeEnv && pick(claudeEnv, ENV);
  return {
    logins: { ...bare, files: files.filter((f) => FILES.includes(f.path)), ...(env ? { claudeEnv: env } : {}), ...(aws.length ? { asksBedrock: true as const } : {}) },
    ...(aws.length ? { aws: { ...bare, files: aws, ...(awsPin ? { awsPin } : {}) } } : {}),
    leftOut: files.some((f) => !FILES.includes(f.path) && !BEDROCK_FILES.includes(f.path)) || Object.keys(claudeEnv ?? {}).some((k) => !ENV.includes(k)),
  };
}

/** The provider key store as such a machine gets it. */
export function keysForRecords(blob: string): { blob: string; leftOut: boolean } {
  let store: unknown;
  // The parser's own message quotes the text, which holds keys.
  try { store = JSON.parse(blob); } catch { throw new Error("the provider key store is not readable JSON"); }
  if (!store || typeof store !== "object" || Array.isArray(store)) throw new Error("the provider key store is not readable JSON");
  const kept = pick(store as Record<string, unknown>, KEYS);
  return { blob: JSON.stringify(kept), leftOut: Object.keys(kept).length < Object.keys(store).length };
}

/** The two renewals of a machine that runs Claude or Codex through Amazon Bedrock, as one outcome. */
export function withAws(logins: AgentAuthPushOutcome, aws: AgentAuthPushOutcome): AgentAuthPushOutcome {
  if (!aws.pushed) return aws;
  return {
    ...logins,
    files: (logins.files ?? 0) + (aws.files ?? 0),
    kept: [...logins.kept, ...aws.kept],
    ...(logins.errors || aws.errors ? { errors: [...(logins.errors ?? []), ...(aws.errors ?? [])] } : {}),
    said: `${logins.said}; Claude or Codex runs through Amazon Bedrock there, so its AWS login counts too: ${aws.files ? "renewed" : aws.kept.length || aws.errors?.length ? "left as it is" : "in step"}`,
  };
}
