#!/usr/bin/env python3
"""サイトアイコン（仮）を生成する。

正式アイコンが決まるまでの仮置きとして、ピンク地に金の星を描いた
シンプルなアイコンを assets/icon/*.b64 に出力する
（ラブカ観測所と同じ base64 同梱方式）。
"""
import base64
import io
import math
import os

from PIL import Image, ImageDraw

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(BASE, "assets", "icon")


def draw_icon(size, scale=1.0):
    img = Image.new("RGB", (size, size), (253, 242, 248))
    d = ImageDraw.Draw(img)
    cx = cy = size / 2
    r_out = size * 0.34 * scale
    r_in = r_out * 0.45
    pts = []
    for i in range(10):
        ang = -math.pi / 2 + i * math.pi / 5
        r = r_out if i % 2 == 0 else r_in
        pts.append((cx + r * math.cos(ang), cy + r * math.sin(ang)))
    d.polygon(pts, fill=(245, 158, 11))
    return img


def to_b64(img, fmt, **kw):
    buf = io.BytesIO()
    img.save(buf, fmt, **kw)
    return base64.b64encode(buf.getvalue()).decode()


def main():
    os.makedirs(OUT, exist_ok=True)
    base = draw_icon(512)
    files = {
        "favicon.png": to_b64(base, "PNG"),
        "apple-touch-icon.png": to_b64(base.resize((180, 180)), "PNG"),
        "icon-192.png": to_b64(base.resize((192, 192)), "PNG"),
        "icon-512.png": to_b64(base, "PNG"),
        "icon-maskable-512.png": to_b64(draw_icon(512, scale=0.78), "PNG"),
    }
    ico_buf = io.BytesIO()
    base.save(ico_buf, "ICO", sizes=[(16, 16), (32, 32), (48, 48)])
    files["favicon.ico"] = base64.b64encode(ico_buf.getvalue()).decode()
    for name, b64 in files.items():
        with open(os.path.join(OUT, name + ".b64"), "w") as f:
            f.write(b64)
    print("icons written:", ", ".join(sorted(files)))


if __name__ == "__main__":
    main()
