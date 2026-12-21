// `cast vault request <name> --renew --why "<what failed>"`: a stored value
// stopped working, so a person replaces it in place (docs/architecture/vault.md
// "Renewals"). The flag is the signal, never the why: a plain request for a
// ready name is told it exists. The server finds the secret in whichever
// workspace holds it, so no second row is made.
import type { SecretMeta } from "@codecast/shared/contracts/secrets";
import { apiPost, type PublishDeps } from "../castApi.js";
import { fmt } from "../colors.js";
import { emit, fail } from "../externalDataCli.js";

/** The request flags a renewal cannot honour: it replaces a stored value in place, so the secret keeps its kind, env, sites, workspace and access. */
const NEW_SECRET_FLAGS = [["kind", "--kind"], ["env", "--env"], ["site", "--site"], ["only", "--only"], ["team", "--team"], ["personal", "--personal"]] as const;

/** Refuse a renewal that names a flag only a new request uses, before anything is sent, rather than drop it. */
export function refuseNewSecretFlags(name: string, o: Record<string, unknown>) {
  const given = NEW_SECRET_FLAGS.filter(([k]) => { const v = o[k]; return Array.isArray(v) ? v.length > 0 : v !== undefined && v !== false; }).map(([, flag]) => flag);
  if (given.length) fail(`${given.join(" and ")} ${given.length === 1 ? "sets" : "set"} up a new secret: --renew replaces ${name}'s value in place and keeps its kind, env, sites, workspace and access, which a person who manages it changes on the Vault page`);
}

export async function renewRequest(
  deps: PublishDeps,
  name: string,
  o: { why?: string; json?: boolean },
  ready: SecretMeta[],
  convo: { conversation?: string },
  scopeNamer: (deps: PublishDeps, rows: SecretMeta[]) => Promise<(s: SecretMeta) => string>,
) {
  if (!o.why) fail(`Say what failed: cast vault request ${name} --renew --why "<what failed>"`);
  if (!ready.length) fail(`No stored ${name} to renew: ask for it without --renew`);
  const res = await apiPost(deps, "/cli/vault/request", { name, renew: true, why: o.why, ...convo });
  const scope = await scopeNamer(deps, ready);
  const held = ready.find((r) => r.short_id === res.short_id) ?? ready[0]!;
  return emit(o.json, res, () => [
    `${fmt.warning("asked for a new value")} ${fmt.id(res.short_id)} ${res.name} in ${scope(held)}: the current one keeps working until a person replaces it`,
    ...(convo.conversation ? [`End your turn dormant naming it: cast state --status dormant "Waiting on ${res.short_id} (${res.name}) from the Vault"`] : []),
  ].join("\n"));
}
