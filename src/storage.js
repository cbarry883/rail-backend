// storage.js — selects the object-store backend. Local filesystem by default
// (zero infra); set RAIL_STORAGE=s3 to use the S3 adapter (production/scale).
// Both implement the same interface, so no other code changes.
module.exports = process.env.RAIL_STORAGE === "s3"
  ? require("./storage.s3")
  : require("./storage.local");
