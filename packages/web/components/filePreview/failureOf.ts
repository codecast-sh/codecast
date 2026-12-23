import { SheetFileError } from "../sheets/xlsxZip";
import type { PreviewFailure } from "./failure";

/** A failure as the data a worker can send back and a card can show. Only a file refused for what it is gets its own words; anything else is a file that could not be read. */
export function failureOf(e: unknown): PreviewFailure {
  if (e instanceof SheetFileError) return { message: e.message, code: e.code };
  return { message: "This file couldn't be read", code: "invalid" };
}
