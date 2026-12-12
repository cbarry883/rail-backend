// worker.js — the pipeline worker. Pulls queued transcode_jobs, runs the real
// ffmpeg pipeline, writes renditions + assets, runs moderation, advances state.
// In production this is a fleet off SQS/PubSub; here drainJobs() runs the queue
// inline (called on a timer and by POST /v1/admin/drain for deterministic runs).
const path = require("path");
const crypto = require("crypto");
const { db } = require("./db");
const storage = require("./storage");
const media = require("./media");
const renders = require("./renders");
const { autoReview } = require("./moderation");

const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID();

function asset(tenant_id, episode_id, kind, put) {
  const id = uid();
  db.prepare(`INSERT INTO media_assets(id,tenant_id,episode_id,kind,bucket,object_key,content_type,bytes,checksum,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id, tenant_id, episode_id, kind, put.bucket, put.key, put.contentType, put.bytes, put.checksum, now());
  return id;
}

function processEpisodeJob(job) {
  const ep = db.prepare("SELECT * FROM episodes WHERE id=?").get(job.episode_id);
  const src = db.prepare("SELECT * FROM media_assets WHERE id=?").get(ep.source_asset_id);
  const srcPath = storage.localizeToTmp(src.bucket, src.object_key);

  // 1) probe + waveform
  const dur = media.probeDuration(srcPath);
  const peaks = media.waveformPeaks(srcPath);

  // 2) HLS (adaptive) + MP3 (podcast enclosure) — real ffmpeg
  const hlsKeyDir = storage.keyFor.hlsDir(ep.tenant_id, ep.id);
  const hlsOut = path.join(storage.ROOT, "media", hlsKeyDir);
  const hls = media.audioToHls(srcPath, hlsOut, [64, 128]);
  const mp3Local = path.join(hlsOut, "audio-128k.mp3");
  media.audioToMp3(srcPath, mp3Local, 128);

  // register assets
  const mp3Key = storage.keyFor.mp3(ep.tenant_id, ep.id, 128);
  const mp3Put = storage.putObject("media", mp3Key, mp3Local, "audio/mpeg");
  asset(ep.tenant_id, ep.id, "mp3", mp3Put);
  asset(ep.tenant_id, ep.id, "hls_playlist",
    storage.putObject("media", `${hlsKeyDir}/master.m3u8`, path.join(hlsOut, "master.m3u8"), "application/vnd.apple.mpegurl"));

  // renditions
  db.prepare(`INSERT INTO renditions(id,episode_id,protocol,bitrate_kbps,codec,playlist_key,file_key,bytes,is_master,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(uid(), ep.id, "hls", 128, "aac", `${hlsKeyDir}/master.m3u8`, null, 0, 1, now());
  db.prepare(`INSERT INTO renditions(id,episode_id,protocol,bitrate_kbps,codec,playlist_key,file_key,bytes,is_master,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(uid(), ep.id, "mp3", 128, "mp3", null, mp3Key, mp3Put.bytes, 0, now());

  // 3) moderation gate
  const review = autoReview({ transcript: ep.transcript || "", capture_mode: ep.capture_mode });
  db.prepare(`INSERT INTO moderation_reviews(id,episode_id,state,auto_flags,created_at,decided_at)
    VALUES(?,?,?,?,?,?)`).run(uid(), ep.id, review.state, JSON.stringify(review.flags), now(),
      review.state === "auto_passed" ? now() : null);

  const nextStatus = review.state === "auto_passed" ? "ready" : "moderation";
  db.prepare("UPDATE episodes SET status=?,duration_s=?,chapters=COALESCE(chapters,'[]'),updated_at=? WHERE id=?")
    .run(nextStatus, dur, now(), ep.id);
  db.prepare("INSERT OR REPLACE INTO episode_stats(episode_id,starts,completes,unique_listeners,avg_pct,updated_at) VALUES(?,?,?,?,?,?)")
    .run(ep.id, 0, 0, 0, 0, now());
  return { duration_s: dur, peaks: peaks.length, moderation: review.state, next: nextStatus };
}

function processClipJob(job) {
  const clip = db.prepare("SELECT * FROM clips WHERE id=?").get(job.episode_id); // job.episode_id reused as clip id
  const src = db.prepare("SELECT * FROM media_assets WHERE id=?").get(clip.source_asset_id);
  const srcPath = storage.localizeToTmp(src.bucket, src.object_key);
  const host = db.prepare("SELECT * FROM hosts WHERE id=?").get(clip.author_host_id);

  let videoForHls = srcPath;

  // avatar mode: render talking-avatar MP4 from the (audio) source
  if (clip.capture_mode === "avatar") {
    const out = path.join(storage.ROOT, "media", storage.keyFor.avatarVideo(clip.tenant_id, clip.id));
    renders.renderAvatarVideo({ audioFile: srcPath, outFile: out, line: clip.line, username: "@" + host.username });
    const put = storage.putObject("media", storage.keyFor.avatarVideo(clip.tenant_id, clip.id), out, "video/mp4");
    asset(clip.tenant_id, clip.id, "avatar_video", put);
    db.prepare(`INSERT INTO avatar_renders(id,episode_id,host_id,voice,source,state,output_asset_id,created_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(uid(), clip.id, host.id, "host_natural", "recorded_audio", "succeeded", null, now());
    videoForHls = out;
  } else if (clip.capture_mode === "rail_filter") {
    const out = path.join(storage.ROOT, "media", clip.tenant_id, "filter", clip.id + ".mp4");
    renders.renderRailFilter({ srcVideo: srcPath, outFile: out });
    db.prepare(`INSERT INTO filter_jobs(id,clip_id,state,detections,output_asset_id,created_at,finished_at)
      VALUES(?,?,?,?,?,?,?)`).run(uid(), clip.id, "succeeded", "[]", null, now(), now());
    videoForHls = out;
  }
  // real_video passes through to HLS as-is (and is flagged out of ranking).

  const dur = media.probeDuration(videoForHls);
  const hlsKeyDir = `${clip.tenant_id}/feed-hls/${clip.id}`;
  const hlsOut = path.join(storage.ROOT, "media", hlsKeyDir);
  media.videoToHls(videoForHls, hlsOut);
  asset(clip.tenant_id, clip.id, "hls_playlist",
    storage.putObject("media", `${hlsKeyDir}/master.m3u8`, path.join(hlsOut, "master.m3u8"), "application/vnd.apple.mpegurl"));

  const review = autoReview({ transcript: clip.transcript || "", capture_mode: clip.capture_mode, caption: clip.caption });
  db.prepare(`INSERT INTO moderation_reviews(id,episode_id,state,auto_flags,created_at,decided_at)
    VALUES(?,?,?,?,?,?)`).run(uid(), clip.id, review.state, JSON.stringify(review.flags), now(),
      review.state === "auto_passed" ? now() : null);

  const feedsRanking = clip.capture_mode !== "real_video" ? 1 : 0; // guardrail
  const nextStatus = review.state === "auto_passed" ? "ready" : "moderation";
  db.prepare("UPDATE clips SET status=?,duration_s=?,feeds_ranking=?,updated_at=? WHERE id=?")
    .run(nextStatus, dur, feedsRanking, now(), clip.id);
  db.prepare(`INSERT OR REPLACE INTO clip_stats(clip_id,impressions,completes,likes,saves,boards,avg_watch_ms,completion_rate,rank_score,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(clip.id, 0, 0, 0, 0, 0, 0, 0, 0, now());
  return { duration_s: dur, capture_mode: clip.capture_mode, feeds_ranking: !!feedsRanking, moderation: review.state, next: nextStatus };
}

function drainJobs() {
  const jobs = db.prepare("SELECT * FROM transcode_jobs WHERE state='queued' ORDER BY enqueued_at").all();
  const results = [];
  for (const job of jobs) {
    db.prepare("UPDATE transcode_jobs SET state='running',started_at=?,progress=10 WHERE id=?").run(now(), job.id);
    try {
      const isClip = db.prepare("SELECT 1 FROM clips WHERE id=?").get(job.episode_id);
      const r = isClip ? processClipJob(job) : processEpisodeJob(job);
      db.prepare("UPDATE transcode_jobs SET state='succeeded',progress=100,finished_at=? WHERE id=?").run(now(), job.id);
      results.push({ job: job.id, ok: true, ...r });
    } catch (e) {
      db.prepare("UPDATE transcode_jobs SET state='failed',error=?,finished_at=? WHERE id=?").run(String(e.message || e), now(), job.id);
      const isClip = db.prepare("SELECT 1 FROM clips WHERE id=?").get(job.episode_id);
      if (isClip) db.prepare("UPDATE clips SET status='failed' WHERE id=?").run(job.episode_id);
      else db.prepare("UPDATE episodes SET status='failed' WHERE id=?").run(job.episode_id);
      results.push({ job: job.id, ok: false, error: String(e.message || e) });
    }
  }
  return results;
}

module.exports = { drainJobs };
