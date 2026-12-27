import type { Server } from "node:net";

/**
 * Listen on a unix socket only this user can open, from the moment it exists.
 * A chmod after listening leaves the socket at the default umask until it runs.
 * The bind happens inside listen(), so the umask is back before anything else
 * in the process creates a file.
 */
export function listenPrivately(server: Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    const before = process.umask(0o177);
    try {
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    } finally {
      process.umask(before);
    }
  });
}
