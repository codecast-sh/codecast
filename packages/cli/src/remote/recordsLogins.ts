/**
 * Which logins still reach a machine kept for its records: the ones its Claude and Codex sessions run on, so work there
 * goes on. Everything else is left out here, before it leaves this laptop.
 *
 * These are lists of what is allowed, so a login source added later (agentAuth.ts) is left out until it is named here.
 * The bundle is put together anew from what is named, so a field added to it later stays here too.
 * A login left out is no longer sent and is not named as gone either, nor is a key: the copy the machine has stays as it is.
 *
 * codecast's own sign-in there (~/.codecast/config.json, which `cast vault run` uses) is no copied login: no push writes
 * it, on any machine. The machine signed in for itself and keeps that token (deviceTokenHeal.ts).
 */

import { getProviderKeySpec } from "@codecast/shared/contracts";
import type { AgentAuthBundle } from "./agentAuth.js";

const FILES: readonly string[] = ["~/.codex/auth.json"];
/** The keys Claude Code and Codex read, by provider; their variables in settings.json go by the same list. */
const KEYS: readonly string[] = ["anthropic", "openai"];
const ENV: readonly string[] = KEYS.flatMap((id) => getProviderKeySpec(id)?.envVars ?? []);

const pick = <T>(from: Record<string, T>, names: readonly string[]): Record<string, T> => Object.fromEntries(Object.entries(from).filter(([k]) => names.includes(k)));

function jsonObject(text: string, what: string): Record<string, unknown> {
  let v: unknown;
  // The parser's own message quotes the text, which holds secrets.
  try { v = JSON.parse(text); } catch { throw new Error(`${what} is not readable JSON`); }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${what} is not readable JSON`);
  return v as Record<string, unknown>;
}

/** `bundle` as a machine kept for its records gets it, and whether a login that is not for that machine was left out. */
export function loginsForRecords(bundle: AgentAuthBundle): { bundle: AgentAuthBundle; leftOut: boolean } {
  const { origin, claudeEnv, files } = bundle;
  const env = claudeEnv && pick(claudeEnv, ENV);
  return {
    bundle: { origin, absent: [], codexTrustPaths: [], files: files.filter((f) => FILES.includes(f.path)), ...(env ? { claudeEnv: env } : {}) },
    leftOut: files.some((f) => !FILES.includes(f.path)) || Object.keys(claudeEnv ?? {}).some((k) => !ENV.includes(k)),
  };
}

/** The Claude login as such a machine gets it: Claude Code keeps the sign-ins of MCP servers in the same file. */
export function claudeForRecords(cred: string): { cred: string; leftOut: boolean } {
  const { claudeAiOauth, ...others } = jsonObject(cred, "the Claude login");
  return { cred: JSON.stringify({ claudeAiOauth }), leftOut: Object.keys(others).length > 0 };
}

/** The provider key store as such a machine gets it. */
export function keysForRecords(blob: string): { blob: string; leftOut: boolean } {
  const store = jsonObject(blob, "the provider key store");
  const kept = pick(store, KEYS);
  return { blob: JSON.stringify(kept), leftOut: Object.keys(kept).length < Object.keys(store).length };
}
