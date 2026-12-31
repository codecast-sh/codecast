"use client";
// An inbox card's word for where its session's work is on its way to
// production: the change's own word and tone (lib/ship/shipNow), which it
// opens. Work with no change record says where its run or its commits are
// (lib/ship/sessionShip) and opens the deploy it names, or the Deploys page at
// its commit.
import Link from "next/link";
import { shipHref, type SessionShip } from "../../lib/ship/sessionShip";
import { useActiveT } from "../../hooks/useActiveT";
import "./ship.css";

export function SessionShipChip({ ship }: { ship: SessionShip | null }) {
  return ship ? <ShipWord ship={ship} /> : null;
}

/** One stands on every card of the list, so its language comes from the active locale: a store read here is a listener a row. */
function ShipWord({ ship }: { ship: SessionShip }) {
  const t = useActiveT();
  const words = ship.now ? t(ship.now.word) : ship.words;
  const tone = ship.now?.tone ?? ship.tone;
  // The words are their own flex item: an ellipsis needs a box that can shrink below its text, which the chip's anonymous text is not.
  const body = <><i aria-hidden /><span className="ssc-words">{words}</span></>;
  const href = shipHref(ship);
  return href
    ? <Link href={href} className="ssc" data-tone={tone} title={words} onClick={(e) => e.stopPropagation()} data-session-ship={words}>{body}</Link>
    : <span className="ssc" data-tone={tone} title={words} data-session-ship={words}>{body}</span>;
}
