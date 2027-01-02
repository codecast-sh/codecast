/**
 * Named port allocator.
 *
 * Maps named ports (e.g., "web", "api", "db") in a manifest to concrete port
 * numbers using the existing AGENT_RESOURCE_INDEX scheme:
 *
 *   actualPort = spec.base + (resourceIndex * spec.range)
 *
 * Validates each computed port is actually free (TCP probe). If any port in
 * the set is taken, tries the next resourceIndex up to a small bound.
 *
 * Returns:
 *   - ports: { name → port number }
 *   - env:   { PORT_<NAME_UPPER> → string }
 *   - resourceIndex: the index actually used (may differ from requested if
 *     collision-avoidance bumped it)
 */

import { connect, createServer, type Server } from "node:net";
import type { WorkspaceManifest } from "./types.js";

export interface PortAllocation {
  ports: Record<string, number>;
  env: Record<string, string>;
  resourceIndex: number;
  extendedRange?: { poolSize: number; from: number; to: number };
}

export interface AllocateOptions {
  /** Starting resource index. Default 0. */
  startIndex?: number;
  /** Indices per search window. Default 10. */
  maxIndices?: number;
  /** Further windows tried once the first is full. Default 9, so 100 indices: one machine keeps over 40 worktrees with ports. */
  maxExtensions?: number;
  /**
   * Skip the TCP probe (purely arithmetic allocation). Used by tests and by
   * callers that want a stable mapping regardless of live port state.
   */
  noProbe?: boolean;
  reservedPorts?: ReadonlySet<number>;
}

export class PortAllocationError extends Error {
  constructor(
    message: string,
    public readonly conflicts?: Array<{ name: string; port: number }>,
    public readonly searched?: { from: number; to: number },
  ) {
    super(message);
    this.name = "PortAllocationError";
  }
}

/** Compute ports for a manifest at a specific index (no probing). */
export function computePorts(
  manifest: WorkspaceManifest,
  resourceIndex: number,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, spec] of Object.entries(manifest.ports)) {
    out[name] = spec.base + resourceIndex * spec.range;
  }
  return out;
}

/** Build the env-var map for a port allocation. */
export function portsToEnv(ports: Record<string, number>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, port] of Object.entries(ports)) {
    env[`PORT_${name.toUpperCase()}`] = String(port);
  }
  return env;
}

/**
 * Allocate ports for a manifest, validating each is free.
 * Returns the chosen resourceIndex (may bump up if collisions detected).
 */
export async function allocatePorts(
  manifest: WorkspaceManifest,
  opts: AllocateOptions = {},
): Promise<PortAllocation> {
  const startIndex = opts.startIndex ?? 0;
  const poolSize = opts.maxIndices ?? 10;
  const maxExtensions = opts.maxExtensions ?? 9;
  // No index past the one whose ports still fit under 65535.
  const highest = Math.min(...Object.values(manifest.ports).map((spec) => (spec.range > 0 ? Math.floor((65535 - spec.base) / spec.range) : Infinity)));
  if (startIndex > highest) {
    throw new RangeError(`workspace index ${startIndex} requires a port above 65535`);
  }
  const lastIndex = Math.min(startIndex + poolSize * (maxExtensions + 1) - 1, highest);

  // Trivial case: no ports declared.
  if (Object.keys(manifest.ports).length === 0) {
    return { ports: {}, env: {}, resourceIndex: startIndex };
  }

  let lastConflicts: Array<{ name: string; port: number }> = [];

  for (let i = startIndex; i <= lastIndex; i++) {
    const ports = computePorts(manifest, i);
    const reserved = Object.entries(ports)
      .filter(([, port]) => opts.reservedPorts?.has(port))
      .map(([name, port]) => ({ name, port }));
    const conflicts = reserved.length > 0 || opts.noProbe ? reserved : await findConflicts(ports);
    if (conflicts.length === 0) {
      const block = Math.floor((i - startIndex) / poolSize);
      const from = startIndex + block * poolSize;
      return {
        ports, env: portsToEnv(ports), resourceIndex: i,
        ...(block > 0 ? { extendedRange: { poolSize, from, to: Math.min(lastIndex, from + poolSize - 1) } } : {}),
      };
    }
    lastConflicts = conflicts;
  }

  throw new PortAllocationError(
    `unable to allocate free ports: indices ${startIndex}-${lastIndex} are all taken ` +
      `(pool of ${poolSize}, extended ${maxExtensions} times); ` +
      `last conflicts: ${lastConflicts.map((c) => `${c.name}=${c.port}`).join(", ")}`,
    lastConflicts,
    { from: startIndex, to: lastIndex },
  );
}

/** Identify which of the requested ports are currently in use. */
async function findConflicts(
  ports: Record<string, number>,
): Promise<Array<{ name: string; port: number }>> {
  const checks = await Promise.all(
    Object.entries(ports).map(async ([name, port]) => {
      const free = await isPortFree(port);
      return free ? null : { name, port };
    }),
  );
  return checks.filter((c): c is { name: string; port: number } => c !== null);
}

/**
 * Free = nothing accepts a connection on 127.0.0.1 or ::1, and a brief bind
 * on 127.0.0.1 succeeds. The bind alone is not enough: on macOS it succeeds
 * while another server (vite on `localhost`) holds the port on ::1 or the
 * wildcard address, and that server then answers on "our" port. Racy under
 * heavy concurrency (TOCTOU), which is acceptable for workspace setup.
 */
export async function isPortFree(port: number): Promise<boolean> {
  const taken = await Promise.all(["127.0.0.1", "::1"].map((host) => acceptsConnections(host, port)));
  if (taken.includes(true)) return false;
  return bindsOnLoopback(port);
}

/**
 * Whether a server answers there. Wait for a server you started with this, never with isPortFree, whose brief bind can
 * hold the port at the moment that server asks for it, and the server then dies.
 */
export function acceptsConnections(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (yes: boolean) => { socket.destroy(); resolve(yes); };
    socket.setTimeout(500, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function bindsOnLoopback(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server: Server = createServer();
    let resolved = false;
    const done = (free: boolean) => {
      if (resolved) return;
      resolved = true;
      try {
        server.close();
      } catch {
        /* ignore */
      }
      resolve(free);
    };
    server.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE" || err.code === "EACCES") {
        done(false);
      } else {
        // Unexpected error — treat as not-free conservatively.
        done(false);
      }
    });
    server.once("listening", () => done(true));
    try {
      server.listen(port, "127.0.0.1");
    } catch {
      done(false);
    }
  });
}
