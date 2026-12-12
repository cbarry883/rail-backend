// renders.js — Rail-specific render jobs.
//
//  renderAvatarVideo : capture_mode='avatar'. Host's recorded audio (or TTS of a
//    script) + their avatar -> a talking-avatar MP4. Identity stays sealed: no
//    real face ever exists in the output. Here we composite the audio over a
//    line-colored avatar card with ffmpeg (real output). In production the still
//    is replaced by the animated avatar rig driven by the audio envelope.
//
//  renderRailFilter : capture_mode='rail_filter'. Real footage in, people detected
//    and replaced by their avatars, ORIGINAL AUDIO KEPT. The CV replacement is a
//    documented stub (detect->track->composite); here we pass audio+video through
//    so the asset is real and the pipeline is exercised end to end.
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const LINE_HEX = { red: "E4433A", orange: "F3921F", green: "4E9B2C", blue: "1E63B8", purple: "80276C", teal: "0B8A8F" };

function renderAvatarVideo({ audioFile, outFile, line = "blue", username = "@rider" }) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const bg = LINE_HEX[line] || "1E63B8";
  const label = username.replace(/[:\\']/g, "");
  execFileSync("ffmpeg", [
    "-y",
    "-f", "lavfi", "-i", `color=c=0x${bg}:s=720x1280:d=3600`,
    "-i", audioFile,
    "-shortest",
    "-vf", `drawtext=text='${label}':fontcolor=white:fontsize=44:x=(w-text_w)/2:y=h-140`,
    "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-r", "24",
    "-c:a", "aac", "-b:a", "128k",
    outFile,
  ], { stdio: "pipe" });
  return outFile;
}

function renderRailFilter({ srcVideo, outFile }) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  // STUB for the CV pass (detect+track+avatar-composite). Audio is preserved
  // verbatim; video is re-encoded. Swap this body for the real compositor.
  execFileSync("ffmpeg", [
    "-y", "-i", srcVideo,
    "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
    "-c:a", "copy",
    outFile,
  ], { stdio: "pipe" });
  return outFile;
}

module.exports = { renderAvatarVideo, renderRailFilter, LINE_HEX };
