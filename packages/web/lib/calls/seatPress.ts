// Which press the person made last, for everything that waits before it acts
// on one: an answer out to the server, a Join letting a burst finish.

let seatPress = 0;

/** A press that takes a seat or gives one up. */
export const newSeatPress = (): number => ++seatPress;

/** Whether that press is still the newest. When it is not, whatever waited on
 *  it does nothing: the person has since gone somewhere else, or hung up. */
export const seatPressStands = (press: number): boolean => press === seatPress;

/** The walkie's side: stops a burst this window is still speaking into some
 *  other room and says when it has (null: there is none). Left running, it
 *  would record the new huddle into the old room's message. Bound by the
 *  walkie, which imports the call plane and cannot be imported by it. */
let stopBurst: ((roomKey: string) => Promise<void> | null) | null = null;
export function bindBurstStop(fn: (roomKey: string) => Promise<void> | null): void {
  stopBurst = fn;
}

/** A Join for this room was pressed: count it, and let a burst spoken elsewhere
 *  stop. False when a newer press overtook the wait; null when there is no wait. */
export function seatPressed(roomKey: string): Promise<boolean> | null {
  const press = newSeatPress();
  return stopBurst?.(roomKey)?.then(() => seatPressStands(press)) ?? null;
}
