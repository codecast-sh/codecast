"use client";
// /share/change/<token>: a code change as a stranger reads it: what it does, where it stands and when it got there, and
// nothing that names a session, a machine, a path, a repository, a branch or a person (docs/architecture/changes.md CH14).
import { api } from "@codecast/convex/convex/_generated/api";
import type { SharedCodeChange } from "@codecast/shared/contracts/codeChange";
import { Pill, Prose, ShareHead, SharedObjectPage } from "../../SharedObjectPage";
import { SharedChangeKind, SharedChangeNow, SharedChangeTrack } from "../SharedChangeTrack";

export default function SharedChangePage() {
  return (
    <SharedObjectPage<SharedCodeChange> kind="change" query={api.codeChanges.getShared} noun="code change">
      {(change) => (
        <>
          <ShareHead badges={<><SharedChangeKind /><SharedChangeNow now={change.now} /><Pill quiet>{change.short_id}</Pill></>} title={change.title} />
          {change.summary && <Prose content={change.summary} />}
          <SharedChangeTrack change={change} />
        </>
      )}
    </SharedObjectPage>
  );
}
