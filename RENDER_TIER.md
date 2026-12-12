# Rail Media — Render Tier Spec

The render tier is the GPU side of the media backend: it turns a host's audio (or a
script) into a **talking-avatar video**, and turns real footage into **avatar-filtered
footage with the original audio kept** (Rail Filter / AR). Everything else in the
backend (upload, HLS packaging, RSS, streaming, analytics) is format-agnostic; this
tier is where the Rail-specific, compute-heavy work lives.

It backs two `capture_mode`s and the multi-subject formats:

| capture_mode | input | what the render tier produces |
|---|---|---|
| `avatar` | recorded audio **or** script→TTS | talking-avatar MP4 (identity sealed) |
| `rail_filter` | real video | avatars composited over tracked people, **original audio kept** |
| `real_video` | real video | (no render; passes through, flagged out of ranking) |

Code scaffolding for the interface below is in `src/render_tier.js`; the one piece
implemented for real today is the viseme timeline (`buildVisemeTimeline`), which runs
on actual audio. The heavy model steps are documented stubs with fixed signatures so
they can be filled in without changing the callers.

---

## 1. Avatar render (`capture_mode = avatar`)

**Goal:** a vertical talking-avatar clip that matches the app's avatars 1:1, with the
mouth driven by the audio and natural idle motion, and no real face ever present.

### 1.1 The rig
The avatar is already a **layered** artwork in `avatarArt.ts` (background scene per
line, body/outfit colored by experience, animal head, held industry object, accessories,
years tag). The render tier drives those layers:

- **Mouth / visemes.** Extend each animal head with a small viseme set — at minimum
  `rest · closed · mid · open`, ideally the classic ~8 (`AI, E, U, O, FV, L, MBP, WQ`).
  Each is a swappable mouth layer on the existing head.
- **Idle & secondary motion.** Blink timer, subtle head bob/tilt, breathing scale, an
  occasional gesture with the held object, and slight background parallax — all driven
  by Perlin/simplex noise **seeded by the clip id** so motion is lively but the render
  is reproducible.
- **Lower-third.** `@username` caption, because avatars are not unique identifiers.

### 1.2 Audio → mouth
1. If `source = script_tts`: `synthesizeSpeech(script, voice)` → audio. Voices are a
   small set of neutral Rail voices; opt-in voice fonts later (never a real person's
   voice without explicit consent). The voice is tied to `@username`, not legal identity.
2. `buildVisemeTimeline(audio)` → `[{t, viseme, weight}]`.
   - **v1 (implemented):** RMS energy envelope at the target fps → `closed/mid/open`.
     Cheap, runs on CPU, looks right for "talking."
   - **v2:** phoneme recognition + forced alignment (e.g., an ASR+aligner) → accurate
     viseme shapes and timing.
3. Co-generate captions from the same ASR pass (WebVTT sidecar + optional burn-in).
   Captions are always available — accessibility and sound-off viewing.

### 1.3 Frame generation — reuse the front-end renderer
Render the avatar **with the same code the app uses**, headless, so the look is
identical by construction:

- A render worker runs the avatar renderer (the app's SVG/canvas rig) in headless
  Chromium (Puppeteer). For each frame it sets `{visemeAt(t), motion(seed,t)}` and
  captures the canvas.
- Static layers (background, body, head-at-rest) are rasterized **once per
  `avatar_cfg` and cached**; only the mouth layer and transforms change per frame, so
  per-frame cost is small.
- Alternative path: rasterize layered SVG directly with resvg/Skia. The headless-canvas
  path is recommended purely for guaranteed parity with the app.

Target: **720×1280** (feed) and **1080×1920** (hero), 24–30 fps.

### 1.4 Encode
Frames + audio → H.264/AAC MP4, then the existing HLS ladder in `media.js`. The result
is registered as an `avatar_video` asset and an `avatar_renders` row (already modeled).

### 1.5 Interview format
`format = interview`, two hosts: render each avatar against a shared scene at two
anchors (or two renders composited into a split), mix both audio tracks, and label each
with its `@username` lower-third. Same rig, two subjects.

---

## 2. Rail Filter / AR (`capture_mode = rail_filter`)

**Goal:** real footage in; each **consented** person replaced by their avatar; everyone
else obscured; **original audio untouched**. This is the event/AR format.

### 2.1 Pipeline
```
decode → detect → track → pose/anchor → identity-bind → composite → verify → encode
```

1. **Detect** people per frame (person detector + instance masks).
2. **Track** across frames (ByteTrack / DeepSORT) → stable `trackId`s.
3. **Pose / anchor** per track (body + head pose, head yaw/pitch/roll) to place and
   orient the avatar; a face-landmark pass only for head orientation, **not identity**.
4. **Identity binding** — `bindIdentities(tracks, consentedCheckins)`:
   - **Self-only (default, always safe):** replace only the uploader's own track;
     everyone else is blurred. No identity inference needed.
   - **Consented multi:** at an event, attendees who checked in via the app (QR / BLE /
     geofence — an explicit opt-in signal, **never face recognition**) can be matched to
     their host record and replaced with their avatar.
   - Anyone not bound → segmentation mask → blur/pixelate. People cannot be turned into
     avatars without consent.
5. **Composite** each bound avatar at its anchor every frame, with the avatar's own
   motion rig, occlusion-aware (mask ordering) and temporally smoothed (Kalman on anchor
   params) so it doesn't jitter or swap.
6. **Audio:** passed through verbatim — the whole point of the format.
7. **Verify** — `verifyNoExposedFace(output)`: an automated check that no consented
   real face remains and non-consented faces are obscured.

### 2.2 The ranking guardrail, precisely
`rail_filter` is ranking-eligible **only if** `verifyNoExposedFace` passes (all real
faces replaced or obscured). If it can't guarantee that, the clip is set
`feeds_ranking = false` and routed to human moderation — fail safe. `real_video`
(unprocessed real faces) is **never** ranking-eligible. This extends the guardrail the
e2e suite already checks.

### 2.3 Event format
`format = event`: Rail Filter over a crowd, consented attendees shown as their avatars
with `@username` labels, everyone else obscured, crowd audio kept.

---

## 3. Fleet & infrastructure

- **Separate GPU pool** from the audio-transcode (CPU) pool. Avatar render and Rail
  Filter are the only GPU consumers.
- **Own queue.** `avatar_renders` and `filter_jobs` drain on a render queue, autoscaled
  on queue depth; spot/preemptible instances for cost. Jobs idempotent on
  `(clip_id, attempt)`; failures retry with backoff, then dead-letter → moderation.
- **Model serving.** Detector/tracker/pose/ASR behind a model server (e.g., Triton) or
  batched in-process; headless-renderer workers for the avatar raster.
- **Caching.** Per-`avatar_cfg` static-layer cache (big win: most of a frame is static).
  ASR/viseme results cached by audio checksum.
- **Latency budget (≤90 s clip, target):**
  - avatar render (v1 envelope): ≈ 0.5–1× realtime on GPU.
  - avatar render (v2 phoneme): + the ASR pass (seconds).
  - Rail Filter: a few × realtime (detection + tracking + composite dominate).
- **Reproducibility / audit.** Pin and record model versions and the motion seed per
  job; keep golden renders per avatar for visual-regression.

## 4. Quality gates

- **Avatar:** lip-sync offset within tolerance, no dropped frames, A/V durations match,
  caption coverage ≥ threshold, golden-frame diff within tolerance.
- **Rail Filter:** track continuity (no ID swaps), `verifyNoExposedFace` clean, temporal
  jitter below threshold, audio bit-exact passthrough.

## 5. Implementation interface

The backend calls these (signatures in `src/render_tier.js`):

```
synthesizeSpeech({ script, voice })                 -> { audioPath }           // script_tts
buildVisemeTimeline({ audioPath, fps })             -> [{ t, viseme, weight }] // IMPLEMENTED (v1)
renderAvatarVideo({ audioPath, avatarCfg, username,
                    visemeTimeline, fps, resolution, seed }) -> { mp4Path }
detectAndTrack({ videoPath })                       -> [{ trackId, frames:[{t,bbox,mask,pose}] }]
bindIdentities({ tracks, consentedCheckins })       -> { [trackId]: hostId|null }
composeFilter({ videoPath, tracks, bindings,
                avatarCfgByHost })                   -> { mp4Path }            // audio passthrough
verifyNoExposedFace({ videoPath })                  -> { clean: boolean, flags: [] }
```

Callers: `worker.processClipJob` invokes `renderAvatarVideo` for `avatar` and the
`detectAndTrack → bindIdentities → composeFilter → verifyNoExposedFace` chain for
`rail_filter`, then hands the result to the existing HLS packager.

## 6. Phasing

- **Phase 1 (mostly CPU, shippable):** envelope-driven 3-viseme avatar render via
  headless canvas capture (reuses the app's avatar code), neutral TTS voices, and
  **self-only** Rail Filter (uploader replaced, others blurred). Needs no face
  recognition and no crowd binding.
- **Phase 2:** phoneme-accurate visemes; consented multi-subject Rail Filter via app
  check-in; opt-in voice fonts.
- **Phase 3:** on-device real-time preview (a lightweight rig) so hosts see their avatar
  while recording.

## 7. Guardrails recap

- No face recognition for identity binding — opt-in signals only.
- Non-consented faces are always obscured; consented faces are replaced.
- Real faces never feed match ranking; `rail_filter` is ranking-eligible only after
  `verifyNoExposedFace` passes.
- Everything still passes the moderation gate; model versions are pinned for audit;
  learned ranking signals pass the four-fifths-rule audit.
