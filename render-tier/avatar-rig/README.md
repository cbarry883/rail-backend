# Avatar animation rig — prototype

Turns a host's audio into a **talking-avatar video** using the real Rail avatar art
(`avatarart.js`, the same generator the app/site use), driven by the audio:

- **Mouth** opens/closes on an RMS energy envelope (viseme v1: closed → mid → open).
- **Head bob + breathing + slight sway** so it reads as alive, not a static image.
- **Line-colored frame** and `@username` lower-third.
- **Identity-sealed** — no real face ever exists in the output.

This is the headless-render path from `../../RENDER_TIER.md`: render with the same
avatar code the app uses, so the look matches 1:1. It's a **prototype** — the core
backend keeps a zero-dependency line-card render; this shows the real rig.

## Run

```bash
pip install playwright && playwright install chromium   # one time
# make a bit of audio (or use a real recording):
ffmpeg -y -f lavfi -i "sine=frequency=330:duration=3" -af "tremolo=f=5:d=0.8" sample.wav

python3 render_avatar.py --audio sample.wav --out avatar.mp4 \
  --line blue --animal dog --years 5 --industry pharma --username validation-rider
# single still instead of a video:
python3 render_avatar.py --audio sample.wav --out frame.png --frame-only
```

`--line` red|orange|green|blue|purple|teal · `--animal` hawk|lion|dog|panda|bear|penguin|giraffe
· `--industry` pharma|device|energy · `--years` 1|3|5|10 · `--style` business|chaotic|default.

Sample output in this folder: `avatar-sample.mp4` (3s) and `avatar-sample-frame.png`.

## From prototype → production (per RENDER_TIER.md)
- **Visemes v2:** replace the RMS envelope with phoneme recognition + forced alignment
  for accurate lip shapes; add per-animal mouth shapes instead of one overlay.
- **TTS:** for `script_tts` clips, synthesize audio first, then this same pipeline.
- **Scale:** run these as GPU render workers off the `avatar_renders` queue; cache the
  static avatar layers per `avatar_cfg` and only re-render the mouth/motion deltas.

## Wiring into the backend
`src/renders.js` `renderAvatarVideo()` is where the worker calls the renderer. To use
this rig instead of the line-card, have that function shell out to `render_avatar.py`
(or port it to a Node + Playwright worker). The interface in `src/render_tier.js`
(`renderAvatarVideo`) already accepts `{ audioPath, avatarCfg, username, visemeTimeline }`.
