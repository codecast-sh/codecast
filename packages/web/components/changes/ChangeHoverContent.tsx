"use client";
// The hover card of a change with a record, wherever its pill is: what it changes and which change it is, then the
// whole journey with the one thing its now offers (docs/architecture/changes.md CH3). Until its own read is in, the card
// says what it is and, once it ended, how. It asks for that read itself, on the pill's own subscription, so a row that
// reads nothing until it is pointed at has the same card.
import { useChangeCard } from "../../hooks/useChangeCard";
import { useCodeChange } from "../../hooks/useCodeChanges";
import type { Lifecycle } from "../../lib/changes/lifecycle";
import type { CodeChangeView } from "../../lib/changes/record";
import type { Stand } from "../../lib/changes/stand";
import { ChangeJourney } from "./ChangeChip";
import { ChangeRecordHead } from "./ChangeRecordHead";

export function ChangeHoverContent({ change: held, was, onOpen, stood, stand }: {
  change: CodeChangeView;
  was?: string | null;
  onOpen?: (e: React.MouseEvent) => void;
  /** The lifecycle a list drew, and what its run's signs of life say: the card says the word its row does. */
  stood?: Lifecycle;
  stand?: Stand;
}) {
  const change = useCodeChange(held.short_id).change ?? held;
  const { lifecycle: own, whole, links, writers } = useChangeCard(change);
  const lifecycle = stood && stand?.sign ? stood : own;
  const head = <ChangeRecordHead change={change} was={was} onOpen={onOpen} />;
  if (!lifecycle) return <div className="chj" data-change-unread="">{head}</div>;
  return <ChangeJourney lifecycle={lifecycle} stages={whole} links={links} writers={writers} head={head} note={change.closed_note} stand={stand} />;
}
