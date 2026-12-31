// The one thing a change's page offers beside its now (docs/architecture/changes.md CH2's last column), decided in one
// place so the stage under it never offers the same thing again. `live`: the change's own read stands. Without it nothing
// with a consequence is offered, since what is held may be hours old. The phone reads it too: relative imports only.
import { useMemo } from "react";
import type { LifecycleNow } from "@codecast/shared/changeLifecycle";
import type { CodeChangePull, CodeChangeSession } from "@codecast/shared/contracts/codeChange";
import { replyTo, runGoing, seen } from "../lib/changes/page";
import type { CodeChangeView } from "../lib/changes/record";
import { recordAction } from "../lib/changes/recordLinks";
import type { AppFlow } from "../lib/line/flowPool";
import type { ResumeAt } from "../lib/ship/resumeAt";
import type { ChangeDeploys } from "./useChangeDeploys";
import type { ChangeRunRead } from "./useChangeRun";
import { useT } from "./useI18n";
import { useOrgRoles } from "./useOrgRoles";

export type ChangeAct =
  | { kind: "link"; act: string; href: string; label: string }
  | { kind: "resume"; run: string; resume: ResumeAt }
  | { kind: "ship_again"; flow: AppFlow; writer: CodeChangeSession }
  | { kind: "merge"; pr: CodeChangePull };

export function useChangeAct({ change, now, read, deploys, card, live }: { change: CodeChangeView; now: LifecycleNow | null; read: ChangeRunRead; deploys: Pick<ChangeDeploys, "elsewhere" | "redMain">; /** The card this page draws for the reader to answer. */ card: string | null; live: boolean }): ChangeAct | null {
  const t = useT();
  const { roles } = useOrgRoles();
  return useMemo(() => {
    if (!now) return null;
    const { run, flow, resume, mine } = read;
    const link = (act: string, to: { label: string; href: string } | null): ChangeAct | null => to && { kind: "link", act, ...to };
    const attempt = () => link("attempt", recordAction(change, { ...now, action: "attempt" }, t, roles));
    switch (now.action) {
      // The card is under the head. One nothing held names is answered where it was asked.
      case "answer": return card ? null : link("session", recordAction(change, { ...now, action: "session" }, t, roles));
      // Its press is in the Deploy stage, unless nobody can press it from here.
      case "press_deploy": return deploys.elsewhere ? link("deploys", { label: t("Open Deploys"), href: deploys.elsewhere }) : null;
      // Named beside the now, as a link.
      case "revert": return null;
      // Only the person whose run it is may send it on.
      case "resume": return live && run && resume && mine ? { kind: "resume", run: run._id, resume } : attempt();
      case "ship_again": {
        const writer = replyTo(change);
        return live && flow && writer ? { kind: "ship_again", flow, writer } : attempt();
      }
      case "main_run": return deploys.redMain && link("main", { label: t("Open CI on {sha}", { sha: deploys.redMain.sha.slice(0, 7) }), href: deploys.redMain.href });
      case undefined: {
        const pr = seen<CodeChangePull>(change.pr);
        const landing = now.stage === "land" && now.state === "you";
        if (landing && live && pr?.state === "open" && !pr.draft && !(run && runGoing(run))) return { kind: "merge", pr };
        // Asked of someone: on a card this page draws, theirs or this reader's, else where the session asked it.
        if (now.state === "waiting") return card || read.ask?.open ? null : link("session", recordAction(change, now, t, roles));
        return link("pull", recordAction(change, now, t, roles));
      }
      default: return link(now.action, recordAction(change, now, t, roles));
    }
  }, [change, now, read, deploys.elsewhere, deploys.redMain, card, live, roles, t]);
}
