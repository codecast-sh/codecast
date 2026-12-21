// Imported first by each process entry (main.ts, daemon.ts): on a machine with
// an access headers file it puts the headers on the process's fetch and
// WebSocket before anything can open a connection. With no file it does nothing.
import { installAccessHeaders } from "./accessHeadersNet.js";

installAccessHeaders();
