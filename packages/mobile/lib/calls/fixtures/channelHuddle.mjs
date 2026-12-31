import assert from "node:assert/strict";
import { mock } from "bun:test";

process.exitCode = 1;
const starts = [];
const joins = [];
const routes = [];
const alerts = [];
let occupied = false;
let callFeed = { answered: true, caughtUp: true };
mock.module("react-native", () => ({ TouchableOpacity: "button", StyleSheet: { create: (styles) => styles } }));
mock.module("@/lib/popups", () => ({ appAlert: (...args) => alerts.push(args) }));
mock.module("expo-router", () => ({ useRouter: () => ({ push: (route) => routes.push(route) }) }));
mock.module("expo-haptics", () => ({ ImpactFeedbackStyle: { Medium: "medium" }, impactAsync: async () => {} }));
mock.module("@expo/vector-icons", () => ({ Ionicons: "icon" }));
// The button reads call config and live rooms off the store the sync bridge feeds.
mock.module("@codecast/web/store/inboxStore", () => ({
  useInboxStore: (select) => select({
    callConfig: { enabled: true, teams: ["team"] },
    currentUser: { _id: "me" },
    callFeed,
    liveRooms: occupied ? [{ room_key: "channel:design", members: [{}] }] : [],
  }),
}));
mock.module("@/components/Themed", () => ({ Text: "span" }));
mock.module("@/constants/Theme", () => ({ Theme: {}, useTheme: () => ({}), themedStyles: (fn) => fn({}) }));
mock.module("@/lib/calls/callManager", () => ({ startHuddle: async (opts) => { starts.push(opts); }, joinCall: async (room) => { joins.push(room); } }));
const { HuddleButton } = await import("../../../components/calls/SessionHuddleButton");
// A channel's buzz: the viewer plus `others` teammates.
const buzz = (others, wholeTeam = false) => ({ memberIds: ["me", ...Array.from({ length: others }, (_, i) => `u${i}`)], wholeTeam });
const button = (channelBuzz) => HuddleButton({ roomKey: "channel:design", teamId: "team", channelBuzz, anchorTitle: "#design" });
// Six others is under the warning size: start and ring at once.
button(buzz(6)).props.onPress();
assert.equal(starts.length, 1);
assert.equal(starts[0].ringChannel, true);
assert.deepEqual(routes, ["/call"]);
// Seven others asks first, names who, and Cancel does nothing.
button(buzz(7)).props.onPress();
assert.equal(starts.length, 1);
assert.equal(routes.length, 1);
assert.equal(alerts[0][0], "Buzz everyone in #design?");
assert.match(alerts[0][1], /^Buzzes .* and 1 more$/);
assert.equal(alerts[0][2][0].style, "cancel");
assert.equal(alerts[0][2][0].onPress, undefined);
alerts[0][2][1].onPress();
assert.equal(starts.length, 2);
assert.equal(routes.length, 2);
// A public channel rings the whole team, so even a small one asks.
button(buzz(2, true)).props.onPress();
assert.equal(starts.length, 2);
assert.equal(alerts[1][0], "Buzz the whole team?");
assert.match(alerts[1][1], /^Buzzes the whole team: /);
// Until the roster has loaded there is nobody to name, so the press waits.
assert.equal(button().props.disabled, true);
// A lost connection is said on the button in words, and nothing starts.
callFeed = { answered: true, caughtUp: false };
assert.equal(button(buzz(6)).props.disabled, true);
assert.match(JSON.stringify(button(buzz(6))), /Reconnecting"/);
callFeed = { answered: true, caughtUp: true };
assert.equal(button(buzz(6)).props.disabled, false);
occupied = true;
button(buzz(7)).props.onPress();
assert.deepEqual(joins, ["channel:design"]);
assert.equal(starts.length, 2);
assert.equal(alerts.length, 2);
process.exitCode = 0;
