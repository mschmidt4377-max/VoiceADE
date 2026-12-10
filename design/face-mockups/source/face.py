"""Procedural woman's-face luminance map (400x400, 0..1). No photo needed."""
import numpy as np
from PIL import Image, ImageDraw, ImageFilter
from scipy.ndimage import gaussian_filter, zoom

K = 2            # internal supersample
N = 400 * K


def smooth(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0, 1)
    return t * t * (3 - 2 * t)


def value_noise(rng, h, w, cx, cy, octaves=4):
    out = np.zeros((h, w), np.float32)
    amp, tot = 1.0, 0.0
    for o in range(octaves):
        ccx, ccy = max(1.0, cx / 2 ** o), max(1.0, cy / 2 ** o)
        gh, gw = int(h / ccy) + 4, int(w / ccx) + 4
        coarse = rng.random((gh, gw)).astype(np.float32)
        up = zoom(coarse, (ccy, ccx), order=3)[:h, :w]
        out += amp * up
        tot += amp
        amp *= 0.55
    out /= tot
    out = (out - out.min()) / (out.max() - out.min() + 1e-9)
    return out


def _layer(fn, blur):
    im = Image.new("L", (N, N), 0)
    d = ImageDraw.Draw(im)
    fn(d)
    if blur:
        im = im.filter(ImageFilter.GaussianBlur(blur * K))
    return np.asarray(im, np.float32) / 255.0


def P(*pts):
    return [(x * K, y * K) for x, y in pts]


def make_face():
    rng = np.random.default_rng(7)
    yy, xx = np.mgrid[0:N, 0:N].astype(np.float32) / K
    cx, cy, rx, ry = 192, 176, 72, 102
    ex, ey = 34, 166          # eye offset / eye line
    ny = 219                  # nostril line
    my = 244                  # mouth line
    img = np.zeros((N, N), np.float32)
    dx = np.abs(xx - cx)

    # ---------------- hair (back) ----------------
    hx = (xx - cx) / 108
    hy = (yy - (cy - 14)) / 142
    blob = (hx ** 2 + hy ** 2) < 1
    curtain = (yy > cy - 10) & (dx < 100 - 0.03 * (yy - cy))
    hair = blob | curtain
    warp = 0.20 * (yy - 90) * np.sign(xx - cx) + 6 * np.sin(yy / 26.0 + dx / 40)
    strands = value_noise(rng, N, N, 3.2 * K, 70 * K, octaves=3)
    xi = np.clip(((xx + warp) * K).astype(int), 0, N - 1)
    yi = np.clip((yy * K).astype(int), 0, N - 1)
    st = strands[yi, xi]
    side_light = 0.55 + 0.6 * smooth(cx + 110, cx - 110, xx)
    sheen = np.exp(-(((yy - 104) + 0.45 * dx) / 20.0) ** 2) * smooth(cx + 95, cx - 40, xx)
    hair_lum = (0.10 + 0.38 * st ** 2.2) * side_light + 0.34 * sheen * (0.4 + st)
    hair_lum *= 1 - 0.55 * smooth(250, 400, yy)
    hair_a = gaussian_filter(hair.astype(np.float32), 1.2 * K)
    img = img * (1 - hair_a) + hair_lum * hair_a

    # ---------------- neck + shoulders ----------------
    neck = (dx < 25) & (yy > 230)
    y_sh = 292 + 0.0055 * np.clip(dx - 24, 0, None) ** 2
    shoulder = (yy > y_sh) & (dx < 175)
    body = gaussian_filter((neck | shoulder).astype(np.float32), 1.0 * K)
    body_lum = 0.50 * (0.45 + 0.7 * smooth(cx + 120, cx - 120, xx))
    body_lum *= 1 - 0.78 * np.exp(-((yy - 266) / 22.0) ** 2) * (dx < 45)
    body_lum *= 1 - 0.8 * smooth(350, 400, yy)
    body_lum *= 1 - 0.40 * smooth(70, 150, dx)
    img = img * (1 - body) + body_lum * body

    # ---------------- face ----------------
    u = (xx - cx) / rx
    v = (yy - cy) / ry
    u2 = u * (1 + 0.46 * np.clip(v, 0, None) ** 1.8)
    r2 = u2 ** 2 + v ** 2
    face_a = smooth(1.0, 0.94, r2)
    z = np.sqrt(np.clip(1 - r2, 0, 1))
    nrm = np.stack([u2, v * 0.9, z * 1.1], -1)
    nrm /= np.linalg.norm(nrm, axis=-1, keepdims=True) + 1e-9
    L = np.array([-0.55, -0.45, 0.70]); L /= np.linalg.norm(L)
    lam = np.clip(nrm @ L, 0, 1)
    skin = 0.30 + 0.70 * (0.20 + 0.80 * lam ** 0.9)
    img = img * (1 - face_a) + skin * face_a

    # ---------------- features ----------------
    def soft_dark(d):
        for e in (-1, 1):
            d.ellipse(P((cx + e * ex - 27, ey - 16), (cx + e * ex + 27, ey + 13)), fill=int(0.30 * 255))
        d.polygon(P((cx + 5, ey + 4), (cx + 17, ny - 8), (cx + 12, ny - 1), (cx + 4, ey + 10)), fill=int(0.42 * 255))
        d.ellipse(P((cx - 15, ny + 4), (cx + 19, ny + 12)), fill=int(0.42 * 255))
        d.ellipse(P((cx - 22, my + 21), (cx + 22, my + 31)), fill=int(0.30 * 255))
        d.ellipse(P((cx - 26, my - 3), (cx + 26, my + 9)), fill=int(0.22 * 255))
        d.ellipse(P((cx + 44, ey + 22), (cx + 76, ey + 84)), fill=int(0.22 * 255))
    sd = _layer(soft_dark, 5)
    img = img * (1 - sd * face_a)

    def soft_light(d):
        d.ellipse(P((cx - 62, ey + 22), (cx - 22, ey + 58)), fill=int(0.16 * 255))
        d.ellipse(P((cx - 44, ey - 58), (cx + 8, ey - 32)), fill=int(0.16 * 255))
        d.line(P((cx - 6, ey + 2), (cx - 6, ny - 12)), fill=int(0.22 * 255), width=5 * K)
        d.ellipse(P((cx - 10, ny - 14), (cx + 5, ny - 2)), fill=int(0.36 * 255))
        d.ellipse(P((cx - 10, my + 7), (cx + 5, my + 16)), fill=int(0.32 * 255))
        d.ellipse(P((cx - 13, my + 29), (cx + 9, my + 41)), fill=int(0.12 * 255))
    sl = _layer(soft_light, 4)
    img = img + (1 - img) * sl * face_a

    def almond(d, e, fill=255, inset=0.0):
        up, lo = [], []
        for t in np.linspace(-1, 1, 24):
            x = cx + e * (ex + t * (18 - inset))
            tilt = -1.8 * (t if e > 0 else -t)
            up.append((x, ey - (8.2 - inset) * (1 - t * t) ** 0.85 + tilt))
            lo.append((x, ey + (4.6 - inset) * (1 - t * t) ** 0.9 + tilt))
        d.polygon(P(*(up + lo[::-1])), fill=fill)

    scl = _layer(lambda d: [almond(d, e, 255, 0.5) for e in (-1, 1)], 0.5)
    img = img * (1 - scl * 0.6) + 0.95 * scl * 0.6 * face_a

    def iris(d):
        for e in (-1, 1):
            ix = cx + e * ex - e * 0.4
            d.ellipse(P((ix - 7.4, ey - 7.2), (ix + 7.4, ey + 7.6)), fill=235)
    iris_a = _layer(iris, 0.5) * scl
    img = img * (1 - iris_a) + 0.10 * iris_a

    def pupil(d):
        for e in (-1, 1):
            ix = cx + e * ex - e * 0.4
            d.ellipse(P((ix - 3.2, ey - 3.2), (ix + 3.2, ey + 3.6)), fill=255)
    pup = _layer(pupil, 0.4) * scl
    img = img * (1 - pup) + 0.02 * pup

    def catch(d):
        for e in (-1, 1):
            ix = cx + e * ex - e * 0.4
            d.ellipse(P((ix - 4.6, ey - 4.8), (ix - 1.4, ey - 1.6)), fill=255)
    cl = _layer(catch, 0.35) * scl
    img = img * (1 - cl) + cl

    def lines(d):
        for e in (-1, 1):
            top = []
            for t in np.linspace(-1, 1, 26):
                x = cx + e * (ex + t * 18.5)
                top.append((x, ey - 8.4 * (1 - t * t) ** 0.85 - 1.8 * (t if e > 0 else -t)))
            d.line(P(*top), fill=255, width=int(3.2 * K), joint="curve")
            ox, oy = top[-1] if e > 0 else top[0]
            d.line(P((ox, oy), (ox + e * 6.5, oy - 3.4)), fill=255, width=int(2.8 * K))
            for k in range(8):
                tt = -0.75 + k * 0.21
                x = cx + e * (ex + tt * 18.5)
                y = ey - 8.4 * (1 - tt * tt) ** 0.85 - 1.8 * (tt if e > 0 else -tt)
                d.line(P((x, y), (x + e * (2 + 2.4 * (k / 7)), y - 4.6)), fill=255, width=int(1.5 * K))
            low = []
            for t in np.linspace(-0.8, 0.9, 14):
                x = cx + e * (ex + t * 18)
                low.append((x, ey + 4.8 * (1 - t * t) ** 0.9 - 1.8 * (t if e > 0 else -t)))
            d.line(P(*low), fill=120, width=int(1.2 * K))
            pts = [(cx + e * 13, ey - 24), (cx + e * 24, ey - 30), (cx + e * 37, ey - 33.5), (cx + e * 50, ey - 31), (cx + e * 63, ey - 22.5)]
            wd = [4.4, 5.2, 5.4, 4.2, 1.8]
            for i in range(len(pts) - 1):
                d.line(P(pts[i], pts[i + 1]), fill=int(0.82 * 255), width=int(wd[i] * K))
            # nostrils + wings
            d.ellipse(P((cx + e * 9.5 - 4.6, ny - 1.5), (cx + e * 9.5 + 4.6, ny + 3.0)), fill=int(0.88 * 255))
        d.line(P((cx - 25.5, my - 1.5), (cx - 12, my + 0.8), (cx, my + 1.6), (cx + 12, my + 0.8), (cx + 25.5, my - 1.5)),
               fill=int(0.95 * 255), width=int(2.0 * K), joint="curve")
        d.ellipse(P((cx - 28, my - 3.2), (cx - 24, my + 0.4)), fill=255)
        d.ellipse(P((cx + 24, my - 3.2), (cx + 28, my + 0.4)), fill=255)
    ln = _layer(lines, 0.55)
    img = img * (1 - ln * face_a * 0.95)

    def upper_lip(d):
        d.polygon(P((cx - 25, my - 1), (cx - 14, my - 7.2), (cx - 5.5, my - 9.8), (cx, my - 6.8), (cx + 5.5, my - 9.8),
                    (cx + 14, my - 7.2), (cx + 25, my - 1), (cx, my + 1.4)), fill=int(0.52 * 255))
    ul = _layer(upper_lip, 0.8)
    img = img * (1 - ul * face_a)

    # ---------------- hair (front) ----------------
    hairline = -0.62 + 0.32 * u ** 2 - 0.05 * np.abs(u)
    front = v < hairline
    vv = (yy - cy) / ry
    edge = rx * 0.92 * np.sqrt(np.clip(1 - vv ** 2, 0, 1)) / (1 + 0.46 * np.clip(vv, 0, None) ** 1.8)
    edge = np.where(yy > cy, np.maximum(edge, 33), edge)
    sidecur = (dx > edge) & (yy > cy - 62) & (dx < 100 - 0.03 * (yy - cy))
    hf = (front | sidecur) & hair
    hf_a = gaussian_filter(hf.astype(np.float32), 1.5 * K)
    img = img * (1 - hf_a) + hair_lum * hf_a

    img *= 1 - 0.9 * smooth(380, 400, yy)
    im = Image.fromarray((np.clip(img, 0, 1) * 255).astype(np.uint8)).resize((400, 400), Image.LANCZOS)
    return np.asarray(im, np.float32) / 255


if __name__ == "__main__":
    f = make_face()
    Image.fromarray((f * 255).astype(np.uint8)).resize((800, 800), Image.NEAREST).save(
        "face_preview.png")
