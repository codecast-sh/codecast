// Types for the CLI, which reads the file this module writes (cli desktopUpdate.ts).
export const LIVE_CALL_FILE: string;
export function liveCallFilePath(dir: string): string;
export function createLiveCallFile(opts: {
  dir: string;
  pid?: number;
  now?: () => number;
  fsImpl?: Pick<typeof import("fs"), "mkdirSync" | "writeFileSync" | "renameSync">;
}): (live: boolean) => void;
