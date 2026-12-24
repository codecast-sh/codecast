# Huddle transcription worker

The worker subscribes to microphone tracks in LiveKit. Each completed speech turn goes to the existing Convex transcription service as mono PCM in a WAV file. The worker keeps audio in memory. It needs no OpenAI key, LiveKit signing secret, database access or recording bucket.

Build with the repository root as the context and `infra/call-scribe/Dockerfile` as the Dockerfile. The process needs Node 22.22 or newer, outbound access to LiveKit, and two environment variables.

* `CONVEX_SITE_URL` is the HTTPS origin serving Convex HTTP actions.
* `CALL_SCRIBE_SECRET` is a dedicated random secret shared only with the matching Convex backend. Use the secret store. This grants access to active huddle audio.

The backend uses its existing LiveKit and OpenAI settings. Leave the shared secret unset on Convex until the worker is running. Setting it enables server ownership on eligible DM and channel huddles. Removing it stops new assignments, rejects the worker's next request and lets outstanding reservations expire. Callers can take over when the 12-second lease expires. In a running call, turning transcription off revokes the assignment immediately.

Every poll renews the lease. When the worker gives a call up, a client may take over at once, and for 60 seconds the worker keeps delivering what it had captured, including the sentence being spoken. Its log says why it gave up. Switching transcription off or ending the call discards those words instead. Speakers' turns are sent in parallel, and each speaker's own turns stay in order.

A deploy sends SIGTERM and the worker hands its calls over the same way. The service variable `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=60` gives it time for that; Railway's default is none. Deploy the backend before the worker.

Merging does not deploy the worker. Once the change is on main and the backend is live, upload only its files, since `railway up` inside the checkout sends the whole repo. The service variable `RAILWAY_DOCKERFILE_PATH=infra/call-scribe/Dockerfile` tells Railway how to build them. Deploy while no huddle is running when you can.

```bash
dir=$(mktemp -d)
git archive origin/main infra/call-scribe packages/shared/contracts/asrEndpointer.ts | tar x -C "$dir"
cd "$dir" && railway up -p <project> -e production -s call-scribe -d
```

Check with two test users on different microphones. Confirm a single live transcript, both speakers, matching playback times, and no words during an opt-out. Stop the worker and verify a client resumes on the same call. A gap of a few seconds during connection or takeover is possible. A job is keyed by its reservation id so stale results cannot enter the next run.

For local checks, run `node --experimental-strip-types --test infra/call-scribe/*.test.mjs` from the root and `bun test convex/callScribe.test.ts convex/callRecordings.test.ts convex/calls.transcribeStop.test.ts` from packages/convex.
