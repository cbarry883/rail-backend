// storage.js — object store abstraction. Local filesystem here; in production this
// is S3/GCS behind a CDN. Same interface: putObject / getObjectPath / signUrl / keyFor.
// Buckets map to top-level folders under .data/objects/<bucket>/<key>.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { DATA_DIR } = require("./db");

const ROOT = path.join(DATA_DIR, "objects");
const UPLOAD_SECRET = process.env.RAIL_UPLOAD_SECRET || "dev-upload-secret";

function _abs(bucket, key) { return path.join(ROOT, bucket, key); }

function putObject(bucket, key, bufOrPath, contentType) {
  const abs = _abs(bucket, key);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  if (Buffer.isBuffer(bufOrPath)) fs.writeFileSync(abs, bufOrPath);
  else fs.copyFileSync(bufOrPath, abs);
  const bytes = fs.statSync(abs).size;
  const checksum = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
  return { bucket, key, bytes, checksum, contentType };
}

function getObjectPath(bucket, key) {
  const abs = _abs(bucket, key);
  return fs.existsSync(abs) ? abs : null;
}

// Serving interface (also implemented by the S3 adapter) — used by the HTTP read
// routes so switching to S3 needs no route changes.
function getObjectBuffer(bucket, key) {
  const abs = _abs(bucket, key);
  return fs.existsSync(abs) ? fs.readFileSync(abs) : null;
}
function getObjectStream(bucket, key, range) {
  const abs = _abs(bucket, key);
  if (!fs.existsSync(abs)) return null;
  const size = fs.statSync(abs).size;
  if (range) return { stream: fs.createReadStream(abs, { start: range.start, end: range.end }), size };
  return { stream: fs.createReadStream(abs), size };
}
// Bring an object to a local temp path for ffmpeg (identity on local disk; the S3
// adapter downloads). The worker uses this so the pipeline is storage-agnostic.
function localizeToTmp(bucket, key) { return getObjectPath(bucket, key); }

const BACKEND = "local";

// Presigned-style upload token: HMAC over bucket+key+exp. The client PUTs bytes
// to /uploads/:token; the server verifies the signature. Mirrors an S3 POST policy.
function signUpload(bucket, key, ttlSec = 3600) {
  const exp = Date.now() + ttlSec * 1000;
  const payload = `${bucket}:${key}:${exp}`;
  const sig = crypto.createHmac("sha256", UPLOAD_SECRET).update(payload).digest("hex").slice(0, 32);
  const token = Buffer.from(`${payload}:${sig}`).toString("base64url");
  return { token, exp };
}
function verifyUpload(token) {
  try {
    const raw = Buffer.from(token, "base64url").toString();
    const [bucket, key, exp, sig] = raw.split(":");
    const expect = crypto.createHmac("sha256", UPLOAD_SECRET)
      .update(`${bucket}:${key}:${exp}`).digest("hex").slice(0, 32);
    if (sig !== expect) return { ok: false, error: "bad signature" };
    if (Date.now() > Number(exp)) return { ok: false, error: "expired" };
    return { ok: true, bucket, key };
  } catch { return { ok: false, error: "malformed token" }; }
}

// Signed playback URL: short-lived token so streams aren't hotlinkable. In prod
// this is a CloudFront/GCS signed URL or a signed-cookie edge.
function signPlayback(episodeOrClipId, ttlSec = 21600) {
  const exp = Date.now() + ttlSec * 1000;
  const sig = crypto.createHmac("sha256", UPLOAD_SECRET)
    .update(`play:${episodeOrClipId}:${exp}`).digest("hex").slice(0, 24);
  return `${exp}.${sig}`;
}
function verifyPlayback(id, ticket) {
  if (!ticket) return false;
  const [exp, sig] = String(ticket).split(".");
  const expect = crypto.createHmac("sha256", UPLOAD_SECRET)
    .update(`play:${id}:${exp}`).digest("hex").slice(0, 24);
  return sig === expect && Date.now() <= Number(exp);
}

const keyFor = {
  source: (tid, id, ext) => `${tid}/source/${id}.${ext}`,
  hlsDir: (tid, id) => `${tid}/hls/${id}`,
  mp3: (tid, id, br) => `${tid}/mp3/${id}-${br}k.mp3`,
  cover: (tid, id) => `${tid}/covers/${id}.jpg`,
  avatarVideo: (tid, id) => `${tid}/avatar/${id}.mp4`,
};

module.exports = {
  BACKEND, ROOT, putObject, getObjectPath, getObjectBuffer, getObjectStream, localizeToTmp,
  signUpload, verifyUpload, signPlayback, verifyPlayback, keyFor,
};
