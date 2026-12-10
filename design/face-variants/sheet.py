import sys, numpy as np
from PIL import Image
ids = ["breeze","attentive","chatty","moods","alive"]
n = int(sys.argv[2]); scale = float(sys.argv[3])
rows = []
for v in ids:
    cols = [np.frombuffer(open(f"{sys.argv[1]}/{v}-{k}.rgba","rb").read(), np.uint8).reshape(400,400,4)[:,:,:3] for k in range(n)]
    rows.append(np.hstack(cols))
im = Image.fromarray(np.vstack(rows)); s=int(400*scale)
im.resize((im.width*s//400, im.height*s//400), Image.LANCZOS).save(sys.argv[4])
