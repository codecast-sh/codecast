// Parses a spreadsheet off the main thread. A file is hostile input: a workbook
// can be a few KB that inflate to gigabytes of XML, and reading it must never
// freeze the tab, so the work happens here and a timeout in the hook can end
// it. The URL in useSheetPreview must stay a static literal for Vite to bundle
// this file as a worker.
import { serveParse } from "../filePreview/serveWorker";
import { failureOf, parseSheetPreview } from "./parse";

serveParse(parseSheetPreview, failureOf);
