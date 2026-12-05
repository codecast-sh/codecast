import { runAppleScript } from "./applescript";
import type { Chat } from "./archive";

// Tapbacks. Messages.app has no scripting command for them, so this drives
// its window through System Events: open the conversation, open the Tapback
// picker with Cmd-T, press the button. Messages applies it to the last (or
// selected) message, so it cannot aim at an older one. The process needs
// Accessibility as well as Automation, and Messages comes to the front while
// it runs. Only the six standard tapbacks can be sent this way.
//
// The script is ported from openclaw/imsg (MIT, Copyright (c) 2026 Peter
// Steinberger), which hardened it against focus and navigation races on
// macOS 26 and 27.

export const REACTIONS = {
  love: "heart",
  like: "thumbsUp",
  dislike: "thumbsDown",
  laugh: "ha",
  emphasize: "exclamation",
  question: "questionMark",
} as const;

export type Reaction = keyof typeof REACTIONS;

export function isReaction(value: string): value is Reaction {
  return Object.hasOwn(REACTIONS, value);
}

export const TAPBACK = `
on requireFocus(attributeName, expectedValue)
  tell application "System Events" to tell process "Messages"
    repeat 50 times
      set focusedItem to value of attribute "AXFocusedUIElement"
      if exists attribute attributeName of focusedItem then
        if value of attribute attributeName of focusedItem is expectedValue then return
      end if
      delay 0.1
    end repeat
  end tell
  error "Messages did not focus " & expectedValue
end requireFocus

on focusSearch()
  tell application "System Events" to tell process "Messages"
    repeat 50 times
      if not frontmost then error "Messages lost focus before navigation"
      keystroke "f" using command down
      delay 0.1
      set focusedItem to value of attribute "AXFocusedUIElement"
      if subrole of focusedItem is "AXSearchField" then return
    end repeat
  end tell
  error "Messages did not focus Search"
end focusSearch

on findTapbackPicker(parentElement)
  tell application "System Events"
    if exists attribute "AXIdentifier" of parentElement then
      set elementID to value of attribute "AXIdentifier" of parentElement
      if elementID is "TapbackPickerCollectionView" then return parentElement
      if elementID is in {"TranscriptCollectionView", "CKConversationListCollectionView", "MessageEntryView"} then
        return missing value
      end if
    end if
    -- Overlays come last; avoid walking message bodies while finding the picker.
    set childGroups to groups of parentElement
    set childGroups to reverse of childGroups
    repeat with childRef in childGroups
      set found to my findTapbackPicker(contents of childRef)
      if found is not missing value then return found
    end repeat
  end tell
  return missing value
end findTapbackPicker

on run argv
  set chatGUID to item 1 of argv
  set chatURL to item 2 of argv
  set reactionButtonID to item 3 of argv

  tell application "Messages"
    activate
    set targetChat to chat id chatGUID
  end tell
  -- A stale composer must not satisfy the navigation readiness check.
  tell application "System Events" to tell process "Messages"
    repeat 50 times
      if frontmost then exit repeat
      delay 0.1
    end repeat
    if not frontmost then error "Messages is not in front"
  end tell
  my focusSearch()
  tell application "Messages" to open location chatURL
  my requireFocus("AXIdentifier", "messageBodyField")

  tell application "System Events"
    tell process "Messages"
      if not frontmost then error "Messages lost focus before opening Tapback"
      set mainWindow to value of attribute "AXFocusedWindow"
      if subrole of mainWindow is not "AXStandardWindow" then error "Messages has a dialog open"
      keystroke "t" using command down
      set picker to missing value
      repeat 3 times
        delay 0.2
        set picker to my findTapbackPicker(mainWindow)
        if picker is not missing value then exit repeat
      end repeat
      if picker is missing value then error "Messages did not open the Tapback picker"
      set reactionButton to first button of picker whose value of attribute "AXIdentifier" is reactionButtonID
      if not frontmost then error "Messages lost focus before choosing Tapback"
      if not enabled of reactionButton then error "The requested Tapback is unavailable"
      click reactionButton
    end tell
  end tell
  return
end run
`;

/** Press a standard tapback on the last message of `chat`. Resolves when Messages took the click, not when it was recorded. */
export async function sendTapback(chat: Pick<Chat, "guid" | "identifier">, reaction: Reaction): Promise<void> {
  if (!chat.identifier) throw new Error("That chat has no identifier Messages can open");
  const url = `sms://open?groupid=${encodeURIComponent(chat.identifier)}`;
  await runAppleScript(TAPBACK, [chat.guid, url, REACTIONS[reaction]], 30_000);
}
