# Rail Media Backend

Backend for hosting **Rail Radio** (on-demand audio + podcasts) and **Rail Feed**
(short-form avatar video) on one media core. This is a **working reference
implementation** — real HLS transcoding via ffmpeg, signed streaming, open-podcast
RSS, playback resume, analytics, the moderation gate, and Rail's avatar / Rail Filter
render paths. It boots with no cloud infrastructure (SQLite + local object store).

See `ARCHITECTURE.md` for how each piece maps to production (S3, CDN, transcode farm,
Postgres, queue). Canonical data model: `schema.sql`.

## Requirements

- Node 18+ (built on 22) · `ffmpeg` + `ffprobe` on PATH
- `npm install` (express, better-sqlite3)

## Run

```bash
npm install
npm start          # API on http://localhost:4000
```

## Prove it works

```bash
npm test           # boots the API, drives both surfaces end to end, 28 checks
```

The test makes real audio/video with ffmpeg, uploads it, transcodes to HLS, publishes,
fetches the manifests and segments, generates the RSS feed, posts playback + analytics
events, and verifies the ranked feed and the real-video guardrail.

## See it play (wired UIs)

The backend serves two live demo UIs from `public/` — real playback, not mockups:

```bash
npm run demo              # one command: starts the API + seeds real content
# then open:
#   http://localhost:4000/radio.html   Rail Radio  — episode list + MP3 streaming player
#   http://localhost:4000/feed.html    Rail Feed   — vertical avatar clips, adaptive HLS
```

Or step by step: `npm start`, then `npm run seed` in another terminal.

`radio.html` streams each episode's MP3 enclosure (the same file the RSS feed serves).
`feed.html` plays the avatar-render clips as adaptive HLS via a vendored `hls.js`
(`public/hls.min.js`, no CDN), snaps vertically, and posts like/save/board engagement
back to `/v1/feed-events` (which feeds ranking). Both were verified playing in a real
headless browser (audio/video `currentTime` advancing).

## Shape

```
schema.sql          canonical Postgres schema (the whole data model, documented)
ARCHITECTURE.md     production architecture + scaling
src/
  db.js             SQLite mirror of the schema (zero-infra boot)
  storage.js        object store + signed upload/playback tokens  (→ S3 + CDN)
  media.js          ffmpeg pipeline: HLS ladders, MP3, waveform    (→ transcode farm)
  moderation.js     the publish gate (auto-checks → human queue)
  renders.js        avatar video render + Rail Filter/AR (CV stub)
  ranking.js        Rail Feed ranking (engagement × recency; guardrails)
  rss.js            open-podcast RSS 2.0 + iTunes feed
  render_tier.js    GPU render-tier interface (avatar animation + Rail Filter); see RENDER_TIER.md
  worker.js         queue worker: runs the pipeline, advances state
  server.js         the HTTP API (both surfaces) + serves the demo UIs
public/
  radio.html        Rail Radio player (wired to the API)
  feed.html         Rail Feed vertical player (wired to the API)
  hls.min.js        vendored hls.js (no CDN)
seed.mjs            populate a running backend with real demo content
scripts/demo.mjs    one-command demo (start + seed)
test/e2e.mjs        end-to-end proof
RENDER_TIER.md      render tier spec (avatar animation + Rail Filter/AR)
render-tier/
  avatar-rig/       working avatar-animation prototype (real avatar + audio-driven mouth)
Dockerfile          container image (node + ffmpeg)
docker-compose.yml  one-command pilot deploy
DEPLOY.md           pilot + scale deployment guide (S3/CDN, Postgres, worker fleet)
src/storage.s3.js   S3 object-store adapter (production)
```

## API quick reference

**Shared:** `POST /v1/uploads` → `PUT /uploads/:token`

**Rail Radio:** `POST /v1/shows` · `POST /v1/shows/:id/episodes` ·
`POST /v1/episodes/:id/ingest` · `POST /v1/episodes/:id/publish` ·
`GET /v1/episodes/:id` · `GET /rss/:showId.xml?token=…` ·
`GET /stream/episode/:id/master.m3u8?t=…` · `POST /v1/playback/progress` ·
`POST /v1/events` · `GET /v1/shows/:id/analytics`

**Rail Feed:** `POST /v1/clips` · `POST /v1/clips/:id/ingest` ·
`POST /v1/clips/:id/publish` · `GET /v1/clips/:id` ·
`GET /stream/clip/:id/master.m3u8?t=…` · `GET /feed` (ranked) ·
`GET /feed/line/:line` · `POST /v1/feed-events` · `POST /v1/follows`

**Worker:** `POST /v1/admin/drain` (runs the queue synchronously; it also runs on a timer)

**Provisioning (for the Scout B2B integration):**
- `POST /v1/tenants` — create a member tenant (`seats` 1–100000 validated, `onboarding_email`); idempotent on `slug`; returns an `onboarding` status (Rail owns the welcome send).
- `PATCH /v1/tenants/:id` — update `seats` (expansion deals), `status`, `onboarding_email`, and the network-owned `roles_posted` / `hires`.
- `GET /v1/tenants/:id/health` — aggregate member health (seats, media engagement, last active, `network_pending`); **no rider identities**. `roles_posted`/`hires` come from values pushed via PATCH.
- `GET /v1/admin/ping` — authenticated connection check (for a clean "Test connection").

Auth: `Authorization: Bearer $RAIL_SERVICE_TOKEN` (Bearer required, constant-time compare).
**In production (`NODE_ENV=production`) the token is required** — with none set the
provisioning routes fail closed (503). With no token in dev, they're open for the demo.

## Deploy

```bash
docker compose up --build        # API + UIs on :4000, persistent volume
docker compose exec rail-media node seed.mjs
```

Single-node pilot runs on SQLite + local disk in the container. Scale path (S3+CDN,
Postgres, GPU render fleet) is in `DEPLOY.md`.

## Mobile app

The Expo app (`../../app/rail-app`) gets two new screens — **Feed** and **Radio** —
wired to this backend. See that app's `MEDIA.md` (one `expo install`, one env var).

## Guardrails enforced in code

- Identity-last: hosts/listeners are `@username` + avatar config, never legal identity.
- A clip showing a real face never feeds match ranking (`feeds_ranking=false`,
  excluded from `/feed`).
- Nothing publishes without passing the moderation gate; real-video always gets a
  human review.
