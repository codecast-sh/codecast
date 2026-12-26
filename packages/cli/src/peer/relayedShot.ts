/**
 * `cast browser shot <path>` over peer relay. The desktop never gets a path to
 * write to: the path is taken off the command here, the desktop captures into
 * its own scratch directory as it does for a bare `shot`, and the image that
 * comes back is saved here, where the agent asked for it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PEER_BROWSER_VERB_SPECS } from "@codecast/shared/contracts/peerBrowser";
import { tokenize } from "@codecast/shared/contracts/stepTokenize";
import { secureTempFile, TEMP_FILE_MODE } from "../tempFiles.js";
import type { RelayedShotImage } from "./browserExec.js";

const OUT_FLAGS = new Set(["-o", "--out", "--path"]);
const VALUE_FLAGS = new Set(["--tab", "--session", "--deadline", "--browser", ...(PEER_BROWSER_VERB_SPECS.shot!.valueFlags ?? [])]);

/**
 * A relayed command with `shot`'s output path taken off, and that path. Any
 * other verb comes back as it was, and so does a `shot` that names two paths,
 * which the relay's own check then refuses.
 */
export function takeShotOutput(argv: readonly string[]): { argv: string[]; out?: string } {
  const kept: string[] = [];
  const outs: string[] = [];
  let inShot = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.startsWith("-") ? arg.indexOf("=") : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (inShot && OUT_FLAGS.has(flag) && (eq > 0 || i + 1 < argv.length)) {
      outs.push(eq > 0 ? arg.slice(eq + 1) : argv[++i]!);
    } else if (arg.startsWith("-")) {
      kept.push(arg);
      if (eq < 0 && VALUE_FLAGS.has(flag) && i + 1 < argv.length) kept.push(argv[++i]!);
    } else if (inShot) {
      outs.push(arg);
    } else if (arg === "shot" || arg === "screenshot") {
      inShot = true;
      kept.push("shot");
    } else {
      return { argv: [...argv] };
    }
  }
  const [out, ...others] = new Set(outs);
  if (others.length) return { argv: [...argv] };
  return out ? { argv: kept, out } : { argv: kept };
}

/** Why a `do` step that saves a screenshot to a path is refused, or null when no step does. */
export function relayedStepShotReason(argv: readonly string[]): string | null {
  if (!argv.includes("do")) return null;
  const step = argv.find((arg) => takeShotOutput(tokenize(arg)).out);
  return step ? `a 'do' step cannot save a screenshot to a path over peer relay ('${step}'); run it as its own command: cast browser ${step}` : null;
}

/**
 * Save the screenshot a relayed `shot` brought back at `out`, and name that
 * file in its output. A picture that did not come back is a failure: the
 * desktop's exit 0 would otherwise read as a file that is not there.
 */
export function saveRelayedShot(
  ran: { code: number; stdout: string; stderr: string },
  images: readonly RelayedShotImage[] | undefined,
  out: string,
  laptop: string,
): { code: number; stdout: string; stderr: string } {
  if (ran.code !== 0) return ran;
  const failed = (why: string) => ({ code: 1, stdout: "", stderr: `${ran.stderr}✗ ${why}\n` });
  const image = images?.[0];
  if (!image) {
    return failed(`${laptop} took the screenshot, but it is too large to send over peer relay, so ${out} was not written. Take less of the page (-s <selector>, or no --full), or add --format jpeg --quality 60`);
  }
  const file = path.resolve(out);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(image.dataBase64, "base64"), { mode: TEMP_FILE_MODE });
    secureTempFile(file);
  } catch (err) {
    return failed(`could not write ${file}: ${(err as Error).message}`);
  }
  return { ...ran, stdout: ran.stdout.split(image.remotePath).join(file) };
}
