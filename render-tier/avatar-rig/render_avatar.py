#!/usr/bin/env python3
"""
Avatar animation rig — PROTOTYPE (v1 of the render tier in RENDER_TIER.md).

Turns a host's audio into a talking-avatar video using the REAL Rail avatar art
(avatarart.js), driven by the audio:
  - mouth opens/closes on an RMS energy envelope (viseme v1: closed/mid/open)
  - subtle head bob + breathing so it reads as alive, not a static image
Identity-sealed: no real face ever exists in the output.

This is the headless-render path the spec recommends (render with the same avatar
code the app uses, so the look matches 1:1). The core backend keeps a zero-dep
line-card render; this prototype shows the real rig.

Usage:
  python3 render_avatar.py --audio sample.wav --out out.mp4 \
      --line blue --animal dog --years 5 --industry pharma --username validation-rider

Requires: ffmpeg, and Playwright for Python with Chromium (pip install playwright; playwright install chromium).
"""
import argparse, json, os, subprocess, tempfile, shutil, sys
from pathlib import Path

HERE = Path(__file__).parent
FPS = 24

def viseme_timeline(audio, fps=FPS):
    """RMS energy envelope -> per-frame openness 0..1 (viseme v1)."""
    raw = subprocess.run(
        ["ffmpeg", "-v", "quiet", "-i", audio, "-ac", "1", "-ar", "16000", "-f", "s16le", "-"],
        capture_output=True).stdout
    import struct
    n = len(raw) // 2
    samples = struct.unpack("<%dh" % n, raw[: n * 2]) if n else []
    per = max(1, 16000 // fps)
    frames = n // per
    tl = []
    for f in range(frames):
        chunk = samples[f * per:(f + 1) * per]
        rms = (sum(s * s for s in chunk) / len(chunk)) ** 0.5 / 32768 if chunk else 0
        tl.append(round(min(1.0, rms / 0.18), 3))  # openness
    return tl

LINE_HEX={"red":"#E4433A","orange":"#F3921F","green":"#4E9B2C","blue":"#1E63B8","purple":"#80276C","teal":"#0B8A8F"}

def build_html(avatar_svg, timeline, username, line="blue"):
    # mouth overlay anchored under the eyes (head circle cx=120 cy=96 r=40, eyes y=92)
    svg = avatar_svg.replace("</svg>",
        '<ellipse id="mouth" cx="120" cy="114" rx="8" ry="2" fill="#1C1A17" opacity="0.9"/></svg>')
    return """<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;background:#000}
    #stage{width:720px;height:1280px;position:relative;overflow:hidden;display:flex;align-items:center;justify-content:center;background:%s}
    #avatar{width:720px;height:720px;transform-origin:center 60%%}
    #avatar svg{width:100%%;height:100%%;display:block}
    #uname{position:absolute;left:0;right:0;bottom:120px;text-align:center;color:#fff;font:800 40px Arial;text-shadow:0 2px 8px #0008}
    </style></head><body>
    <div id="stage"><div id="avatar">%s</div><div id="uname">@%s</div></div>
    <script>
      const TL = %s, FPS = %d;
      const mouth = document.getElementById('mouth');
      const av = document.getElementById('avatar');
      window.setFrame = function(t){
        const i = Math.min(TL.length-1, Math.max(0, Math.round(t*FPS)));
        const open = TL[i]||0;
        mouth.setAttribute('ry', (2 + open*9).toFixed(2));        // mouth openness
        const bob = Math.sin(t*2*Math.PI*0.6)*6;                   // head bob
        const breathe = 1 + Math.sin(t*2*Math.PI*0.25)*0.012;      // breathing
        const lean = Math.sin(t*2*Math.PI*0.3)*1.2;                // slight sway
        av.style.transform = 'translateY('+bob+'px) rotate('+lean+'deg) scale('+breathe+')';
      };
      window.setFrame(0);
    </script></body></html>""" % (LINE_HEX.get(line,"#1E63B8"), svg, username, json.dumps(timeline), FPS)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--audio", required=True)
    ap.add_argument("--out", default="avatar.mp4")
    ap.add_argument("--line", default="blue"); ap.add_argument("--animal", default="dog")
    ap.add_argument("--years", default="5"); ap.add_argument("--industry", default="pharma")
    ap.add_argument("--style", default="business"); ap.add_argument("--username", default="rider")
    ap.add_argument("--frame-only", action="store_true", help="just write one representative frame PNG")
    a = ap.parse_args()

    # 1) real avatar art via node
    cfg = {"line": a.line, "years": a.years, "style": a.style, "animal": a.animal, "industry": a.industry}
    svg = subprocess.run(["node", "-e",
        "const{avatarSvg}=require('%s');process.stdout.write(avatarSvg(%s))" % (HERE / "avatarart.js", json.dumps(cfg))],
        capture_output=True, text=True).stdout
    if "<svg" not in svg:
        print("avatar render failed", file=sys.stderr); sys.exit(1)

    # 2) audio -> viseme timeline
    tl = viseme_timeline(a.audio)
    if not tl:
        print("no audio frames", file=sys.stderr); sys.exit(1)
    html = build_html(svg, tl, a.username, a.line)

    tmp = Path(tempfile.mkdtemp(prefix="rig-"))
    (tmp / "render.html").write_text(html)

    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        b = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox"])
        pg = b.new_context(viewport={"width": 720, "height": 1280}).new_page()
        pg.goto((tmp / "render.html").as_uri())
        stage = pg.query_selector("#stage")
        if a.frame_only:
            mid = (len(tl) // 2) / FPS
            pg.evaluate("setFrame(%f)" % mid)
            stage.screenshot(path=a.out)
            b.close(); shutil.rmtree(tmp, ignore_errors=True)
            print("wrote frame", a.out); return
        nframes = len(tl)
        for i in range(nframes):
            pg.evaluate("setFrame(%f)" % (i / FPS))
            stage.screenshot(path=str(tmp / ("f%04d.png" % i)))
        b.close()

    # 3) encode frames + audio
    subprocess.run(["ffmpeg", "-y", "-framerate", str(FPS), "-i", str(tmp / "f%04d.png"),
                    "-i", a.audio, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast",
                    "-c:a", "aac", "-b:a", "128k", "-shortest", a.out], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    shutil.rmtree(tmp, ignore_errors=True)
    print("wrote", a.out, "(%d frames @ %dfps)" % (len(tl), FPS))

if __name__ == "__main__":
    main()
