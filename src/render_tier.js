// render_tier.js — the GPU render tier interface (see RENDER_TIER.md).
// Fixed signatures so callers (worker.js) don't change as the heavy model steps
// get filled in. buildVisemeTimeline is implemented for real (runs on audio);
// the model-backed steps are documented stubs that throw until wired.
const { execFileSync } = require("child_process");
const renders = require("./renders");

const VISEMES = ["rest", "closed", "mid", "open"];

// IMPLEMENTED (v1): RMS energy envelope -> viseme per frame. Real audio in.
// Returns [{t, viseme, weight}] at `fps`. v2 replaces this with phoneme alignment.
function buildVisemeTimeline({ audioPath, fps = 24 }) {
  const raw = execFileSync("ffmpeg", [
    "-v", "quiet", "-i", audioPath, "-ac", "1", "-ar", "16000", "-f", "s16le", "-",
  ], { maxBuffer: 1 << 28 });
  const samples = raw.length / 2;
  const perFrame = Math.max(1, Math.round(16000 / fps));
  const frames = Math.floor(samples / perFrame);
  const timeline = [];
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = f * perFrame; i < (f + 1) * perFrame; i++) {
      const v = raw.readInt16LE(i * 2) / 32768; sum += v * v;
    }
    const rms = Math.sqrt(sum / perFrame);           // 0..1
    const level = rms < 0.03 ? 1 /*closed*/ : rms < 0.12 ? 2 /*mid*/ : 3 /*open*/;
    timeline.push({ t: +(f / fps).toFixed(3), viseme: VISEMES[level], weight: Math.min(1, rms / 0.2) });
  }
  return timeline;
}

// STUB: text -> speech. Wire to a TTS service; voices are neutral Rail voices or
// consented voice fonts, tied to @username (never a real voice without consent).
function synthesizeSpeech({ script, voice = "rail_neutral_1" }) {
  throw new Error("synthesizeSpeech not implemented — connect a TTS backend (voice=" + voice + ")");
}

// v1 avatar render delegates to renders.renderAvatarVideo (line-card + audio).
// The production version drives the app's layered avatar rig frame-by-frame with
// `visemeTimeline` + seeded idle motion via headless canvas capture.
function renderAvatarVideo({ audioPath, avatarCfg = {}, username = "@rider", outFile, visemeTimeline, fps = 24, resolution = "720x1280", seed }) {
  // visemeTimeline/seed/resolution are accepted now so callers are stable; the v1
  // renderer ignores per-frame visemes and produces a valid talking-avatar clip.
  return { mp4Path: renders.renderAvatarVideo({ audioFile: audioPath, outFile, line: avatarCfg.line || "blue", username }) };
}

// STUB: person detection + multi-object tracking. -> [{trackId, frames:[{t,bbox,mask,pose}]}]
function detectAndTrack({ videoPath }) {
  throw new Error("detectAndTrack not implemented — connect a detector + tracker (ByteTrack/DeepSORT)");
}

// Identity binding. consentedCheckins: [{trackHint?, hostId}] from app check-in
// (QR/BLE/geofence) — NEVER face recognition. Default self-only returns the
// uploader's track mapped to their host, everyone else null (-> obscured).
function bindIdentities({ tracks = [], consentedCheckins = [], uploaderHostId = null, uploaderTrackId = null }) {
  const map = {};
  for (const t of tracks) map[t.trackId] = null;             // default: obscure
  if (uploaderTrackId && uploaderHostId) map[uploaderTrackId] = uploaderHostId;
  for (const c of consentedCheckins) if (c.trackId) map[c.trackId] = c.hostId;
  return map;
}

// STUB: composite avatars over tracked people; audio passed through verbatim.
function composeFilter({ videoPath, tracks, bindings, avatarCfgByHost }) {
  throw new Error("composeFilter not implemented — avatar compositor over tracks (audio passthrough)");
}

// STUB: verify no exposed real face remains (gates rail_filter ranking eligibility).
function verifyNoExposedFace({ videoPath }) {
  throw new Error("verifyNoExposedFace not implemented — face-presence check on output");
}

module.exports = {
  VISEMES, buildVisemeTimeline, synthesizeSpeech, renderAvatarVideo,
  detectAndTrack, bindIdentities, composeFilter, verifyNoExposedFace,
};
