// What the phone's "Ask this session" sheet shows and keeps, apart from React
// Native so it can be tested. The rows, their answers and their failures come
// from the web's side answers (web/lib/sideAnswers); this only shapes the list
// the sheet draws and the state of its box.
import type { SideAnswerRow } from '@codecast/shared/contracts';
import { sideAnswerView, visibleSideAnswers, type SideAnswerView } from '@codecast/web/lib/sideAnswers';
import { linkAskCitations } from '@codecast/web/lib/askSession';

export type AskEntry = {
  key: string;
  question: string;
  at: number;
  view: SideAnswerView;
  /** Markdown for an answered row, each resolved `msg N` a link the chip draws. */
  markdown?: string;
  /** A long session whose middle was not read. */
  partial: boolean;
};

/** The sheet's list, oldest first: what the web panel lists, each row with what it draws. */
export function askEntries(rows: readonly SideAnswerRow[], now: number): AskEntry[] {
  return visibleSideAnswers(rows, now).map((row) => {
    const view = sideAnswerView(row, now);
    return {
      key: row.client_id,
      question: row.question,
      at: row.created_at,
      view,
      markdown: view.kind === 'answered' ? linkAskCitations(view.answer, view.citations) : undefined,
      partial: view.kind === 'answered' && !!view.unread,
    };
  });
}

export const canAsk = (draft: string): boolean => draft.trim().length > 0;

/** The box after a refused question: it comes back unless the person typed something new meanwhile. */
export function draftAfterRefusal(current: string, asked: string): string {
  return current || asked;
}

/** Whether the list should follow the newest row: a question added or the newest one settling. */
export function newestSignature(entries: readonly AskEntry[]): string {
  const last = entries[entries.length - 1];
  return last ? `${last.key}|${last.view.kind}` : '';
}
