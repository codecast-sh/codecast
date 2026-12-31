// Lets a test see what the reader unescaped: the length of every text handed to the entity reader while a
// run goes. It asserts on what was visited, so a test can tell a bounded read from an unbounded one without
// measuring time or memory.
export async function scanned(run: () => Promise<unknown> | unknown): Promise<number[]> {
  const seen: number[] = [];
  const real = String.prototype.replace;
  String.prototype.replace = function (this: string, ...args: unknown[]) {
    if (args[0] instanceof RegExp && args[0].source.startsWith("&(lt|gt")) seen.push(this.length);
    return (real as (...a: unknown[]) => string).apply(this, args);
  } as typeof String.prototype.replace;
  try {
    await run();
  } finally {
    String.prototype.replace = real;
  }
  return seen;
}
