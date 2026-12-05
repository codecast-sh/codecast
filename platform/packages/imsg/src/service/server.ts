import * as fs from "fs";
import * as path from "path";
import type { Socket } from "bun";
import { StringDecoder } from "node:string_decoder";
import { BACKEND_METHODS, type MessagesBackend } from "../messages/backend";
import { defaultSocketPath, WRITE_METHODS, type Reply, type Request } from "./protocol";
import { bufferedWriter } from "./writer";

// The side that holds the permissions. An app that was granted Full Disk
// Access and Automation runs this in a child process, and every other
// process on the machine asks it instead of asking the OS for grants of
// their own. The socket is created mode 600 in the person's home, so it is
// theirs alone; there is no other authentication and none is needed.

export interface ServeOptions {
  socketPath?: string;
  backend: MessagesBackend;
  /** Answer WRITE_METHODS only to requests carrying this token. Defaults to the file IMSG_WRITE_TOKEN_FILE names (kept off argv and env listings), else IMSG_WRITE_TOKEN; unset, every client may write. */
  writeToken?: string;
  log?: (line: string) => void;
}

export interface MessagesService {
  socketPath: string;
  stop(): void;
}

const METHODS = new Set<string>(BACKEND_METHODS);

/** The token the starter left: a 0600 file it names, so the secret never sits on a command line. */
export function envWriteToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = env.IMSG_WRITE_TOKEN_FILE;
  if (file) {
    try {
      return fs.readFileSync(file, "utf-8").trim() || undefined;
    } catch {
      // A named file that cannot be read must not open writes to everyone: no client matches.
      return `unreadable:${crypto.randomUUID()}`;
    }
  }
  return env.IMSG_WRITE_TOKEN || undefined;
}

export function serveMessages(opts: ServeOptions): MessagesService {
  const socketPath = opts.socketPath ?? defaultSocketPath();
  const log = opts.log ?? (() => {});
  const writeToken = opts.writeToken ?? envWriteToken();
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  try {
    fs.unlinkSync(socketPath);
  } catch {
    // no stale socket
  }
  const buffers = new WeakMap<Socket<undefined>, string>();
  const writers = new WeakMap<Socket<undefined>, ReturnType<typeof bufferedWriter>>();
  const decoders = new WeakMap<Socket<undefined>, StringDecoder>();
  const server = Bun.listen<undefined>({
    unix: socketPath,
    socket: {
      open(socket) {
        buffers.set(socket, "");
        writers.set(socket, bufferedWriter(bytes => socket.write(bytes)));
        decoders.set(socket, new StringDecoder("utf8"));
      },
      data(socket, chunk) {
        const text = (buffers.get(socket) ?? "") + decoders.get(socket)!.write(chunk);
        const lines = text.split("\n");
        buffers.set(socket, lines.pop() ?? "");
        for (const line of lines) if (line.trim()) void handle(socket, line);
      },
      error(_socket, error) {
        log(`socket error: ${error.message}`);
      },
      drain(socket) {
        writers.get(socket)?.flush();
      },
    },
  });
  fs.chmodSync(socketPath, 0o600);
  log(`listening on ${socketPath}`);

  async function handle(socket: Socket<undefined>, line: string): Promise<void> {
    let request: Request;
    try {
      request = JSON.parse(line) as Request;
    } catch {
      writers.get(socket)?.push(JSON.stringify({ id: 0, error: "bad request" } satisfies Reply) + "\n");
      return;
    }
    let reply: Reply;
    if (!METHODS.has(request.method)) {
      reply = { id: request.id, error: `unknown method ${request.method}` };
    } else if (writeToken && WRITE_METHODS.has(request.method) && request.auth !== writeToken) {
      reply = { id: request.id, error: `This Messages service reads for any app of yours but sends only for the app that runs it, so ${request.method} was refused. Send through that app.` };
    } else {
      try {
        const method = opts.backend[request.method as keyof MessagesBackend] as (...args: unknown[]) => Promise<unknown>;
        reply = { id: request.id, result: (await method.apply(opts.backend, request.params ?? [])) ?? null };
      } catch (error) {
        reply = { id: request.id, error: error instanceof Error ? error.message : String(error) };
      }
    }
    writers.get(socket)?.push(JSON.stringify(reply) + "\n");
  }

  return {
    socketPath,
    stop() {
      server.stop(true);
      try {
        fs.unlinkSync(socketPath);
      } catch {
        // gone already
      }
    },
  };
}
