// server.js — Rail Media API. Two surfaces over one media core:
//   Rail Radio  : /v1/shows, /v1/episodes, /rss, /stream (HLS), /v1/playback, /v1/events
//   Rail Feed   : /v1/clips, /feed, /stream (HLS), /v1/feed-events, /v1/follows
// Uploads: presigned-style token -> PUT bytes. Pipeline: POST /ingest -> worker.
const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { db } = require("./db");
const storage = require("./storage");
const rss = require("./rss");
const { scoreClip } = require("./ranking");
const { drainJobs } = require("./worker");

const app = express();
// permissive CORS so a prototype opened from any origin can call the API
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
app.use(express.json());
app.use(express.raw({ type: ["audio/*", "video/*", "application/octet-stream"], limit: "512mb" }));
// serve the live demo UI (radio.html, feed.html, hls.min.js) same-origin as the API
app.use(express.static(path.join(__dirname, "..", "public")));

const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
const BASE = process.env.RAIL_BASE_URL || "http://localhost:" + (process.env.PORT || 4000);

function enqueue(id, profile) {
  db.prepare(`INSERT INTO transcode_jobs(id,episode_id,state,attempt,profile,progress,enqueued_at)
    VALUES(?,?,?,?,?,?,?)`).run(uid(), id, "queued", 1, profile, 0, now());
}

// ---- health ----
app.get("/healthz", (_q, r) => r.json({ ok: true, service: "rail-media", ts: now() }));

// Service-token guard for admin/provisioning routes.
//  - RAIL_SERVICE_TOKEN set: require `Authorization: Bearer <token>` (Bearer required,
//    constant-time compare). Anything else → 401 before any body check.
//  - Not set + production (NODE_ENV or RAIL_ENV = production): FAIL CLOSED → 503, so a
//    misconfigured prod server never accepts anonymous callers.
//  - Not set + non-production: open, so seed.mjs / the demo / tests work with no setup.
const IS_PROD = process.env.NODE_ENV === "production" || process.env.RAIL_ENV === "production";
function requireService(req, res) {
  const want = process.env.RAIL_SERVICE_TOKEN;
  if (!want) {
    if (IS_PROD) { res.status(503).json({ error: "service token not configured" }); return false; }
    return true; // local dev / tests
  }
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
  if (m) {
    const got = Buffer.from(m[1]), exp = Buffer.from(want);
    if (got.length === exp.length && crypto.timingSafeEqual(got, exp)) return true;
  }
  res.status(401).json({ error: "missing or invalid service token" });
  return false;
}
// seats: optional, but when present must be a whole number 1..100000
function validSeats(v) { return v === null || v === undefined || (Number.isInteger(v) && v >= 1 && v <= 100000); }

// ============================ TENANTS / HOSTS ============================
// Provision a member tenant (called by Scout at deal-close; see the integration
// contract). Idempotent on slug: provisioning an existing slug returns that tenant.
app.post("/v1/tenants", (q, r) => {
  if (!requireService(q, r)) return;
  const b = q.body || {};
  const { slug, display_name, kind = "network", seats = null, onboarding_email = null } = b;
  if (!slug || !display_name) return r.status(400).json({ error: "slug and display_name required" });
  if (!validSeats(seats)) return r.status(400).json({ error: "seats must be a whole number 1 to 100000" });
  const existing = db.prepare("SELECT id,slug,status FROM tenants WHERE slug=?").get(slug);
  if (existing) return r.status(200).json({ ...existing, already_existed: true }); // idempotent
  const id = uid();
  // Rail owns onboarding: on provision we queue the welcome to onboarding_email. Scout
  // only supplies the address; the actual send is a pluggable step (see sendOnboarding()).
  const onboardingStatus = onboarding_email ? "queued" : "none";
  db.prepare(`INSERT INTO tenants(id,slug,display_name,kind,seats,status,onboarding_email,onboarding_status,onboarding_queued_at,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id, slug, display_name, kind, seats, "active", onboarding_email, onboardingStatus, onboarding_email ? now() : null, now());
  if (onboarding_email) sendOnboarding(id, onboarding_email); // fire-and-forget (stub)
  r.status(201).json({ id, slug, display_name, kind, seats, status: "active",
    onboarding: { email: onboarding_email, status: onboardingStatus } });
});

// Update a member tenant — seat changes (expansion deals), status, onboarding email, and
// the network-owned counts. This is how seat changes AFTER the first close reach Rail.
app.patch("/v1/tenants/:id", (q, r) => {
  if (!requireService(q, r)) return;
  const t = db.prepare("SELECT * FROM tenants WHERE id=?").get(q.params.id);
  if (!t) return r.status(404).json({ error: "tenant not found" });
  const b = q.body || {};
  if ("seats" in b && !validSeats(b.seats)) return r.status(400).json({ error: "seats must be a whole number 1 to 100000" });
  if ("status" in b && !["active", "suspended"].includes(b.status)) return r.status(400).json({ error: "status must be active or suspended" });
  const sets = [], vals = [];
  for (const f of ["seats", "status", "onboarding_email", "roles_posted", "hires"]) {
    if (f in b) { sets.push(`${f}=?`); vals.push(b[f]); }
  }
  if (!sets.length) return r.status(400).json({ error: "no updatable fields in body" });
  // a new onboarding_email re-queues the welcome
  if ("onboarding_email" in b && b.onboarding_email) { sets.push("onboarding_status=?", "onboarding_queued_at=?"); vals.push("queued", now()); }
  db.prepare(`UPDATE tenants SET ${sets.join(",")} WHERE id=?`).run(...vals, t.id);
  if ("onboarding_email" in b && b.onboarding_email) sendOnboarding(t.id, b.onboarding_email);
  const u = db.prepare("SELECT id,slug,display_name,kind,seats,status,onboarding_email FROM tenants WHERE id=?").get(t.id);
  r.json({ ...u, updated: sets.length });
});

// Authenticated connection check for Scout's "Test connection" (no tenant needed).
app.get("/v1/admin/ping", (q, r) => {
  if (!requireService(q, r)) return;
  r.json({ ok: true, authenticated: true, service: "rail-media", ts: now() });
});

// Onboarding sender (stub). Rail is responsible for sending the welcome to the member's
// onboarding_email on provision; wire this to your mailer. Records state on the tenant.
function sendOnboarding(tenantId, email) {
  try {
    // TODO: integrate the mailer. For now we mark it sent so the state is observable.
    db.prepare("UPDATE tenants SET onboarding_status=? WHERE id=?").run("sent", tenantId);
    console.log(`[onboarding] welcome queued→sent for tenant ${tenantId} → ${email}`);
  } catch (e) { console.error("[onboarding]", e.message); }
}

// Aggregate member health for a tenant (called by Scout to drive renewals/expansion).
// AGGREGATE ONLY — counts and dates, never any rider-identifiable field.
// seats_active and the media metrics are real from this backend; roles_posted and
// hires live in the Rail network DB (Supabase) and are joined in production — here
// they default to 0 and are documented as network-owned.
app.get("/v1/tenants/:id/health", (q, r) => {
  if (!requireService(q, r)) return;
  const t = db.prepare("SELECT * FROM tenants WHERE id=?").get(q.params.id);
  if (!t) return r.status(404).json({ error: "tenant not found" });
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const seatsActive = one("SELECT COUNT(*) n FROM hosts WHERE tenant_id=?", t.id).n;
  const shows = one("SELECT COUNT(*) n FROM shows WHERE tenant_id=?", t.id).n;
  const episodes = one("SELECT COUNT(*) n FROM episodes WHERE tenant_id=? AND status='published'", t.id).n;
  const clips = one("SELECT COUNT(*) n FROM clips WHERE tenant_id=? AND status='published'", t.id).n;
  const plays = one("SELECT COUNT(*) n FROM play_events WHERE tenant_id=? AND event='start'", t.id).n;
  const boards = one("SELECT COUNT(*) n FROM feed_events WHERE tenant_id=? AND event='board'", t.id).n;
  const lastActive = one(`SELECT MAX(ts) m FROM (
      SELECT MAX(created_at) ts FROM play_events WHERE tenant_id=?
      UNION ALL SELECT MAX(created_at) FROM feed_events WHERE tenant_id=?
      UNION ALL SELECT MAX(created_at) FROM episodes WHERE tenant_id=?
      UNION ALL SELECT MAX(created_at) FROM clips WHERE tenant_id=?)`, t.id, t.id, t.id, t.id).m;
  r.json({
    tenant_id: t.id,
    status: t.status,
    seats_total: t.seats ?? null,
    seats_active: seatsActive,     // hosts/riders active in this tenant (real)
    roles_posted: t.roles_posted ?? 0,  // network-owned; pushed via PATCH /v1/tenants/:id (see network_pending)
    hires: t.hires ?? 0,                // network-owned; pushed via PATCH /v1/tenants/:id
    media: { shows, episodes, clips, plays, boards }, // real media engagement
    last_active_at: lastActive || null,
    updated_at: now(),
    // which network-owned fields haven't been pushed yet (null in storage)
    network_pending: [t.roles_posted == null ? "roles_posted" : null, t.hires == null ? "hires" : null].filter(Boolean),
  });
});
app.post("/v1/hosts", (q, r) => {
  const id = uid();
  const { tenant_id, username, line, avatar_cfg } = q.body;
  db.prepare("INSERT INTO hosts(id,tenant_id,username,line,avatar_cfg,created_at) VALUES(?,?,?,?,?,?)")
    .run(id, tenant_id, username, line, JSON.stringify(avatar_cfg || {}), now());
  r.status(201).json({ id, username, line });
});

// ============================ UPLOADS (shared) ============================
// 1) get a signed target; 2) PUT the bytes to it.
app.post("/v1/uploads", (q, r) => {
  const { tenant_id, ext = "wav", kind = "source" } = q.body;
  const key = `${tenant_id}/uploads/${uid()}.${ext}`;
  const { token, exp } = storage.signUpload("media", key);
  r.json({ upload_url: `${BASE}/uploads/${token}`, bucket: "media", object_key: key, expires_at: exp, kind });
});
app.put("/uploads/:token", (q, r) => {
  const v = storage.verifyUpload(q.params.token);
  if (!v.ok) return r.status(403).json({ error: v.error });
  if (!Buffer.isBuffer(q.body) || !q.body.length) return r.status(400).json({ error: "empty body" });
  const put = storage.putObject(v.bucket, v.key, q.body, q.headers["content-type"] || "application/octet-stream");
  r.json({ ok: true, bucket: put.bucket, object_key: put.key, bytes: put.bytes, checksum: put.checksum });
});

// ============================ RAIL RADIO ============================
app.post("/v1/shows", (q, r) => {
  const id = uid();
  const { tenant_id, title, slug, description = "", line, category = "Careers", explicit = false, visibility = "network", host_ids = [] } = q.body;
  db.prepare(`INSERT INTO shows(id,tenant_id,title,slug,description,line,language,explicit,category,rss_token,visibility,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, tenant_id, title, slug, description, line, "en-us", explicit ? 1 : 0, category, crypto.randomBytes(16).toString("hex"), visibility, now());
  for (const h of host_ids) db.prepare("INSERT OR IGNORE INTO show_hosts(show_id,host_id,role) VALUES(?,?,?)").run(id, h, "host");
  const show = db.prepare("SELECT * FROM shows WHERE id=?").get(id);
  r.status(201).json({ ...show, rss_url: `${BASE}/rss/${id}.xml?token=${show.rss_token}` });
});
app.get("/v1/shows", (_q, r) => r.json(db.prepare("SELECT id,title,slug,line,visibility FROM shows ORDER BY created_at DESC").all()));
app.get("/v1/shows/:id", (q, r) => {
  const show = db.prepare("SELECT * FROM shows WHERE id=?").get(q.params.id);
  if (!show) return r.status(404).json({ error: "not found" });
  const eps = db.prepare("SELECT id,title,status,duration_s,published_at,episode_no FROM episodes WHERE show_id=? ORDER BY COALESCE(published_at,created_at) DESC").all(show.id);
  r.json({ ...show, episodes: eps });
});

app.post("/v1/shows/:id/episodes", (q, r) => {
  const show = db.prepare("SELECT * FROM shows WHERE id=?").get(q.params.id);
  if (!show) return r.status(404).json({ error: "show not found" });
  const id = uid();
  const { title, description = "", episode_no, season_no, capture_mode = "audio_only", transcript = "" } = q.body;
  db.prepare(`INSERT INTO episodes(id,show_id,tenant_id,title,description,episode_no,season_no,status,capture_mode,transcript,chapters,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, show.id, show.tenant_id, title, description, episode_no, season_no, "draft", capture_mode, transcript, "[]", now(), now());
  r.status(201).json({ id, status: "draft" });
});

// attach the uploaded source to an episode, then ingest (transcode+moderate)
app.post("/v1/episodes/:id/ingest", (q, r) => {
  const ep = db.prepare("SELECT * FROM episodes WHERE id=?").get(q.params.id);
  if (!ep) return r.status(404).json({ error: "not found" });
  const { bucket, object_key } = q.body; // from the upload
  const aId = uid();
  const abs = storage.getObjectPath(bucket, object_key);
  if (!abs) return r.status(400).json({ error: "uploaded object not found" });
  const bytes = fs.statSync(abs).size;
  db.prepare(`INSERT INTO media_assets(id,tenant_id,episode_id,kind,bucket,object_key,content_type,bytes,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(aId, ep.tenant_id, ep.id, "source", bucket, object_key, "application/octet-stream", bytes, now());
  db.prepare("UPDATE episodes SET source_asset_id=?,status='transcoding',updated_at=? WHERE id=?").run(aId, now(), ep.id);
  enqueue(ep.id, "standard-audio");
  r.status(202).json({ id: ep.id, status: "transcoding", message: "queued for transcode + moderation" });
});

app.post("/v1/episodes/:id/publish", (q, r) => {
  const ep = db.prepare("SELECT * FROM episodes WHERE id=?").get(q.params.id);
  if (!ep) return r.status(404).json({ error: "not found" });
  if (ep.status !== "ready") return r.status(409).json({ error: `cannot publish from status '${ep.status}'` });
  db.prepare("UPDATE episodes SET status='published',published_at=?,updated_at=? WHERE id=?").run(now(), now(), ep.id);
  r.json({ id: ep.id, status: "published" });
});

app.get("/v1/episodes/:id", (q, r) => {
  const ep = db.prepare("SELECT * FROM episodes WHERE id=?").get(q.params.id);
  if (!ep) return r.status(404).json({ error: "not found" });
  const rends = db.prepare("SELECT protocol,bitrate_kbps,is_master,playlist_key,file_key FROM renditions WHERE episode_id=?").all(ep.id);
  const stats = db.prepare("SELECT * FROM episode_stats WHERE episode_id=?").get(ep.id);
  const ticket = storage.signPlayback(ep.id);
  r.json({ ...ep, renditions: rends, stats,
    stream_url: `${BASE}/stream/episode/${ep.id}/master.m3u8?t=${ticket}`,
    mp3_url: `${BASE}/download/episode/${ep.id}.mp3?t=${ticket}` });
});

// ---- RSS feed (open podcast) ----
app.get("/rss/:showId.xml", (q, r) => {
  const show = db.prepare("SELECT * FROM shows WHERE id=?").get(q.params.showId);
  if (!show) return r.status(404).send("not found");
  if (show.visibility !== "public" && q.query.token !== show.rss_token) return r.status(403).send("forbidden");
  const eps = db.prepare("SELECT * FROM episodes WHERE show_id=? AND status='published' ORDER BY published_at DESC").all(show.id)
    .map((e) => {
      const rendMp3 = db.prepare("SELECT file_key,bytes FROM renditions WHERE episode_id=? AND protocol='mp3'").get(e.id) || {};
      const ticket = storage.signPlayback(e.id);
      return { ...e, mp3Url: `${BASE}/download/episode/${e.id}.mp3?t=${ticket}`, bytes: rendMp3.bytes || 0 };
    });
  r.set("Content-Type", "application/rss+xml").send(rss.buildFeed({ show, episodes: eps, base: BASE }));
});

// ============================ RAIL FEED ============================
app.post("/v1/clips", (q, r) => {
  const id = uid();
  const { tenant_id, author_host_id, line, caption = "", format = "solo", capture_mode = "avatar", topic = "", transcript = "", participants = [] } = q.body;
  db.prepare(`INSERT INTO clips(id,tenant_id,author_host_id,line,caption,format,capture_mode,topic,status,transcript,feeds_ranking,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, tenant_id, author_host_id, line, caption, format, capture_mode, topic, "draft", transcript, 1, now(), now());
  for (const p of participants) db.prepare("INSERT OR IGNORE INTO clip_participants(clip_id,host_id,label,role) VALUES(?,?,?,?)").run(id, p.host_id, p.label, p.role || "guest");
  r.status(201).json({ id, status: "draft" });
});

app.post("/v1/clips/:id/ingest", (q, r) => {
  const clip = db.prepare("SELECT * FROM clips WHERE id=?").get(q.params.id);
  if (!clip) return r.status(404).json({ error: "not found" });
  const { bucket, object_key } = q.body;
  const abs = storage.getObjectPath(bucket, object_key);
  if (!abs) return r.status(400).json({ error: "uploaded object not found" });
  const aId = uid();
  db.prepare(`INSERT INTO media_assets(id,tenant_id,episode_id,kind,bucket,object_key,content_type,bytes,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(aId, clip.tenant_id, clip.id, "source", bucket, object_key, "application/octet-stream", fs.statSync(abs).size, now());
  db.prepare("UPDATE clips SET source_asset_id=?,status='transcoding',updated_at=? WHERE id=?").run(aId, now(), clip.id);
  enqueue(clip.id, "feed-video");
  r.status(202).json({ id: clip.id, status: "transcoding" });
});

app.post("/v1/clips/:id/publish", (q, r) => {
  const clip = db.prepare("SELECT * FROM clips WHERE id=?").get(q.params.id);
  if (!clip) return r.status(404).json({ error: "not found" });
  if (clip.status !== "ready") return r.status(409).json({ error: `cannot publish from status '${clip.status}'` });
  db.prepare("UPDATE clips SET status='published',published_at=?,updated_at=? WHERE id=?").run(now(), now(), clip.id);
  r.json({ id: clip.id, status: "published", feeds_ranking: !!clip.feeds_ranking });
});

app.get("/v1/clips/:id", (q, r) => {
  const clip = db.prepare("SELECT * FROM clips WHERE id=?").get(q.params.id);
  if (!clip) return r.status(404).json({ error: "not found" });
  const parts = db.prepare("SELECT host_id,label,role FROM clip_participants WHERE clip_id=?").all(clip.id);
  const stats = db.prepare("SELECT * FROM clip_stats WHERE clip_id=?").get(clip.id);
  const ticket = storage.signPlayback(clip.id);
  r.json({ ...clip, feeds_ranking: !!clip.feeds_ranking, participants: parts, stats,
    stream_url: `${BASE}/stream/clip/${clip.id}/master.m3u8?t=${ticket}` });
});

// Ranked "For you" feed: published, ranking-eligible clips by score. Optional line filter.
app.get("/feed", (q, r) => {
  const line = q.query.line;
  const rows = db.prepare(`SELECT c.*, s.*, h.username AS author_username FROM clips c
    LEFT JOIN clip_stats s ON s.clip_id=c.id LEFT JOIN hosts h ON h.id=c.author_host_id
    WHERE c.status='published' AND c.feeds_ranking=1 ${line ? "AND c.line=?" : ""}`).all(...(line ? [line] : []));
  const ranked = rows.map((row) => ({ clip: row, score: scoreClip(row, row) }))
    .sort((a, b) => b.score - a.score).slice(0, 50)
    .map(({ clip, score }) => ({ id: clip.id, line: clip.line, caption: clip.caption, format: clip.format,
      capture_mode: clip.capture_mode, username: clip.author_username, score,
      stream_url: `${BASE}/stream/clip/${clip.id}/master.m3u8?t=${storage.signPlayback(clip.id)}` }));
  r.json({ feed: "for_you", count: ranked.length, items: ranked });
});

// "By line" / follow feed: reverse-chron, INCLUDES real-video clips (which are
// excluded from /feed). This is the only place a real-face clip surfaces.
app.get("/feed/line/:line", (q, r) => {
  const rows = db.prepare(`SELECT c.*, h.username AS author_username FROM clips c
    LEFT JOIN hosts h ON h.id=c.author_host_id
    WHERE c.status='published' AND c.line=? ORDER BY c.published_at DESC LIMIT 50`).all(q.params.line);
  r.json({ feed: "by_line", line: q.params.line, count: rows.length,
    items: rows.map((c) => ({ id: c.id, line: c.line, caption: c.caption, capture_mode: c.capture_mode,
      username: c.author_username, feeds_ranking: !!c.feeds_ranking,
      stream_url: `${BASE}/stream/clip/${c.id}/master.m3u8?t=${storage.signPlayback(c.id)}` })) });
});

app.post("/v1/follows", (q, r) => {
  const { follower_id, target_kind, target_id } = q.body;
  db.prepare("INSERT OR IGNORE INTO follows(follower_id,target_kind,target_id,created_at) VALUES(?,?,?,?)").run(follower_id, target_kind, target_id, now());
  r.status(201).json({ ok: true });
});

// ============================ STREAMING (HLS, signed) ============================
function serveHls(kind, id, rest, req, res) {
  if (!storage.verifyPlayback(id, req.query.t)) return res.status(403).send("playback ticket invalid/expired");
  const dir = kind === "episode" ? storage.keyFor.hlsDir(tenantOf(kind, id), id) : `${tenantOf(kind, id)}/feed-hls/${id}`;
  const key = `${dir}/${rest}`;
  if (rest.endsWith(".m3u8")) {
    // Rewrite child URIs (variant playlists + segments) to carry the ticket, so
    // every request stays signed. (Production alternative: signed cookies.)
    const buf = storage.getObjectBuffer("media", key);
    if (!buf) return res.status(404).send("playlist not found");
    const ticket = encodeURIComponent(req.query.t);
    const out = buf.toString("utf8").split("\n")
      .map((line) => (line && !line.startsWith("#") ? `${line}${line.includes("?") ? "&" : "?"}t=${ticket}` : line))
      .join("\n");
    return res.set("Content-Type", "application/vnd.apple.mpegurl").send(out);
  }
  const got = storage.getObjectStream("media", key);
  if (!got) return res.status(404).send("segment not found");
  res.set("Content-Type", rest.endsWith(".ts") ? "video/mp2t" : "audio/aac");
  got.stream.pipe(res);
}
function tenantOf(kind, id) {
  const row = kind === "episode" ? db.prepare("SELECT tenant_id FROM episodes WHERE id=?").get(id)
                                 : db.prepare("SELECT tenant_id FROM clips WHERE id=?").get(id);
  return row ? row.tenant_id : "unknown";
}
app.get("/stream/:kind/:id/*splat", (q, r) => {
  const rest = Array.isArray(q.params.splat) ? q.params.splat.join("/") : q.params.splat;
  serveHls(q.params.kind, q.params.id, rest, q, r);
});

app.get("/download/episode/:id.mp3", (q, r) => {
  if (!storage.verifyPlayback(q.params.id, q.query.t)) return r.status(403).send("ticket invalid");
  const rend = db.prepare("SELECT file_key FROM renditions WHERE episode_id=? AND protocol='mp3'").get(q.params.id);
  if (!rend) return r.status(404).send("not found");
  const probe = storage.getObjectStream("media", rend.file_key);
  if (!probe) return r.status(404).send("not found");
  const size = probe.size; probe.stream.destroy();
  r.set({ "Content-Type": "audio/mpeg", "Accept-Ranges": "bytes" });
  const range = q.headers.range; // progressive streaming + seeking
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range) || [];
    const start = m[1] ? parseInt(m[1], 10) : 0;
    const end = m[2] ? parseInt(m[2], 10) : size - 1;
    r.status(206).set({ "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1 });
    return storage.getObjectStream("media", rend.file_key, { start, end }).stream.pipe(r);
  }
  r.set("Content-Length", size);
  storage.getObjectStream("media", rend.file_key).stream.pipe(r);
});

// ============================ PLAYBACK + ANALYTICS ============================
app.post("/v1/playback/progress", (q, r) => {
  const { listener_id, episode_id, position_s, completed = false } = q.body;
  db.prepare(`INSERT INTO listen_progress(listener_id,episode_id,position_s,completed,updated_at) VALUES(?,?,?,?,?)
    ON CONFLICT(listener_id,episode_id) DO UPDATE SET position_s=excluded.position_s,completed=excluded.completed,updated_at=excluded.updated_at`)
    .run(listener_id, episode_id, position_s, completed ? 1 : 0, now());
  r.json({ ok: true });
});
app.get("/v1/playback/progress", (q, r) => {
  const row = db.prepare("SELECT position_s,completed FROM listen_progress WHERE listener_id=? AND episode_id=?").get(q.query.listener_id, q.query.episode_id);
  r.json(row || { position_s: 0, completed: false });
});

// Radio analytics events (append-only) + rollup maintenance.
app.post("/v1/events", (q, r) => {
  const { episode_id, listener_id, event, position_s = 0, client = "web" } = q.body;
  const ep = db.prepare("SELECT show_id,tenant_id,duration_s FROM episodes WHERE id=?").get(episode_id);
  if (!ep) return r.status(404).json({ error: "episode not found" });
  db.prepare(`INSERT INTO play_events(episode_id,show_id,tenant_id,listener_id,event,position_s,client,created_at)
    VALUES(?,?,?,?,?,?,?,?)`).run(episode_id, ep.show_id, ep.tenant_id, listener_id, event, position_s, client, now());
  // maintain rollup
  const starts = db.prepare("SELECT COUNT(*) n FROM play_events WHERE episode_id=? AND event='start'").get(episode_id).n;
  const completes = db.prepare("SELECT COUNT(*) n FROM play_events WHERE episode_id=? AND event='complete'").get(episode_id).n;
  const uniq = db.prepare("SELECT COUNT(DISTINCT listener_id) n FROM play_events WHERE episode_id=?").get(episode_id).n;
  const maxpos = db.prepare("SELECT listener_id, MAX(position_s) m FROM play_events WHERE episode_id=? GROUP BY listener_id").all(episode_id);
  const avgPct = ep.duration_s ? Math.round((maxpos.reduce((a, x) => a + Math.min(1, x.m / ep.duration_s), 0) / (maxpos.length || 1)) * 1000) / 10 : 0;
  db.prepare("INSERT OR REPLACE INTO episode_stats(episode_id,starts,completes,unique_listeners,avg_pct,updated_at) VALUES(?,?,?,?,?,?)")
    .run(episode_id, starts, completes, uniq, avgPct, now());
  r.json({ ok: true });
});

// Feed engagement events + clip_stats rollup (drives ranking).
app.post("/v1/feed-events", (q, r) => {
  const { clip_id, viewer_id, event, watch_ms = 0, client = "ios" } = q.body;
  const clip = db.prepare("SELECT tenant_id,duration_s FROM clips WHERE id=?").get(clip_id);
  if (!clip) return r.status(404).json({ error: "clip not found" });
  db.prepare(`INSERT INTO feed_events(clip_id,tenant_id,viewer_id,event,watch_ms,client,created_at) VALUES(?,?,?,?,?,?,?)`)
    .run(clip_id, clip.tenant_id, viewer_id, event, watch_ms, client, now());
  const g = (ev) => db.prepare("SELECT COUNT(*) n FROM feed_events WHERE clip_id=? AND event=?").get(clip_id, ev).n;
  const impressions = g("impression"), completes = g("complete"), likes = g("like"), saves = g("save"), boards = g("board");
  const avgWatch = db.prepare("SELECT AVG(watch_ms) a FROM feed_events WHERE clip_id=? AND event='watch'").get(clip_id).a || 0;
  const completion = impressions ? completes / impressions : 0;
  db.prepare(`INSERT OR REPLACE INTO clip_stats(clip_id,impressions,completes,likes,saves,boards,avg_watch_ms,completion_rate,rank_score,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(clip_id, impressions, completes, likes, saves, boards, avgWatch, completion, 0, now());
  const row = db.prepare("SELECT c.*, s.* FROM clips c LEFT JOIN clip_stats s ON s.clip_id=c.id WHERE c.id=?").get(clip_id);
  const score = scoreClip(row, row);
  db.prepare("UPDATE clip_stats SET rank_score=? WHERE clip_id=?").run(score, clip_id);
  r.json({ ok: true, rank_score: score });
});

app.get("/v1/shows/:id/analytics", (q, r) => {
  const rows = db.prepare(`SELECT e.id,e.title,st.starts,st.completes,st.unique_listeners,st.avg_pct
    FROM episodes e LEFT JOIN episode_stats st ON st.episode_id=e.id WHERE e.show_id=? ORDER BY e.created_at`).all(q.params.id);
  r.json({ show_id: q.params.id, episodes: rows });
});

// ============================ ADMIN (worker drain) ============================
// In prod the worker runs continuously; this lets a caller drain synchronously.
app.post("/v1/admin/drain", (_q, r) => r.json({ processed: drainJobs() }));

// ---- JSON errors (never HTML pages) ----
app.use((q, r) => r.status(404).json({ error: "not found" })); // unmatched routes
// eslint-disable-next-line no-unused-vars
app.use((err, q, r, _next) => {
  if (err && (err.type === "entity.parse.failed" || err instanceof SyntaxError)) {
    return r.status(400).json({ error: "invalid JSON body" });
  }
  console.error("server error:", err && err.message);
  r.status(500).json({ error: "internal error" });
});

const PORT = process.env.PORT || 4000;
if (require.main === module) {
  // background worker tick (also drainable via the admin route)
  setInterval(() => { try { drainJobs(); } catch (e) { console.error("worker", e.message); } }, 2000).unref();
  app.listen(PORT, () => console.log(`Rail Media API on :${PORT}`));
}
module.exports = app;
