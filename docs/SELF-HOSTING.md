# Self-Hosting Codecast

This guide walks through setting up a complete self-hosted Codecast instance from scratch. The hosted version at [codecast.sh](https://codecast.sh) handles all of this for you.

**Time estimate:** ~1 hour for the core setup (Convex + web + CLI), longer if you want mobile/desktop apps.

## Architecture

![Self-hosted topology: a Railway project with Caddy, the Convex backend, its dashboard and Postgres; the web server on Railway; each user's cast daemon and the desktop and mobile apps all talk to Convex through the Caddy proxy](diagrams/self-hosting-topology.svg)

| Component | Purpose | Required |
|-----------|---------|----------|
| Convex Backend | Real-time database, auth, serverless functions | Yes |
| Web Dashboard | React SPA + SSR server | Yes |
| CLI Daemon | Watches agent sessions, syncs to Convex | Yes (per user) |
| Desktop App | Native macOS wrapper with global shortcuts | Optional |
| Mobile App | iOS app for monitoring on the go | Optional |

## Prerequisites

- [Bun](https://bun.sh) 1.4+ (package manager and runtime; the repo pins `bun@1.4.4`)
- [Railway](https://railway.app) account (or another hosting platform)
- A domain name (e.g., `codecast.yourdomain.com`)
- [Resend](https://resend.com) account (optional, needed for password reset emails, see Step 3)

---

## Step 1: Deploy Convex Backend

Codecast uses self-hosted Convex for its real-time database. The setup runs four services on Railway. To run them on one machine with Docker Compose instead, see [One host with Docker Compose](#one-host-with-docker-compose). Steps 1e to 1h apply to both.

### 1a. Create the Railway project

Click the one-click deploy template:

**https://railway.com/deploy/convex-w-reverse-proxy**

This creates a Railway project with four services:

| Service | Port | Purpose |
|---------|------|---------|
| `caddy-proxy` | 80 (public) | HTTPS reverse proxy, single entry point |
| `convex-backend` | 3210 + 3211 (internal) | Database engine + HTTP actions |
| `convex-dashboard` | 6791 (internal) | Admin dashboard UI |
| `postgres` | 5432 (internal) | PostgreSQL storage |

### 1b. Replace the reverse proxy

The default Caddy proxy only routes `/.well-known/*` and `/api/auth/*`. Codecast also needs `/api/github-app/*`, `/api/webhooks/*`, `/api/public/*`, `/cli/*`, `/calls/scribe` and `/calls/face` routed to HTTP actions.

Build and push the custom proxy from the repo:

```bash
cd infra/convex-proxy
docker build -t your-registry/codecast-convex-proxy .
docker push your-registry/codecast-convex-proxy
```

Then update the Railway Caddy service to use your image. The custom Caddyfile routes:

| Path | Destination | Purpose |
|------|-------------|---------|
| `/.well-known/*` | HTTP actions (3210, under `/http`) | JWKS for JWT validation |
| `/api/auth/*` | HTTP actions (3210, under `/http`) | OAuth callbacks |
| `/api/github-app/*` | HTTP actions (3210, under `/http`) | GitHub App install/callback |
| `/api/webhooks/*` | HTTP actions (3210, under `/http`) | GitHub, Linear, Slack and Sentry webhooks; OAuth connector callbacks |
| `/api/public/*` | HTTP actions (3210, under `/http`) | Public repository pages read without an account |
| `/calls/scribe` and `/calls/face` | HTTP actions (3210, under `/http`) | Huddle transcription and voice agent requests |
| `/cli/*` | HTTP actions (3210, under `/http`) | Every CLI and daemon endpoint (auth exchange, sync, search, tasks) |
| `/api/storage/*` | Backend (3210) | Stored files, served with a long-lived public `Cache-Control` |
| Everything else | Backend (3210) | Queries, mutations, subscriptions, the deploy API |

Everything goes to the backend's port 3210. The proxy adds the `/http` prefix to HTTP action paths, the same route production uses (`infra/convex-host/Caddyfile`). Port 3211 serves HTTP actions too, but through the backend's built-in proxy, which forwards them to 3210 four at a time, so under load every CLI command, webhook and sign-in waits in its queue.

The proxy reads one upstream, `CONVEX_BACKEND_UPSTREAM` (the backend's port 3210). Set it on the Caddy service. Earlier versions of this proxy also read `CONVEX_SITE_UPSTREAM`, which can now be removed.

The `/api/storage/*` rule replaces the backend's `private` Cache-Control with `public, max-age=31536000, immutable`, so a CDN or shared cache can keep one copy of each stored file. It is optional. On a private instance with no CDN in front, you can delete that block from the `Caddyfile` and the backend's own header applies.

### 1c. Get the admin key

After the first deployment, check the `convex-backend` deploy logs for a line like:

```
Admin key: codecast|0197af29e398027e9d7f...
```

Copy this key; every Convex CLI command needs it.

### 1d. Add a custom domain

On the Railway `caddy-proxy` service:
1. Add a custom domain: `convex.yourdomain.com`
2. Create a CNAME DNS record: `convex.yourdomain.com` -> `<railway-assigned-domain>`

### 1e. Set backend environment variables

On the Railway `convex-backend` service, add these environment variables:

```bash
# Tell the backend its own URL
CONVEX_CLOUD_ORIGIN=https://convex.yourdomain.com
CONVEX_SITE_ORIGIN=https://convex.yourdomain.com

# Raise the transaction limits
TRANSACTION_MAX_READ_SIZE_ROWS=128000
TRANSACTION_MAX_READ_SIZE_BYTES=104857600
DATABASE_UDF_USER_TIMEOUT_SECONDS=3
```

Codecast's functions need the raised limits. Under the upstream defaults (32,000 rows and 16 MB read per transaction, 1 second of JavaScript time per query or mutation) the backend boots cleanly and specific queries fail later, at runtime. These are the values codecast.sh runs with, from `infra/convex-host/.env.example`.

### 1f. Deploy Convex functions

```bash
cd packages/convex
cp .env.example .env.local
```

Edit `.env.local`:
```bash
CONVEX_SELF_HOSTED_URL=https://convex.yourdomain.com
CONVEX_SELF_HOSTED_ADMIN_KEY=codecast|your-admin-key-from-step-1c
```

Deploy:
```bash
packages/convex/deploy.sh
```

Always deploy through `deploy.sh`, never a raw `npx convex deploy`. A deploy pushes the whole `convex/` tree as one snapshot, so a push from a checkout that is behind your `origin/main` deletes every newer function from the deployment. `deploy.sh` fetches origin and refuses such a tree, serializes overlapping deploys, and moves a repo-root `.env.local` with a `CONVEX_DEPLOYMENT=` pointer aside so it cannot redirect the CLI.

### 1g. Set application environment variables

These are set on the Convex deployment (not the Railway service), either via `npx convex env set` or the Convex dashboard:

```bash
# Required
npx convex env set SITE_URL "https://yourdomain.com"

# Email for password reset, invites and account notices (optional, see Step 3)
npx convex env set RESEND_API_KEY "re_your_resend_key"

# Required for GitHub login
npx convex env set AUTH_GITHUB_ID "your_github_oauth_client_id"
npx convex env set AUTH_GITHUB_SECRET "your_github_oauth_client_secret"

# Required for Apple login (optional provider)
npx convex env set AUTH_APPLE_ID "your_apple_client_id"
npx convex env set AUTH_APPLE_SECRET "your_apple_jwt_secret"

# AI features (optional but recommended)
npx convex env set ANTHROPIC_API_KEY "sk-ant-..."

# Embeddings for grouping findings (optional)
npx convex env set OPENAI_API_KEY "sk-..."

# GitHub App for PR integration (optional, see Step 7)
npx convex env set GITHUB_APP_ID "123456"
npx convex env set GITHUB_APP_PRIVATE_KEY "base64-encoded-pem"
npx convex env set GITHUB_APP_WEBHOOK_SECRET "your-webhook-secret"

# Claude accounts your line hosts are never moved onto: addresses separated by
# commas, or "none". Needed only when cloud hosts run line work: until it is
# set, each of them keeps the account it already runs.
npx convex env set LINE_HOST_REFUSED_EMAILS "none"
```

Sign-in also needs a key pair. `@convex-dev/auth` signs session tokens with `JWT_PRIVATE_KEY` and publishes the matching public key from `JWKS` at `/.well-known/jwks.json`, and without the private key every sign-in fails. Generate the pair once and set both (the local test stack does the same in `packages/web/scripts/rig/stack.mjs`):

```bash
cd packages/convex
keys=$(mktemp -d)
KEYS="$keys" bun -e '
const { generateKeyPairSync } = require("node:crypto");
const { writeFileSync } = require("node:fs");
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
writeFileSync(`${process.env.KEYS}/jwt_private_key.txt`, privateKey.export({ type: "pkcs8", format: "pem" }).toString().trimEnd().replace(/\n/g, " "));
writeFileSync(`${process.env.KEYS}/jwks.json`, JSON.stringify({ keys: [{ use: "sig", ...publicKey.export({ format: "jwk" }) }] }));
'
npx convex env set JWT_PRIVATE_KEY --from-file "$keys/jwt_private_key.txt"
npx convex env set JWKS --from-file "$keys/jwks.json"
rm -r "$keys"
```

Convex keeps these settings in your database, so a copy of it holds the private key. To sign with an AWS KMS key instead, follow [vault.md](architecture/vault.md#moving-to-the-key-service). Without AWS nothing changes: leave `SIGN_IN_KEY_SOURCE` unset.

`npx @convex-dev/auth` can generate the same pair, but it also walks through project setup this repo already has.

### 1h. Set up admin access

After creating your account, grant yourself admin:

```bash
npx convex run migrations:setStaff '{"email": "you@yourdomain.com", "staff": true}'
```

This enables the admin dashboard (daemon logs, user management, system commands). `setStaff` is an internal mutation, so it runs only with the admin key in `packages/convex/.env.local`.

### One host with Docker Compose

Instead of Railway, you can run the backend on a single machine with the compose setup codecast.sh itself runs on, in `infra/convex-host`: the backend and dashboard images pinned by digest, a Caddy service whose `Caddyfile` routes HTTP actions under `/http` on port 3210 as in Step 1b, and an `.env.example` with the backend settings production depends on. The files describe that machine, and `infra/convex-host/README.md` records where the live host differs from them. Adapt them before use:

- Postgres is not in this compose file. Production runs it as its own compose project (`infra/host/postgres`), which also creates the external `codecast` docker network the backend joins. Run Postgres on that network as `postgres`, or change `POSTGRES_URL` to point at yours.
- The `Caddyfile` serves `convex.codecast.sh` and gets its certificate through a Cloudflare DNS challenge, which is why `caddy.Dockerfile` builds Caddy with the Cloudflare module and the compose `caddy` service reads a Cloudflare token file. Put your own hostname in it. With DNS elsewhere, drop the `acme_dns` line, the custom build and the token file, and the stock `caddy:2` image gets a certificate on its own once your DNS points at the machine.
- The backend's `mem_limit` and the concurrency values in `.env.example` were set for a much larger machine than most (production has 192 vCPUs and 1,536 GB of RAM today). Lower them to fit yours.
- Copy `.env.example` to `.env`, then replace the codecast.sh origins and the placeholders. A new instance needs its own `INSTANCE_SECRET` (`openssl rand -hex 32`). Keep the transaction limits from Step 1e.

Once the backend runs, `docker compose exec backend ./generate_admin_key.sh` prints the admin key ([Convex's self-hosting guide](https://github.com/get-convex/convex-backend/tree/main/self-hosted) has the details). Steps 1e to 1h then apply as written, with 1e's variables going into `.env`.

### Disk space the backend never frees

The self-hosted backend never deletes a stored blob from disk. Bytes stay behind for every file `ctx.storage.delete` removes, every search segment a compaction replaces and every source package a deploy replaces. On codecast.sh's host that came to 459 GB by November 2026.

`infra/convex-host/storage-gc.py` lists blobs that nothing references any more and that are older than 7 days. It only reports unless given `--quarantine <dir>` (moves them aside) or `--delete`, and it reads the references again right before removing anything. It assumes the compose layout (blobs under `/srv/convex/data/storage`, Postgres in a container named `postgres` with a `codecast` database), so adjust those paths and names for another setup.

---

## Step 2: Deploy Web Dashboard

The web app is a Vite + React SPA served by a small Hono server (`packages/web/server/index.ts`).

### 2a. Configure environment

```bash
cd packages/web
cp .env.example .env.local
```

Edit `.env.local`:
```bash
VITE_CONVEX_URL=https://convex.yourdomain.com
PORT=3000
```

### 2b. Build and run locally

```bash
bun install
bun run build
bun run start
```

The server runs on port 3000. It serves the SPA with server-side meta tags for link previews and bot crawlers.

### 2c. Deploy to Railway

Create a new Railway service from your repo. Railway will auto-detect the build:

**Build command:**
```bash
bun install --frozen-lockfile && cd packages/web && bun run build
```

**Start command:**
```bash
cd packages/web && bun run start
```

Or use the `Procfile` at the repo root which already defines:
```
web: cd packages/web && bun run start
```

Add a custom domain (e.g., `yourdomain.com`) to this service.

### 2d. Verify

Visit `https://yourdomain.com`. You should see the login page. Create an account with email/password or GitHub OAuth.

---

## Step 3: Authentication Setup

Codecast supports three auth providers. Email + password works out of the box, and Resend delivers its emails. GitHub and Apple are optional. The provider setup is shared code in `@platform/auth/convex` (vendored under `platform/packages/`); `packages/convex/convex/auth.ts` holds only codecast's settings.

### Email + Password (with Resend)

1. Create a [Resend](https://resend.com) account
2. Add and verify your sending domain (e.g., `yourdomain.com`)
3. Create an API key
4. Set `RESEND_API_KEY` on your Convex deployment, to a key with Sending access: codecast never reads mail back

Resend is optional. Without `RESEND_API_KEY`, password sign-up and sign-in still work, and each email is skipped with a warning in the function logs. Password reset then cannot work, because its code only travels by email, and neither can email verification at sign-up (off unless `AUTH_EMAIL_VERIFICATION=1`). Team invites, the welcome email and account notices are skipped too.

**Important:** Every email (sign-in codes, password reset, welcome) is sent from the codecast brand's sender address: `packages/convex/convex/emails/send.ts` builds it with `senderAddress(BRAND)` from `@platform/email`, with `BRAND` defined in `emails/render.ts`. Point that brand at a domain you have verified in Resend, or sends will fail.

### GitHub OAuth

1. Go to [GitHub Developer Settings](https://github.com/settings/developers) > OAuth Apps > New OAuth App
2. Set:
   - **Homepage URL:** `https://yourdomain.com`
   - **Authorization callback URLs:** register both `https://convex.yourdomain.com/api/auth/callback/github` and `https://convex.yourdomain.com/api/auth/callback/github/connect`
3. Copy the Client ID and generate a Client Secret
4. Set the env vars:
   ```bash
   npx convex env set AUTH_GITHUB_ID "Ov23li..."
   npx convex env set AUTH_GITHUB_SECRET "0775239..."
   ```

**Note:** The callback URL points to your **Convex** domain (not the web app), because `@convex-dev/auth` handles the OAuth flow via HTTP actions.

**Scopes requested at sign-in:** `read:user user:email`, the basic profile. Repo and org access come from a separate connect step that asks for `repo read:org` when a person turns on a feature that needs it (PR comments and reviews as themselves, org sync, clones as themselves). It uses the same OAuth App, and its callback is `https://convex.yourdomain.com/api/auth/callback/github/connect`. GitHub only matches a subdirectory of a callback URL on apps that have wildcard matching on, which older apps do and a new OAuth App does not, so register the connect URL as well as the sign-in one. Without it, sign-in works but "Allow repo access" is rejected for a redirect mismatch and nobody gets repo access.

**It must be an OAuth App, not a GitHub App.** A GitHub App's user tokens carry no scopes, and codecast records the scopes GitHub grants with each token to decide what it may do.

### Apple Sign-In (optional)

1. Register an App ID with Sign In with Apple capability in the [Apple Developer Console](https://developer.apple.com/account/resources/identifiers/list)
2. Create a Services ID (this is your `AUTH_APPLE_ID`)
3. Generate a private key for Sign In with Apple
4. Create a JWT client secret using the key (Apple requires a signed JWT, not a raw secret)
5. Set the env vars:
   ```bash
   npx convex env set AUTH_APPLE_ID "com.yourdomain.auth"
   npx convex env set AUTH_APPLE_SECRET "eyJhbGciOi..."
   ```

**Gotcha:** Apple Sign-In does not work on `localhost`. You must test against a deployed instance.

The iOS app's native Apple sign-in is a separate path: its token is issued for the app's bundle id, set as `appleNative.audience` in `auth.ts` (`com.ashotp.codecast`). Change it to your own bundle id if you build the mobile app.

---

## Step 4: CLI Setup

The CLI daemon watches local agent session files and syncs them to your Convex backend.

### Run from source

```bash
bun install
bun run packages/cli/src/main.ts --version
```

### Build standalone binary

```bash
cd packages/cli
bun run build:binary
# Produces: packages/cli/codecast (single-file executable)
```

### Install and configure

```bash
# Copy the binary
cp packages/cli/codecast ~/.local/bin/codecast
ln -sf ~/.local/bin/codecast ~/.local/bin/cast

# Point the CLI at your instance (writes ~/.codecast/config.json)
cast config convex_url https://convex.yourdomain.com
cast config web_url https://yourdomain.com

# Authenticate (opens the browser)
cast auth

# Start the daemon, and start it on every login
cast start
cast setup
```

Set `web_url` to the exact address you open the web app at, and use https. The pages that read this machine's disk (Notes and Memory) and the terminal panel ask the local daemon directly, and it answers only codecast.sh, localhost and that address.

### Distribute to your team

To distribute pre-built binaries like the hosted version:

1. Set up an S3-compatible bucket (Cloudflare R2, AWS S3, MinIO)
2. Create a `.env.deploy` in `packages/cli/`:
   ```bash
   AWS_ACCESS_KEY_ID=your-key
   AWS_SECRET_ACCESS_KEY=your-secret
   R2_ENDPOINT=https://your-account.r2.cloudflarestorage.com
   ```
3. Build and upload all platform binaries:
   ```bash
   cd packages/cli
   ./scripts/deploy.sh
   ```

This builds binaries for all 5 targets (macOS arm64/x64, Linux arm64/x64, Windows x64), uploads them to your bucket, and generates a `latest.json` manifest with SHA256 checksums. Its R2 bucket name (`codecast`) is set in the script. The hosted version cuts releases from CI instead (`.github/workflows/cut-cli-release.yml`), which signs the macOS binaries with a Developer ID certificate held in repo secrets; adapt that workflow if you want signed binaries.

4. Point `DOWNLOAD_HOST` in `packages/web/public/install.sh` at your bucket's public URL. The Windows installer (`install.ps1`) installs inside WSL by fetching `https://codecast.sh/install`; change that URL to your web app's.

### Supported agents

Claude Code, Codex, Cursor, Gemini, OpenCode, pi, Grok and Muse Spark all sync, plus the Cursor and Codex cloud agents. The [README's agent matrix](../README.md#supported-agents) lists each one's history location and what it supports.

---

## Step 5: Desktop App (Optional)

The desktop app is an Electron shell that loads your web dashboard with native OS integration (global keyboard shortcuts, notifications, auto-update).

### Use the released app with your server

You don't need your own build to use the desktop app with a self-hosted server. In the app menu, choose Codecast > Server > Add Server and enter your web app's address (`https://yourdomain.com`). A dialog names the address and asks you to confirm, since that site gets the same native access the app gives codecast.sh. The app then relaunches on your server.

Codecast > Server lists codecast.sh and every server you have confirmed, and the one in use is marked. Pick another to switch: the app asks once and relaunches on it. Switching never signs you out. Each server keeps its own sign-in, access headers and certificate on this computer, and none of them is ever sent to another server. Only a server you added through Add Server can be picked, so a new address always asks for the confirmation above. Codecast > Server > Remove Server signs you out of that one server on this computer, forgets its access headers and certificate, and leaves the others as they are. That takes its stored data and its own cookies, including ones set for exactly its host, such as an access proxy's. A cookie for a parent domain stays (a company sign-in shared by several sites), and so does anything codecast.sh or another of your servers on the same host still uses. Removing the server that is loaded restarts the app on codecast.sh, and the clearing finishes as it starts, before any window opens. If it cannot finish, the app says so, or tries again at the next start. Adding or switching to a server first finishes any clearing still waiting for it, so it starts clean and a later start never wipes the sign-in you just made. If that clearing fails, the app says so and does not switch. A waiting clear also leaves alone any server you have listed again since, and the cookies of a host another server shares.

Only the menu can change the server: no link or web page can. `CODECAST_URL`, when set, still wins over the menu choice. If your server sits behind Cloudflare Access or Pangolin, see [Behind Cloudflare Access or Pangolin](#behind-cloudflare-access-or-pangolin) for the Access Headers menu item, and [Behind a proxy that asks for a client certificate](#behind-a-proxy-that-asks-for-a-client-certificate) for the Client Certificate one.

### Build for local use

```bash
cd packages/electron
bun install

# Unsigned build (no Apple Developer account needed)
npm run build:local

# Install to /Applications
npm run install:local
```

The app loads whatever URL is in `CODECAST_URL` (defaults to `https://codecast.sh`). The `dev` script pins it to `https://local.codecast.sh`, so run Electron directly to point it elsewhere:

```bash
CODECAST_URL=https://yourdomain.com npx electron .
```

A packaged build takes the same variable at launch; to change its built-in default, edit `PROD_URL` in `packages/electron/main.js`.

### Build for distribution

For signed + notarized builds that you can distribute to others:

1. **Apple Developer Account** ($99/year): Enroll at [developer.apple.com](https://developer.apple.com)
2. **Developer ID Application certificate**: Create in Xcode or the Apple Developer portal, install in your Keychain
3. **Notarization credentials**: Either:
   - Create a Keychain profile: `xcrun notarytool store-credentials "codecast" --apple-id you@example.com --team-id YOUR_TEAM_ID`
   - Or set env vars: `APPLE_ID`, `APPLE_PASSWORD` (app-specific password), `APPLE_TEAM_ID`

Build:
```bash
# With a keychain profile named "codecast" (what `npm run build` sets)
npm run build

# With env vars (call electron-builder directly: the build script pins the keychain profile)
APPLE_ID=you@example.com APPLE_PASSWORD=xxxx-xxxx-xxxx-xxxx APPLE_TEAM_ID=XXXXXXXXXX npx electron-builder -m
```

The hosted app releases from CI: `.github/workflows/cut-desktop-release.yml` builds, signs, notarizes and publishes on a macOS runner, dispatched by the `desktop` deploy target (`scripts/cut-desktop-release.sh`).

Output: `packages/electron/dist/Codecast-{version}-arm64.dmg`

### Auto-update

The desktop app checks `https://dl.codecast.sh/desktop` for updates on startup. To host your own update server:

1. Upload the `.zip` and `latest-mac.yml` from `dist/` to your S3 bucket under a `/desktop/` prefix
2. Update the `publish` URL in `packages/electron/package.json` to point at your bucket

---

## Step 6: Mobile App (Optional)

The mobile app is built with Expo (React Native) and distributed via EAS Build.

### Use the released app with your server

The App Store app can sign in to a self-hosted server without a build of your own. On the sign-in screen, tap Use another server, enter your Convex address (`https://convex.yourdomain.com`, the same URL as `VITE_CONVEX_URL`), and tap Check. The app contacts the server only then, and shows its host. Tap Connect to switch: the app restarts on your server, signed out, and you sign in there. Use codecast.sh on the same screen switches back.

A `codecast://server?url=https://convex.yourdomain.com` link opens the same form with the address filled in. It never connects on its own, and while you are signed in it asks you to sign out first.

Links the app copies or shares point at your server's web app, the `SITE_URL` it reports. If the screen says the server needs an update, deploy the current `packages/convex` to it.

These need codecast.sh and don't work on a custom server: universal links, native passkey sign-in (passkey actions go through your web app instead), call rings and the media.codecast.sh video player. Live Activities need the push relay described below.

To ship your own branded build instead, follow the rest of this step.

### Prerequisites

- [Expo](https://expo.dev) account (`npx eas login`)
- Apple Developer account (for iOS builds)
- Update `app.json` with your own values:
  - `owner`: your Expo account username
  - `bundleIdentifier`: your reverse-domain ID (e.g., `com.yourdomain.codecast`)
  - `projectId`: create with `npx eas init` or in the Expo dashboard

### Configure

```bash
cd packages/mobile
cp .env.example .env.local
```

Edit `.env.local`:
```bash
EXPO_PUBLIC_CONVEX_URL=https://convex.yourdomain.com
```

Or set it as an EAS environment variable for cloud builds (`.env` files are gitignored, so EAS never sees them):
```bash
npx eas env:create production --name EXPO_PUBLIC_CONVEX_URL --value "https://convex.yourdomain.com" --visibility plaintext
npx eas env:create preview --name EXPO_PUBLIC_CONVEX_URL --value "https://convex.yourdomain.com" --visibility plaintext
```

### Push notifications on a self-hosted server

Phone pushes go through Expo, and the iOS Live Activity strip goes through APNs. A deployment that serves the official app, not one you built from Step 6, can send both through codecast.sh instead: set `PUSH_RELAY_URL` to `https://convex.codecast.sh` and `PUSH_RELAY_TOKEN` to an API token of a codecast.sh account. That account must have the push relay enabled on codecast.sh's side, and the relay answers 403 until it is, so open an issue on codecast-sh/codecast to ask for it. Relayed pushes and Live Activities default to the event, project and status, with no session words. `PUSH_RELAY_FULL_CONTENT=1` sends full session text in pushes and `PUSH_RELAY_LIVE_ACTIVITY_FULL_CONTENT=1` does the same for Live Activities, each on its own and both off by default. Neither is encrypted on the way through the relay: Live Activity content-state reaches the phone as the Lock Screen shows it, so the stripped default matters. The relay accepts production Live Activity tokens only. Sandbox sends are skipped without clearing the token. Without both relay variables, pushes and Live Activities keep their existing direct delivery.

The relay rejects incoming huddle, missed huddle and guest-waiting notifications in both stripped and full-content modes. iOS CallKit rings always use direct APNs and require separate configuration. They are not relayed.

### Build

```bash
# Development (iOS Simulator)
bun run build:dev

# Preview (internal ad hoc distribution to registered devices)
bun run build:preview

# Production (TestFlight and the App Store)
bun run build:prod
```

### Submit to App Store

1. Create an App Store Connect API key and point `submit.production.ios` in `packages/mobile/eas.json` at it (`ascApiKeyPath`, `ascApiKeyId`, `ascApiKeyIssuerId`). [RELEASING-MOBILE.md](RELEASING-MOBILE.md) has the steps.

2. Submit:
   ```bash
   bun run submit:ios
   # Or build + auto-submit:
   bun run release:ios
   ```

### OTA Updates

Push JavaScript updates without a new App Store build:

```bash
bun run update:preview       # preview channel (ad hoc builds)
bun run update:production    # production channel (TestFlight and App Store builds)
```

An OTA update runs new JavaScript on binaries built earlier, so it must not statically import a native module those binaries lack. See the mobile rules in the repo's `CLAUDE.md`.

### One-time App Store setup

1. Create the app listing in [App Store Connect](https://appstoreconnect.apple.com)
2. Configure EAS credentials: `npx eas credentials --platform ios`
3. Prepare required App Store assets (screenshots, description, privacy policy)
4. Submit first build for review

See [docs/RELEASING-MOBILE.md](RELEASING-MOBILE.md) for the detailed release checklist.

### Behind Cloudflare Access or Pangolin

The phone app, the desktop app, the CLI and the daemon can reach a self-hosted server through an access proxy instead of a VPN. Cloudflare Access (service tokens) and Pangolin (access tokens) both accept a per-device token sent as two request headers:

| Proxy | Headers |
|-------|---------|
| Cloudflare Access | `CF-Access-Client-Id`, `CF-Access-Client-Secret` |
| Pangolin | `P-Access-Token-Id`, `P-Access-Token` |

Every client sends the headers only to the server's exact origin (scheme, host and port) and never writes a value to a log, an error or a report. No client sends them on after a redirect to another origin, except iPhone app builds from before this was fixed. An over-the-air update does not fix those, so install the current app if your server can redirect elsewhere. Convex sign-in still applies behind the proxy. A setup with no headers behaves as before.

**Phone.** On the sign-in screen, tap **Use another server** (or **Edit** next to your server), enter the address, tap **Add access headers** and fill in the pairs. The app keeps them in the keychain on that phone only. If the proxy turns the app away, the app says so and keeps you signed in.

**Desktop app.** Choose the server first (Codecast > Server), then choose Codecast > **Access Headers**. This menu item shows only while a self-hosted server is chosen. Fill in the pairs (the Cloudflare Access and Pangolin buttons add their two names), and enter your Convex address too if it is a different host from the web app, such as `https://convex.yourdomain.com`. A dialog names both addresses and asks you to confirm, and the app relaunches. The app sends the headers with every request its own windows make to those two addresses, the live-query WebSocket included. A page from another address, in a window or in an iframe, gets none sent for it. It keeps the values in your computer's secure store (the keychain on macOS, the system secret service on Linux, DPAPI on Windows) and shows only their names afterwards. A computer with no secure store does not save them. They belong to the server you entered them for: switching to another server stops sending them and switching back brings them back, and Remove Server forgets them. If the app shows the proxy's login page after you choose the server, open Access Headers from the menu and add them.

**CLI and daemon.** Set one header at a time. The value is read from a hidden prompt, or from stdin when piped, and is never an argument:

```bash
cast config convex_url https://convex.yourdomain.com
cast server headers set CF-Access-Client-Id
cast server headers set CF-Access-Client-Secret
printf '%s' "$SECRET" | cast server headers set CF-Access-Client-Secret    # from a script
cast server headers ls                                                       # names only, never a value
cast server headers rm CF-Access-Client-Secret
cast restart                                                                 # once, after the first header: a running daemon picks the file up on its next start
```

They apply to your configured `convex_url` origin. Add `--server <url>` to set them for another origin, such as a web app that sits behind its own proxy. The address must be https (a server on this machine, like `http://localhost:3210`, is the one exception), so a token never crosses the network in clear text. A hand-edited `http://` entry for any other host is ignored the same way. `cast` and the daemon send them on every HTTP request and on the Convex socket to that origin, and on the `curl` call `cast cloud` makes to it. The headers live in `~/.codecast/access-headers.json`, mode 0600 (on Windows the file is private through your profile folder's permissions), next to your sign-in and apart from `config.json`. A secret you paste into a session is kept out of what syncs, as your other credentials are.

Let these paths through without requiring the access proxy’s headers. The call workers send their own bearer tokens, which Convex checks.

| Path | Called by |
|------|-----------|
| `/api/webhooks/*` | GitHub, Linear, Slack and Sentry webhooks; OAuth connector callbacks |
| `/api/github-app/*` | GitHub App install and callback |
| `/api/public/*` | Public repository pages |
| `/.well-known/*` | JWKS, read when tokens are validated |
| `/api/auth/*` | OAuth sign-in callbacks in the browser |
| `/calls/scribe` and `/calls/face` | Transcription and voice agent workers |

Machines on your tailnet need no token if they skip the proxy. With split DNS, `convex.yourdomain.com` resolves to the server's tailnet address on the tailnet and to the proxy everywhere else. The CLI, the daemon and the desktop app then use the same hostname in both places, so the certificate for that hostname must also be valid on the tailnet path.

A browser pane sends the headers too, when it opens a page on one of those two addresses and for what that page loads from them. No other site open in a pane gets them, and neither does a background worker, since any site can have one there.

One limit on the desktop app. Apps you install in Codecast run in their own storage, apart from the app's windows. They send the headers to their own page host only (see [Installed apps from your server](#installed-apps-from-your-server)), so a request they make to your web or Convex address meets the proxy without a token. Let the paths they call through the proxy, as in the table above.

Two limits on the phone. A published page opened in the app sends the headers on its first load only. The page's own images, stylesheets, scripts, fonts and video then load through the session cookie the proxy sets, if that cookie has `SameSite=None` or no `SameSite` at all (the default in Cloudflare Access). They do not load when the cookie is `Lax` or `Strict`, or when the proxy sets none, as Cloudflare does with strict service token authentication on. A `fetch` that the page itself makes to your server does not get through in any of these cases. The notification extension's push prefetch does not send the headers or a client certificate yet, so a conversation loads its new rows when the app opens instead of before.

### Installed apps from your server

A published page can be installed from its Share menu as a desktop app ("Install as app"). With your server chosen in Codecast > Server, the app opens from the address your server names for its pages, and keeps that address: switching servers later moves nothing. Apps installed from codecast.sh are unchanged.

| System | Installing from your own server |
|--------|--------------------------------|
| Windows | Works. The app is a window of its own, in its own storage. |
| Linux | Works the same way as Windows. |
| macOS | Works through your proxy's cookie, with limits (see [On a Mac](#installed-apps-on-a-mac) below). Apps installed from codecast.sh keep working as they did. |
| Phone | Installed apps are a desktop feature. |

Where the pages open from is your server's own answer. Codecast asks the server you chose, over https and with that server's saved access headers, where `/a/<slug>` sends a viewer: `ARTIFACT_EDGE_URL` when you set it, otherwise your backend's own `/cli/a/<slug>`. The address never comes from a page, a link or the environment. A server that cannot say (an older version) or that sends its pages to `a.codecast.sh` is refused with a message that says so. So is one that only sends the request to another name of itself (`https://www.yourdomain.com/a/<slug>`): add the server under that name instead. A redirect that is no page address (a sign-in page of your proxy, on its own host or yours) is told as the proxy's refusal. Codecast never falls back to codecast.sh.

If your proxy needs headers, give the pages a host of their own. An installed page runs with access to its own origin, and the proxy usually sets a cookie for the whole host once it lets a request in, on every port of it, so a page on the backend's own address could reach the rest of the backend with that cookie. So with headers saved for the server, an install whose page address is on the backend's own host is refused. That is your web host, your Convex address (the one entered under Access Headers) and its `.convex.site` twin, each on any port, and any address with `/cli/` in its path, which is where the default lands. Set `ARTIFACT_EDGE_URL` to a host of its own behind the same proxy, for example `https://pages.yourdomain.com`, and make that host serve the same paths as `a.codecast.sh` does, `/<slug>` and what it loads. With no headers saved, a page on the backend's own address can be installed.

Check which host your proxy sets its cookie for. A cookie set for the whole parent domain (`Domain=yourdomain.com`) is also sent from a page on `pages.yourdomain.com` to your backend, so an installed page could reach the backend with it. Codecast cannot see this at install and does not refuse it. Have the proxy set its cookie for one host only, or serve the pages from another domain.

The app sends the headers saved for its own server to its page host only: the document, its icon, its scripts, images, `fetch` calls and sockets, never to another origin and never after a redirect. They stay in the Codecast process and your computer's secure store, never in the app, its files or its page. After you switch servers, the app still uses its own server's headers and never the new one's. If headers were saved when the app was installed and you remove them from Access Headers, or remove the server, an open app stops at once and says so, with a button to Access Headers (it offers to switch to that server first when another is chosen), and it loads again when they are back. An app installed without headers keeps opening after its server is removed, since it needs nothing from Codecast to load. If the proxy refuses the page (a 401, a 403 or a redirect to a sign-in page) the window says so, names the host and links to Access Headers. It never opens the sign-in page and never tries another address. A page locked by Codecast's own team gate is not a refusal and shows its gate.

An app belongs to the server it was installed from. While another server is chosen (codecast.sh included), the app keeps working from its own page and gets its facts by asking that page itself. It does not take part in the chosen server's sign-in, so "Open in Codecast" and asking your agent from such an app are refused with a message that names its server. A page name installed from one server cannot be installed from another at the same time.

Limits. A service worker the page registers, a cross-origin iframe and a request no page made get no headers. A page's calls to your web or Convex address meet the proxy without a token, so let those paths through, as above. Installed apps present no client certificate, and Codecast's own requests for the page address, the facts and the icon use neither the certificate nor the system's proxy settings, so a server behind client-certificate checks cannot install apps yet. The install confirmation names the host and path the page opens from.

#### Installed apps on a Mac

A Mac app is a web view that cannot add headers to the images and scripts its page loads, so it never gets your access headers. When you install, Codecast sends them once to the page host and hands the app only the cookie your proxy answers with. The app keeps that cookie in memory: nothing of it is written to disk, in the app's files or anywhere else.

What the install checks, and turns down in words if it fails:

- The proxy sets a cookie when it lets the headers in. A proxy that sets none cannot be used.
- The page host answers when it gets only that cookie, with no headers. A proxy that wants the headers on every request (Cloudflare calls it "Strict service token authentication") refuses the cookie, and the app cannot send the headers with its files.
- The cookie is for the page host alone: it has no `Domain`, or exactly the page host as its `Domain`. A cookie for a parent domain, such as `Domain=yourdomain.com`, could open your whole backend, so it is refused. In the proxy, leave the cookie's domain setting empty (oauth2-proxy calls it `cookie_domains`).
- The cookie opens nothing else of your server. A proxy can accept one session on several hosts even when the cookie names only one, so Codecast asks your web address and your Convex address (with its `.convex.site` twin) for their front page, once with the cookie and once with nothing. If the cookie makes a difference, the install is refused. Give the page host an access application of its own in the proxy, separate from the one for your web and Convex addresses. The check covers the addresses Codecast knows, so save the Convex address under Access Headers if you have a separate one.

Limits to know:

- Another program running as you can ask Codecast for this cookie whenever Codecast runs, whether or not the app is open, and use it. It works for the page host only, it expires, and it never gives the access headers themselves. The headers stay in Codecast and your computer's secure store.
- The app starts like a private window each time: what the page keeps in localStorage, IndexedDB and its own cookies is gone when you quit it. Apps installed from codecast.sh keep their storage.
- When the cookie expires the app asks Codecast once more, and if the page or one of its files is still refused (a 401 or a 403) it shows a message and stops, with a button to Access Headers. It does not keep trying. A proxy that answers a file with a redirect to its sign-in page is not noticed, so such a page may load without that file.
- If you remove the headers, or the server, an open app deletes all its cookies, the page's own included, stops and says so. It loads again when the headers are back.
- An app you installed before you saved any access headers for its server does not ask for the cookie. If the page host needs one now, install the app again.
- `SameSite` is passed on as the proxy set it, and Secure is always set. A page's files load from the page host itself, which is the same site, so a Lax or Strict cookie goes with them. This has not been measured on a Mac yet.

### Behind a proxy that asks for a client certificate

A proxy can ask every client for a certificate (nginx `ssl_verify_client on`, Cloudflare Access with mTLS, Caddy client auth). The desktop app, the iPhone app, the CLI and the daemon can present one. It is the same identity a browser would send, and it comes on top of the access headers above and your Convex sign-in.

Every client presents the certificate only to the server's exact origin (scheme, host and port), never after a redirect to another origin, and never writes a key or passphrase to a log, an error or a report. One identity is kept per origin. A setup with no certificate behaves as before.

**Desktop app.** Install your certificate where the operating system keeps them (Keychain Access on macOS, the Windows certificate store, the NSS database on Linux), then choose the server (Codecast > Server). The first time the server asks for a certificate, the app opens a list of the ones the system offers, even when there is only one, so an unrelated identity (a corporate one, say) is never sent without your say. It remembers the choice for that server's origin by the certificate's fingerprint, and from then on answers the request with it: for the app's windows and the live-query socket (the app's own main process makes no request to your server). The key never leaves the system store. The app answers only for your server's web address and for the Convex address you entered under Access Headers (it is a different host if it is a separate site, such as `https://convex.yourdomain.com`). If only a certificate guards that Convex host, open Access Headers, enter the Convex address and leave the headers empty: the address is saved by itself and the app restarts. Only the app's own windows get the certificate. A browser pane, an installed app and any other site get no certificate at all (the app answers them with none and never opens the list for them), so a page you browse cannot use your identity to reach your server. The same holds for any other site that asks for a client certificate while you use a self-hosted server: it gets none, in a pane too. Codecast > **Client Certificate** shows the identity it remembers and has **Choose Again**, which forgets it and restarts the app. The choice belongs to that server: switching away parks it and switching back restores it, and Remove Server forgets it. How a refusal looks depends on the proxy. One that ends the TLS handshake (Caddy, Envoy, a TLS terminator) makes the page fail to load, and the app then names the server and points to this menu item. One that finishes the handshake and answers with its own page does not: nginx `ssl_verify_client on` shows `400 Bad Request` with `No required SSL certificate was sent` or `The SSL certificate error`, and Cloudflare Access with mTLS shows a 403 page. The app cannot tell those pages from any other error page and shows them as they came, so when you see one, check the identity in Codecast > Client Certificate, and that the certificate is installed, has not expired and is signed by the CA the proxy trusts.

**Phone (iPhone).** Export your certificate as a `.p12` (the certificate and its key in one file) and put it where the Files app can reach it. Export it in the legacy format. On iOS 17.2, the version this was tested on, a `.p12` opens only when it was made with SHA-1 and 3DES or RC2, and the files OpenSSL 3 writes by default (AES with a SHA-256 MAC) are turned away. Other iOS versions were not tested and may accept more. With OpenSSL 3 the command is `openssl pkcs12 -export -legacy -inkey me.key -in me.pem -out me.p12`. The app says so when it cannot open a file.

Add or edit the server (the sign-in screen, or Settings > Servers) and choose **Add certificate**, next to Add access headers. It opens the file picker, then asks for the passphrase, which can be empty for a file made without one. A wrong passphrase, a file that is not a `.p12`, one with no key and one that iOS cannot read are refused there with a sentence, and nothing is saved. After the import the row shows the certificate's name and expiry, with **Replace** and **Remove**, and the Connect card says `With certificate <name>` (in red once it has expired). Check presents the certificate you picked, in a connection of its own, so it never changes what the running app presents. Nothing is stored until you press Connect, and a change to the certificate restarts the app, as a change to the access headers does. Check waits while the passphrase prompt is open (its button is off and the row says so), so the picked file is not dropped by a Check: import or cancel first. The row is not offered for codecast.sh, the build's own server, which never gets a certificate. The copy of the file that the picker makes in the app's temporary folder is deleted as soon as the import ends, is cancelled or the form closes. A copy left by a run that was killed (at the passphrase prompt, say) is deleted at the next launch, whatever it was named: the app empties its temporary `Inbox` folders at every launch, and nothing it keeps there is meant to last. The copy that Attach file makes for a chat message is somewhere else and is never touched.

The `.p12` and its passphrase are kept together in one item of the app's own keychain, readable after the first unlock and only on this phone. The item does not sync through iCloud Keychain and does not move to another device. An encrypted backup can hold it, and that backup restores it only onto the same phone. The app presents the certificate for requests, images and the live Convex socket to the server's exact origin and nowhere else: not to another host of yours, not to a site that asks for one, not after a redirect to another origin. Only the Convex address gets it, not a separate web address. The app still checks the server's own certificate and hostname the way it did before, so it trusts nothing more than the system does. The passphrase and the key never reach a log, an error, a report or the app's JavaScript beyond the import. The item also records the origin it was imported for, and the app reads it only for that origin: an item that records another origin, or none, is treated as absent, so a certificate imported for one server is never presented to another, even when the two addresses would otherwise share a keychain name. The choice belongs to that server: switching away parks it and switching back restores it, Remove forgets it, and adding a server that is already listed keeps it.

**Signing out keeps the certificate**, as it keeps the access headers: they belong to the server, not to your sign-in, so signing in again needs nothing new. To remove it, open Settings > Servers, edit the server, choose **Remove** next to the certificate and press Connect (the app restarts). Removing the server from the list (any server but the one in use) removes its certificate with it. Deleting the app does not reliably remove it: iOS usually keeps an app's keychain items after the app is deleted and hands them back when it is installed again, so remove the certificate in the app first if the phone is going to someone else.

Limits. These reach your server without the certificate, so let their paths through the proxy as in the table above: a call recording (the system audio player plays it), an inline video, a published page or a replay in a web view (the web view library the app uses hands one identity to every host that asks and cannot limit it to your server), the media connection of a voice or video call (it goes to the call server), and the notification extension's push prefetch, which sends neither the headers nor the certificate. A file an agent sent opens in the app's viewer with the headers and the certificate, from your server's own address only: a download that is redirected to another address gets neither, and when the proxy ends the handshake the file's card says the server needs a certificate or refused it. When the server turns the certificate down, the sign-in form and the app say so in a sentence that names the server and points to **Add certificate**, **Replace** or Settings > Servers, and you stay signed in. That covers a proxy that ends the TLS handshake (Caddy) and nginx's `400` page (`No required SSL certificate was sent`, `The SSL certificate error`), on requests and on the live socket. Cloudflare Access with mTLS answers `403`, which the app cannot tell from any other 403, so check the certificate's expiry and the rule in Cloudflare. A build without the native part, an update that reached an older build, and Android show no certificate row and behave as before: the native part needs a new app build, and an over-the-air update alone does not add it.

**CLI and daemon.** Give the certificate and key (PEM files) or a `.p12`. The passphrase of a `.p12` or of an encrypted key is read from a file, from stdin or from a hidden prompt, and there is no flag that takes it as a value:

```bash
cast config convex_url https://convex.yourdomain.com
cast server cert set --cert ~/certs/me.pem --key ~/certs/me.key
cast server cert set --p12 ~/certs/me.p12 --passphrase-file ~/certs/me.pass
printf '%s' "$PASS" | cast server cert set --p12 ~/certs/me.p12 --passphrase-stdin    # from a script
cast server cert show                                                                  # paths, subject and expiry, never a key or passphrase
cast server cert rm
cast restart                                                                           # once, after the first certificate: a running daemon picks the file up on its next start
```

The certificate applies to your configured `convex_url` origin (a server your organization sets through managed policy counts as configured). Add `--server <url>` for another origin, such as the web app's. The address must be https. The files stay where you keep them: `cast` reads them when a request needs them, so a certificate you renew in place is used without a restart. What is stored is their paths, and the passphrase if there is one, in `~/.codecast/client-certs.json`, mode 0600 (on Windows the file is private through your profile folder's permissions), next to your sign-in and apart from `config.json`. `set` opens the identity first, so a wrong passphrase, or a key that is not the certificate's, is refused then and nothing is saved. A `.p12` is opened in memory, and no decrypted copy is written. `cast` and the daemon present the certificate on every HTTP request and on the Convex socket to that origin, and to the `curl` call `cast cloud` makes to it (curl gets the file paths and the passphrase on stdin, never in its arguments).

When the server turns the connection down, the error names the server and the command to run: a certificate that was not accepted points to `cast server cert show` and `cast server cert set --server <origin>`. A proxy that ends the TLS handshake (Caddy, Envoy) makes the connection fail, and a server you have no certificate for shows the `set` command with its `--cert`, `--key` and `--p12` options, but only for your configured server (`convex_url` and `web_url`) and the servers you set access headers for, never for any other https host `cast` talks to. nginx `ssl_verify_client on` finishes the handshake and answers `400` with an HTML page (`No required SSL certificate was sent`, or `The SSL certificate error` for a certificate its CA did not sign): for those servers `cast` reads that page and gives the same error, naming the server and the command, and every other 400 is shown as it came. Cloudflare Access with mTLS answers `403`, which `cast` cannot tell from any other 403: if one comes back for a server that has a certificate, run `cast server cert show` to see that it opens and has not expired, then check the certificate against the rule in Cloudflare. A dropped connection keeps its own error and gets the same hint after it. The Convex socket is one of those: Bun reports a rejected certificate there only as `Connection ended`, so for a server that has a certificate set `cast` says that as a likely rejection, once for each distinct reason. The daemon holds what it was sending and tries again, so a certificate you are renewing never loses a conversation's sync.

The certificate is presented only by the installed `codecast` binary (Bun). The npm package runs on Node, which ignores it: `cast server cert set` and `show` warn you when that is the copy running, and a server that needs a certificate does not work with the npm package.

The paths in the table above are called by browsers, OAuth providers and webhook senders, which cannot present your certificate. Keep them outside the proxy's certificate check, as you keep them outside its token check.

---

## Step 7: GitHub App Integration (Optional)

The GitHub App links pull requests and commits to the sessions that wrote them, wakes the session that owns a pull request when a review or check lands, and syncs review threads both ways.

### Create the GitHub App

1. Go to [GitHub Developer Settings](https://github.com/settings/apps) > New GitHub App
2. Configure:
   - **Name:** `codecast-yourorg` (must be globally unique)
   - **Homepage URL:** `https://yourdomain.com`
   - **Callback URL:** `https://convex.yourdomain.com/api/github-app/callback`
   - **Setup URL:** `https://convex.yourdomain.com/api/github-app/callback` (the same address), with **Redirect on update** off
   - **Webhook URL:** `https://convex.yourdomain.com/api/webhooks/github-app`
   - **Webhook secret:** Generate a strong random string
3. Permissions:
   - **Repository:**
     - Pull requests: Read & write
     - Contents: Read-only
     - Metadata: Read-only
   - **Organization:**
     - Members: Read-only (an install on an organization is accepted only from one of its owners, and this is how GitHub is asked)
4. Subscribe to events:
   - Pull request
   - Push
   - Issue comment
   - Pull request review
   - Pull request review comment
   - Installation
5. Generate a private key (downloads a `.pem` file)

### Configure

```bash
# Base64-encode the private key, as PKCS #8 (GitHub hands it out as PKCS #1)
openssl pkcs8 -topk8 -nocrypt -in your-app.pem | base64 | tr -d '\n'

# Set the env vars
npx convex env set GITHUB_APP_ID "your-app-id"
npx convex env set GITHUB_APP_PRIVATE_KEY "base64-encoded-pem"
npx convex env set GITHUB_APP_WEBHOOK_SECRET "your-webhook-secret"
npx convex env set GITHUB_APP_SLUG "codecast-yourorg"

# The App's OAuth client pair, from the App's General settings page: "Client ID"
# under About, and "Generate a new client secret" under Client secrets. After an
# install the person confirms who they are on GitHub, and the pair is what lets
# codecast check that they own the account the App was installed on. Set it:
# without the pair, codecast cannot make that check.
npx convex env set GITHUB_APP_CLIENT_ID "Iv1...."
npx convex env set GITHUB_APP_CLIENT_SECRET "your-app-client-secret"
```

Leave **Request user authorization (OAuth) during installation** off. codecast
sends the person to GitHub's authorize page itself after the install, using the
callback URL above. Turning the setting on also works as long as GitHub returns
the `state` with the install.

The person installing the App must have linked GitHub to their codecast account
(**Settings > Accounts**), and must finish the install signed in to GitHub as
that same account.

### Install

Once configured, users can install the GitHub App on their repos from **Settings > Integrations** in the web dashboard.

---

## Step 8: Optional Integrations

### Sentry (Error Tracking)

Web:
```bash
# packages/web/.env.local
VITE_SENTRY_DSN=https://xxx@o123.ingest.sentry.io/456
SENTRY_AUTH_TOKEN=sntrys_...          # For source map upload at build time
SENTRY_ORG=your-sentry-org
SENTRY_PROJECT=your-sentry-project
```

Mobile:
```bash
EXPO_PUBLIC_SENTRY_DSN=https://xxx@o123.ingest.sentry.io/789
```

### PostHog (Product Analytics)

Web:
```bash
# packages/web/.env.local
VITE_POSTHOG_KEY=phc_...
VITE_POSTHOG_HOST=https://us.i.posthog.com    # or your self-hosted PostHog
```

Mobile:
```bash
EXPO_PUBLIC_POSTHOG_KEY=phc_...
EXPO_PUBLIC_POSTHOG_HOST=https://us.i.posthog.com
```

### Other integrations

Each is off until its variables are set on the Convex deployment (`npx convex env set`).

| Feature | Variables |
|---------|-----------|
| Calls (huddles, transcripts) | `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` |
| Optional server transcription for huddles | Start the [call scribe worker](../infra/call-scribe/README.md) with `CONVEX_SITE_URL` and a dedicated `CALL_SCRIBE_SECRET`. Then set the same secret on Convex alongside `OPENAI_API_KEY` and the LiveKit settings. Leave the secret unset for client transcription. |
| Slack | `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET` (`SLACK_REDIRECT_BASE` defaults to `CONVEX_SITE_URL`) |
| Linear | `LINEAR_OAUTH_CLIENT_ID`, `LINEAR_OAUTH_CLIENT_SECRET`, `LINEAR_WEBHOOK_SECRET` |
| Issue trackers on a private network | `ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS` (unset by default: full refusal, see below) |
| Shared MCP servers on a private network | `MCP_ALLOWED_PRIVATE_HOSTS` (unset by default: full refusal, see below) |
| Gmail and other Google connectors | `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` |
| Token-based connections (stored API tokens) | `CONNECTION_SECRETS_KEY` (also encrypts the Vault, mod secrets and Kaneo webhook secrets; changing it on its own makes all of them unreadable, so replace it by the steps in [vault.md](architecture/vault.md#replacing-the-key)). `CONNECTION_SECRETS_KEY_PREVIOUS` is set only during a replacement. |
| Replacing an app's secret without reconnecting | `GOOGLE_OAUTH_CLIENT_SECRET_PREVIOUS`, `LINEAR_OAUTH_CLIENT_SECRET_PREVIOUS`, `NOTION_OAUTH_CLIENT_SECRET_PREVIOUS`, `WHISK_APP_SECRET_CODECAST_PREVIOUS`, and for webhook signatures `LINEAR_WEBHOOK_SECRET_PREVIOUS`, `SLACK_SIGNING_SECRET_PREVIOUS`, `GITHUB_APP_WEBHOOK_SECRET_PREVIOUS`. Each is optional, is set only during a replacement and does nothing without the current secret. Follow the steps in [vault.md](architecture/vault.md#replacing-an-apps-secret): while `VAULT_KEY_SOURCE` is unset, changing one of the first four on its own makes every stored sign-in of that app unreadable. |
| Sealing every stored credential | `VAULT_KEY_SOURCE` (see below) |
| iOS push notifications | `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_AUTH_KEY`, `APNS_ENV` |
| Published-page video and audio | `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` (default `codecast-media`), `MEDIA_PUBLIC_BASE` (the bucket's public URL, default `https://media.codecast.sh`) |
| Screen and call recordings | `R2_ENDPOINT`, `CALL_REC_R2_BUCKET`, `CALL_REC_R2_ACCESS_KEY_ID`, `CALL_REC_R2_SECRET_ACCESS_KEY` (a private bucket with its own token) |
| Session replays | `R2_ENDPOINT`, `REPLAYS_R2_BUCKET` (default `codecast-replays`), `REPLAYS_R2_ACCESS_KEY_ID`, `REPLAYS_R2_SECRET_ACCESS_KEY` (a private bucket with its own token) |
| Signed outbound requests | `CODECAST_SIGNING_KEY` (generate with `bun packages/convex/scripts/codecast-signing-key.ts`) |
| Sentry issue webhooks | `SENTRY_WEBHOOK_SECRET` |

**Stored credentials.** Set `CONNECTION_SECRETS_KEY` (`openssl rand -base64 32`) and `VAULT_KEY_SOURCE=env`. Every credential codecast stores is then encrypted under that key: Vault values, connections, and the Slack, GitHub and OAuth tokens. With `VAULT_KEY_SOURCE` unset, Slack and GitHub tokens are stored as they are. Convex keeps its environment variables in your database, so **a copy of the database or a backup holds this key beside what it opens**: protect both as you would the key itself. To keep the key out of the database, use AWS KMS with `VAULT_KEY_SOURCE=kms`, by the steps in [vault.md](architecture/vault.md#moving-to-the-key-service). To switch an existing deployment to `env`, deploy, wait 35 minutes, set the variable, wait 35 minutes, then run `connectionKeyRotation:run` with `{"dry":false}`.

A bucket is optional. Images and the other files codecast stores live in Convex file storage. An S3-compatible bucket (codecast.sh uses Cloudflare R2) is only needed for the three rows above: published-page video and audio, screen and call recordings, and session replays. The replays bucket also keeps moment bodies and agent review transcripts. On codecast.sh a lifecycle rule on that bucket expires its `replays/` and `moments-30d/` prefixes after 30 days. Add the same rule to yours, or those objects stay.

### Linear

1. In Linear, create an OAuth application (Settings > API > OAuth applications). Its callback URL is `https://convex.yourdomain.com/api/webhooks/oauth-connector/callback`, that is `CONVEX_SITE_URL` plus the path.
2. Codecast requests the scopes `read`, `write`, `comments:create` and `app:assignable`, and installs as the app (`actor=app`). `app:assignable` lets people delegate an issue to the Codecast app. A workspace connected before it was requested gets it by reconnecting Linear in Codecast.
3. Enable webhooks on the application with URL `https://convex.yourdomain.com/api/webhooks/linear` and resource types Issue and Comment.
4. Set the application's client id and secret as `LINEAR_OAUTH_CLIENT_ID` and `LINEAR_OAUTH_CLIENT_SECRET`, and its webhook signing secret as `LINEAR_WEBHOOK_SECRET`.

### Kaneo

A Kaneo connection is made in Codecast under Settings, Integrations: the address Kaneo is opened at, an API key from Kaneo (Settings, Account, API keys) and, if a gateway sits in front of it, the headers it wants. A Kaneo behind Cloudflare Access takes `CF-Access-Client-Id` and `CF-Access-Client-Secret` from a service token. The address must be https and public, or listed under the next heading.

Kaneo's webhooks are optional and need no environment variable. Without them a reconcile reads the board every 15 minutes. To get changes sooner, open the imported project in Settings, Integrations and press Set up under Webhook. Codecast shows a URL (`https://convex.yourdomain.com/api/webhooks/kaneo?source=<id>`) and a secret that belongs to that project alone. The secret is shown once, so copy both into a generic webhook on that Kaneo project before closing the panel. Rotate makes a new secret and the old one stops working at once. A webhook only makes Codecast read the task again, so a forged delivery can change nothing.

Kaneo itself refuses to post to a private address unless its own operator allows it, so a Kaneo on your LAN needs that setting too. If a gateway such as Cloudflare Access sits in front of your backend, let `/api/webhooks/kaneo` through it, since Kaneo cannot send the gateway's headers.

### Jira

Jira Cloud connects in Codecast under Settings, Integrations with three things: the address of your site (`https://your-site.atlassian.net`), the email of the Atlassian account and an API token made for that account at id.atlassian.com (Security, API tokens). Codecast acts as that account, so what it can see and move in Jira is what the account can. Use an account of its own if you want its changes to read as the Codecast bot's. If a gateway sits in front of the site, add the headers it wants. The address must be https and public, or listed under the next heading. Jira Data Center is not supported yet, see below.

Jira's webhooks are optional and need no environment variable. Without them a reconcile reads each project every 15 minutes. To get changes sooner, open the imported project in Settings, Integrations and press Set up under Webhook. Codecast shows a URL (`https://convex.yourdomain.com/api/webhooks/jira?source=<id>`) and a secret that belongs to that project alone. The secret is shown once. In Jira go to Settings, System, WebHooks (it needs the Administer Jira permission), create a webhook with that URL and secret, and tick Issue created, updated and deleted and Comment created, updated and deleted. To keep the traffic to one project, add the JQL filter `project = <project id>`. Jira signs every delivery with the secret, and Codecast refuses a delivery that is unsigned or signed wrongly. Rotate makes a new secret and the old one stops working at once. A webhook only makes Codecast read the issue again, so a forged delivery can change nothing.

Codecast moves an issue's status only through the transitions its workflow offers. When none leads to the status a task asked for, the issue is left as it is and the task shows why. A description edited in Codecast is not sent when the description Jira holds has content Markdown cannot carry (a panel, a colour, a macro, a merged table cell): the other fields of the edit still go and the task says what stopped it, and your text stays on the task until the description changes in Jira. Comments from Codecast arrive in Jira as internal comments (the `sd.public.comment` property), and a comment that only some people can see in Jira is never copied into Codecast. An issue moved to another project drops its task when a reconcile or a delivery sees it. An issue deleted in Jira drops its task only when Jira's delete webhook arrives: a reconcile never notices a deletion, so without the webhook the task stays. An issue under a Jira security level, or limited to project roles in a team-managed project (the padlock), is not imported. A task already imported stops syncing when Codecast next reads the issue with the level on it, and what Jira wrote into it (its title, description, labels and comments) is taken out. What you wrote in Codecast stays, on an imported task and on a task you made here: a title, a description or a label you typed, and your own comments. A description you edited stays whole, so if you only added a word to Jira's text, most of Jira's text stays with it. The titles of sessions started from the task and the notifications about it lose Jira's text too, and the brief a session was started with stays in that session. Anything you were about to send to Jira is sent once the level is removed, and so are the edits you make meanwhile and the comments you wrote to send to Jira meanwhile (the oldest first). A note Codecast writes for itself never goes to Jira. A label that was taken off in Jira meanwhile stays off. Remove the level and the content comes back. If the account Codecast connects with is not in the level, Jira answers 404 for the issue as if it were gone or hidden, and Codecast cannot tell that from a lost permission, so the task keeps its content and says Jira does not show the issue. Connect with an account that can see the issues you want protected. An issue Jira merely stops showing to the account (a 404 with no delete announced) keeps its task and says so on it. A delivery for an issue Codecast does not hold yet is read after 20 seconds, so an issue made from Codecast is not imported twice. Each Jira site is its own space of ids, so two teams on two sites can sync projects with the same numbers. A site is told by its address, path included, so scoped API tokens (`https://api.atlassian.com/ex/jira/<cloud id>`) of different companies stay apart, and a task on such an address has no link to Jira. If you change the address of a connection, remove its sources and import the projects again: the old tasks stay without a source. A team can import only the site its own connection is for. If a gateway such as Cloudflare Access sits in front of your site, let `/api/webhooks/jira` through it.

Jira Data Center is left out because its webhooks carry no signature or secret in Atlassian's documentation, and Codecast does not take unsigned deliveries. The rest of the Jira adapter is written so that it can follow.

### Issue trackers on a private network

A self-hosted issue tracker is reached at an address its owner typed into a connection. Your backend makes those requests, so it refuses to call anything on a private network: the address must be https, and neither it nor any address a public DNS resolver returns for its name may be loopback, private, link-local (including the cloud metadata address), carrier-grade NAT or unique-local, in IPv4 or IPv6. The check runs when the connection is saved and again before every request, and a redirect is never followed.

**What the check cannot pin.** The lookup goes through public DNS over HTTPS, and the request itself is then made by the runtime, which resolves the name again with its own resolver. Convex gives a request no way to fix the address it connects to, so a name that answers publicly in one place and privately in another (a DNS rebinding name with a TTL of 0, or a split-horizon name) can pass the check and still reach a private address. On a self-hosted install, add an egress firewall that stops the backend from reaching the ranges the guard refuses: loopback (`127.0.0.0/8`, `::1`), `0.0.0.0/8`, RFC 1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), carrier-grade NAT (`100.64.0.0/10`), link-local (`169.254.0.0/16`, which holds the cloud metadata address, and `fe80::/10`) and unique-local IPv6 (`fc00::/7`, which holds the AWS IPv6 metadata address `fd00:ec2::254`), and open only the hosts you list below. The check keeps ordinary mistakes and a hostile tracker address out. The firewall is what closes this gap.

If your tracker sits on the same LAN or tailnet as your backend, list it in `ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS`, a comma separated list of hostnames, IP addresses and CIDR ranges:

```bash
npx convex env set ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS "kaneo.lan,10.20.0.0/16,fd12:3456:789a::/48"
```

- **Default: unset.** Nothing private is allowed, which is the full refusal described above. codecast.sh runs it unset. Only someone who can set the backend's environment can change it. No user or team setting can widen it.
- **A hostname** is allowed by name, so use it for a name only your own DNS answers (`kaneo.lan`, a tailnet name, a single label). **A tracker on an internal name has to be listed this way**, because the backend looks names up over public DNS (Cloudflare and Google), and public DNS never answers `.internal`, `.lan`, `.local` or single-label names. A CIDR alone cannot admit such a name. The name must match exactly, so `sub.kaneo.lan` needs its own entry. It does not have to resolve. A listed name that looks internal (`.lan`, `.internal`, `.local`, `.home.arpa`, a single label) is never sent to public DNS. A public-looking listed name is checked over public DoH and refused if an answer is a cloud credential address (see "Never allowed") or reaches the backend's own machine (loopback, `::`, `0.0.0.0/8`). The request itself is made by the runtime's own resolver, which may expand a single label with its search domains, so a short name can reach a host other than the one public DNS saw. Prefer the full name.
- **An address or CIDR** allows a literal address inside it, and a name whose resolved addresses are all inside a listed range. A name that looks internal but has a public DNS record is judged the same way (every address it resolves to must be listed), which is rare, so list such a name by hostname. A public name that resolves to a private address is still refused unless its address or its name is listed. When no address or range is listed (unset, or only hostnames), an internal-looking name that is not listed is refused by name and is never sent to public DNS. Codecast's own hosts are refused by name, whatever they resolve to, so a listed range that holds the backend's own address would admit any name pointing at it. List the narrowest range your tracker needs, and never a block that includes the backend. A host with an empty label (`a..b`, two trailing dots) is always refused.
- **Never allowed:** the whole IPv4 link-local block `169.254.0.0/16` (AWS metadata, ECS and EKS task credentials, Tencent), `fe80::/10`, AWS's `fd00:ec2::/32` and GCP's `fd20:ce::/32`, plus the metadata addresses outside them, `100.100.100.200` and `192.0.0.192`, in any form (including IPv4 carried in IPv6). A range that covers them still admits the rest of the range, and they stay refused, as literals and as resolved addresses. No issue tracker lives on link-local. The one exception is a listed internal-looking name (`kaneo.lan`, a single label): it is never resolved, so the guard cannot see it pointing at one of these addresses. A listed name is trusted by name.
- **Still enforced for a listed host:** https only, no redirects, and the check on every request.
- An entry that is not a hostname, address or CIDR is ignored. So are the names `localhost`, anything under `.localhost`, `localhost.localdomain`, the `localhost4` and `localhost6` aliases and their `.localdomain4` and `.localdomain6` forms and codecast's own hosts, and a connection to one of those hosts is refused by name before any lookup, whatever is listed. So is anything that holds loopback or `0.0.0.0/8` (`127.0.0.0/8`, `127.0.0.1`, and those addresses carried in IPv6) and anything that overlaps `::/96` (`::`, `::1`, IPv4-compatible forms like `::7f00:1`), since a tracker is not on the backend's own machine. So is a range broader than `/8` for IPv4 or `/16` for IPv6, since `/0`, or two `/1` halves, would allow every address. `10.0.0.0/8` and the carrier-grade NAT block `100.64.0.0/10` are accepted. An IPv6 range is also refused when it holds `::1`, overlaps `::/96`, or covers IPv4 carried in IPv6 (mapped `::ffff:0:0/96`, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`) more broadly than the IPv4 rule allows, because such a range would let every IPv4 address back in. That means /104 or finer for mapped and NAT64, and /24 or finer for 6to4. A narrow range such as `::ffff:10.0.0.0/104` or `2002:0a00::/24` is fine. The backend logs a warning naming the entries it applies and the ones it ignored. It logs it the first time the guard runs in a process, because Convex has no startup hook, so look for `ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS` in the function logs after a connection is saved.

### Shared MCP servers on a private network

A workspace admin registers a shared MCP server (`cast mcp add`) at an address they typed, and your backend calls it. It gets the same check as an issue tracker: https only, no redirect followed, and neither the host nor any address a public DNS resolver returns for it may be loopback, private, link-local, carrier-grade NAT or unique-local. The check runs when the server is saved and before every request. The limits described under "Issue trackers on a private network" apply here too, including what the check cannot pin, so the same egress firewall closes the gap.

If an MCP server sits on your LAN or tailnet, list it in `MCP_ALLOWED_PRIVATE_HOSTS`. It takes the same entries and follows the same rules as `ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS` (hostnames, addresses and CIDR ranges, the same floors and the same never-allowed addresses), and it is a separate list: admitting a tracker never admits an MCP server, or the other way round.

```bash
npx convex env set MCP_ALLOWED_PRIVATE_HOSTS "mcp.lan,10.30.0.0/16"
```

Unset, which is what codecast.sh runs, nothing private is allowed. The backend logs the entries it applies and the ones it ignored the first time the check runs, so look for `MCP_ALLOWED_PRIVATE_HOSTS` in the function logs after a server is saved. Server keys are kept in the Vault, which needs `CONNECTION_SECRETS_KEY` (see the table above).

### Embeddings (grouping findings)

Session search is full text and needs no key. `OPENAI_API_KEY` lets Codecast group similar findings with OpenAI `text-embedding-3-small`:

```bash
npx convex env set OPENAI_API_KEY "sk-..."
```

Without it, findings are grouped by word overlap.

---

## Telemetry: what can leave your machine

A self-hosted setup sends no analytics or error reports to codecast.sh by default. A few features do reach other hosts as soon as you use them: push delivery through Expo and Apple once a phone is registered, the update checks against `dl.codecast.sh`, and the model vendors you give keys to. These are every path that can send something out, and how to turn each one off.

| Path | Goes to | Off |
|------|---------|-----|
| Web PostHog | The PostHog project in `VITE_POSTHOG_KEY` | Leave `VITE_POSTHOG_KEY` unset when you build. No key is committed. The web server's own funnel events use the same variable. |
| Web Sentry | The DSN in `VITE_SENTRY_DSN` | Leave `VITE_SENTRY_DSN` unset. The web server sends CSP reports to it only on a Railway deploy. |
| Web error sink and DOM replay | The ingest door of the backend the build connects to | See below. |
| Desktop app | Loads the web build of the server it points at, so the three web rows above apply. It has no analytics or error reporting of its own. | Nothing to set. It checks `dl.codecast.sh` for app updates, see Auto-update in Step 5. |
| Backend PostHog | The project in `POSTHOG_KEY` (or `VITE_POSTHOG_KEY`) in the Convex env, host `POSTHOG_HOST` | Leave both unset, which is the default. `DO_NOT_TRACK=1` or `CODECAST_TELEMETRY_DISABLED=1` in the Convex env also stops it. |
| Backend model vendors | Anthropic (`ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`), OpenAI (`OPENAI_API_KEY`), ElevenLabs (`ELEVENLABS_API_KEY`) and OpenRouter (`OPENROUTER_API_KEY`) receive the text of the feature that calls them. OpenRouter is only a fallback: it gets a request again only when Anthropic refuses it and the key is set. | Leave a vendor's key unset and its features stay off. |
| CLI and daemon | The backend the machine is signed in to, from `convex_url` in `~/.codecast/config.json`. The daemon uploads its warn and error logs to `/cli/log-batch` and `/cli/log`, and the CLI posts its errors to `/cli/log`. The daemon's heartbeat also carries three counts of copies to machines kept for their records (sign-ins renewed, copies refused, copies refused because the reservation could not be read), with no name, address, path or account; the backend passes them to its PostHog, if it has one, tied to no person. Nothing goes to codecast.sh unless that is your server. | Sign in to your own server. The CLI has no PostHog or Sentry. Update checks read `dl.codecast.sh`, and `cast update --no-auto` turns automatic updates off. `CODECAST_TELEMETRY_DISABLED=1` (or `true`) stops the daemon's and the CLI's log uploads and these counts. Export it in the shell that runs `cast start` or `cast restart`, which saves it for the daemon however it is supervised. Run `cast start` or `cast restart` again without it to turn uploads back on. |
| Phone pushes | Every push goes to Expo (`exp.host`) with its title and body, and iOS Live Activities and CallKit rings go to Apple (APNs), on any backend with a registered phone (`notifications.ts`, `apns.ts`). The title and body are session text. | Don't register a phone, or don't build and use the phone app. Pushes are how the phone hears about a session, so there is no setting that keeps them and skips Expo. See Push notifications on a self-hosted server in Step 6. |
| Push relay | Only when you set `PUSH_RELAY_URL` and `PUSH_RELAY_TOKEN`: pushes and Live Activities go through the relay at that URL (codecast.sh's in the setup above) instead of straight to Expo and Apple, stripped to event, project and status unless you turn on `PUSH_RELAY_FULL_CONTENT` or `PUSH_RELAY_LIVE_ACTIVITY_FULL_CONTENT`. | Leave `PUSH_RELAY_URL` unset, which is the default. |
| Published-page links | `/a/<slug>` on the web server redirects the viewer's browser to the page. On a codecast.sh backend that is `a.codecast.sh`. On any other backend it is your backend's own `/cli/a/<slug>`, so the slug stays with you. | Set `ARTIFACT_EDGE_URL` to your own cache or edge to use that instead. Never set it to `https://a.codecast.sh` on a self-hosted server. |
| Web server version checks | The web server reads `dl.codecast.sh/latest.json` for the newest CLI version (`/api/cli/latest`) and `dl.codecast.sh/desktop/latest-mac.yml` for the desktop version, at most once a minute each. Nothing about you or your server is sent. It is a plain GET. | No setting. If you block the host, the desktop version falls back to the one built into the server and the CLI version shows as unknown. |
| Google Ads conversion tag | The browser loads Google's tag and reports one conversion when someone signs the CLI in, only when the build has `VITE_GOOGLE_ADS_SEND_TO` set. | Leave `VITE_GOOGLE_ADS_SEND_TO` unset. It is empty in `.env.example` and no value is committed. |
| Media URLs | With the media bucket configured (`R2_ENDPOINT` and the other `R2_*` variables), uploads go to your bucket, but the links to them are built from `MEDIA_PUBLIC_BASE`, which defaults to `https://media.codecast.sh`. A viewer's browser asks that host for your file, and codecast.sh does not hold it. | Set `MEDIA_PUBLIC_BASE` to your bucket's public URL when you set the `R2_*` variables. Without them media hosting is off and nothing is built. |
| `cast plan retro` | The CLI posts the plan's tasks and progress log straight to `api.anthropic.com` with the `ANTHROPIC_API_KEY` in the environment of whoever runs the command. It does not use your backend's key. | Don't run `cast plan retro`, or leave `ANTHROPIC_API_KEY` unset in your shell. |
| Integrations you connect | GitHub, Slack, Linear, Google, issue trackers, MCP servers and the other connectors in Steps 7 and 8 talk to those services, with the credentials you give them. | Don't set the connector's variables. Each stays off until you do. |
| Phone app | PostHog and Sentry, with the keys baked into the App Store build (a build you make yourself reads them from the committed `packages/mobile/.env.production`). The app decides once at launch, and starts them only when the server it is on is `convex.codecast.sh`. On your own server, or when the saved server can't be read, neither starts. | Nothing to set on your own server. On codecast.sh, Settings > Profile has **Turn off telemetry**. An app from before this rule keeps reporting after you switch servers, so update it. |

### Web error sink and replay

The web app reports its own errors to a codecast ingest door, and keeps a sampled DOM replay around an error. The committed `packages/web/codecast.json` carries codecast.sh's key, so this only runs when the build's `VITE_CONVEX_URL` host is `convex.codecast.sh`. A build pointed at your server starts nothing, even though it ships the same file.

`VITE_CODECAST_INGEST_KEY` changes that:

- Set to a key, it starts the sink on any backend and posts to `<your Convex URL>/cli/ingest`.
- Set to `off`, it stops the sink and the replay even on a codecast.sh build.
- If `VITE_CONVEX_URL` is set but can't be read as an http(s) URL (for example `convex.selfhost.example` without `https://`), nothing starts. Left unset it counts as codecast.sh, which is how its own production builds are made, so set it in every self-hosted build.

A backend on a raw `<name>.convex.cloud` URL answers HTTP actions on `<name>.convex.site`, so a keyed sink there posts to `https://<name>.convex.site/cli/ingest`. Any other URL, including a custom domain, is used as it is. The proxy from Step 1b serves HTTP actions on the same origin as the backend, so nothing needs mapping when you follow it.

---

## Environment Variable Reference

### Convex Backend (set via `npx convex env set`)

| Variable | Required | Purpose |
|----------|----------|---------|
| `SITE_URL` | Yes | Web app public URL (OAuth redirects) |
| `JWT_PRIVATE_KEY` | Yes | Private key Convex Auth signs session tokens with (Step 1g) |
| `JWKS` | Yes | Public key for `JWT_PRIVATE_KEY`, served at `/.well-known/jwks.json` (Step 1g) |
| `SIGN_IN_KEY_SOURCE`, `SIGN_IN_KMS_KEY_ARN`, `SIGN_IN_JWKS` | No | Sign session tokens with an AWS KMS key instead ([vault.md](architecture/vault.md#signing-people-in)) |
| `SIGN_IN_OLD_REFRESH_TOKENS` | No | `refuse` stops taking refresh tokens handed out before they had a hashed part. A new deployment can set it at once. |
| `RESEND_API_KEY` | For password reset | Transactional email: password reset, email verification, invites. Skipped with a warning when unset |
| `AUTH_GITHUB_ID` | For GitHub login | GitHub OAuth client ID |
| `AUTH_GITHUB_SECRET` | For GitHub login | GitHub OAuth client secret |
| `AUTH_APPLE_ID` | For Apple login | Apple Services ID |
| `AUTH_APPLE_SECRET` | For Apple login | Apple JWT client secret |
| `PUSH_RELAY_URL` | For phone push and Live Activity relay | The relay's origin, `https://convex.codecast.sh` |
| `PUSH_RELAY_TOKEN` | For phone push and Live Activity relay | A codecast.sh account API token the relay checks. The account needs the relay enabled on codecast.sh's side, or the relay answers 403 |
| `PUSH_RELAY_FULL_CONTENT` | No | `1` sends relayed pushes with full session text, unencrypted through codecast.sh (default: event, project and status only) |
| `PUSH_RELAY_LIVE_ACTIVITY_FULL_CONTENT` | No | `1` sends relayed Live Activities with full session text, unencrypted through codecast.sh, and it shows on the Lock Screen (default: event, project and status only) |
| `ANTHROPIC_API_KEY` | Recommended | AI summaries, title generation, insights |
| `OPENAI_API_KEY` | Optional | Embeddings for grouping findings |
| `ANTHROPIC_BASE_URL` | Optional | Anthropic API endpoint, for a gateway or a regional endpoint (default `https://api.anthropic.com`) |
| `OPENAI_BASE_URL` | Optional | OpenAI API endpoint, without `/v1` (default `https://api.openai.com`) |
| `CODECAST_CHEAP_MODEL` | Optional | Model for titles, summaries, briefs, ask and triage (default `claude-haiku-5-5`) |
| `CODECAST_STRONG_MODEL` | Optional | Model for the heavier calls: Changes page stories and problem grounding (default `claude-sonnet-5-5`) |
| `GITHUB_APP_ID` | For PR integration | GitHub App numeric ID |
| `GITHUB_APP_PRIVATE_KEY` | For PR integration | GitHub App RSA private key (PKCS #8 PEM, base64) |
| `GITHUB_APP_KEY_SOURCE`, `GITHUB_APP_KMS_KEY_ARN` | No | Sign as the App with an AWS KMS key instead ([vault.md](architecture/vault.md#the-github-apps-key)) |
| `GITHUB_APP_WEBHOOK_SECRET` | For PR integration | Webhook signature verification |
| `GITHUB_APP_WEBHOOK_SECRET_PREVIOUS` | No | A second secret whose signatures are also accepted, set only while the first is being replaced |
| `GITHUB_APP_SLUG` | For PR integration | GitHub App install link |
| `GITHUB_APP_CLIENT_ID` | For PR integration | Verifies who completes an install |
| `GITHUB_APP_CLIENT_SECRET` | For PR integration | Verifies who completes an install |
| `GITHUB_WEBHOOK_SECRET` | For repository webhooks | Verifies `/api/webhooks/github` deliveries |
| `ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS` | No | Hostnames, IPs and CIDRs of private hosts a self-hosted issue tracker may be reached at, comma separated. Unset (default) refuses every loopback, private and link-local address |
| `MCP_ALLOWED_PRIVATE_HOSTS` | No | The same, for shared MCP servers: its own list, so admitting a tracker never admits an MCP server. Unset (default) refuses every loopback, private and link-local address |
| `R2_REGION` | Optional | Signing region for the media, call recording and replay buckets (default `auto`, which R2 expects; AWS S3 and Garage need their own region) |

The integrations in Step 8 add their own variables.

### Convex Backend Service (Railway env vars)

| Variable | Purpose |
|----------|---------|
| `CONVEX_CLOUD_ORIGIN` | Backend's own public URL |
| `CONVEX_SITE_ORIGIN` | Same as above |
| `CONVEX_SELF_HOSTED_ADMIN_KEY` | Master admin credential |
| `TRANSACTION_MAX_READ_SIZE_ROWS` | Rows one transaction may read: `128000` (upstream default 32,000) |
| `TRANSACTION_MAX_READ_SIZE_BYTES` | Bytes one transaction may read: `104857600` (upstream default 16 MB) |
| `DATABASE_UDF_USER_TIMEOUT_SECONDS` | JavaScript time per query or mutation: `3` (upstream default 1) |

The Caddy service needs `CONVEX_BACKEND_UPSTREAM` (Step 1b).

### Web Dashboard (`packages/web/.env.local`)

| Variable | Required | Purpose |
|----------|----------|---------|
| `VITE_CONVEX_URL` | Yes | Convex backend URL |
| `PORT` | No (default: 3000) | Server listen port |
| `VITE_SENTRY_DSN` | No | Error tracking |
| `VITE_POSTHOG_KEY` | No | Product analytics |
| `VITE_POSTHOG_HOST` | No | PostHog ingest host |
| `VITE_CODECAST_INGEST_KEY` | No | Ingest key for the web error sink, or `off` (see Telemetry) |
| `VITE_GOOGLE_ADS_SEND_TO` | No | Google Ads conversion tag, empty by default (see Telemetry) |
| `PICTURE_EDGE_URL`, `PICTURE_PASS_SECRET` | No | A Cloudflare Worker (`infra/picture-edge`) that sends the bytes of closed pictures, and the secret it shares with the backend. Unset, the backend sends them itself, which is slower for everyone when many are opened at once |
| `ARTIFACT_EDGE_URL` | No | Where `/a/<slug>` sends viewers. Default: `a.codecast.sh` on a codecast.sh backend, your backend's own `/cli/a/<slug>` otherwise (see Telemetry) |
| `SENTRY_AUTH_TOKEN` | No | Source map upload (build-time) |
| `SENTRY_ORG` | No | Sentry org (build-time) |
| `SENTRY_PROJECT` | No | Sentry project (build-time) |

### CLI (`~/.codecast/config.json`)

| Key | Purpose |
|-----|---------|
| `convex_url` | Convex backend URL |
| `web_url` | Web dashboard URL |
| `auth_token` | User auth token (set by `cast auth`) |

`cast config` lists every key and sets one: `cast config <key> <value>`. Headers for an access proxy are not config keys: see `cast server headers` under [Behind Cloudflare Access or Pangolin](#behind-cloudflare-access-or-pangolin). Nor is a client certificate: see `cast server cert` under [Behind a proxy that asks for a client certificate](#behind-a-proxy-that-asks-for-a-client-certificate).

### CLI Deploy (`packages/cli/.env.deploy`)

| Variable | Purpose |
|----------|---------|
| `AWS_ACCESS_KEY_ID` | S3-compatible storage key |
| `AWS_SECRET_ACCESS_KEY` | S3-compatible storage secret |
| `R2_ENDPOINT` | S3-compatible endpoint URL |

### Mobile (`packages/mobile/.env`)

| Variable | Purpose |
|----------|---------|
| `EXPO_PUBLIC_CONVEX_URL` | Convex backend URL |
| `EXPO_PUBLIC_SENTRY_DSN` | Error tracking |
| `EXPO_PUBLIC_POSTHOG_KEY` | Product analytics |
| `EXPO_PUBLIC_POSTHOG_HOST` | PostHog ingest host |

### Desktop

| Variable | Purpose |
|----------|---------|
| `CODECAST_URL` | Web app URL to load (default: `https://codecast.sh`) |
| `APPLE_TEAM_ID` | For notarization |
| `APPLE_ID` | For notarization |
| `APPLE_PASSWORD` | App-specific password for notarization |
| `NOTARIZE_KEYCHAIN_PROFILE` | Alternative to Apple ID method |

---

## Troubleshooting

### Auth callback fails with "Invalid redirectTo"

The `SITE_URL` env var on your Convex deployment doesn't match where the browser is redirecting. Make sure it's set to your web app's public URL (e.g., `https://yourdomain.com`), including the protocol, without a trailing slash.

### "JWKS endpoint not found" or JWT validation errors

`CONVEX_SITE_URL` must be accessible from the Convex backend. On Railway, both `CONVEX_CLOUD_ORIGIN` and `CONVEX_SITE_ORIGIN` must be set to the Caddy proxy's public URL. The Caddy proxy sends `/.well-known/jwks.json` to the backend's HTTP actions (under `/http` on port 3210), which answer it from the `JWKS` variable, so check that `JWKS` and `JWT_PRIVATE_KEY` are set (Step 1g).

### GitHub OAuth callback returns 404

The callback URL registered in GitHub must point to your **Convex** domain: `https://convex.yourdomain.com/api/auth/callback/github`. The `/api/auth/*` path is routed to HTTP actions by the Caddy proxy.

### Password reset email not sending

1. Check that `RESEND_API_KEY` is set on the Convex deployment
2. The `from` address built in `packages/convex/convex/emails/send.ts` must be on a domain verified in your Resend account (see "Email" above)
3. Check Convex function logs: `npx convex logs`

### CLI can't connect

1. Verify `~/.codecast/config.json` has the correct `convex_url`
2. Test connectivity: `curl https://convex.yourdomain.com`
3. Check that the Caddy proxy is routing correctly

### Admin features not working

Run the admin migration:
```bash
npx convex run migrations:setStaff '{"email": "you@yourdomain.com", "staff": true}'
```
