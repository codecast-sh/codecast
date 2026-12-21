/**
 * Whether the daemon's 10s command poll should call the server this tick.
 *
 * The poll posts the full /cli/heartbeat route, which runs the heartbeat
 * mutation and the pending-commands query on the backend. It exists for the
 * times the command subscription cannot deliver: the WebSocket is down, or the
 * subscription has not been set up yet or was torn down after an error. While
 * both are live, the subscription hands over every new command as it lands and
 * the 30s heartbeat still returns the pending list, so the poll only repeats
 * them. Across the fleet those repeats were three of every four heartbeat calls
 * (2026-12-15, while the backend shed load).
 */
export type CommandPollState = { socketConnected: boolean; commandSubscriptionLive: boolean };

/** The daemon's own state: its connection listener and command subscription
 *  write it. Both start false, so a booting daemon polls. */
export const commandPollState: CommandPollState = { socketConnected: false, commandSubscriptionLive: false };

export function shouldPollCommands(state: CommandPollState = commandPollState): boolean {
  return !(state.socketConnected && state.commandSubscriptionLive);
}
