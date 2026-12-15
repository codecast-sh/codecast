import { markedName } from "@codecast/shared/contracts";

/** A participant's first name, marked in words when they are a guest (a
 *  person from outside the team on a link) or an agent's face: a phone's
 *  name plate has no room for the web's badge, and neither may pass for a
 *  teammate. The words are the shared markedName, from the mark the web's badge
 *  reads. `what` names something of theirs ("'s screen") and goes before
 *  the mark: "riley's screen (guest)". */
export function participantName(identity: string, name: string | undefined, what = ""): string {
  return markedName(firstName(name ?? ""), identity, name, what);
}


export function firstName(name: string): string {
  return name.split("@")[0].split(/\s+/)[0].toLowerCase() || "teammate";
}
