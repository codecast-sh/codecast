// Which press the person made last, for everything that waits before it acts
// on one: an answer out to the server or a hang-up finishing a message.

let seatPress = 0;

/** A press that takes a seat or gives one up. */
export const newSeatPress = (): number => ++seatPress;

/** Whether that press is still the newest. When it is not, whatever waited on
 *  it does nothing: the person has since gone somewhere else, or hung up. */
export const seatPressStands = (press: number): boolean => press === seatPress;

/** The walkie stops recording synchronously, before the call plane
 *  disconnects the old room and opens the new one. */
let stopBurst: ((roomKey: string) => void) | undefined;
export function bindBurstStop(fn: (roomKey: string) => void): void {
  stopBurst = fn;
}

export function seatPressed(roomKey: string): void {
  newSeatPress();
  stopBurst?.(roomKey);
}
