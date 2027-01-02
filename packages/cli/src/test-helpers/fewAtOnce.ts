/**
 * `run`, at most `most` of them at a time; the rest wait their turn. For concurrent tests that each start a real `cast`:
 * bun begins twenty at once, and on a CI shard's four cores a file that measures time beside them then measures the
 * queue for a core (recursiveWatcher.test.ts read a 1.9 s gap in a loop nothing held, ct-119430).
 */
export function fewAtOnce<A extends unknown[], R>(run: (...args: A) => Promise<R>, most = 3): (...args: A) => Promise<R> {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async (...args) => {
    if (running < most) running++;
    else await new Promise<void>((resolve) => waiting.push(resolve)); // the one that ends hands its place on
    try {
      return await run(...args);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}
