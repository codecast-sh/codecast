// A wall-clock budget for work that must fit in one frame. On a quiet
// developer's machine that is the frame itself, 16 ms. A shared CI runner
// times the same work at 17 to 24 ms on a quiet day (Nov 26: blame landing,
// quick open), so there the budget catches a regression of several times
// rather than a noisy neighbour. On a machine whose run queue is long (a
// laptop running local CI beside a dozen agents), the scheduler, not the
// work, sets the time, so the budget stretches by the same load factor the
// CLI's tests wait by. A budget that can count work instead of time should.
import { loadScaledMs } from "../../cli/src/machineLoad";

export const FRAME_BUDGET_MS = loadScaledMs(process.env.CI ? 48 : 16);
