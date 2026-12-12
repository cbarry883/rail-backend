// storage.s3.js — S3 object-store adapter (production/scale). Same interface as
// storage.local.js, so setting RAIL_STORAGE=s3 swaps it in with no other changes.
// Signing (upload + playback tickets) is identical HMAC; only object I/O differs.
// Requires: npm i @aws-sdk/client-s3  and env: RAIL_S3_BUCKET, AWS creds/region.
// In production put CloudFront in front and hand out CDN URLs instead of streaming
// bytes through the app (see DEPLOY.md); this adapter is the correctness baseline.
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
let S3, cli;
function client() {
  if (cli) return cli;
  ({ S3Client: S3 } = require("@aws-sdk/client-s3")); // lazy so local mode needs no dep
  cli = new (require("@aws-sdk/client-s3").S3Client)({ region: process.env.AWS_REGION || "us-east-1" });
  return cli;
}
const BUCKET = () => process.env.RAIL_S3_BUCKET || "rail-media";
const UPLOAD_SECRET = process.env.RAIL_UPLOAD_SECRET || "dev-upload-secret";
const fullKey = (bucket, key) => `${bucket}/${key}`;

async function _send(cmdName, params) {
  const m = require("@aws-sdk/client-s3");
  return client().send(new m[cmdName](params));
}
async function putObject(bucket, key, bufOrPath, contentType) {
  const Body = Buffer.isBuffer(bufOrPath) ? bufOrPath : fs.readFileSync(bufOrPath);
  const checksum = crypto.createHash("sha256").update(Body).digest("hex");
  await _send("PutObjectCommand", { Bucket: BUCKET(), Key: fullKey(bucket, key), Body, ContentType: contentType });
  return { bucket, key, bytes: Body.length, checksum, contentType };
}
async function getObjectBuffer(bucket, key) {
  try {
    const o = await _send("GetObjectCommand", { Bucket: BUCKET(), Key: fullKey(bucket, key) });
    return Buffer.from(await o.Body.transformToByteArray());
  } catch { return null; }
}
async function getObjectStream(bucket, key, range) {
  try {
    const params = { Bucket: BUCKET(), Key: fullKey(bucket, key) };
    if (range) params.Range = `bytes=${range.start}-${range.end}`;
    const o = await _send("GetObjectCommand", params);
    return { stream: o.Body, size: o.ContentLength };
  } catch { return null; }
}
// ffmpeg needs a local file: download once to tmp.
async function localizeToTmp(bucket, key) {
  const buf = await getObjectBuffer(bucket, key);
  if (!buf) return null;
  const p = path.join(os.tmpdir(), "rail-" + crypto.randomUUID() + path.extname(key));
  fs.writeFileSync(p, buf);
  return p;
}
function getObjectPath() { throw new Error("getObjectPath is local-only; use localizeToTmp in S3 mode"); }

// ---- signing (identical to local) ----
function signUpload(bucket, key, ttlSec = 3600) {
  const exp = Date.now() + ttlSec * 1000;
  const payload = `${bucket}:${key}:${exp}`;
  const sig = crypto.createHmac("sha256", UPLOAD_SECRET).update(payload).digest("hex").slice(0, 32);
  return { token: Buffer.from(`${payload}:${sig}`).toString("base64url"), exp };
}
function verifyUpload(token) {
  try {
    const [bucket, key, exp, sig] = Buffer.from(token, "base64url").toString().split(":");
    const expect = crypto.createHmac("sha256", UPLOAD_SECRET).update(`${bucket}:${key}:${exp}`).digest("hex").slice(0, 32);
    if (sig !== expect) return { ok: false, error: "bad signature" };
    if (Date.now() > Number(exp)) return { ok: false, error: "expired" };
    return { ok: true, bucket, key };
  } catch { return { ok: false, error: "malformed token" }; }
}
function signPlayback(id, ttlSec = 21600) {
  const exp = Date.now() + ttlSec * 1000;
  const sig = crypto.createHmac("sha256", UPLOAD_SECRET).update(`play:${id}:${exp}`).digest("hex").slice(0, 24);
  return `${exp}.${sig}`;
}
function verifyPlayback(id, ticket) {
  if (!ticket) return false;
  const [exp, sig] = String(ticket).split(".");
  const expect = crypto.createHmac("sha256", UPLOAD_SECRET).update(`play:${id}:${exp}`).digest("hex").slice(0, 24);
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
  BACKEND: "s3", putObject, getObjectPath, getObjectBuffer, getObjectStream, localizeToTmp,
  signUpload, verifyUpload, signPlayback, verifyPlayback, keyFor,
};
