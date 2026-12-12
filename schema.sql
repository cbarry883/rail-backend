-- ============================================================================
-- Rail Media — audio + short-video hosting platform, canonical data model (PostgreSQL)
-- ----------------------------------------------------------------------------
-- This is the production schema. The reference service in src/ runs the same
-- shape on SQLite so it boots with no infrastructure; types here are the
-- Postgres originals (uuid, jsonb, timestamptz, enums, partial indexes).
--
-- Design notes live inline. The spine is:  shows -> episodes -> media_assets
--   -> renditions (HLS/MP3 outputs)  +  transcode_jobs (the pipeline)
--   +  moderation_reviews (the gate)  +  play_events / listen_progress
--   +  avatar_renders (Rail's avatar-voiced capture mode).
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";   -- gen_random_uuid()

-- ---------------------------------------------------------------------------
-- Tenancy. Rail is multi-tenant with no cap on firms/companies (see the
-- unlimited-tenants decision). A show belongs to an org; the catalog, storage
-- keys and analytics are all scoped by tenant_id for isolation + billing.
-- ---------------------------------------------------------------------------
CREATE TABLE tenants (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    slug          text UNIQUE NOT NULL,            -- e.g. 'rail', 'harbor-point'
    display_name  text NOT NULL,
    kind          text NOT NULL DEFAULT 'network'  -- network | firm | company
                  CHECK (kind IN ('network','firm','company')),
    seats         int,                             -- seats sold (set at provisioning / via PATCH)
    status        text NOT NULL DEFAULT 'active'   -- active | suspended
                  CHECK (status IN ('active','suspended')),
    onboarding_email text,                         -- where Rail sends the welcome
    onboarding_status text,                        -- none | queued | sent (Rail owns the send)
    onboarding_queued_at timestamptz,
    roles_posted  int,                             -- network-owned; pushed via PATCH (null = not synced)
    hires         int,                             -- network-owned; pushed via PATCH (null = not synced)
    created_at    timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Riders/hosts. Identity-last: the public handle is @username + avatar config.
-- Legal name/contact live elsewhere (the ATS identity vault) and are NOT joined
-- into the podcast catalog. avatar_cfg is the exact AvatarCfg from avatarArt.ts.
-- ---------------------------------------------------------------------------
CREATE TABLE hosts (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     uuid NOT NULL REFERENCES tenants(id),
    username      text NOT NULL,                   -- '@validation-rider' (no '@' stored)
    line          text NOT NULL                    -- red|orange|green|blue|purple|teal
                  CHECK (line IN ('red','orange','green','blue','purple','teal')),
    avatar_cfg    jsonb NOT NULL,                  -- {line,years,style,animal,industry,variant,acc}
    created_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, username)
);

-- ---------------------------------------------------------------------------
-- Shows = podcast/program. A show sits on a Rail line and has 1..n hosts.
-- One canonical RSS feed per show (open-podcast compatible) + an internal id.
-- ---------------------------------------------------------------------------
CREATE TABLE shows (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     uuid NOT NULL REFERENCES tenants(id),
    title         text NOT NULL,
    slug          text NOT NULL,
    description   text NOT NULL DEFAULT '',
    line          text NOT NULL
                  CHECK (line IN ('red','orange','green','blue','purple','teal')),
    language      text NOT NULL DEFAULT 'en-us',
    explicit      boolean NOT NULL DEFAULT false,
    cover_key     text,                            -- object-store key of 3000x3000 art
    category      text NOT NULL DEFAULT 'Careers',
    rss_token     text NOT NULL DEFAULT encode(gen_random_bytes(16),'hex'), -- private-feed key
    visibility    text NOT NULL DEFAULT 'network'  -- network | public | unlisted
                  CHECK (visibility IN ('network','public','unlisted')),
    created_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, slug)
);

CREATE TABLE show_hosts (
    show_id  uuid NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
    host_id  uuid NOT NULL REFERENCES hosts(id),
    role     text NOT NULL DEFAULT 'host',          -- host | cohost | guest
    PRIMARY KEY (show_id, host_id)
);

-- ---------------------------------------------------------------------------
-- Episodes. Lifecycle is a state machine, enforced in the app and mirrored by
-- allowed transitions in episode_status. An episode points at one source
-- media_asset and, once transcoded, exposes renditions for streaming/download.
--
--   draft -> uploading -> uploaded -> transcoding -> moderation
--         -> ready  (publishable)  -> published
--   any -> failed ;  published -> unpublished
-- ---------------------------------------------------------------------------
CREATE TABLE episodes (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    show_id         uuid NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
    tenant_id       uuid NOT NULL REFERENCES tenants(id),
    title           text NOT NULL,
    description     text NOT NULL DEFAULT '',
    episode_no      int,
    season_no       int,
    status          text NOT NULL DEFAULT 'draft'
                    CHECK (status IN ('draft','uploading','uploaded','transcoding',
                                      'moderation','ready','published','unpublished','failed')),
    capture_mode    text NOT NULL DEFAULT 'avatar'  -- Rail: how it was captured
                    CHECK (capture_mode IN ('avatar','real_video','audio_only')),
    source_asset_id uuid,                            -- -> media_assets.id (raw upload)
    duration_s      numeric,                         -- filled after probe
    transcript      text,                            -- auto-caption / ASR output
    chapters        jsonb NOT NULL DEFAULT '[]',     -- [{start_s,title}]
    published_at     timestamptz,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON episodes (show_id, published_at DESC);
CREATE INDEX ON episodes (status) WHERE status IN ('transcoding','moderation');

-- ---------------------------------------------------------------------------
-- Media assets = every immutable blob in object storage (raw uploads, HLS
-- segments, mp3s, cover art, avatar-render outputs). content-addressed-ish:
-- bucket + key + checksum. Nothing is overwritten; new versions get new keys.
-- ---------------------------------------------------------------------------
CREATE TABLE media_assets (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     uuid NOT NULL REFERENCES tenants(id),
    episode_id    uuid REFERENCES episodes(id) ON DELETE CASCADE,
    kind          text NOT NULL                    -- source | hls_segment | hls_playlist
                  CHECK (kind IN ('source','hls_segment','hls_playlist',
                                  'mp3','cover','avatar_video','waveform','transcript')),
    bucket        text NOT NULL,
    object_key    text NOT NULL,
    content_type  text NOT NULL,
    bytes         bigint NOT NULL DEFAULT 0,
    checksum      text,                            -- sha256
    created_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE (bucket, object_key)
);
CREATE INDEX ON media_assets (episode_id, kind);

-- ---------------------------------------------------------------------------
-- Renditions. One row per playable output of an episode: the HLS variant
-- playlists (multi-bitrate adaptive) and the progressive MP3 download that
-- podcast apps require. The master playlist ties the HLS variants together.
-- ---------------------------------------------------------------------------
CREATE TABLE renditions (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    episode_id    uuid NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
    protocol      text NOT NULL CHECK (protocol IN ('hls','mp3')),
    bitrate_kbps  int  NOT NULL,                   -- 64 / 128 / 256 ...
    codec         text NOT NULL DEFAULT 'aac',     -- aac | mp3
    playlist_key  text,                            -- HLS variant .m3u8 object key
    file_key      text,                            -- MP3 object key
    bytes         bigint NOT NULL DEFAULT 0,
    is_master     boolean NOT NULL DEFAULT false,  -- the HLS master.m3u8 row
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON renditions (episode_id);

-- ---------------------------------------------------------------------------
-- Transcode jobs = the pipeline. A job is enqueued on ingest, picked up by a
-- worker, runs ffmpeg to produce the renditions, probes duration, generates a
-- waveform, then advances the episode. Idempotent on (episode_id, attempt).
-- ---------------------------------------------------------------------------
CREATE TABLE transcode_jobs (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    episode_id    uuid NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
    state         text NOT NULL DEFAULT 'queued'
                  CHECK (state IN ('queued','running','succeeded','failed')),
    attempt       int  NOT NULL DEFAULT 1,
    profile       text NOT NULL DEFAULT 'standard-audio',  -- transcode preset name
    progress      int  NOT NULL DEFAULT 0,          -- 0..100
    error         text,
    enqueued_at   timestamptz NOT NULL DEFAULT now(),
    started_at    timestamptz,
    finished_at   timestamptz
);
CREATE INDEX ON transcode_jobs (state, enqueued_at) WHERE state IN ('queued','running');

-- ---------------------------------------------------------------------------
-- Moderation gate. Regulated-hiring network: nothing publishes until it passes.
-- Mirrors the identity-last + bias-audit posture used across Rail. A real-video
-- capture is flagged here so it is never fed into match ranking downstream.
-- ---------------------------------------------------------------------------
CREATE TABLE moderation_reviews (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    episode_id    uuid NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
    state         text NOT NULL DEFAULT 'pending'
                  CHECK (state IN ('pending','auto_passed','needs_human','approved','rejected')),
    auto_flags    jsonb NOT NULL DEFAULT '[]',      -- ['pii_in_transcript','off_topic',...]
    reviewer      text,                             -- staff handle when human-reviewed
    notes         text,
    decided_at    timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Avatar renders. Rail-specific: for capture_mode='avatar', the host records
-- audio (or a script -> TTS) and we render the talking avatar video from their
-- avatar_cfg. This produces an avatar_video media_asset consumed as a rendition.
-- ---------------------------------------------------------------------------
CREATE TABLE avatar_renders (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    episode_id    uuid NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
    host_id       uuid NOT NULL REFERENCES hosts(id),
    voice         text NOT NULL DEFAULT 'host_natural', -- host_natural | tts_*
    source        text NOT NULL DEFAULT 'recorded_audio'
                  CHECK (source IN ('recorded_audio','script_tts')),
    script        text,                             -- when source=script_tts
    state         text NOT NULL DEFAULT 'queued'
                  CHECK (state IN ('queued','running','succeeded','failed')),
    output_asset_id uuid REFERENCES media_assets(id),
    created_at    timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Playback. Two tables, as mature audio platforms split them:
--   listen_progress : latest resume position per (listener, episode)  [mutable]
--   play_events     : append-only telemetry (play/25/50/75/complete/seek) [immutable]
-- Analytics roll up from play_events; resume reads listen_progress.
-- listener_id is a pseudonymous device/user id — identity-last on playback too.
-- ---------------------------------------------------------------------------
CREATE TABLE listen_progress (
    listener_id   text NOT NULL,
    episode_id    uuid NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
    position_s    numeric NOT NULL DEFAULT 0,
    completed     boolean NOT NULL DEFAULT false,
    updated_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (listener_id, episode_id)
);

CREATE TABLE play_events (
    id            bigserial PRIMARY KEY,
    episode_id    uuid NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
    show_id       uuid NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
    tenant_id     uuid NOT NULL REFERENCES tenants(id),
    listener_id   text NOT NULL,
    event         text NOT NULL                     -- start|q1|q2|q3|complete|seek|pause
                  CHECK (event IN ('start','q1','q2','q3','complete','seek','pause')),
    position_s    numeric NOT NULL DEFAULT 0,
    client        text,                             -- ios|android|web|rss_app
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON play_events (show_id, created_at);
CREATE INDEX ON play_events (episode_id, event);

-- Rollup table the analytics worker maintains (so dashboards don't scan events).
CREATE TABLE episode_stats (
    episode_id    uuid PRIMARY KEY REFERENCES episodes(id) ON DELETE CASCADE,
    starts        bigint NOT NULL DEFAULT 0,
    completes     bigint NOT NULL DEFAULT 0,
    unique_listeners bigint NOT NULL DEFAULT 0,
    avg_pct       numeric NOT NULL DEFAULT 0,        -- avg % of episode consumed
    updated_at    timestamptz NOT NULL DEFAULT now()
);

-- ============================================================================
-- RAIL FEED — short-form vertical video surface (the same media/transcode/
-- moderation/avatar core as Rail Radio, with feed-specific catalog + ranking).
-- A clip is a <=90s vertical post. capture_mode decides how it's rendered:
--   avatar     : avatar-animated from recorded audio or script->TTS (identity sealed)
--   real_video : real footage, opt-in (NEVER fed into match ranking)
--   rail_filter: real footage with people replaced by their avatars, audio kept (AR)
-- Formats: solo, interview (two avatars + usernames), event (AR-filtered crowd).
-- ============================================================================
CREATE TABLE clips (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     uuid NOT NULL REFERENCES tenants(id),
    author_host_id uuid NOT NULL REFERENCES hosts(id),
    line          text NOT NULL
                  CHECK (line IN ('red','orange','green','blue','purple','teal')),
    caption       text NOT NULL DEFAULT '',
    format        text NOT NULL DEFAULT 'solo'
                  CHECK (format IN ('solo','interview','event')),
    capture_mode  text NOT NULL DEFAULT 'avatar'
                  CHECK (capture_mode IN ('avatar','real_video','rail_filter')),
    topic         text,                              -- 'a day in validation', 'GMP tips'
    status        text NOT NULL DEFAULT 'draft'
                  CHECK (status IN ('draft','uploading','uploaded','transcoding',
                                    'moderation','ready','published','unpublished','failed')),
    source_asset_id uuid REFERENCES media_assets(id),
    duration_s    numeric,
    transcript    text,                              -- auto-captions (always on)
    feeds_ranking boolean NOT NULL DEFAULT true,     -- false whenever a real face is shown
    published_at  timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON clips (line, published_at DESC);
CREATE INDEX ON clips (status) WHERE status IN ('transcoding','moderation');

-- Extra participants on a clip (interview = 2 hosts; event = many). Each carries
-- its own @username label because avatars are NOT unique identifiers.
CREATE TABLE clip_participants (
    clip_id   uuid NOT NULL REFERENCES clips(id) ON DELETE CASCADE,
    host_id   uuid NOT NULL REFERENCES hosts(id),
    label     text NOT NULL,                         -- '@rosa-validation' shown on the avatar
    role      text NOT NULL DEFAULT 'guest',         -- host | guest | attendee
    PRIMARY KEY (clip_id, host_id)
);

-- Rail Filter / AR jobs: replace detected people in real footage with their
-- avatars, keep the original audio. One job per clip; output is an avatar_video.
CREATE TABLE filter_jobs (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    clip_id       uuid NOT NULL REFERENCES clips(id) ON DELETE CASCADE,
    state         text NOT NULL DEFAULT 'queued'
                  CHECK (state IN ('queued','running','succeeded','failed')),
    detections    jsonb NOT NULL DEFAULT '[]',       -- [{track_id, host_id, frames}]
    output_asset_id uuid REFERENCES media_assets(id),
    error         text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    finished_at   timestamptz
);

-- Follows (rider follows a line or another rider) — drives the "By line" feed.
CREATE TABLE follows (
    follower_id   text NOT NULL,                     -- pseudonymous viewer id
    target_kind   text NOT NULL CHECK (target_kind IN ('line','host','show')),
    target_id     text NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (follower_id, target_kind, target_id)
);

-- Feed engagement = append-only telemetry, the clip analogue of play_events.
-- watch (ms watched), like, save, board (the hire-intent action), share, skip.
CREATE TABLE feed_events (
    id            bigserial PRIMARY KEY,
    clip_id       uuid NOT NULL REFERENCES clips(id) ON DELETE CASCADE,
    tenant_id     uuid NOT NULL REFERENCES tenants(id),
    viewer_id     text NOT NULL,
    event         text NOT NULL
                  CHECK (event IN ('impression','watch','complete','like','save','share','board','skip','follow')),
    watch_ms      int NOT NULL DEFAULT 0,
    client        text,
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON feed_events (clip_id, event);
CREATE INDEX ON feed_events (viewer_id, created_at);

-- Per-clip rollup the ranking worker maintains (so the feed query stays O(1)).
-- NOTE: ranking features are engagement + relevance only; a clip that shows a
-- real face has feeds_ranking=false and is excluded from the ranked/"For you"
-- feed entirely — it only appears in follow/line feeds. Bias-audited (4/5 rule).
CREATE TABLE clip_stats (
    clip_id            uuid PRIMARY KEY REFERENCES clips(id) ON DELETE CASCADE,
    impressions        bigint NOT NULL DEFAULT 0,
    completes          bigint NOT NULL DEFAULT 0,
    likes              bigint NOT NULL DEFAULT 0,
    saves              bigint NOT NULL DEFAULT 0,
    boards             bigint NOT NULL DEFAULT 0,    -- hire-intent taps
    avg_watch_ms       numeric NOT NULL DEFAULT 0,
    completion_rate    numeric NOT NULL DEFAULT 0,
    rank_score         numeric NOT NULL DEFAULT 0,   -- recomputed by ranking worker
    updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON clip_stats (rank_score DESC);
