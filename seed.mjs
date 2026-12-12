// seed.mjs — populate a running Rail Media backend with real, playable content:
// a Rail Radio show with several episodes and a set of Rail Feed avatar clips.
// Each item gets its own distinct ffmpeg-generated audio bed so playback is
// genuinely real and audibly different. Run against a live server:
//     node src/server.js &      # or npm start
//     node seed.mjs             # BASE defaults to http://localhost:4000
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BASE = process.env.BASE || "http://localhost:4000";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "railseed-"));
const J = async (m, u, b, raw) => {
  const o = { method: m, headers: {} };
  if (raw) { o.body = raw.buf; o.headers["content-type"] = raw.type; }
  else if (b) { o.body = JSON.stringify(b); o.headers["content-type"] = "application/json"; }
  const r = await fetch(BASE + u, o);
  const ct = r.headers.get("content-type") || "";
  return ct.includes("json") ? r.json() : r.text();
};
// distinct audio bed: a short arpeggio at a base frequency, mild tremolo/vibrato
function makeAudio(name, baseHz, dur) {
  const f = path.join(tmp, name + ".wav");
  const notes = [baseHz, baseHz * 1.25, baseHz * 1.5, baseHz * 2];
  const seg = (dur / notes.length).toFixed(2);
  const inputs = notes.flatMap((hz) => ["-f", "lavfi", "-t", seg, "-i", `sine=frequency=${Math.round(hz)}:sample_rate=44100`]);
  const filter = notes.map((_, i) => `[${i}:a]`).join("") + `concat=n=${notes.length}:v=0:a=1,tremolo=f=6:d=0.4,vibrato=f=5[a]`;
  execFileSync("ffmpeg", ["-y", ...inputs, "-filter_complex", filter, "-map", "[a]", "-ac", "2", f], { stdio: "pipe" });
  return f;
}
async function upload(tenantId, file, ext) {
  const u = await J("POST", "/v1/uploads", { tenant_id: tenantId, ext });
  await J("PUT", "/uploads/" + u.upload_url.split("/uploads/")[1], null, { buf: fs.readFileSync(file), type: "audio/wav" });
  return { bucket: u.bucket, object_key: u.object_key };
}

const health = await J("GET", "/healthz").catch(() => null);
if (!health || !health.ok) { console.error(`No backend at ${BASE}. Start it first (npm start).`); process.exit(1); }

console.log("Seeding Rail Media at", BASE);
const tenant = await J("POST", "/v1/tenants", { slug: "rail-" + Date.now().toString(36), display_name: "Rail", kind: "network" });
const hosts = {
  dog: await J("POST", "/v1/hosts", { tenant_id: tenant.id, username: "validation-rider", line: "blue", avatar_cfg: { line: "blue", years: "5", style: "business", animal: "dog", industry: "pharma" } }),
  lion: await J("POST", "/v1/hosts", { tenant_id: tenant.id, username: "rosa-validation", line: "blue", avatar_cfg: { line: "blue", years: "10", style: "business", animal: "lion", industry: "pharma" } }),
  penguin: await J("POST", "/v1/hosts", { tenant_id: tenant.id, username: "quality-penguin", line: "orange", avatar_cfg: { line: "orange", years: "5", style: "business", animal: "penguin", industry: "pharma" } }),
};

// ---- Rail Radio: a show with episodes ----
const show = await J("POST", "/v1/shows", { tenant_id: tenant.id, title: "The Validation Line", slug: "validation-line", description: "Life on the blue line — CSV, data integrity, and audits, in plain language.", line: "blue", host_ids: [hosts.dog.id], visibility: "network" });
const episodes = [
  { title: "Ep 1 — CSV basics", description: "What computer-system validation actually is, and where to start.", hz: 196, dur: 14, transcript: "welcome to the validation line, today csv basics" },
  { title: "Ep 2 — Data integrity & ALCOA+", description: "The principles behind every audit finding.", hz: 233, dur: 16, transcript: "data integrity and the alcoa plus principles" },
  { title: "Ep 3 — Surviving an audit", description: "How to prep your room, your records, and your nerves.", hz: 262, dur: 12, transcript: "surviving an audit, prep your records" },
];
let epn = 1;
for (const e of episodes) {
  const ep = await J("POST", `/v1/shows/${show.id}/episodes`, { title: e.title, description: e.description, episode_no: epn++, capture_mode: "audio_only", transcript: e.transcript });
  const src = await upload(tenant.id, makeAudio("ep" + epn, e.hz, e.dur), "wav");
  await J("POST", `/v1/episodes/${ep.id}/ingest`, src);
  e._id = ep.id;
}

// ---- Rail Feed: avatar clips ----
const clips = [
  { host: hosts.dog, line: "blue", caption: "A day in validation", hz: 220, dur: 8, transcript: "quick tip on keeping your audit trail clean" },
  { host: hosts.lion, line: "blue", caption: "GMP in 30 seconds", hz: 277, dur: 7, transcript: "good manufacturing practice, the short version" },
  { host: hosts.penguin, line: "orange", caption: "Quality → Validation transfer", hz: 330, dur: 9, transcript: "how i moved from quality to validation" },
];
for (const c of clips) {
  const clip = await J("POST", "/v1/clips", { tenant_id: tenant.id, author_host_id: c.host.id, line: c.line, caption: c.caption, format: "solo", capture_mode: "avatar", transcript: c.transcript });
  const src = await upload(tenant.id, makeAudio("clip-" + c.host.id.slice(0, 6), c.hz, c.dur), "wav");
  await J("POST", `/v1/clips/${clip.id}/ingest`, src);
  c._id = clip.id;
}

// ---- run the pipeline, then publish everything ----
process.stdout.write("Transcoding (real ffmpeg)… ");
await J("POST", "/v1/admin/drain");
console.log("done.");
for (const e of episodes) await J("POST", `/v1/episodes/${e._id}/publish`);
for (const c of clips) await J("POST", `/v1/clips/${c._id}/publish`);

// seed some engagement so the feed ranks
for (const c of clips) {
  await J("POST", "/v1/feed-events", { clip_id: c._id, viewer_id: "seed", event: "impression" });
  await J("POST", "/v1/feed-events", { clip_id: c._id, viewer_id: "seed", event: "complete" });
  if (c.caption.includes("day")) await J("POST", "/v1/feed-events", { clip_id: c._id, viewer_id: "seed", event: "board" });
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nSeeded:`);
console.log(`  Show:  ${show.title}  (${episodes.length} episodes)`);
console.log(`  Feed:  ${clips.length} avatar clips`);
console.log(`\nOpen:  ${BASE}/radio.html   and   ${BASE}/feed.html`);
