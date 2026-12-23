// Real free ports for the workspace tests that probe or listen.
import { isPortFree } from "./ports.js";

/**
 * The first of `n` consecutive free ports, from a random start so concurrent runs do not collide. The range stays
 * below every OS's ephemeral range (Linux 32768+, macOS and Windows 49152+): isPortFree probes 127.0.0.1, and on
 * Linux an outbound connection holding the port on another address still refuses the 0.0.0.0 bind `serve` makes.
 */
export async function freePorts(n: number): Promise<number> {
  for (let tries = 0; tries < 50; tries++) {
    const base = 20_000 + Math.floor(Math.random() * 12_000);
    const free = await Promise.all(Array.from({ length: n }, (_, i) => isPortFree(base + i)));
    if (!free.includes(false)) return base;
  }
  throw new Error(`no ${n} consecutive free ports`);
}
