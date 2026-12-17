# -*- coding: utf-8 -*-
"""
把源图里的红色抠出来，生成插件图标：
  icon.png（256×256，透明底）+ icon.svg（内嵌该 PNG）+ icon.ico（多尺寸）

规则：
  · 只保留红色部分；黑背景、黑线、中心黑瞳都变成**透明**，不是涂黑。
  · 红盘外面的红色光晕也算红色，一起保留（带透明度渐变），所以外沿是柔的。
  · 图形裁到红色内容的边界，补成正方形（四周少量留白），缩到 256。

抠图判据：红色度 = R - max(G, B)
  红盘 ≈ 195，黑瞳/黑线/背景 ≈ 0。按红色度做 alpha 渐变：
  低于 ALPHA_LO 全透明，高于 ALPHA_HI 全不透明，中间平滑过渡。

用法：
  python build-icon.py                 用同目录 icon-source.webp / icon.png
  python build-icon.py 源图 输出目录
  python build-icon.py --measure 源图   只量红色部分的边界，不写文件
"""
import base64
import io
import os
import sys

from PIL import Image, ImageChops

SIZE = 256
# 红色内容在源图里的边界：left, top, right, bottom（右下开区间）
# 由 --measure 量出；换图后重跑 --measure 刷新它
CROP = (121, 164, 984, 1020)
# 补正方形时四周留白比例：边长 = 红盘长边 * (1 + MARGIN)
MARGIN = 0.04

# alpha 映射：红色度 <= LO 全透明，>= HI 全不透明
ALPHA_LO = 25
ALPHA_HI = 120
# --measure 用的「算得上红色」下限（红色度）
RED_MIN = 20


def redness_alpha(img):
    """红色度 → alpha 通道（0~255）。"""
    r, g, b = img.convert('RGB').split()
    red = ImageChops.subtract(r, ImageChops.lighter(g, b))
    table = [
        min(255, max(0, int((v - ALPHA_LO) * 255.0 / (ALPHA_HI - ALPHA_LO))))
        for v in range(256)
    ]
    return red.point(table)


def cut_out(img):
    """抠成 RGBA：只有红色不透明，其余全透明。"""
    rgba = img.convert('RGBA')
    rgba.putalpha(redness_alpha(img))
    return rgba


def bbox_of(img):
    """红色内容的边界（rgba 的 alpha 边界）。"""
    mask = redness_alpha(img).point(lambda v: 255 if v >= RED_MIN else 0)
    box = mask.getbbox()
    return box if box is not None else (0, 0) + img.size


def fit_square(img, size=SIZE):
    """补成透明正方形（居中），再缩到 size×size。只补边、不裁，图形不会缺角。"""
    w, h = img.size
    pad = int(max(w, h) * MARGIN)
    side = max(w, h) + pad * 2
    canvas = Image.new('RGBA', (side, side), (0, 0, 0, 0))
    canvas.paste(img, ((side - w) // 2, (side - h) // 2))
    if canvas.size != (size, size):
        canvas = canvas.resize((size, size), Image.LANCZOS)
    return canvas


def png_bytes(img):
    buf = io.BytesIO()
    img.save(buf, format='PNG', optimize=True)
    return buf.getvalue()


def svg_of(img):
    data = base64.b64encode(png_bytes(img)).decode('ascii')
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" '
        'width="64" height="64" role="img" aria-label="dsh-feel1.0">\n'
        '  <image href="data:image/png;base64,%s" '
        'x="0" y="0" width="64" height="64" preserveAspectRatio="xMidYMid meet"/>\n'
        '</svg>\n' % data
    )


def find_source(here):
    for name in ('icon-source.webp', 'icon-source.png', 'icon.png', 'icon.webp'):
        candidate = os.path.join(here, name)
        if os.path.exists(candidate):
            return candidate
    return None


def report(name, path, blob_len=None):
    size = blob_len if blob_len is not None else os.path.getsize(path)
    print('写出：%s（%d 字节）' % (path, size))


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    args = sys.argv[1:]

    if args and args[0] == '--measure':
        src = args[1] if len(args) > 1 else find_source(here)
        with Image.open(src) as raw:
            img = raw.convert('RGB')
            box = bbox_of(img)
        print('源图：%s（%dx%d）' % (src, img.size[0], img.size[1]))
        print('CROP = (%d, %d, %d, %d)   红色部分 %dx%d'
              % (box + (box[2] - box[0], box[3] - box[1])))
        return 0

    src = args[0] if args else find_source(here)
    out = args[1] if len(args) > 1 else here
    if src is None or not os.path.exists(src):
        print('找不到源图：%s' % src)
        return 1

    with Image.open(src) as raw:
        print('源图：%s（%s %dx%d）' % (src, raw.format, raw.size[0], raw.size[1]))
        cut = cut_out(raw.convert('RGB').crop(CROP))
        img = fit_square(cut)
        print('裁剪区：%s  输出：%dx%d（透明底）'
              % (str(CROP), img.size[0], img.size[1]))

    for name, blob in (
        ('icon.png', png_bytes(img)),
        ('icon.svg', svg_of(img).encode('utf-8')),
    ):
        path = os.path.join(out, name)
        with open(path, 'wb') as f:
            f.write(blob)
        report(name, path, len(blob))

    ico_path = os.path.join(out, 'icon.ico')
    img.save(ico_path, format='ICO',
             sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    report('icon.ico', ico_path)
    return 0


if __name__ == '__main__':
    sys.exit(main())
