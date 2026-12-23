// Parses a document off the main thread. A file is hostile input: a .docx can be
// a few KB that inflate to gigabytes of XML, and reading it must never freeze
// the tab, so the work happens here and a timeout in the hook can end it. The
// URL in useDocPreview must stay a static literal for Vite to bundle this file
// as a worker. The images move to the page rather than being copied.
import { serveParse } from "../filePreview/serveWorker";
import { failureOf, parseDocPreview } from "./parse";

serveParse(parseDocPreview, failureOf, (data) => data.images.map((i) => i.bytes.buffer as ArrayBuffer));
