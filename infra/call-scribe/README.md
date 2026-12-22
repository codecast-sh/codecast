# Huddle transcription worker

The worker subscribes to microphone tracks in LiveKit. Each completed speech turn goes to the existing Convex transcription service as mono PCM in a WAV file. The worker keeps audio in memory. It needs no OpenAI key, LiveKit signing secret, database access or recording bucket.

Build with the repository root as the context and `infra/call-scribe/Dockerfile` as the Dockerfile. The process needs Node 22.22 or newer, outbound access to LiveKit, and two environment variables.

* `CONVEX_SITE_URL` is the HTTPS origin serving Convex HTTP actions.
* `CALL_SCRIBE_SECRET` is a dedicated random secret shared only with the matching Convex backend. Use the secret store. This grants access to active huddle audio.

The backend uses its existing LiveKit and OpenAI settings. Leave the shared secret unset on Convex until the worker is running. Setting it enables server ownership on eligible DM and channel huddles. Removing it stops new assignments, rejects the worker's next request and lets outstanding reservations expire. Callers can take over when the 12-second lease expires. In a running call, turning transcription off revokes the assignment immediately.

Check with two test users on different microphones. Confirm a single live transcript, both speakers, matching playback times, and no words during an opt-out. Stop the worker and verify a client resumes on the same call. A gap during connection or takeover is possible. A job is keyed by its reservation id so stale results cannot enter the next run.

For local checks, run `node --test infra/call-scribe/turns.test.mjs` from the root and `bun test convex/callScribe.test.ts convex/callRecordings.test.ts convex/calls.transcribeStop.test.ts` from packages/convex.
