import * as net from "net";
import { BACKEND_METHODS, type MessagesBackend } from "../messages/backend";
import { defaultSocketPath, WRITE_METHODS, type Reply, type Request } from "./protocol";

// The side without permissions. `connectMessages` opens the socket and
// returns a MessagesBackend whose every call is one request on the wire.
// It is plain node `net`, so it runs under bun and under Electron alike.

export class ServiceUnavailable extends Error {}

export interface ServiceClient extends MessagesBackend {
  close(): void;
}

export function connectMessages(socketPath = defaultSocketPath(), opts: { timeoutMs?: number; requestTimeoutMs?: number; /** The service's write token, presented on WRITE_METHODS. */ writeToken?: string } = {}): Promise<ServiceClient> {
  const timeoutMs = opts.timeoutMs ?? 1500;
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.setEncoding("utf8");
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
    let nextId = 1;
    let buffer = "";
    let open = false;
    const timer = setTimeout(() => {
      if (!open) {
        socket.destroy();
        reject(new ServiceUnavailable(`no service on ${socketPath}`));
      }
    }, timeoutMs);
    socket.on("connect", () => {
      open = true;
      clearTimeout(timer);
      resolve(client);
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        // A line that is not a reply is the far end misbehaving: skip it, and its waiter times out.
        let reply: Reply;
        try {
          reply = JSON.parse(line) as Reply;
        } catch {
          continue;
        }
        const waiter = pending.get(reply.id);
        if (!waiter) continue;
        pending.delete(reply.id);
        clearTimeout(waiter.timer);
        if ("error" in reply) waiter.reject(new Error(reply.error.startsWith("unknown method ") ? `The imsg service on ${socketPath} is older than this imsg and has no ${reply.error.slice(15)}. Restart or update whatever runs \`imsg serve\`.` : reply.error));
        else waiter.resolve(reply.result);
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      if (!open) reject(new ServiceUnavailable(`no service on ${socketPath} (${(error as NodeJS.ErrnoException).code ?? error.message})`));
      for (const waiter of pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
      }
      pending.clear();
    });
    socket.on("close", () => {
      for (const waiter of pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new ServiceUnavailable("service went away"));
      }
      pending.clear();
    });

    function call(method: string, params: unknown[]): Promise<unknown> {
      return new Promise((res, rej) => {
        const id = nextId++;
        if (socket.destroyed) return rej(new ServiceUnavailable("service went away"));
        const timer = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`The imsg service did not answer ${method} in time.${method === "send" ? " Delivery is unknown; check Messages before retrying." : " Try restarting it."}`));
        }, opts.requestTimeoutMs ?? 20_000);
        pending.set(id, { resolve: res, reject: rej, timer });
        const auth = opts.writeToken && WRITE_METHODS.has(method) ? { auth: opts.writeToken } : {};
        socket.write(JSON.stringify({ id, method, params, ...auth } satisfies Request) + "\n");
      });
    }

    const client = { close: () => socket.end() } as unknown as ServiceClient;
    for (const method of BACKEND_METHODS) {
      (client as unknown as Record<string, unknown>)[method] = (...params: unknown[]) => call(method, params);
    }
    // health() on the wire answered "local" from the service's point of view; here it came over the socket.
    const health = client.health;
    client.health = async () => ({ ...(await health()), via: "service" });
  });
}

/** The service when it is up, else null. */
export async function tryConnect(socketPath = defaultSocketPath()): Promise<ServiceClient | null> {
  try {
    return await connectMessages(socketPath);
  } catch (error) {
    if (error instanceof ServiceUnavailable) return null;
    throw error;
  }
}
