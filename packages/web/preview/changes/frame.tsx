// The gallery's inner page: the real app over the sample world, opened where the address says. ./realm runs first, so no
// module of the app meets the published page's empty browser; everything else loads after it.
import { onSamplePath, startAt } from "./realm";
import { addressOf } from "./catalogue";
import "../../app/globals.css";
import "@platform/design/fonts";
import "./fonts.css";

const address = addressOf(document.location.search);
const classes = document.documentElement.classList;
classes.add(address.mode);
if (address.look !== "classic") classes.add(`${address.look}-style`);
const vars = (window as any).__ccDefaultColorTheme?.[address.mode] ?? {};
for (const [name, value] of Object.entries(vars)) document.documentElement.style.setProperty(name, String(value));
document.documentElement.setAttribute("data-theme-vars", Object.keys(vars).join(" "));

// Nobody is asked for this browser's microphone by a sample (lib/deviceSetup).
localStorage.setItem("codecast.deviceSetup.v1", "1");

const { answersFor, pathOf, seedSamples } = await import("./world");
const home = pathOf(address.view);
startAt(address.at ?? home);
const { signInToAcme } = await import("../../lib/docsShots/signIn");
const answers = address.view.server === "busy" ? (await import("./busy")).busyAnswers() : answersFor(address.view.server);
await signInToAcme(answers, { theme: address.mode, style: address.look });
const { useInboxStore } = await import("../../store/inboxStore");
seedSamples(useInboxStore.getState());
const { mountSample } = await import("./mount");
mountSample();
onSamplePath((path) => parent.postMessage({ sample: "at", at: path === home ? null : path }, "*"));
if (!address.at) (await import("./steps")).run(address.view.steps ?? []);
