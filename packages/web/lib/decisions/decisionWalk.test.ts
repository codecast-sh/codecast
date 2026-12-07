import { expect, test } from "bun:test";
import { decisionNav, type DecisionSlot } from "./decisionSet";

// ct-106604. One walk through the queue, threaded the way useDecisionStep threads it: each page render hands
// decisionNav the slot the last render returned. The person opens a decision, leaves it unanswered for another
// from the list, answers that one, and presses Next: Next must not send them back to the one they passed over.
// The report's walk: the queue held sd-5857, sd-5855, sd-5856 just above sd-5635, and every answer slid sd-5635
// into the answered decision's place, so Next landed on it three times in under a minute.
test("Next never goes back to a decision the person left unanswered earlier in the same walk", () => {
  let queue = ["sd-5857", "sd-5855", "sd-5856", "sd-5635", "sd-5900"];
  let slot: DecisionSlot | null = null;
  const view = (ref: string) => {
    const nav = decisionNav({ named: [], list: queue, queue }, [ref], slot);
    slot = nav.slot;
    return nav;
  };
  const answer = (ref: string) => {
    queue = queue.filter((r) => r !== ref);
    return view(ref).next;
  };

  view("sd-5856");
  expect(answer("sd-5856")).toBe("sd-5635"); // first time on it is fair: nobody has passed it over yet
  view("sd-5635"); // looked, left it unanswered

  for (const picked of ["sd-5855", "sd-5857"]) {
    view(picked); // picked by hand from the list
    const next = answer(picked);
    expect(next).not.toBe("sd-5635");
    expect(next && queue.includes(next)).toBe(true); // still offers a decision that waits, not a dead end
    view("sd-5635"); // if Next brought them back, they leave it again
  }
});
