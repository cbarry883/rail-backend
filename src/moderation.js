// moderation.js — the publish gate. Regulated-hiring network: nothing goes live
// until it passes. Auto-checks run first; anything flagged goes to a human queue.
// This is deliberately conservative and identity-last.
const PII = [
  /\b\d{3}-\d{2}-\d{4}\b/,                       // SSN-shaped
  /\b\d{3}[.\s-]?\d{3}[.\s-]?\d{4}\b/,           // phone-shaped
  /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/,                // email
];

// Returns { state, flags[] }. state in auto_passed | needs_human.
function autoReview({ transcript = "", capture_mode = "avatar", caption = "" }) {
  const flags = [];
  const text = `${transcript}\n${caption}`;
  if (PII.some((re) => re.test(text))) flags.push("pii_in_text");
  // Real footage of a real person always gets a human look before publish, and is
  // marked so downstream ranking never consumes it as a signal.
  if (capture_mode === "real_video") flags.push("real_face_review");
  if (text.length < 2 && capture_mode !== "real_video") flags.push("no_transcript");
  const banned = /\b(ssn|social security|home address)\b/i;
  if (banned.test(text)) flags.push("sensitive_topic");
  return { state: flags.length ? "needs_human" : "auto_passed", flags };
}

module.exports = { autoReview };
