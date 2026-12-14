// ct-110632: on a machine without tmux, a Claude start that names no backend
// must not land on the tmux default, which can only fail ("tmux is not
// installed"). The SDK backend needs no tmux, so the unchosen default falls to
// it there; with tmux installed the default stays tmux.
//
// "tmux is missing" is told both ways a fix might read it: the tmux module's
// hasTmux(), and an explicit availability argument.
import { expect, mock, test } from "bun:test";
import * as realTmux from "../tmux.js";

let tmuxPresent = true;
mock.module("../tmux.js", () => ({ ...realTmux, hasTmux: () => tmuxPresent }));

const { chooseClaudeBackend } = await import("./select.js");
const choose = chooseClaudeBackend as (...args: unknown[]) => string;

test("with tmux missing, a start nobody chose a backend for runs on the SDK backend", () => {
  tmuxPresent = false;
  expect(choose(undefined, {}, undefined, { hasTmux: false })).toBe("sdk");
});

test("with tmux installed, the unchosen default stays tmux", () => {
  tmuxPresent = true;
  expect(choose(undefined, {}, undefined, { hasTmux: true })).toBe("tmux");
});
