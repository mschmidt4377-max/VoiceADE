"""Dust loop on the user's green pixel-grid face. Mockup only."""
import os, sys
import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter
import dust
from face import smooth

SRC = sys.argv[1]
OUT = dust.OUT
H = W = 400
PITCH = 3                      # 2px lit square + 1px gap, like the source grid
CELLS = W // PITCH             # 133

src = Image.open(SRC).convert("RGB")
crop = src.crop((0, 190, src.width, 190 + 1350))                  # face + collar, drop extra hair/bottom
cw = round(CELLS * crop.width / crop.height)
cells = np.asarray(crop.resize((cw, CELLS), Image.BOX), np.float32)
lum = cells[..., 1] / 255
cells = cells * np.clip(1.7 * (0.55 + 0.45 * lum), 1.0, 2.0)[..., None]     # undo the darkening from the grid gaps
cells = np.clip(cells, 0, 255)

ox = (CELLS - cw) // 2
ys, xs = np.nonzero(lum > 0.035)
hx = (xs + ox) * PITCH
hy = ys * PITCH
rgb = cells[ys, xs]
l = lum[ys, xs]

BG = np.array([1, 6, 2], np.float32)
nz = dust.sample(dust.NZ_COARSE, hx, hy) - 0.5
nf = dust.sample(dust.NZ_FINE, hx, hy) - 0.5
ns = dust.sample(dust.NZ_STREAK, hx, hy) - 0.5
px = (hx - 40) / 330.0                     # 0 at left edge of the face area, 1 at right

# name, erosion start/end along x, streak noise, blob noise, travel, curl, spread
VERSIONS = [
    ("A-gentle",   0.55, 1.35, 0.00, 0.35, 150, 4, 0.40),
    ("B-medium",   0.40, 1.15, 0.00, 0.40, 190, 5, 0.45),
    ("C-strong",   0.25, 0.95, 0.00, 0.45, 230, 6, 0.50),
    ("D-streaks",  0.38, 1.10, 0.60, 0.15, 220, 3, 0.25),
    ("E-swirl",    0.38, 1.10, 0.00, 0.50, 210, 16, 0.90),
    ("F-streaks-wide", 0.38, 1.10, 0.60, 0.15, 220, 3, 0.25),
]
ONLY = [v for v in VERSIONS if v[0].startswith("F")]


def build(v):
    _, lo, hi, kst, kbl, *_ = v
    w = smooth(lo, hi, px + kst * ns + kbl * nz + 0.12 * nf)
    if v[0].startswith("F"):
        # light streaky dusting that reaches across to the left side
        # left side: a few cells drift off slowly, instead of many cells blinking fast
        light = smooth(-0.10, 0.45, px + 0.6 * ns + 0.1 * nf)
        pick = np.random.default_rng(9).random(len(w)) < 0.08 * light
        slow_cells = pick & (w < 0.3)
        w = np.where(slow_cells, 0.6, w)
        w *= np.clip(0.55 + l * 1.4, 0, 1)
        el = dust.elements(hx, hy, w, 8)
        el["slow"] = np.where(slow_cells, 0.30, 1.0).astype(np.float32)
        return el
    w *= np.clip(0.55 + l * 1.4, 0, 1)        # dim background cells barely move
    return dust.elements(hx, hy, w, 8)


def frame(el, v, t):
    _, lo, hi, kst, kbl, travel, curl, spread = v
    x, y, al, q, att = dust.simulate(el, t, 0.80, -0.60, travel=travel, curl=curl, spread=spread, rise=0.15)
    if "slow" in el:
        x = el["hx"] + (x - el["hx"]) * el["slow"]
        y = el["hy"] + (y - el["hy"]) * el["slow"]
    x = np.rint(x / PITCH) * PITCH          # flying cells stay on the grid, video-game style
    y = np.rint(y / PITCH) * PITCH
    fade = np.array([20, 120, 40], np.float32)
    lime = np.array([150, 255, 70], np.float32)
    hot = np.maximum(rgb * 1.6, lime[None] * 0.75)       # cells flare as they break off
    col = np.where(att[:, None], rgb, hot * (1 - q[:, None]) + fade[None] * q[:, None]) * al[:, None]
    L = dust.new_layer()
    dust.splat(L, x, y, col, size=2)
    img = dust.to_img(L, BG)
    img = img + gaussian_filter(img, (2.5, 2.5, 0)) * 0.55
    return img * dust.vignette(0.35)[..., None]


if __name__ == "__main__":
    d = os.path.join(OUT, "your-face-upper-right")
    os.makedirs(d, exist_ok=True)
    n = 48
    for i, v in enumerate(ONLY):
        el = build(v)
        Image.fromarray(dust.u8(frame(el, v, 0.37))).save(os.path.join(d, v[0] + ".png"))
        fs = [Image.fromarray(dust.u8(frame(el, v, k / n))).quantize(colors=128, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE) for k in range(n)]
        fs[0].save(os.path.join(d, v[0] + ".gif"), save_all=True, append_images=fs[1:], duration=70, loop=0, disposal=1)
        print("ok", v[0])
