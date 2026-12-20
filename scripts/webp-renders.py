# Converts the downloaded Chronicle map renders (PNG) to WebP for a small download.
# Run after scripts/fetch-chronicle-mapart.mjs. Needs Pillow.
#
#   python scripts/webp-renders.py

import os
import sys
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIR = os.path.join(ROOT, 'web', 'public', 'cmaps', 'renders')

for name in sorted(os.listdir(DIR)):
    if not name.endswith('.png'):
        continue
    src = os.path.join(DIR, name)
    dst = os.path.splitext(src)[0] + '.webp'
    img = Image.open(src).convert('RGBA')
    img.save(dst, 'WEBP', quality=86, method=6)
    os.remove(src)
    print(f'+ {os.path.basename(dst)}: {os.path.getsize(dst) / 1024:.0f} KB ({img.width}x{img.height})')
