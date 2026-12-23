// The question a person recording answers before a recording starts where the
// people in it cannot be told any other way (sd-7532): a meeting in a room,
// and a Slack huddle codecast cannot post in. Shared by the web and the phone,
// so it imports nothing.
export const ROOM_ASK = "Does everyone in the room know you're recording?";
export const HUDDLE_ASK = "Does everyone in the huddle know you're recording?";
export const ASK_YES = "Yes, record";

/** On a running recording whose huddle notice did not post. */
export const HUDDLE_UNTOLD = "The huddle wasn't told you're recording. Tell them, or stop.";

