Codecast can now read an agent's reply to you, on the web, in the desktop app and on the iPhone. You choose Read aloud on the reply and it starts talking. It is off until you turn it on.

## Turning it on

The switch is **Read aloud**, under Settings, Voice. It is your own setting, so it changes nothing for the rest of your team.

![Codecast Settings open on the Voice page for a sample account, with Dictation, Read aloud turned on, and Recognize my voice in recordings](/blog/hear-a-reply/setting.webp "The Voice page in Settings. Read aloud is off until you turn it on.")

On the web and in the desktop app, point at a reply and a speaker appears with the other buttons at its top right. It is also in the menu you get by right-clicking the reply. On the phone, press and hold the reply and choose **Read aloud**.

While it reads, a small **Reading aloud** control sits above the message box with a stop button.

![A Codecast session about webhook retries. The agent's last reply is being read, and a Reading aloud control with a stop button sits above the message box](/blog/hear-a-reply/reading.webp "The reply at the bottom is being read. The control above the message box stops it.")

## What it says and what it skips

Agent replies are full of things nobody wants to hear, so the text is cleaned up before it reaches the voice:

- Code blocks are skipped.
- A table is read as its column names, for example "Table with columns Endpoint, Failed and Recovered".
- A link is read as its text.
- Commit hashes, long ids and API keys are left out when Codecast recognizes them. It goes by what they look like, so a password or an unusual key written in a sentence can still be read.
- Inline code of up to 30 characters is read. Anything longer is left out, so a sentence built around a long file path can sound cut short.

It reads the reply only. Tool calls and their output are never read.

A very long reply is read for about 7,000 characters, which is several minutes of speech, and then the voice says "The rest of this reply was not read."

## When it goes quiet

One reply plays at a time. Starting another one stops the first, in any of your Codecast windows in the same browser. It also stops when you leave the conversation, start dictating or join a huddle, and it will not start while your microphone is in use. On the phone it pauses when you leave the app.

It reads a reply when you ask for it. New replies are not read out as they arrive, and there is no pause, skip or speed control yet.

## Where the text goes

The voice comes from OpenAI. When you play a reply, our server takes the stored text, removes the parts above and sends the rest to OpenAI, which returns the audio. A password or key it did not recognize goes with it, so do not play a reply that has one in it. We do not keep the audio. Nothing is sent for replies you do not play.

End-to-end encrypted replies are never sent, and neither are replies from a team whose data we may not share with OpenAI. On the web and in the desktop app, a voice that runs on your own computer reads those instead, if the browser has one. On the phone, Codecast tells you it can't read them.

There is a daily limit for each person, which works out at roughly 200 ordinary replies. After that, on the web and in the desktop app, your computer's own voice takes over if the browser has one.

---

The screenshots show the real app with a sample team called Acme, because our own sessions are private.
