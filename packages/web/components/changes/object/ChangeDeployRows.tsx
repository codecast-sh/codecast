"use client";
// What the Deploy and Live stages of a change open to (docs/architecture/changes.md CH12): each target's deploy of it,
// with the press beside one that waits for this reader, or the one fact that keeps it from them.
import Link from "next/link";
import { reachName } from "@codecast/shared/contracts/deployReach";
import { useT } from "../../../hooks/useI18n";
import type { ChangeDeploys } from "../../../hooks/useChangeDeploys";
import type { SessionTarget } from "../../../hooks/useSessionTargets";
import { deployRows } from "../../../lib/changes/deployRows";
import { liveRows, targetNow } from "../../../lib/changes/page";
import type { CodeChangeView } from "../../../lib/changes/record";
import { commitCiHref } from "../../../lib/ci/commitCi";
import { deploysFocusHref } from "../../../lib/deploys/focus";
import { sourceWord } from "../../../lib/deploys/targets";
import { commitPageHref } from "../../../lib/repoView";
import { Button } from "../../ui/button";
import { When } from "./When";

export function ChangeDeployRows({ change, deploys }: { change: CodeChangeView; deploys: ChangeDeploys }) {
  const t = useT();
  const team = change.workspace.startsWith("team:") ? change.workspace.slice(5) : null;
  const rows = deployRows(change, deploys.held);
  if (!rows.length) return null;
  const to = (target: string, open: string | null) => deploysFocusHref({ ...(team ? { team } : {}), target, focus: change.landed_sha ? { kind: "sha", sha: change.landed_sha } : open ? { kind: "deploy", id: open } : null, open });
  return (
    <>
      <ul className="cho-list" data-change-targets>
        {rows.map((x) => {
          const now = targetNow(x);
          const held = deploys.held.find((h) => h.name === x.target);
          const why = x.state === "failed" ? x.deploy?.note?.trim() : null;
          return (
            <li key={x.target} data-target={x.target} data-target-state={x.state}>
              <div className="cho-row">
              <Link href={to(x.target, x.deploy?.short_id ?? null)} className="cho-target">{reachName(x)}</Link>
              <span className="cho-word" data-tone={now.tone}>{t(now.word)}</span>
              {x.deploy ? <Link href={to(x.target, x.deploy.short_id)} className="cho-id">{x.deploy.short_id}</Link> : null}
              <span className="cho-aside">
                {x.deploy?.url ? <a href={x.deploy.url} target="_blank" rel="noopener noreferrer">{`${sourceWord({ url: x.deploy.url })} ${t("log")}`.trim()}</a> : null}
                {x.deploy ? <When at={x.deploy.at} /> : null}
                {held ? <Press held={held} deploys={deploys} href={(id) => to(x.target, id)} /> : null}
              </span>
              </div>
              {why ? <p className="cho-line" data-target-why>{why}</p> : null}
            </li>
          );
        })}
      </ul>
      {deploys.press.review}
    </>
  );
}

/** The press that sends a waiting target, or why it is not this reader's to make here. */
function Press({ held, deploys, href }: { held: SessionTarget; deploys: ChangeDeploys; href: (deploy: string) => string }) {
  const t = useT();
  const { row, block } = held;
  if (!block && row) return <Button type="button" size="xs" variant="primary" onClick={() => deploys.press.open({ target: row, action: "deploy", of: null })} data-change-deploy={held.name}>{t("Deploy")}</Button>;
  const why = block === "push" ? t("Sent by its own push")
    : block === "rights" ? t("Not yours to deploy")
    : block === "ci" && row ? <Link href={row.queue.head_ci_url ?? commitCiHref(row.repository, row.queue.head_sha ?? "")}>{t("Its CI failed")}</Link>
    : block === "open" && held.going ? <Link href={href(held.going)}>{t("{id} is going out", { id: held.going })}</Link>
    : null;
  return why ? <span data-change-deploy-block={block}>{why}</span> : null;
}

/** What each target runs now: this change's version, or the one it went back to. */
export function ChangeLiveRows({ change }: { change: CodeChangeView }) {
  const t = useT();
  const rows = liveRows(change);
  if (!rows.length) return null;
  return (
    <ul className="cho-list" data-change-live>
      {rows.map(({ target, name, back, at }) => (
        <li key={target} className="cho-row" data-target={target}>
          <span className="cho-target">{name}</span>
          {back ? <span>{t("back on")}</span> : null}
          {at.sha ? change.repository ? <Link href={commitPageHref(change.repository, at.sha)}><code>{at.sha.slice(0, 7)}</code></Link> : <code>{at.sha.slice(0, 7)}</code> : null}
          <span className="cho-aside"><When at={at.at} /></span>
        </li>
      ))}
    </ul>
  );
}
