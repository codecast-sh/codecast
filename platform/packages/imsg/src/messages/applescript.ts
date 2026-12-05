// osascript with the script on stdin and the values as arguments, so nothing
// a person typed is ever spliced into AppleScript source. Automation
// permission (System Settings > Privacy & Security > Automation) is asked
// for once by macOS the first time this process talks to Messages.

export async function runAppleScript(script: string, args: string[] = [], timeoutMs = 30_000): Promise<string> {
  const proc = Bun.spawn(["osascript", "-", ...args], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  proc.stdin.write(script);
  proc.stdin.end();
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  if (code !== 0) throw new AppleScriptError(stderr.trim() || `osascript exited ${code}`);
  return stdout.trim();
}

export class AppleScriptError extends Error {
  get isPermission(): boolean {
    return /not allowed|-1743|not authorized|assistive access/i.test(this.message);
  }
  get isBusy(): boolean {
    return /-1712|timed out|AppleEvent timed out/i.test(this.message);
  }
}

/** Whether this process may drive Messages: true, or the refusal. */
export async function canReadAppleScript(): Promise<{ ok: true; chats: number } | { ok: false; reason: string }> {
  try {
    const out = await runAppleScript('tell application "Messages" to count of chats', [], 15_000);
    return { ok: true, chats: Number(out) || 0 };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const hint = error instanceof AppleScriptError && error.isPermission ? " Allow it under System Settings > Privacy & Security > Automation." : "";
    return { ok: false, reason: message.replace(/^\d+:\d+:\s*/, "") + hint };
  }
}
