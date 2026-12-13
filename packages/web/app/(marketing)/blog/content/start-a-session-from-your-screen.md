A lot of the sessions we start begin with something on the screen. A layout that broke, an error in a dialog, a chart that looks wrong, a flow that misbehaves only when you click through it. The usual routine is to take a screenshot, find it on the desktop, open Codecast, start a session, drag the file in and then write the prompt. Two changes in the last week shorten that. On the Mac desktop app, one shortcut frames a part of the screen and opens a new session with the picture already attached. And a screen recording can now go into a new session's composer, before the session exists, so an agent can watch the problem you just recorded.

## A shortcut that turns a screenshot into a session

Open **Settings**, then **Desktop**, and scroll to **Keyboard shortcuts**. The row is called **New Session from Screenshot**. It ships with no key, because a global shortcut is taken away from every other app on the Mac and we did not want to take one without asking. Click **Not set** and press the chord you want.

![The Keyboard shortcuts section of Codecast's desktop Settings: New Session on Control Shift N, New Session from Screenshot showing Not set, Toggle Main Window on Command Option Space and Quick Command Palette on Control Option Space](/blog/start-a-session-from-your-screen/shortcut-setting.png "Settings, Desktop, Keyboard shortcuts in the desktop app on our Mac. New Session from Screenshot starts out unbound.")

Press it from any app and macOS's own region picker comes up, the same crosshair you get from the system's screenshot keys. Drag over the part of the screen you want. The compose popup opens on a new session with that picture attached, so you type what you want done and send. Press `kbd:Esc` in the picker and nothing opens.

If you would rather not bind a key, the Codecast item in the menu bar has the same thing as **New Session from Screenshot**, next to **New Quick Session**.

One detail if your chord uses `kbd:Control`. In the macOS picker, holding Control while you finish the drag copies the picture to the clipboard instead of handing it back. If Control is still down when you let go of the mouse, the picture goes to your clipboard and no popup opens. Let go of the keys before you drag.

The picker is the system's own (it is `screencapture -i` underneath), so Codecast has no capture code of its own here. That is also why this is macOS only. The desktop app runs on macOS today, and Settings shows the row only where the app can run it.

### The workspace it opens in

When you press the shortcut, the app also notes the name of the app that was in front. With the Modern interface style and its **Experimental** switch on (both under **Appearance** in **Settings**, **General**), the new-session composer has a row of workspaces to start in, and it uses that name as a hint: if exactly one workspace or repository matches the front app's name, the row opens on it, marked with a small sparkle that reads *Matched from your prompt or screenshot*. A workspace named in your prompt wins over the hint, and picking one yourself wins over both. With Experimental off there is no start row and the session starts where a new session normally does.

## A screen recording in a new session

Some problems need more than one frame: a menu that flickers, a drag that drops in the wrong place, a page that loads in the wrong order. For those, record the screen (on a Mac, `kbd:⌘` `kbd:⇧` `kbd:5` makes a `.mov`) and drop or paste the file into the composer while you talk through what you see.

Codecast already took recordings in a running session. In a new session it refused them, with a toast saying a recording could be sent once the session had started. On the new-session page that moment never comes before you send, because the first message is what creates the session. So the recording had to wait for a second message, which is exactly when you least want to stop and attach it again.

Now the composer takes it straight away. The recording starts uploading as soon as you drop it, and shows up as a card with its length:

![A new session's composer in Codecast with a Screen recording card showing 0:12 above the empty message box](/blog/start-a-session-from-your-screen/recording-in-composer.png "A 12 second recording pasted into a new session's composer on codecast.sh, the same page the desktop app's window loads. We made the clip from pages of our own site for this capture and took it off again without sending.")

When you send, the server ties the recording to the session your message just created. It does that once, and only for the person who recorded it: a teammate whose message names your recording binds nothing, and a recording already tied to a session never moves to another.

### What the agent gets

The agent does not get a video file to guess at. Codecast transcribes what you said in the recording, and the Codecast daemon on the machine where the agent runs cuts a still frame from the video at the moment of each line. The message the agent reads is your words, each line with its time in the video and a picture of your screen as you said it. With more lines than it has room for (12 frames), it keeps the lines where you pointed at something (*this*, *here*, *look*) and spreads the rest across the recording. The agent can cut a frame at any other moment itself with `cast call snap`.

So talk while you record. A recording with no sound still goes through, but the agent then gets the screen at the start and has to ask for any other moment, with no words to tell it where to look.

Two limits. A recording needs an agent on one of your machines, since the frames are cut there; Cast, the assistant that runs on Codecast's servers, says *This agent can't watch screen recordings* when you try. And the message reaches the agent once your words are transcribed; if that takes more than three minutes, it goes with what is ready.

## Trying it

Update the desktop app to 1.1.139 or later, bind **New Session from Screenshot** in **Settings**, **Desktop**, and press it over the next thing on your screen you want an agent to look at. For a recording, open a new session in the app or on codecast.sh, drop the file in, and say what you want before you send.
