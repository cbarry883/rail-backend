// media.js — the real media pipeline (ffmpeg/ffprobe). Shared by Rail Radio
// (audio -> HLS + MP3) and Rail Feed (short video -> HLS vertical renditions).
// In production these run on a transcode farm off a queue; here they run inline
// in a worker tick. Everything is real ffmpeg, not simulated.
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

function probeDuration(file) {
  const out = execFileSync("ffprobe", [
    "-v", "error", "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1", file,
  ]).toString().trim();
  return Number(out) || 0;
}

// Audio -> HLS: one variant playlist of AAC segments at the given bitrate.
// Returns { master, variants:[{bitrate,playlist,segments[]}] }.
function audioToHls(srcFile, outDir, bitrates = [64, 128]) {
  fs.mkdirSync(outDir, { recursive: true });
  const variants = [];
  for (const br of bitrates) {
    const vDir = path.join(outDir, `a${br}`);
    fs.mkdirSync(vDir, { recursive: true });
    execFileSync("ffmpeg", [
      "-y", "-i", srcFile,
      "-vn", "-c:a", "aac", "-b:a", `${br}k`, "-ac", "2",
      "-hls_time", "6", "-hls_playlist_type", "vod",
      "-hls_segment_filename", path.join(vDir, "seg_%03d.aac"),
      path.join(vDir, "index.m3u8"),
    ], { stdio: "pipe" });
    const segs = fs.readdirSync(vDir).filter((f) => f.endsWith(".aac")).sort();
    variants.push({ bitrate: br, playlist: `a${br}/index.m3u8`, segments: segs.map((s) => `a${br}/${s}`) });
  }
  // master.m3u8 ties the variants together for adaptive bitrate.
  const lines = ["#EXTM3U", "#EXT-X-VERSION:3"];
  for (const v of variants) {
    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${v.bitrate * 1000},CODECS="mp4a.40.2"`);
    lines.push(v.playlist);
  }
  fs.writeFileSync(path.join(outDir, "master.m3u8"), lines.join("\n") + "\n");
  return { master: "master.m3u8", variants };
}

// Audio -> progressive MP3 (podcast apps / RSS enclosures require a flat file).
function audioToMp3(srcFile, outFile, bitrate = 128) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  execFileSync("ffmpeg", [
    "-y", "-i", srcFile, "-vn", "-c:a", "libmp3lame", "-b:a", `${bitrate}k`, outFile,
  ], { stdio: "pipe" });
  return outFile;
}

// Short video -> vertical HLS renditions (feed). Scales to 720x1280 / 480x854,
// fragmented AAC+H.264. Same master-playlist shape as audio.
function videoToHls(srcFile, outDir, ladder = [{ h: 1280, vb: 2500, ab: 128 }, { h: 854, vb: 1200, ab: 96 }]) {
  fs.mkdirSync(outDir, { recursive: true });
  const variants = [];
  for (const r of ladder) {
    const w = Math.round((r.h * 9) / 16 / 2) * 2; // keep 9:16, even width
    const vDir = path.join(outDir, `v${r.h}`);
    fs.mkdirSync(vDir, { recursive: true });
    execFileSync("ffmpeg", [
      "-y", "-i", srcFile,
      "-vf", `scale=${w}:${r.h}:force_original_aspect_ratio=decrease,pad=${w}:${r.h}:(ow-iw)/2:(oh-ih)/2`,
      "-c:v", "libx264", "-profile:v", "main", "-b:v", `${r.vb}k`, "-preset", "veryfast",
      "-c:a", "aac", "-b:a", `${r.ab}k`,
      "-hls_time", "4", "-hls_playlist_type", "vod",
      "-hls_segment_filename", path.join(vDir, "seg_%03d.ts"),
      path.join(vDir, "index.m3u8"),
    ], { stdio: "pipe" });
    const segs = fs.readdirSync(vDir).filter((f) => f.endsWith(".ts")).sort();
    variants.push({ height: r.h, bitrate: r.vb + r.ab, playlist: `v${r.h}/index.m3u8`, segments: segs.map((s) => `v${r.h}/${s}`) });
  }
  const lines = ["#EXTM3U", "#EXT-X-VERSION:3"];
  for (const v of variants) {
    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${v.bitrate * 1000},RESOLUTION=${Math.round((v.height * 9) / 16)}x${v.height},CODECS="avc1.4d401f,mp4a.40.2"`);
    lines.push(v.playlist);
  }
  fs.writeFileSync(path.join(outDir, "master.m3u8"), lines.join("\n") + "\n");
  return { master: "master.m3u8", variants };
}

// Waveform peaks JSON for the scrubber (cheap, from the source).
function waveformPeaks(srcFile, buckets = 400) {
  try {
    const raw = execFileSync("ffmpeg", [
      "-v", "quiet", "-i", srcFile, "-ac", "1", "-ar", "8000", "-f", "s16le", "-",
    ], { maxBuffer: 1 << 28 });
    const n = raw.length / 2, per = Math.max(1, Math.floor(n / buckets)), peaks = [];
    for (let b = 0; b < buckets; b++) {
      let mx = 0;
      for (let i = b * per; i < (b + 1) * per && i < n; i++) {
        const v = Math.abs(raw.readInt16LE(i * 2)); if (v > mx) mx = v;
      }
      peaks.push(Math.round((mx / 32768) * 100) / 100);
    }
    return peaks;
  } catch { return []; }
}

module.exports = { probeDuration, audioToHls, audioToMp3, videoToHls, waveformPeaks };
