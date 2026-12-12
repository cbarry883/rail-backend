// ranking.js — Rail Feed ranking. Engagement + relevance only, with the hard
// identity-last guardrail baked in: a clip that shows a real face (feeds_ranking
// = false) is NEVER scored into the ranked ("For you") feed. It can only appear
// in follow/line feeds. Learned signals are bias-audited (four-fifths rule)
// before they're allowed to move score — see spec. This is a transparent,
// inspectable score, not an opaque ELO.
function recencyBoost(publishedAtIso) {
  const hrs = (Date.now() - new Date(publishedAtIso).getTime()) / 3.6e6;
  return Math.exp(-hrs / 72); // ~3-day half-life
}

// stats: clip_stats row. clip: clips row.
function scoreClip(clip, stats) {
  if (!clip.feeds_ranking) return 0; // real-face clips are out of the ranked feed
  const s = stats || {};
  const completion = Number(s.completion_rate || 0);          // 0..1
  const saveRate = s.impressions ? s.saves / s.impressions : 0;
  const boardRate = s.impressions ? s.boards / s.impressions : 0; // hire-intent
  const likeRate = s.impressions ? s.likes / s.impressions : 0;
  // Board (hire intent) is the business signal we weight hardest, then saves,
  // then completion, then likes. Recency keeps the feed fresh.
  const engagement =
    0.45 * boardRate + 0.25 * saveRate + 0.20 * completion + 0.10 * likeRate;
  return Math.round(engagement * recencyBoost(clip.published_at) * 10000) / 100;
}

module.exports = { scoreClip, recencyBoost };
