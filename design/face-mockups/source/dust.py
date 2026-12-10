"""Five dithered 'snap to dust' face mockups. Mockup only - nothing here touches the sidecar."""
import os
import sys
import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy.ndimage import gaussian_filter
from face import make_face, value_noise, smooth

W = H = 400
OUT = r"D:\VoiceADE\design\face-mockups"
os.makedirs(OUT, exist_ok=True)
CX = 192

FACE = make_face()
YY, XX = np.mgrid[0:H, 0:W].astype(np.float32)


# ------------------------------------------------------------------ dithers
def tone(l, lo=0.03, gain=1.25, gamma=0.9):
    return np.clip((l - lo) * gain, 0, 1) ** gamma


def floyd(l):
    a = l.astype(np.float64).copy()
    h, w = a.shape
    out = np.zeros((h, w), bool)
    for y in range(h):
        for x in range(w):
            old = a[y, x]
            new = 1.0 if old > 0.5 else 0.0
            out[y, x] = new > 0.5
            e = old - new
            if x + 1 < w:
                a[y, x + 1] += e * 0.4375
            if y + 1 < h:
                if x > 0:
                    a[y + 1, x - 1] += e * 0.1875
                a[y + 1, x] += e * 0.3125
                if x + 1 < w:
                    a[y + 1, x + 1] += e * 0.0625
    return out


def atkinson(l):
    a = l.astype(np.float64).copy()
    h, w = a.shape
    out = np.zeros((h, w), bool)
    nb = ((1, 0), (2, 0), (-1, 1), (0, 1), (1, 1), (0, 2))
    for y in range(h):
        for x in range(w):
            old = a[y, x]
            new = 1.0 if old > 0.5 else 0.0
            out[y, x] = new > 0.5
            e = (old - new) / 8.0
            for ox, oy in nb:
                xx, yy = x + ox, y + oy
                if 0 <= xx < w and yy < h:
                    a[yy, xx] += e
    return out


def bayer(n):
    m = np.array([[0]])
    while m.shape[0] < n:
        m = np.block([[4 * m, 4 * m + 2], [4 * m + 3, 4 * m + 1]])
    return (m + 0.5) / (n * n)


def blue_noise(h, w, seed=3):
    rng = np.random.default_rng(seed)
    n = rng.random((h, w))
    for _ in range(2):
        n = n - gaussian_filter(n, 1.6, mode="wrap")
        r = np.argsort(np.argsort(n.ravel())).reshape(h, w)
        n = (r + 0.5) / (h * w)
    return n


# ------------------------------------------------------------------ dust engine
def elements(hx, hy, w, seed):
    rng = np.random.default_rng(seed)
    n = len(hx)
    return dict(hx=hx.astype(np.float32), hy=hy.astype(np.float32), w=w.astype(np.float32),
                phi=rng.random(n).astype(np.float32), r1=rng.random(n).astype(np.float32),
                r2=rng.random(n).astype(np.float32), r3=rng.random(n).astype(np.float32), n=n)


def simulate(el, t, dirx, diry, travel=170.0, a_min=0.04, curl=10.0, spread=0.7, rise=0.0, fadein=0.08):
    """Seamless loop (period 1). Each piece sits at home, breaks off, drifts, fades, then re-forms."""
    s = (t + el["phi"]) % 1.0
    a = 1.0 - el["w"] * (1.0 - a_min)
    att = s < a
    q = np.clip((s - a) / np.maximum(1.0 - a, 1e-3), 0, 1)
    tt = np.maximum(s - a, 0)
    speed = 0.45 + 0.95 * el["r1"]
    ang = (el["r2"] - 0.5) * spread
    dx = np.asarray(dirx, np.float32) * np.ones(el["n"], np.float32)
    dy = np.asarray(diry, np.float32) * np.ones(el["n"], np.float32)
    ca, sa = np.cos(ang), np.sin(ang)
    ux, uy = dx * ca - dy * sa, dx * sa + dy * ca
    nrm = np.sqrt(ux ** 2 + uy ** 2) + 1e-6
    ux, uy = ux / nrm, uy / nrm
    d = travel * speed * tt ** 1.2
    wob = curl * np.sin(2 * np.pi * (1.4 * q + el["r3"])) * np.sqrt(q)
    x = el["hx"] + ux * d - uy * wob
    y = el["hy"] + uy * d + ux * wob - rise * tt ** 2 * 60
    ramp = np.where(a > 0.999, 1.0, smooth(0.0, fadein, s))
    alpha = np.where(att, ramp, (1 - q) ** 0.8)
    return x, y, alpha.astype(np.float32), q, att


def new_layer():
    return np.zeros((3, H * W), np.float32)


def splat(layer, x, y, rgb, size=1, choff=(0, 0, 0)):
    xi = np.rint(x).astype(np.int32)
    yi = np.rint(y).astype(np.int32)
    for ch in range(3):
        for oy in range(size):
            for ox in range(size):
                X, Y = xi + ox + choff[ch], yi + oy
                ok = (X >= 0) & (X < W) & (Y >= 0) & (Y < H)
                np.maximum.at(layer[ch], (Y * W + X)[ok], rgb[ok, ch])


def to_img(layer, bg):
    out = np.maximum(layer.reshape(3, H, W).transpose(1, 2, 0), bg)
    return out


def vignette(strength=0.35, cy=190):
    r = np.sqrt(((XX - CX) / 260) ** 2 + ((YY - cy) / 260) ** 2)
    return 1 - strength * smooth(0.3, 1.1, r)


RNG = np.random.default_rng(11)
NZ_FINE = value_noise(RNG, H, W, 14, 14, 4)
NZ_STREAK = value_noise(RNG, H, W, 90, 7, 4)     # long thin bands along x (wind-blown streaks)
NZ_COARSE = value_noise(RNG, H, W, 60, 60, 3)


def sample(a, x, y):
    return a[np.clip(y.astype(int), 0, H - 1), np.clip(x.astype(int), 0, W - 1)]


# ================================================================== 1. THE SNAP
def build_snap():
    on = atkinson(tone(FACE))
    ys, xs = np.nonzero(on)
    p = (xs - 95) / 230.0
    w = smooth(0.42, 1.18, p + 0.36 * (sample(NZ_STREAK, xs, ys) - 0.5) + 0.2 * (sample(NZ_FINE, xs, ys) - 0.5)
               - 0.10 * (ys - 190) / 190.0)
    return elements(xs, ys, w, 1)


EL1 = build_snap()
BG1 = np.array([9, 8, 8], np.float32)


def frame_snap(t):
    el = EL1
    x, y, al, q, att = simulate(el, t, 0.92, -0.38, travel=210, curl=9, spread=0.55, rise=0.2)
    base = np.array([236, 230, 218], np.float32)
    ash = np.array([150, 138, 126], np.float32)
    col = base[None] * (1 - q[:, None] * 0.7) + ash[None] * (q[:, None] * 0.7)
    col = np.where(att[:, None], base[None], col) * (0.82 + 0.18 * el["r3"][:, None]) * al[:, None]
    L = new_layer()
    splat(L, x, y, col)
    fl = ~att & (al > 0.15)
    splat(L, x[fl] - 0.92 * 2.0, y[fl] + 0.38 * 2.0, col[fl] * 0.45)     # motion trail
    big = fl & (el["r1"] > 0.9)
    splat(L, x[big], y[big], col[big], size=2)
    img = to_img(L, BG1) * vignette(0.25)[..., None]
    return img


# ================================================================== 2. PHOSPHOR (Bayer, rising blocks)
def build_phosphor():
    lum = tone(FACE, 0.02, 1.3, 0.85).reshape(200, 2, 200, 2).mean((1, 3))
    thr = np.tile(bayer(8), (25, 25))
    on = lum > thr
    ys, xs = np.nonzero(on)
    hx, hy = xs * 2, ys * 2
    nzv = sample(NZ_COARSE, hx, hy) - 0.5
    w = smooth(0.12, 1.0, (188 - hy) / 118.0 + 0.55 * nzv + 0.15 * (sample(NZ_FINE, hx, hy) - 0.5))
    w = np.clip(w + 0.5 * smooth(92, 140, np.abs(hx - CX)) * smooth(120, 60, hy) * 0.6, 0, 1)
    return elements(hx, hy, w, 2)


EL2 = build_phosphor()
BG2 = np.array([2, 9, 5], np.float32)


def frame_phosphor(t):
    el = EL2
    x, y, al, q, att = simulate(el, t, 0.06, -1.0, travel=190, curl=3, spread=0.35)
    x = np.rint(x / 2) * 2
    y = np.rint(y / 2) * 2
    bright = np.array([110, 255, 160], np.float32)
    dim = np.array([20, 150, 110], np.float32)
    col = np.where(att[:, None], bright[None], bright[None] * (1 - q[:, None]) + dim[None] * q[:, None])
    # blocky flicker: dust only lit on alternate 'ticks'
    tick = (np.floor(t * 36 + el["r3"] * 7).astype(int) % 3) != 0
    al = np.where(att, al, al * tick)
    col = col * al[:, None]
    L = new_layer()
    splat(L, x, y, col, size=2)
    img = to_img(L, BG2)
    glow = gaussian_filter(img, (2.2, 2.2, 0)) * 0.9
    img = img + glow
    scan = np.where((YY.astype(int) % 3) == 2, 0.72, 1.0)[..., None]
    return img * scan * vignette(0.5)[..., None]


# ================================================================== 3. HALFTONE INK
def build_halftone():
    s = 6.2
    ang = np.deg2rad(45)
    pts = []
    n = int(W * 1.5 / s)
    for i in range(-n, n):
        for j in range(-n, n):
            x = CX + (i * np.cos(ang) - j * np.sin(ang)) * s
            y = 190 + (i * np.sin(ang) + j * np.cos(ang)) * s
            if -4 <= x < W + 4 and -4 <= y < H + 4:
                pts.append((x, y))
    pts = np.array(pts, np.float32)
    lum = gaussian_filter(tone(FACE, 0.0, 1.45, 0.75), 1.4)
    l = sample(lum, pts[:, 0], pts[:, 1])
    r = s * 0.53 * l ** 0.8
    keep = r > 0.45
    pts, r = pts[keep], r[keep]
    rho = np.sqrt(((pts[:, 0] - CX) / 118) ** 2 + ((pts[:, 1] - 185) / 150) ** 2)
    w = smooth(0.60, 1.28, rho + 0.34 * (sample(NZ_COARSE, pts[:, 0], pts[:, 1]) - 0.5)
               + 0.14 * (sample(NZ_FINE, pts[:, 0], pts[:, 1]) - 0.5))
    el = elements(pts[:, 0], pts[:, 1], w, 3)
    el["r"] = r.astype(np.float32)
    rx_, ry_ = pts[:, 0] - CX, pts[:, 1] - 185
    nr = np.sqrt(rx_ ** 2 + ry_ ** 2) + 1e-6
    rx_, ry_ = rx_ / nr, ry_ / nr
    dxv = rx_ + 0.55 * (-ry_) + 0.55
    dyv = ry_ + 0.55 * rx_ - 0.45
    nn = np.sqrt(dxv ** 2 + dyv ** 2) + 1e-6
    el["dx"], el["dy"] = (dxv / nn).astype(np.float32), (dyv / nn).astype(np.float32)
    return el


EL3 = build_halftone()
BG3 = (22, 24, 56)
CREAM = np.array([248, 234, 207], np.float32)
CORAL = np.array([255, 112, 88], np.float32)


def frame_halftone(t):
    S = 3
    el = EL3
    x, y, al, q, att = simulate(el, t, el["dx"], el["dy"], travel=150, curl=7, spread=0.5)
    im = Image.new("RGB", (W * S, H * S), BG3)
    d = ImageDraw.Draw(im)
    bg = np.array(BG3, np.float32)
    order = np.argsort(att)[::-1]        # attached first, flying dust on top
    for i in order:
        a = float(al[i])
        if a < 0.04:
            continue
        r0 = float(el["r"][i])
        if att[i]:
            r = r0 * (0.6 + 0.4 * a)
            col = bg + (CREAM - bg) * a
            d.ellipse([(x[i] - r) * S, (y[i] - r) * S, (x[i] + r) * S, (y[i] + r) * S], fill=tuple(int(c) for c in col))
        else:
            qq = float(q[i])
            r = r0 * (1 - qq) ** 0.7
            c = CREAM * (1 - min(1, qq * 1.8)) + CORAL * min(1, qq * 1.8)
            col = bg + (c - bg) * a
            d.ellipse([(x[i] - r) * S, (y[i] - r) * S, (x[i] + r) * S, (y[i] + r) * S], fill=tuple(int(v) for v in col))
            # powder satellites
            px, py = -el["dy"][i], el["dx"][i]
            for k, sg in enumerate((-1, 1)):
                off = sg * qq * 9 * (0.6 + el["r3"][i])
                sx, sy = x[i] + px * off - el["dx"][i] * qq * 4, y[i] + py * off - el["dy"][i] * qq * 4
                rr = max(0.0, r * 0.42)
                d.ellipse([(sx - rr) * S, (sy - rr) * S, (sx + rr) * S, (sy + rr) * S], fill=tuple(int(v) for v in col))
    return np.asarray(im.resize((W, H), Image.LANCZOS), np.float32) * vignette(0.25)[..., None]


# ================================================================== 4. EMBER STIPPLE (blue noise)
def build_ember():
    bn = blue_noise(H, W)
    on = tone(FACE, 0.03, 1.05, 1.15) > bn
    ys, xs = np.nonzero(on)
    px = (xs - 100) / 200.0
    py = (ys - 40) / 320.0
    w = smooth(0.40, 1.22, 0.55 * px + 0.50 * py + 0.45 * (sample(NZ_COARSE, xs, ys) - 0.5)
               + 0.2 * (sample(NZ_FINE, xs, ys) - 0.5))
    return elements(xs, ys, w, 4)


EL4 = build_ember()
BG4 = np.array([4, 6, 12], np.float32)
SILVER = np.array([206, 223, 247], np.float32)
GOLD = np.array([255, 205, 95], np.float32)
EMBER = np.array([255, 85, 22], np.float32)


def frame_ember(t):
    el = EL4
    x, y, al, q, att = simulate(el, t, 0.42, -0.9, travel=230, curl=16, spread=0.9, rise=0.9)
    k = q[:, None]
    hot = np.where(k < 0.35, SILVER[None] * (1 - k / 0.35) + GOLD[None] * (k / 0.35),
                   GOLD[None] * (1 - (k - 0.35) / 0.65) + EMBER[None] * ((k - 0.35) / 0.65))
    col = np.where(att[:, None], SILVER[None] * (0.8 + 0.2 * el["r3"][:, None]), hot) * al[:, None]
    La, Lf = new_layer(), new_layer()
    splat(La, x[att], y[att], col[att])
    fl = ~att
    splat(Lf, x[fl], y[fl], col[fl] * 1.25)
    big = fl & (el["r1"] > 0.80) & (al > 0.2)
    splat(Lf, x[big], y[big], col[big] * 1.4, size=2)
    face = to_img(La, BG4)
    fly = Lf.reshape(3, H, W).transpose(1, 2, 0)
    glow = gaussian_filter(fly, (2.5, 2.5, 0)) * 3.2 + gaussian_filter(fly, (8, 8, 0)) * 3.0
    face = face + gaussian_filter(face, (1.5, 1.5, 0)) * 0.25
    return (face + fly + glow) * vignette(0.4)[..., None]


# ================================================================== 5. VOICE RIPPLE (duotone, mouth-out dust, RGB split)
MX, MY = CX, 244


def build_ripple():
    lum = tone(FACE, 0.02, 1.3, 0.85).reshape(200, 2, 200, 2).mean((1, 3))
    on = floyd(lum)
    ys, xs = np.nonzero(on)
    hx, hy = xs * 2, ys * 2
    dd = np.hypot(hx - MX, hy - MY)
    rings = 0.5 + 0.5 * np.cos(2 * np.pi * dd / 46.0)
    w = np.clip(smooth(70, 215, dd) * (0.30 + 0.70 * rings) + 0.35 * (sample(NZ_COARSE, hx, hy) - 0.5)
                + 0.1 * (sample(NZ_FINE, hx, hy) - 0.5), 0, 1)
    el = elements(hx, hy, w, 5)
    nx, ny = hx - MX, hy - MY
    nn = np.sqrt(nx ** 2 + ny ** 2) + 1e-6
    el["dx"], el["dy"] = (nx / nn).astype(np.float32), (ny / nn).astype(np.float32)
    return el


EL5 = build_ripple()
BG5 = np.array([13, 7, 32], np.float32)
MINT = np.array([120, 255, 228], np.float32)
VIOLET = np.array([150, 90, 255], np.float32)
UNDER = gaussian_filter(tone(FACE, 0.0, 1.2, 0.9), 1.5)


def frame_ripple(t):
    el = EL5
    x, y, al, q, att = simulate(el, t, el["dx"], el["dy"], travel=150, curl=8, spread=0.6)
    k = q[:, None]
    col = np.where(att[:, None], MINT[None], MINT[None] * (1 - k) + VIOLET[None] * k) * al[:, None]
    L = new_layer()
    splat(L, x, y, col, size=2, choff=(-1, 0, 1))
    # duotone underlay that thins where the face is eroding
    under_w = np.clip(1 - 0.9 * smooth(60, 200, np.hypot(XX - MX, YY - MY)) * 0.8, 0, 1)
    ul = (UNDER * under_w)[..., None] * np.array([40, 22, 92], np.float32)[None, None, :] * 0.75
    img = np.maximum(to_img(L, BG5 + ul), BG5)
    # expanding voice rings
    dist = np.hypot(XX - MX, YY - MY)
    ring = np.zeros((H, W), np.float32)
    for kk in range(3):
        rr = ((t + kk / 3.0) % 1.0) * 230
        ring += np.exp(-((dist - rr) / 1.6) ** 2) * (1 - rr / 230) ** 1.5 * 0.45
    img = img + ring[..., None] * np.array([60, 200, 190], np.float32)[None, None, :]
    glow = gaussian_filter(img, (2.0, 2.0, 0)) * 0.55
    return (img + glow) * vignette(0.4)[..., None]


# ------------------------------------------------------------------ output
VARIANTS = [
    ("1-snap-ash", "1  THE SNAP", frame_snap),
    ("2-phosphor-bayer", "2  PHOSPHOR", frame_phosphor),
    ("3-halftone-ink", "3  HALFTONE INK", frame_halftone),
    ("4-ember-stipple", "4  EMBER STIPPLE", frame_ember),
    ("5-voice-ripple", "5  VOICE RIPPLE", frame_ripple),
]


def u8(a):
    return np.clip(a, 0, 255).astype(np.uint8)


if __name__ == "__main__":
    which = sys.argv[1] if len(sys.argv) > 1 else "stills"
    t_still = 0.37
    if which == "stills":
        for fn, label, f in VARIANTS:
            Image.fromarray(u8(f(t_still))).save(os.path.join(OUT, fn + ".png"))
            print("saved", fn)
    elif which == "gifs":
        n = int(sys.argv[2]) if len(sys.argv) > 2 else 40
        for fn, label, f in VARIANTS:
            frames = []
            for i in range(n):
                im = Image.fromarray(u8(f(i / n)))
                frames.append(im.quantize(colors=96, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE))
            frames[0].save(os.path.join(OUT, fn + ".gif"), save_all=True, append_images=frames[1:],
                           duration=70, loop=0, optimize=False, disposal=1)
            print("gif", fn)
