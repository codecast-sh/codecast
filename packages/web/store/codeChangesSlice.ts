// What a person does to a code change's record, chg-N (docs/architecture/changes.md CH6, CH8, CH16): its title and
// summary, the task it is for, dropping it, and its public link. Each paints the rows at once and rides `dispatch` to the
// side effect of the same name (convex lib/codeChangeDispatch). Every field is painted where it lives: the record's own on
// `codeChanges`, the link on `codeChangeDetails` (lib/changes/record). The write's acknowledgement settles the locks on
// the server's next answer (CODE_CHANGE_ACTIONS in lib/dispatchBinding), since the server may trim a word or stamp its own
// time; a refused write is put back by the engine.
import { isDraft, original } from "mutative";
import { isConvexId } from "@codecast/shared/entities";
import { publicChangeWords, type CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import { codeChangeOpen, type CodeChangeDetailRow } from "../lib/changes/record";
import { lookup } from "../lib/liveEntities";
import { asyncAction } from "./mutativeMiddleware";

export type DroppedCodeChange = { short_id: string; dropped: boolean; pull_request: { repository: string; number: number } | null };

export type CodeChangesSliceActions = {
  /** New words, in the person's name. An empty summary takes it away; an empty title says nothing. `ref`: `chg-N` or its id. */
  updateCodeChange: (ref: string, words: { title?: string; summary?: string }) => Promise<unknown>;
  /** The task it is for, by `ct-N` or id; null unlinks it. */
  linkCodeChangeTask: (ref: string, task: string | null) => Promise<unknown>;
  /** Close it for good, without landing. Its open pull request is in the answer, for the caller to close. */
  dropCodeChange: (ref: string, note?: string) => Promise<DroppedCodeChange>;
  /** "Anyone with the link" on (a token the caller minted, lib/shareLink) or off (null). The token it has: its link shows the words the change has now. */
  shareCodeChange: (ref: string, token: string | null) => Promise<unknown>;
};

type Rows = {
  codeChanges: Record<string, CodeChangeRow>;
  codeChangeDetails: Record<string, CodeChangeDetailRow>;
  tasks: Record<string, { _id: string }>;
  currentUser?: { _id?: string } | null;
};

/** The id a reference names. Read off the collection as it was, so a lookup by short id drafts no row. */
function idIn(rows: Record<string, unknown> | undefined, ref: string): string | undefined {
  const plain = rows && isDraft(rows) ? original(rows) : rows;
  const id = (lookup(plain as Record<string, any> | undefined, ref) as { _id?: string } | undefined)?._id;
  return id ? String(id) : undefined;
}

const rowOf = (s: Rows, ref: string): CodeChangeRow | undefined => {
  const id = idIn(s.codeChanges, ref);
  return id ? s.codeChanges[id] : undefined;
};

/** Words as the server keeps them (convex lib/codeChangeWrite strongerWords). */
const titleWords = (text: string | undefined) => (text ?? "").replace(/\s+/g, " ").trim().slice(0, 200).trim();
const summaryWords = (text: string | undefined) => (text ?? "").trim().slice(0, 4000).trim();

export function createCodeChangesSlice(): CodeChangesSliceActions {
  return {
    updateCodeChange: asyncAction(function (this: Rows, ref: string, words: { title?: string; summary?: string }) {
      const row = rowOf(this, ref);
      if (!row) return;
      const title = titleWords(words.title);
      const summary = summaryWords(words.summary);
      if (title) Object.assign(row, { title, title_source: "person" });
      if (summary) Object.assign(row, { summary, summary_source: "person" });
      // Taken away by a person: nothing automatic writes another.
      if (words.summary !== undefined && !summary) Object.assign(row, { summary: undefined, summary_source: "person" });
      if (title || words.summary !== undefined) row.updated_at = Date.now();
    }) as CodeChangesSliceActions["updateCodeChange"],
    linkCodeChangeTask: asyncAction(function (this: Rows, ref: string, task: string | null) {
      const row = rowOf(this, ref);
      // A `ct-N` this window does not hold is the server's to resolve: its answer names the task.
      const id = task === null ? undefined : idIn(this.tasks, task) ?? (isConvexId(task) ? task : null);
      if (!row || id === null) return;
      row.task_id = id;
      row.updated_at = Date.now();
    }) as CodeChangesSliceActions["linkCodeChangeTask"],
    dropCodeChange: asyncAction(function (this: Rows, ref: string, note?: string) {
      const row = rowOf(this, ref);
      // A landed change is never dropped, and one already dropped keeps who dropped it and why.
      if (!row || row.landed_at || row.closed_at) return;
      row.closed_at = row.updated_at = Date.now();
      if (this.currentUser?._id) row.closed_by = String(this.currentUser._id);
      if (note?.trim()) row.closed_note = note.trim().slice(0, 2000);
    }) as CodeChangesSliceActions["dropCodeChange"],
    shareCodeChange: asyncAction(function (this: Rows, ref: string, token: string | null) {
      const id = idIn(this.codeChangeDetails, ref);
      if (!id) return;
      const row = rowOf(this, ref);
      Object.assign(this.codeChangeDetails[id], { share_token: token ?? undefined, shared_words: token && row ? publicChangeWords(row) : undefined });
    }) as CodeChangesSliceActions["shareCodeChange"],
  };
}

export const CODE_CHANGE_ACTIONS: ReadonlySet<string> = new Set(Object.keys(createCodeChangesSlice()));
