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

/** The room of a ring the person has answered and the server has not yet. */
let answering: { roomKey: string; press: number } | null = null;

// Answering over a listen can leave every field of the call slice unchanged.
let onAnswerChange: (() => void) | undefined;
export function bindAnswerChange(cb: () => void): void {
  onAnswerChange = cb;
}

export function beginAnswer(roomKey: string): number {
  const press = newSeatPress();
  answering = { roomKey, press };
  onAnswerChange?.();
  return press;
}

export function isAnswering(roomKey: string | null): boolean {
  return !!roomKey && answering?.roomKey === roomKey && seatPressStands(answering.press);
}

export function endAnswer(press: number): void {
  if (answering?.press !== press) return;
  answering = null;
  onAnswerChange?.();
}
