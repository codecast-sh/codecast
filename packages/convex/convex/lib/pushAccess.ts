// Whether a machine may push to a run's repository, as its daemon last heard from the remote (cli pushCheck.ts). A flow
// that lands a branch needs that. On 2026-12-30 three codecast changes ran on a machine whose key only reads codecast,
// and each found out at Land, after its review; one stood 55 minutes in the landing line with nothing it could land.
import { normalizeGitOrigin } from "@codecast/shared/contracts";

/** In a run's needs: a machine that can push to the repository, for a flow that lands a branch (cli landsBranch) or has a station that does (landsChange). */
export const PUSH_NEED = "push";

/** Whether a flow puts its change on the default branch, by the station the line, change and personal flows do it at, in a segment or out of one. */
export const landsChange = (nodes: readonly { id?: string }[] | null | undefined): boolean => (nodes ?? []).some((n) => /(^|__)(ship|land|merge)$/.test(n.id ?? ""));

type Reports = { git_plane?: ReadonlyArray<{ origin?: string | null; push_ok?: boolean }> | null };

/** What `device` said of pushing to `origin`; undefined while it has not said. */
export function pushAccess(device: Reports | null | undefined, origin: string | null | undefined): boolean | undefined {
  const repo = normalizeGitOrigin(origin ?? "");
  const said = (repo ? device?.git_plane ?? [] : []).filter((g) => g.origin && normalizeGitOrigin(g.origin) === repo).map((g) => g.push_ok);
  return said.includes(true) ? true : said.includes(false) ? false : undefined;
}

/** Whether a run with these needs would find out on `device`, once its change is ready, that it cannot land it. A machine that has not said takes the run. */
export const cannotPush = (device: Reports | null | undefined, needs: readonly string[] | undefined, origin: string | null | undefined): boolean =>
  !!needs?.includes(PUSH_NEED) && pushAccess(device, origin) === false;

/**
 * A machine's new report with what it last said of each repository where the report does not say. Its daemon keeps the
 * answers in memory, so after every restart it reports its checkouts without one until it has asked again, and a machine
 * that has not said takes runs (ct-124000). `stored` is its row's report; a repository it never spoke of stays unsaid.
 */
export const withLastPushAnswers = <G extends { origin?: string | null; push_ok?: boolean }>(reported: G[], stored: Reports["git_plane"]): G[] =>
  reported.map((g) => {
    const push_ok = g.push_ok ?? pushAccess({ git_plane: reported }, g.origin) ?? pushAccess({ git_plane: stored }, g.origin);
    return push_ok === undefined ? g : { ...g, push_ok };
  });
