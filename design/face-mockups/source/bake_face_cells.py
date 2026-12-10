"""Bakes the approved face (version F-streaks-wide) into src/assets/face-cells.bin.

Layout: u32 count, then per cell 7 bytes: col, row, r, g, b, erosion (0-255), slow flag.
Cells sit on a 3 px grid of a 400x400 canvas.
"""
import os
import struct
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.argv = [sys.argv[0], os.path.join(HERE, "face-source.jpg")]
import user_face_dust_v2 as f  # noqa: E402

version = next(v for v in f.VERSIONS if v[0] == "F-streaks-wide")
el = f.build(version)
col = (el["hx"] / f.PITCH).round().astype(np.uint8)
row = (el["hy"] / f.PITCH).round().astype(np.uint8)
rgb = np.clip(f.rgb, 0, 255).round().astype(np.uint8)
w = np.clip(el["w"] * 255, 0, 255).round().astype(np.uint8)
slow = (el["slow"] < 1).astype(np.uint8)
cells = np.column_stack([col, row, rgb, w, slow]).astype(np.uint8)

out = os.path.join(HERE, "..", "..", "..", "src", "assets", "face-cells.bin")
os.makedirs(os.path.dirname(out), exist_ok=True)
with open(out, "wb") as fh:
    fh.write(struct.pack("<I", len(cells)))
    fh.write(cells.tobytes())
print(len(cells), "cells,", os.path.getsize(out), "bytes ->", os.path.normpath(out))
