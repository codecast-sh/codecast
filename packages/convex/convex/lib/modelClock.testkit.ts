// A model that answers late or never, on a clock that runs ahead: a time limit
// of a minute passes in 50 ms, and Date.now() reads as if the minute had gone by.
//
// The file name carries two dots so the Convex bundler skips it.

type Answer = (clock: { pass(ms: number): void }) => Response | null;

/** `answer` returns the reply to the nth call, or null for a call nothing ever answers. */
export function slowModel(answer: (n: number) => ReturnType<Answer> | Answer) {
  const real = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, now: Date.now };
  const saved = { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY };
  let ahead = 0;
  const calls: Array<{ at: number; ended_at?: number }> = [];
  const passTo = (due: number) => { ahead = Math.max(ahead, due - real.now()); };
  return {
    calls,
    install() {
      ahead = 0;
      calls.length = 0;
      process.env.ANTHROPIC_API_KEY = "test-key";
      delete process.env.OPENROUTER_API_KEY;
      Date.now = () => real.now() + ahead;
      globalThis.setTimeout = ((fn: (...a: any[]) => void, ms = 0, ...args: any[]) => {
        if (ms < 1000) return real.setTimeout(fn, ms, ...args);
        const due = Date.now() + ms;
        return real.setTimeout(() => { passTo(due); fn(...args); }, 50);
      }) as typeof setTimeout;
      globalThis.fetch = (async (_url: unknown, init: { signal?: AbortSignal }) => {
        const call: (typeof calls)[number] = { at: Date.now() };
        const given = answer(calls.push(call) - 1);
        const reply = typeof given === "function" ? given({ pass: (ms) => passTo(Date.now() + ms) }) : given;
        if (reply) {
          call.ended_at = Date.now();
          return reply;
        }
        // As in the Convex runtime: only an abort that happens during the call ends it.
        return new Promise((_, reject) => init.signal?.addEventListener("abort", () => {
          call.ended_at = Date.now();
          reject(new DOMException("The signal has been aborted", "AbortError"));
        }));
      }) as unknown as typeof fetch;
    },
    restore() {
      globalThis.fetch = real.fetch;
      globalThis.setTimeout = real.setTimeout;
      Date.now = real.now;
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    },
  };
}
