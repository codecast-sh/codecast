// Whether a person's yes stands behind run.sh's named run `vault-key-move`:
// the decision it names is a production card about this run, and a person
// answered it Ship or Yes on the card itself, signed in. An answer that a
// session carried, that came by an API token alone, or that was given in a tab
// an agent drives does not count (the marks of convex/lib/answerRoute.ts).
//
//   node scripts/decision-yes.mjs <sd-N> [undo]
//
// What this shows is that the person's account answered. It keeps a session
// from starting without the yes, or on the yes to something else; it does not
// stop one that sets out to forge it, since a session on their machine holds
// their sign-in, and whoever may edit this file may remove it. An answer cannot
// be taken back in codecast, so it ends by itself, except for the way back.
import { spawnSync } from "node:child_process";

const DAYS = 60;
const stop = (why) => {
  console.error(`decision-yes: ${why}. Nothing was run.`);
  process.exit(2);
};
const [id = "", word] = process.argv.slice(2);
if (!/^sd-\d+$/.test(id)) stop("name the decision with the yes, CODECAST_PROD_YES=sd-N");
let d;
try {
  d = JSON.parse(spawnSync("cast", ["decide", "show", id, "--json"], { encoding: "utf-8", timeout: 30_000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"] }).stdout).decision;
} catch {}
if (!d || d.short_id !== id) stop(`${id} could not be read`);
if (!`${d.question}\n${d.context_md ?? ""}`.includes("vault-key-move")) stop(`${id} is not about this run: its question or context has to name vault-key-move`);
if (d.category !== "production") stop(`${id} is no production card, which only a person may answer`);
if (d.status !== "answered") stop(`${id} is ${d.status}`);
const by = d.answered_by;
if (by?.kind !== "user" || by.via || by.by_token || by.agent_tab) stop(`${id} was not answered by a person on the card`);
if (!/^(ship|yes)\b/i.test(d.answer_label ?? "")) stop(`${id} was not answered Ship or Yes`);
const days = (Date.now() - d.resolved_at) / 86_400_000;
if (word !== "undo" && !(days >= 0 && days <= DAYS)) stop(`the yes on ${id} is older than ${DAYS} days: ask again`);
if (d.answer_text) console.error(`decision-yes: the answer on ${id} came with a note. Read it: cast decide show ${id}`);
