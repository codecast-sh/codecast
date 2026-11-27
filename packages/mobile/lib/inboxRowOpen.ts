import { threadStateAskTarget } from '@codecast/web/lib/threadState';

type RowOpenState = {
  sessions: Record<string, unknown>;
  messages: Record<string, unknown[] | undefined>;
};

/**
 * The message a press on an inbox row opens the session screen at: for a
 * Needs-you row whose pinned ask sends the person to questions in the thread,
 * the agent message holding them (threadStateAskTarget, the same message web's
 * inbox card jumps to); otherwise undefined, and the screen opens at its tail.
 */
export function rowOpenMessageId(state: RowOpenState, conversationId: string, now: number): string | undefined {
  const session = state.sessions[conversationId] as Parameters<typeof threadStateAskTarget>[0];
  return threadStateAskTarget(session, state.messages[conversationId] as never, now)?._id ?? undefined;
}
