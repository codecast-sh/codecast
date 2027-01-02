// Where a change's record leads (docs/architecture/changes.md CH2, CH3): the places its hover card and its card open,
// who wrote it, and the one thing its now offers, as a link to where that is done. A press with a consequence (resume,
// ship again) is never made from a reference: its link opens the change, which has the press. Pure, relative imports
// only.
import type { TranslateFn } from "@codecast/shared/i18n";
import { isPrivateLink, type CodeChangeDecision, type CodeChangePull, type CodeChangeRun, type CodeChangeSession } from "@codecast/shared/contracts/codeChange";
import type { Lifecycle, LifecycleNow } from "@codecast/shared/changeLifecycle";
import { entityRoute, objectHref } from "@codecast/shared/entities";
import { deploysFocusHref } from "../deploys/focus";
import { commitPageHref, prPageHref } from "../repoView";
import { attemptsOf, runGoing, seen } from "./page";
import type { CodeChangeView } from "./record";
import type { ChangeLinks } from "./rows";

/** A role as the action that opens one finds it: the now names it by handle, its page by short id. */
type RoleRef = { handle: string; short_id: string };
export type RecordWriter = { title: string | null; state: string; href: string | null };

const changeHref = (shortId: string) => entityRoute("change", shortId)!;
const sessionHref = (id: string) => entityRoute("session", id)!;
const deployHref = (id: string) => deploysFocusHref({ focus: { kind: "deploy", id } });
const runHref = (id: string) => `/workflows/runs/${id}`;

/** Who wrote it. One the reader may not see is said to exist and nothing else (CH14). */
export function recordWriters(change: CodeChangeView, t: TranslateFn): RecordWriter[] {
  return (change.writers ?? []).map((w) =>
    isPrivateLink(w)
      ? { title: t("Private session"), state: "finished", href: null }
      : { title: w.title?.trim() || w.short_id || null, state: w.state, href: sessionHref(w.conversation_id) },
  );
}

/** Its deploys, newest state first as the reach lists them, each once. */
function deployIds(change: CodeChangeView): string[] {
  return [...new Set((change.reach?.targets ?? []).map((t) => t.deploy?.short_id).filter((id): id is string => !!id))];
}

/** The change that reverted this one, or the commit where no change holds it. */
function revertHref(change: CodeChangeView): { label: string; href: string } | null {
  const row = (change.later ?? []).find((l) => l.kind === "reverted");
  if (row?.change && !isPrivateLink(row.change)) return { label: row.change.short_id, href: changeHref(row.change.short_id) };
  const sha = row?.sha ?? change.reverted_sha;
  return sha && change.repository ? { label: sha.slice(0, 7), href: commitPageHref(change.repository, sha) } : null;
}

/** The session its now waits on: the one its run is held by, else the one shipping it. */
function heldBy(change: CodeChangeView, run: CodeChangeRun | null): string | null {
  return run?.waiting_on_session?.conversation_id ?? seen<CodeChangeSession>(change.writer)?.conversation_id ?? null;
}

const sessionLink = (id: string | null | undefined, t: TranslateFn) => (id ? { label: t("Open the session"), href: sessionHref(id) } : null);

/** The one thing its now offers (CH2's last column), or null when nothing held says where that is done. */
export function recordAction(change: CodeChangeView, now: LifecycleNow, t: TranslateFn, roles: ReadonlyArray<RoleRef> = []): { label: string; href: string } | null {
  const { speaks } = attemptsOf(change);
  const page = changeHref(change.short_id);
  switch (now.action) {
    case undefined: {
      // Its session asks someone else, and no card of this reader's holds the question: it is asked and answered there.
      if (now.state === "waiting" && speaks?.waiting_on_session?.blocked) return sessionLink(speaks.waiting_on_session.conversation_id, t);
      // No run has it: its pull request is where a person moves it on.
      const pr = seen<CodeChangePull>(change.pr);
      const waits = now.state === "you" || now.state === "back" || now.state === "failed";
      return waits && pr?.state === "open" && !(speaks && runGoing(speaks)) ? { label: t("Open #{number}", { number: pr.number }), href: prPageHref(pr.repository, pr.number) } : null;
    }
    case "answer": {
      const card = seen<CodeChangeDecision>(change.decision)?.short_id;
      return { label: t("Answer"), href: card ? entityRoute("decision", card)! : page };
    }
    case "session": return sessionLink(heldBy(change, speaks), t);
    case "resume": return { label: t("Open to resume"), href: page };
    case "ship_again": return { label: t("Open to ship again"), href: page };
    case "press_deploy": return { label: t("Open to deploy"), href: page };
    case "attempt": return speaks ? { label: t("Open the attempt"), href: runHref(speaks._id) } : null;
    case "role": {
      const who = /@([a-z0-9][\w-]*)/i.exec(now.word)?.[1]?.toLowerCase();
      const role = who ? roles.find((r) => r.handle.replace(/^@/, "").toLowerCase() === who) : undefined;
      return role ? { label: t("Open @{role}", { role: who! }), href: objectHref("role", role.short_id) } : null;
    }
    case "deploy": {
      const stuck = (change.reach?.targets ?? []).find((x) => (x.state === "failed" || x.state === "rolled_back") && x.deploy)?.deploy?.short_id;
      return stuck ? { label: t("Open {id}", { id: stuck }), href: deployHref(stuck) }
        // Only its run knows of the deploy: the attempt says what happened to it.
        : speaks ? { label: t("Open the attempt"), href: runHref(speaks._id) } : null;
    }
    case "revert": {
      const by = revertHref(change);
      return by ? { label: t("Open {id}", { id: by.label }), href: by.href } : null;
    }
    // The red run on main is main's, and no row of this change names it: its page is where that is said.
    default: return null;
  }
}

/** Everything a change's card leads to. */
export function recordLinks(change: CodeChangeView, lifecycle: Lifecycle | null, t: TranslateFn, roles: ReadonlyArray<RoleRef> = []): ChangeLinks {
  const { speaks, older } = attemptsOf(change);
  const pr = change.pr_number && change.repository && !(change.pr && isPrivateLink(change.pr)) ? { label: `#${change.pr_number}`, href: prPageHref(change.repository, change.pr_number) } : null;
  return {
    href: changeHref(change.short_id),
    pr,
    run: speaks ? { label: older.length ? t("Latest attempt") : t("Attempt"), href: runHref(speaks._id) } : null,
    deploys: deployIds(change).map((id) => ({ label: id, href: deployHref(id) })),
    action: lifecycle ? recordAction(change, lifecycle.now, t, roles) : null,
  };
}

/** The same for a card that draws them together, each place once: what the now's own button opens is not listed under it again. */
export function linksOnce(links: ChangeLinks): ChangeLinks {
  const to = links.action?.href;
  if (!to) return links;
  const other = <L extends { href: string }>(link: L | null | undefined): L | null => (link && link.href !== to ? link : null);
  return { ...links, pr: other(links.pr), run: other(links.run), deploys: links.deploys?.filter((d) => d.href !== to) };
}
