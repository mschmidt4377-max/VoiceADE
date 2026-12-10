"""Renders face-cells.bin as a PNG with a 50 px coordinate grid, to pick motion regions."""
import struct, sys
import numpy as np
from PIL import Image, ImageDraw
d = open("../../src/assets/face-cells.bin","rb").read()
n = struct.unpack("<I", d[:4])[0]
a = np.frombuffer(d[4:], dtype=np.uint8).reshape(n,7)
img = np.zeros((400,400,3),np.uint8)
for c,r,R,G,B,e,s in a.astype(int):
    img[r*3:r*3+2, c*3:c*3+2] = (R,G,B)
im = Image.fromarray(img).resize((1000,1000), Image.NEAREST)
dr = ImageDraw.Draw(im)
for v in range(0,400,50):
    dr.line([(v*2.5,0),(v*2.5,1000)], fill=(90,90,200)); dr.line([(0,v*2.5),(1000,v*2.5)], fill=(90,90,200))
    dr.text((v*2.5+2,2), str(v), fill=(255,255,0)); dr.text((2,v*2.5+2), str(v), fill=(255,255,0))
im.save(sys.argv[1] if len(sys.argv)>1 else "probe.png")
print(n)
