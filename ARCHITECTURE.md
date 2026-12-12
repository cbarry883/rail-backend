# Rail Media — Backend Architecture

One media backend, two surfaces:

- **Rail Radio** — on-demand audio + podcasts. Open-podcast RSS so it plays in any podcast app, plus adaptive HLS for in-app playback.
- **Rail Feed** — short-form vertical video (the avatar feed, interview and event formats, Rail Filter/AR).

Both ride the same core: upload → transcode → moderation → renditions → signed streaming → analytics. This is why building the podcast system and the feed system is one project, not two: a clip and an episode are the same object at different durations, and share storage, the transcode farm, the moderation gate, the avatar render path, and the event pipeline.

Everything here is a real, running reference implementation (see `README.md`). The production notes below say what each local piece becomes at scale.

---

## 1. The spine

```
 client
   │  1. POST /v1/uploads            → signed upload target (HMAC token; S3 POST policy in prod)
   │  2. PUT  bytes to target        → object storage
   │  3. POST /ingest                → registers source asset, enqueues a transcode job
   ▼
 transcode worker (ffmpeg)           → probe · HLS ladder · MP3 · waveform · (avatar/filter render)
   │                                 → writes renditions + media_assets
   ▼
 moderation gate                     → auto-checks; clean = ready, flagged = human queue
   │
   ▼
 publish                             → episode/clip goes live
   │
   ├── Rail Radio: RSS feed (MP3 enclosure) + signed HLS
   └── Rail Feed:  ranked /feed + by-line feed + signed HLS
   ▼
 playback → events → rollups → analytics / ranking
```

## 2. Data model

Canonical schema in `schema.sql` (PostgreSQL). The spine:

`tenants → shows → episodes` and `tenants → clips`, each pointing at an immutable
`media_assets` row for its source, and gaining `renditions` (HLS master + variant
playlists, and a progressive MP3) once transcoded. `transcode_jobs` is the queue;
`moderation_reviews` is the gate; `avatar_renders` / `filter_jobs` are the
Rail-specific render steps. Playback splits into mutable `listen_progress` (resume)
and append-only `play_events` / `feed_events` (telemetry), which roll up into
`episode_stats` / `clip_stats`.

**Multi-tenant from row one.** Everything is scoped by `tenant_id` so unlimited
firms and companies can host on Rail with isolation and per-tenant billing/analytics —
consistent with the unlimited-tenants decision.

## 3. Storage & CDN

- **Reference:** local filesystem behind a `storage.js` interface (`putObject`,
  `getObjectPath`, signed upload/playback tokens).
- **Production:** S3 (or GCS) for the object store; CloudFront (or Cloud CDN) in
  front of HLS segments and MP3s. Uploads use S3 presigned POST policies — bytes go
  straight from client to bucket, never through the API. The HMAC upload token here
  is the same idea at small scale.
- Objects are immutable and versioned by key; nothing is overwritten. Lifecycle
  rules move raw sources to cold storage after transcode.

## 4. Transcode

- **Reference:** `media.js` runs real `ffmpeg`/`ffprobe` inline in the worker.
  - Audio → HLS AAC ladder (64k + 128k) + master playlist, plus a 128k MP3.
  - Video → vertical HLS ladder (720×1280, 480×854) H.264/AAC + master.
  - Waveform peaks for the scrubber.
- **Production:** a horizontally scaled worker fleet pulling the `transcode_jobs`
  queue off SQS/PubSub (or AWS MediaConvert for managed packaging). Jobs are
  idempotent on `(episode_id, attempt)`; failures retry with backoff, then dead-letter.
  GPU nodes only for the avatar/filter render tier.

## 5. Streaming

- Adaptive **HLS** is the primary format for in-app playback (every segment and
  playlist is served behind a short-lived signed ticket, so streams aren't
  hotlinkable). MP3 is kept for podcast-app compatibility and RSS enclosures.
- **Production:** signed CloudFront URLs / signed cookies at the edge; the API only
  mints tickets. Optional low-tier DRM (AES-128 HLS encryption) for gated content.

## 6. Rail Radio specifics

- **Open podcast RSS** (`rss.js`): RSS 2.0 + iTunes namespace, one feed per show,
  private feeds guarded by a per-show token. This is what lets a Rail show play in
  any podcast client, not just the Rail app — distribution without lock-in.
- Resume (`listen_progress`) and analytics (`play_events` → `episode_stats`:
  starts, completes, unique listeners, average % consumed) mirror how mature audio
  platforms split mutable position from append-only telemetry.

## 7. Rail Feed specifics

- **Capture modes** decide the render path:
  - `avatar` — recorded audio (or script→TTS) rendered to a talking-avatar video
    from the host's `avatar_cfg`. Identity stays sealed; no real face ever exists.
  - `rail_filter` — real footage, people replaced by their avatars, **original audio
    kept** (the AR/event format). CV detect→track→composite is a documented stub in
    `renders.js`; the pipeline around it is real.
  - `real_video` — real footage, opt-in.
- **Formats:** `solo`, `interview` (two hosts + usernames), `event` (AR-filtered
  crowd). Participants carry their own `@username` label because **avatars are not
  unique identifiers** — the username is the identity, the avatar is the look.
- **Ranking** (`ranking.js`): a transparent, inspectable score from engagement
  (board/save/completion/like) × recency — not an opaque desirability/ELO system.

## 8. The guardrails (non-negotiable, enforced in code)

- **Identity-last.** Hosts/listeners are `@username` + avatar config; legal identity
  lives in the ATS identity vault and is never joined into the media catalog.
- **Real faces never feed match ranking.** Any clip with a real face has
  `feeds_ranking = false`, is excluded from the ranked `/feed` entirely, and only
  appears in follow/line feeds. Verified by the e2e suite.
- **Nothing publishes un-reviewed.** The moderation gate runs on every episode and
  clip; real-video always gets a human look before going live.
- **Bias-audited signals.** Learned ranking signals pass a four-fifths-rule audit
  before they're allowed to move score (regulated hiring). The scorer is kept simple
  and legible so it can be audited.

## 9. Scaling & cost (production)

- Stateless API behind a load balancer; Postgres (primary + read replicas) for the
  catalog; the queue absorbs transcode bursts.
- Cost is dominated by egress (CDN) and transcode compute, both of which scale with
  watch-time, not catalog size — so hosting a large back-catalog is cheap and the
  marginal cost is listening. Cold storage for raw sources keeps the object store
  lean.
- Search & recommendations (phase 2): an index (OpenSearch) over shows/clips +
  per-line and per-skill recommendation feeds built from the same event stream.
