// `cast line deploy release-token <dp-N>`: the GitHub token of the CLI release this machine is sending, for
// scripts/cli-release-finalize.ts. The server decides who gets one (convex releaseToken.ts). The answer goes to a
// pipe, never to a terminal.
export const RELEASE_TOKEN_REFUSED = 3;

export async function printReleaseToken(
  deploy: string,
  post: (path: string, body: Record<string, unknown>) => Promise<any>,
  out: { isTTY?: boolean; write: (text: string) => unknown } = process.stdout,
  err: (text: string) => void = console.error,
): Promise<number> {
  if (out.isTTY) {
    err("This prints a credential, so it only answers into a pipe");
    return 1;
  }
  let answer: any;
  try {
    answer = await post("/cli/deploys/release-token", { deploy });
  } catch (error) {
    err(`No release token: ${error instanceof Error ? error.message : String(error)}`);
    const status = error instanceof Error && "status" in error ? error.status : undefined;
    return status === 401 || status === 403 ? RELEASE_TOKEN_REFUSED : 1;
  }
  if (typeof answer?.refused === "string") {
    err(`No release token: ${answer.refused}`);
    return RELEASE_TOKEN_REFUSED;
  }
  if (typeof answer?.token !== "string" || typeof answer.expires_at !== "number") {
    err("No release token: the server's answer holds none");
    return 1;
  }
  out.write(`${JSON.stringify({ token: answer.token, expires_at: answer.expires_at })}\n`);
  return 0;
}
