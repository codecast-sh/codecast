// Why a message can sit in a session's queue for hours with nothing wrong with
// its machine: the server is holding it back, or the session was busy until a
// moment ago (queueWaitSince). Every reader that says a message is not
// delivered runs its tests over these: the sleeping line, the machine's
// notice, the web card, the phone row and `cast sessions`.
export const notTheMachine = (now: number): Array<[why: string, row: Record<string, string | number>]> => [
  ["it waits its turn in the work queue", { start_queue_key: 7 }],
  ["a cloud host is being prepared for it", { cloud_placement: "pending" }],
  ["it is moving between machines", { migration_batch_id: "b" }],
  ["its turn ended a minute ago", { turn_completed_at: now - 60_000 }],
  ["it pinned its state a minute ago", { thread_state_at: now - 60_000 }],
  ["it took another turn a minute ago", { last_turn_at: now - 60_000 }],
];
