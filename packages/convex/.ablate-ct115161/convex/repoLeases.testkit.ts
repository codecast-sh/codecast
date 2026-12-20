import { makeFakeDb, schemaIndexes } from "./testDb";
import schema from "./schema";
import { leaseCore, leaseHistoryCore, runPlaceCore } from "./repoLeases";

// Shared setup for the repo lease tests (repoLeases.test.ts, repoLeases.runPlace.test.ts): a team with two members,
// the codecast repository, and runs that take the lease.

export const ME = "users_me";
export const YOU = "users_you";
export const TEAM = "teams_acme" as any;
export const NOW = 1_800_000_000_000;

export function world() {
  const tables: Record<string, any[]> = {
    team_memberships: [
      { _id: "m1", user_id: ME, team_id: TEAM, role: "admin", joined_at: 1 },
      { _id: "m2", user_id: YOU, team_id: TEAM, role: "member", joined_at: 1 },
    ],
    repo_sources: [{ _id: "rs1", repository: "codecast-sh/codecast", team_id: TEAM }],
    repo_leases: [],
    repo_lease_grants: [],
  };
  const ctx: any = { db: makeFakeDb(tables, { indexes: schemaIndexes(schema as any), strictPatch: true }) };
  const call = (user: string, op: "take" | "renew" | "release", token: string, at = NOW, holder?: string, note?: string) =>
    leaseCore(ctx, user as any, { repository: "Codecast-sh/Codecast", op, token, team_id: TEAM, ...(holder ? { holder } : {}), ...(note ? { note } : {}) }, at);
  const history = (user: string, at = NOW) => leaseHistoryCore(ctx, user as any, { repository: "Codecast-sh/Codecast", team_id: TEAM }, at);
  return { tables, call, ctx, history };
}

export function runs(count: number) {
  const w = world();
  const ids = Array.from({ length: count }, (_, i) => `workflow_runs_${i}`);
  w.tables.workflow_runs = ids.map((id) => ({ _id: id, workspace: `team:${TEAM}`, team_id: TEAM, user_id: ME }));
  w.tables.repo_sources.push({ _id: "rs2", repository: "codecast-sh/other", team_id: TEAM });
  const take = (i: number, at: number, repository = "codecast-sh/codecast", token = `t${i}`) =>
    leaseCore(w.ctx, ME as any, { repository, op: "take", token, holder: `merge of ct-${i} on host-${i}`, run_id: ids[i] }, at);
  const place = (i: number, at: number, user = ME) => runPlaceCore(w.ctx, user as any, ids[i], at);
  return { ...w, ids, take, place };
}
