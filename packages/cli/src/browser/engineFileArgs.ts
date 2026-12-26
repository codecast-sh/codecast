/**
 * The file paths in an engine command, made absolute from the caller's
 * directory. The engine passes them to its daemon as typed, and the daemon
 * resolves a relative one from wherever it was first started, which may be
 * another folder entirely.
 */
import * as path from "node:path";
import { shellArg } from "@codecast/shared/contracts/shellWords";
import { tokenize } from "../stepBatch.js";

/** Which operands (words that are not flags or a flag's value) of a command are files, by its first words. */
const FILE_OPERANDS: Array<{ command: string[]; isFile: (operand: string, index: number) => boolean }> = [
  { command: ["upload"], isFile: (_, i) => i >= 1 },
  { command: ["download"], isFile: (_, i) => i === 1 },
  { command: ["pdf"], isFile: (_, i) => i === 0 },
  // `screenshot [selector] [path]`: one operand may be either, and the engine reads one with a slash as a path unless it opens like a selector.
  { command: ["screenshot"], isFile: (operand, i) => i === 1 || /\.(png|jpe?g|webp)$/i.test(operand) || /^(\.{0,2}\/|[^.#@[/][^[]*\/)/.test(operand) },
  { command: ["network", "har", "stop"], isFile: (_, i) => i === 0 },
  { command: ["trace", "stop"], isFile: (_, i) => i === 0 },
  { command: ["profiler", "stop"], isFile: (_, i) => i === 0 },
  { command: ["record", "start"], isFile: (_, i) => i === 0 },
  { command: ["record", "restart"], isFile: (_, i) => i === 0 },
  { command: ["state", "save"], isFile: (_, i) => i === 0 },
  { command: ["state", "load"], isFile: (_, i) => i === 0 },
];

/** Flags whose value is a file or a directory, on any command. */
const FILE_FLAGS = new Set(["--state", "--extension", "--init-script", "--executable-path", "--screenshot-dir", "--download-path", "--action-policy", "--config"]);
/** The same, on one command only. */
const COMMAND_FILE_FLAGS: Record<string, string[]> = { diff: ["--baseline", "-b", "--output", "-o"], cookies: ["--curl"], wait: ["--download"] };
/** Flags with another kind of value, which is no operand either. */
const VALUE_FLAGS = new Set(["--timeout", "--session", "--cdp", "--max-output", "--screenshot-format", "--screenshot-quality"]);

export function absoluteFileArgs(args: string[], from = process.cwd()): string[] {
  const absolute = (p: string) => (!p || p === "~" || p.startsWith("~/") ? p : path.resolve(from, p));
  const words = args.filter((a, i) => !a.startsWith("-") && !VALUE_FLAGS.has(args[i - 1] ?? "") && !FILE_FLAGS.has(args[i - 1] ?? ""));
  const isFileFlag = (flag: string) => FILE_FLAGS.has(flag) || !!COMMAND_FILE_FLAGS[words[0] ?? ""]?.includes(flag);
  const rule = FILE_OPERANDS.find((r) => r.command.every((word, i) => words[i] === word));
  let operand = -(rule?.command.length ?? 0);
  return args.map((arg, i) => {
    const before = args[i - 1] ?? "";
    if (arg.startsWith("-")) {
      const eq = arg.indexOf("=");
      return eq > 0 && isFileFlag(arg.slice(0, eq)) ? `${arg.slice(0, eq + 1)}${absolute(arg.slice(eq + 1))}` : arg;
    }
    if (isFileFlag(before)) return absolute(arg);
    if (VALUE_FLAGS.has(before)) return arg;
    const index = operand++;
    if (words[0] === "batch" && index > 0) return absoluteStep(arg, from);
    return rule && index >= 0 && rule.isFile(arg, index) ? absolute(arg) : arg;
  });
}

/** One quoted step of `batch "<step>" "<step>"`, left as typed when it names no relative file. */
function absoluteStep(step: string, from: string): string {
  const words = tokenize(step);
  const resolved = absoluteFileArgs(words, from);
  return resolved.every((word, i) => word === words[i]) ? step : resolved.map(shellArg).join(" ");
}
