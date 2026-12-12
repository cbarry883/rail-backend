// e2e.mjs — boots the API in-process and drives both surfaces end to end against
// REAL ffmpeg output. Exits non-zero on any failed assertion.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PORT = 4055;
process.env.PORT = String(PORT);
process.env.RAIL_BASE_URL = `http://localhost:${PORT}`;
process.env.RAIL_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "railmedia-"));

const app = (await import("../src/server.js")).default;
const server = app.listen(PORT);
const B = `http://localhost:${PORT}`;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("  ✓", m); } else { fail++; console.log("  ✗", m); } };
const J = async (method, url, body, raw) => {
  const opt = { method, headers: {} };
  if (raw) { opt.body = raw.buf; opt.headers["content-type"] = raw.type; }
  else if (body) { opt.body = JSON.stringify(body); opt.headers["content-type"] = "application/json"; }
  const res = await fetch(B + url, opt);
  const ct = res.headers.get("content-type") || "";
  return { status: res.status, body: ct.includes("json") ? await res.json() : await res.text() };
};

// --- make real sample media with ffmpeg ---
const tmp = process.env.RAIL_DATA_DIR;
const wav = path.join(tmp, "sample.wav");
execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=8", "-ac", "2", wav], { stdio: "pipe" });
const clipWav = path.join(tmp, "clip.wav");
execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=330:duration=6", "-ac", "2", clipWav], { stdio: "pipe" });
const realMp4 = path.join(tmp, "real.mp4");
execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "testsrc=size=720x1280:rate=24:duration=5", "-f", "lavfi", "-i", "sine=frequency=220:duration=5", "-shortest", "-pix_fmt", "yuv420p", realMp4], { stdio: "pipe" });

try {
  console.log("\n health");
  ok((await J("GET", "/healthz")).body.ok, "healthz");

  console.log("\n tenant + hosts");
  const tenant = (await J("POST", "/v1/tenants", { slug: "rail", display_name: "Rail", kind: "network" })).body;
  ok(tenant.id, "created tenant");
  const host = (await J("POST", "/v1/hosts", { tenant_id: tenant.id, username: "validation-rider", line: "blue", avatar_cfg: { line: "blue", years: "5", style: "business", animal: "dog", industry: "pharma" } })).body;
  const host2 = (await J("POST", "/v1/hosts", { tenant_id: tenant.id, username: "rosa-validation", line: "blue", avatar_cfg: { line: "blue", years: "10", animal: "lion" } })).body;
  ok(host.id && host2.id, "created 2 hosts");

  // ===================== RAIL RADIO =====================
  console.log("\n RAIL RADIO — podcast");
  const show = (await J("POST", "/v1/shows", { tenant_id: tenant.id, title: "The Validation Line", slug: "validation-line", description: "Life on the blue line.", line: "blue", host_ids: [host.id] })).body;
  ok(show.id && show.rss_url, "created show with rss_url");

  const ep = (await J("POST", `/v1/shows/${show.id}/episodes`, { title: "Episode 1 — CSV basics", description: "Computer-system validation 101.", episode_no: 1, capture_mode: "audio_only", transcript: "welcome to the validation line, today we cover CSV basics." })).body;
  ok(ep.id, "created episode draft");

  const up = (await J("POST", "/v1/uploads", { tenant_id: tenant.id, ext: "wav" })).body;
  ok(up.upload_url, "got signed upload url");
  const put = await J("PUT", "/uploads/" + up.upload_url.split("/uploads/")[1], null, { buf: fs.readFileSync(wav), type: "audio/wav" });
  ok(put.body.ok && put.body.bytes > 0, `uploaded ${put.body.bytes} bytes`);

  const ing = await J("POST", `/v1/episodes/${ep.id}/ingest`, { bucket: up.bucket, object_key: up.object_key });
  ok(ing.status === 202, "ingest queued (transcoding)");
  const drain = (await J("POST", "/v1/admin/drain")).body;
  ok(drain.processed.some((p) => p.ok), "worker drained transcode job");

  const epFull = (await J("GET", `/v1/episodes/${ep.id}`)).body;
  ok(epFull.status === "ready", `episode ready (duration ${Math.round(epFull.duration_s)}s)`);
  ok(epFull.renditions.some((r) => r.protocol === "hls" && r.is_master) && epFull.renditions.some((r) => r.protocol === "mp3"), "has HLS master + MP3 renditions");

  const master = await J("GET", epFull.stream_url.replace(B, ""));
  ok(master.status === 200 && master.body.includes("#EXT-X-STREAM-INF") && master.body.includes("a64/index.m3u8") && master.body.includes("a128/index.m3u8"), "HLS master.m3u8 lists 64k + 128k variants");
  const dir = epFull.stream_url.replace(B,"").replace(/master\.m3u8.*$/, "");
  const tkt = new URL(epFull.stream_url).searchParams.get("t");
  const variant = await J("GET", dir + "a128/index.m3u8?t=" + tkt);
  ok(variant.status === 200 && variant.body.includes("#EXTINF") && variant.body.includes(".aac"), "HLS variant playlist has AAC segments");
  const seg = variant.body.split("\n").find((l) => l.includes(".aac"));  // lines now carry ?t= ticket
  const segRes = await J("GET", dir + "a128/" + seg.trim());
  ok(segRes.status === 200, "HLS segment streams (signed child URI)");
  const noTicket = await fetch(B + `/stream/episode/${ep.id}/master.m3u8`);
  ok(noTicket.status === 403, "stream without ticket is 403 (signed playback)");

  const pub = await J("POST", `/v1/episodes/${ep.id}/publish`);
  ok(pub.body.status === "published", "episode published");

  const feed = await J("GET", `/rss/${show.id}.xml?token=${show.rss_token}`);
  ok(feed.status === 200 && feed.body.includes("<rss") && feed.body.includes("<enclosure") && feed.body.includes("audio/mpeg"), "RSS feed valid with MP3 enclosure");
  const feedNoTok = await fetch(B + `/rss/${show.id}.xml`);
  ok(feedNoTok.status === 403, "private RSS without token is 403");

  console.log("\n RAIL RADIO — playback + analytics");
  await J("POST", "/v1/playback/progress", { listener_id: "dev1", episode_id: ep.id, position_s: 120 });
  const prog = await J("GET", `/v1/playback/progress?listener_id=dev1&episode_id=${ep.id}`);
  ok(prog.body.position_s === 120, "resume position saved + read back");
  for (const ev of ["start", "q1", "q2", "q3", "complete"]) await J("POST", "/v1/events", { episode_id: ep.id, listener_id: "dev1", event: ev, position_s: ev === "complete" ? epFull.duration_s : 2 });
  await J("POST", "/v1/events", { episode_id: ep.id, listener_id: "dev2", event: "start", position_s: 1 });
  const an = (await J("GET", `/v1/shows/${show.id}/analytics`)).body;
  const es = an.episodes[0];
  ok(es.starts === 2 && es.completes === 1 && es.unique_listeners === 2, `analytics rollup: ${es.starts} starts / ${es.completes} completes / ${es.unique_listeners} listeners`);

  // ===================== RAIL FEED =====================
  console.log("\n RAIL FEED — avatar clip");
  const clip = (await J("POST", "/v1/clips", { tenant_id: tenant.id, author_host_id: host.id, line: "blue", caption: "A day in validation", format: "solo", capture_mode: "avatar", transcript: "quick tip on data integrity" })).body;
  const cup = (await J("POST", "/v1/uploads", { tenant_id: tenant.id, ext: "wav" })).body;
  await J("PUT", "/uploads/" + cup.upload_url.split("/uploads/")[1], null, { buf: fs.readFileSync(clipWav), type: "audio/wav" });
  await J("POST", `/v1/clips/${clip.id}/ingest`, { bucket: cup.bucket, object_key: cup.object_key });
  const cdrain = (await J("POST", "/v1/admin/drain")).body;
  ok(cdrain.processed.some((p) => p.ok && p.capture_mode === "avatar"), "avatar clip rendered + transcoded");
  const clipFull = (await J("GET", `/v1/clips/${clip.id}`)).body;
  ok(clipFull.status === "ready" && clipFull.feeds_ranking === true, "avatar clip ready + ranking-eligible");
  const cMaster = await J("GET", clipFull.stream_url.replace(B, ""));
  ok(cMaster.status === 200 && cMaster.body.includes("RESOLUTION=") && cMaster.body.includes("v1280/index.m3u8"), "clip HLS master has vertical 720x1280 variant");
  await J("POST", `/v1/clips/${clip.id}/publish`);

  console.log("\n RAIL FEED — real-video guardrail");
  const rclip = (await J("POST", "/v1/clips", { tenant_id: tenant.id, author_host_id: host.id, line: "blue", caption: "Real footage opt-in", capture_mode: "real_video", transcript: "" })).body;
  const rup = (await J("POST", "/v1/uploads", { tenant_id: tenant.id, ext: "mp4" })).body;
  await J("PUT", "/uploads/" + rup.upload_url.split("/uploads/")[1], null, { buf: fs.readFileSync(realMp4), type: "video/mp4" });
  await J("POST", `/v1/clips/${rclip.id}/ingest`, { bucket: rup.bucket, object_key: rup.object_key });
  await J("POST", "/v1/admin/drain");
  const rFull = (await J("GET", `/v1/clips/${rclip.id}`)).body;
  ok(rFull.feeds_ranking === false, "real-video clip flagged feeds_ranking=FALSE (never ranked)");
  ok(rFull.status === "moderation", "real-video clip routed to human moderation");

  console.log("\n RAIL FEED — engagement + ranking");
  await J("POST", "/v1/feed-events", { clip_id: clip.id, viewer_id: "v1", event: "impression" });
  await J("POST", "/v1/feed-events", { clip_id: clip.id, viewer_id: "v1", event: "watch", watch_ms: 5800 });
  await J("POST", "/v1/feed-events", { clip_id: clip.id, viewer_id: "v1", event: "complete" });
  const boardRes = await J("POST", "/v1/feed-events", { clip_id: clip.id, viewer_id: "v1", event: "board" });
  ok(boardRes.body.rank_score > 0, `engagement updates rank_score (${boardRes.body.rank_score})`);
  const forYou = (await J("GET", "/feed")).body;
  ok(forYou.items.some((i) => i.id === clip.id), "avatar clip appears in ranked /feed");
  ok(!forYou.items.some((i) => i.id === rclip.id), "real-video clip ABSENT from ranked /feed (guardrail holds)");

  console.log("\n PROVISIONING — tenant + health (Scout contract)");
  const prov = await J("POST", "/v1/tenants", { slug: "harbor-point", display_name: "Harbor Point Staffing", kind: "firm", seats: 10, onboarding_email: "lead@firm.test" });
  ok(prov.status === 201 && prov.body.status === "active" && prov.body.seats === 10, "provisioned member tenant with seats");
  const prov2 = await J("POST", "/v1/tenants", { slug: "harbor-point", display_name: "Harbor Point Staffing", kind: "firm", seats: 10 });
  ok(prov2.body.already_existed === true, "re-provisioning same slug is idempotent");
  const health = (await J("GET", `/v1/tenants/${prov.body.id}/health`)).body;
  ok(health.seats_total === 10 && typeof health.seats_active === "number", `health: seats_total ${health.seats_total}, seats_active ${health.seats_active}`);
  ok(health.roles_posted === 0 && health.hires === 0 && typeof health.media === "object", "health has network-owned fields (0) + real media metrics");
  ok(!("name" in health) && !("email" in health) && !("username" in health), "health carries NO rider-identity fields (boundary holds)");
  ok(Array.isArray(health.network_pending) && health.network_pending.includes("roles_posted"), "health marks network fields pending until synced");
  ok(prov.body.onboarding && prov.body.onboarding.status, "provision returns onboarding status (Rail owns the send)");

  console.log("\n PROVISIONING — seat updates, validation, auth, ping, JSON errors");
  // seat update (expansion) reaches Rail
  const patch = await J("PATCH", `/v1/tenants/${prov.body.id}`, { seats: 25 });
  ok(patch.status === 200 && patch.body.seats === 25, "PATCH updates seats (expansion reaches Rail)");
  const h2 = (await J("GET", `/v1/tenants/${prov.body.id}/health`)).body;
  ok(h2.seats_total === 25, "health reflects updated seats");
  // network pushes roles/hires via PATCH
  await J("PATCH", `/v1/tenants/${prov.body.id}`, { roles_posted: 4, hires: 2 });
  const h3 = (await J("GET", `/v1/tenants/${prov.body.id}/health`)).body;
  ok(h3.roles_posted === 4 && h3.hires === 2 && h3.network_pending.length === 0, "network can push roles_posted/hires via PATCH");
  // seat validation
  const bad = await J("POST", "/v1/tenants", { slug: "bad-seats", display_name: "Bad", seats: 999999 });
  ok(bad.status === 400, "rejects out-of-range seats (1–100000)");
  // authed ping (no tenant needed)
  const ping = await J("GET", "/v1/admin/ping");
  ok(ping.status === 200 && ping.body.authenticated === true, "authed ping works (clean Test connection)");
  // JSON errors, not HTML
  const notFound = await J("GET", "/v1/tenants/does-not-exist-id/health");
  ok(notFound.status === 404 && notFound.body && notFound.body.error === "tenant not found", "404 returns JSON, not HTML");
  const badJson = await fetch(B + "/v1/tenants", { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
  const bodyCt = badJson.headers.get("content-type") || "";
  ok(badJson.status === 400 && bodyCt.includes("json"), "invalid JSON body returns 400 JSON, not an HTML page");

  console.log(`\n RESULT: ${pass} passed, ${fail} failed`);
} catch (e) {
  console.error("FATAL", e);
  fail++;
} finally {
  server.close();
  fs.rmSync(process.env.RAIL_DATA_DIR, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
}
