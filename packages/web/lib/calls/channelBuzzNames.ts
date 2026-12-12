// The channel buzz line with names from the roster, for both apps: the start
// dialog on web and the confirm on the phone say the same thing about the
// same people. Relative imports only: the phone's bundle reaches this file.
import { channelBuzzLine, type ChannelBuzz } from "@codecast/shared/contracts";
import { memberDisplayName } from "../liveEntities";
import { firstName } from "../../components/calls/speakers";

export function channelBuzzLineFor(
  buzz: ChannelBuzz,
  viewerId: string | null | undefined,
  roster: readonly any[],
): string {
  return channelBuzzLine(buzz, viewerId, (id) => {
    const m = roster.find((t) => String(t?._id) === id);
    return m ? firstName(memberDisplayName(m)) : "a teammate";
  });
}
