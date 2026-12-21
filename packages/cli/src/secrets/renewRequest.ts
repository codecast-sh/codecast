// `cast vault request <name> --renew --why "<what failed>"`: a stored value
// stopped working, so a person replaces it in place (docs/architecture/vault.md
// "Renewals"). The flag is the signal, never the why: a plain request for a
// ready name is told it exists. The server finds the secret in whichever
// workspace holds it, so no second row is made.
import type { SecretMeta } from "@codecast/shared/contracts/secrets";
import { apiPost, type PublishDeps } from "../castApi.js";
import { fmt } from "../colors.js";
import { emit, fail } from "../externalDataCli.js";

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
