// rss.js — open-podcast RSS 2.0 + iTunes namespace feed for a show. This is what
// makes Rail Radio work in any podcast app, not just the Rail app. One private
// feed per show (guarded by rss_token); episodes expose their MP3 enclosure.
function esc(s = "") {
  return String(s).replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c]));
}
function rfc2822(iso) { return new Date(iso || Date.now()).toUTCString(); }

// show: row; episodes: [{...episode, mp3Url, bytes}]; base: public base URL.
function buildFeed({ show, episodes, base }) {
  const items = episodes.map((e) => `
    <item>
      <title>${esc(e.title)}</title>
      <description>${esc(e.description)}</description>
      <pubDate>${rfc2822(e.published_at)}</pubDate>
      <guid isPermaLink="false">${esc(e.id)}</guid>
      <itunes:duration>${Math.round(e.duration_s || 0)}</itunes:duration>
      <itunes:episodeType>full</itunes:episodeType>
      ${e.episode_no ? `<itunes:episode>${e.episode_no}</itunes:episode>` : ""}
      <enclosure url="${esc(e.mp3Url)}" length="${e.bytes || 0}" type="audio/mpeg"/>
    </item>`).join("");

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>${esc(show.title)}</title>
    <link>${esc(base)}/shows/${esc(show.slug)}</link>
    <language>${esc(show.language || "en-us")}</language>
    <description>${esc(show.description)}</description>
    <itunes:author>Rail Radio</itunes:author>
    <itunes:category text="${esc(show.category || "Careers")}"/>
    <itunes:explicit>${show.explicit ? "true" : "false"}</itunes:explicit>
    ${show.cover_key ? `<itunes:image href="${esc(base)}/art/${esc(show.id)}.jpg"/>` : ""}
    ${items}
  </channel>
</rss>`;
}

module.exports = { buildFeed };
