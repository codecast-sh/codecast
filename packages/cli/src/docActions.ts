// Doc-level actions every doc shares: rename, the public share link, archive,
// its project, permanent delete. `cast doc` and the live artifact groups
// (`cast board|sheet|data`, liveArtifactCommand.ts) both call these, so a doc
// and a board change the same way.
import { exitIfPolicyBlocks } from "./config/managedPolicy.js";
import { DEFAULT_WEB_URL } from "./config/readLocalConfig.js";

/** POST to the CLI API; refusals throw (or exit) the way the caller's client does. */
export type DocPost = (path: string, body: Record<string, any>) => Promise<any>;

export async function renameDoc(post: DocPost, id: string, title: string, sessionId?: string | null): Promise<void> {
  const next = title.trim();
  if (!next) throw new Error("give the new title");
  await post("/cli/docs/update", { id, title: next, ...(sessionId ? { session_id: sessionId } : {}) });
}

/** Turn the public link on and answer it: anyone with it can open the doc, signed in or not. */
export async function shareDoc(post: DocPost, id: string): Promise<string> {
  exitIfPolicyBlocks("public_sharing_disabled");
  const result = await post("/cli/docs/share", { id });
  if (result?.error) throw new Error(result.error);
  return `${DEFAULT_WEB_URL.replace(/\/$/, "")}/share/doc/${result.share_token}`;
}

export async function unshareDoc(post: DocPost, id: string): Promise<void> {
  await post("/cli/docs/unshare", { id });
}

type LimitAnswer = {
  title: string; limited: boolean; changed: boolean; needs_confirmation?: boolean;
  roles?: Array<{ handle: string; losing: "brief" | "charter"; session: string | null }>;
  link_off?: boolean; plan_link_off?: string; was_personal?: boolean; decisions?: string[]; plans?: string[]; public_plans?: string[]; pages?: string[]; decision_pages?: string[]; pages_unread?: boolean; opened_for?: "team" | "personal";
};

/** Limit a doc to its owner, or open it again (`off`). Answers what to print
 *  and the exit code: 1 when nothing was written because a role's session
 *  would lose its brief or charter, until the call says `yes`. */
export async function limitDoc(post: DocPost, id: string, opts: { off?: boolean; yes?: boolean } = {}): Promise<{ lines: string[]; code: number }> {
  const r: LimitAnswer = await post("/cli/docs/limit", { id, ...(opts.off ? { off: true } : {}), ...(opts.yes ? { confirm: true } : {}) });
  const undo = `cast doc limit ${id} --off`;
  const lost = (r.roles ?? []).map((l) => `  @${l.handle} loses its ${l.losing}${l.session ? ` (session ${l.session})` : ""}`);
  const one = (list: string[], single: string, several: string) => (list.length === 1 ? single : several);
  const copies = [
    ...(r.decisions?.length ? [`Attached to ${r.decisions.join(", ")}. ${one(r.decisions, "That decision", "Those decisions")} may hold text copied from it (question, context, options, answer). That text stays, and whoever can read the decision can read it.`] : []),
    ...(r.plans?.length ? [`The document of ${r.plans.join(", ")}. ${one(r.plans, "That plan's", "Those plans'")} title and goal may be copied from it. They stay, whoever can read the plan can read them. Nothing more is copied while it is limited.`, ...r.plans.map((p) => (r.public_plans?.includes(p) ? `  ${p}: its page is public, so anyone with the link reads them` : `  ${p}: its page isn't public`))] : []),
    ...(r.pages?.length ? [`${one(r.pages, "This page stops", "These pages stop")} showing its cells, to you as well: ${r.pages.join(", ")}`] : []),
    ...(r.decision_pages?.length ? [`${one(r.decision_pages, "This page of a decision goes on showing the cells it had", "These pages of decisions go on showing the cells they had")}: ${r.decision_pages.join(", ")}`] : []),
    ...(r.pages_unread ? ["There are more pages with sheets than were looked at. Any that isn't named stops showing its cells."] : []),
    "Messages in shared sessions may still hold its text.",
  ];
  if (r.needs_confirmation) {
    return { code: 1, lines: [`Nothing changed. Limiting "${r.title}" would cut off:`, ...lost, "Access goes by account, and those sessions run under another one.", ...copies, `To go on: cast doc limit ${id} --yes`, `To undo it later: ${undo}`] };
  }
  if (!r.changed) return { code: 0, lines: [r.limited ? `"${r.title}" is already limited to you. Nothing changed. Open it again: ${undo}` : `"${r.title}" isn't limited. Nothing changed.`] };
  if (!r.limited) {
    return { code: 0, lines: [
      `ok "${r.title}" is open again ${r.opened_for === "team" ? "for the team" : "as it was: it is in your personal workspace"}`,
      "Its named readers can open it again. A share link it had stays off: cast doc share makes a new one.",
    ] };
  }
  return { code: 0, lines: [
    `ok "${r.title}" is limited to you. Undo: ${undo}`,
    ...(lost.length ? ["These roles' sessions run under another account and go on without it:", ...lost] : []),
    "Nobody else can open it, team admins and named readers included. Opening it again brings its readers back.",
    r.link_off ? "Its share link is off for good, and no new one can be made while it is limited." : "It has no share link, and none can be made while it is limited.",
    ...(r.plan_link_off ? [`The share link of plan ${r.plan_link_off} is off too: its page showed this doc.`] : []),
    ...copies,
    ...(r.was_personal ? ["It was in your personal workspace already. It now also stays yours alone when its session is shared."] : []),
  ] };
}

/** Archive takes the doc out of every list and makes it read only; unarchive brings it back as it was. */
export async function setDocArchived(post: DocPost, id: string, archived: boolean): Promise<void> {
  await post("/cli/docs/update", { id, archived });
}

/** File the doc under a project in its own workspace, or take it out of one (projectId ""). */
export async function setDocProject(post: DocPost, id: string, projectId: string): Promise<void> {
  await post("/cli/docs/update", { id, project_id: projectId });
}

/** Delete for good, the owner only. A board, sheet or dashboard's elements and history go with it. */
export async function deleteDoc(post: DocPost, id: string): Promise<void> {
  await post("/cli/docs/delete", { id });
}
