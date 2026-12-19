#!/usr/bin/env python3
"""
生成演示用 PDF 标题图（scripts/demo/fixtures/spec-title.jpg）。

PDF 主标题用位图而不是文本层：这样「翻译本页」只会给正文段落加译文浮层，
不会把巨大的主标题框盖在英文标题上；截图里的标题仍然清晰可读。

只在修改 PDF 版式时需要重新生成（产物已入库）：
  python scripts/demo/make-fixtures.py
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
FIXTURES = HERE / "fixtures"
FIXTURES.mkdir(parents=True, exist_ok=True)


def find_font(candidates):
    for candidate in candidates:
        if Path(candidate).exists():
            return candidate
    raise FileNotFoundError("找不到可用字体：" + ", ".join(candidates))


TITLE_FONT = find_font(
    [
        "C:/Windows/Fonts/segoeuib.ttf",
        "C:/Windows/Fonts/georgiab.ttf",
        "C:/Windows/Fonts/msyhbd.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    ]
)
SUB_FONT = find_font(
    [
        "C:/Windows/Fonts/segoeuisl.ttf",
        "C:/Windows/Fonts/segoeui.ttf",
        "C:/Windows/Fonts/msyh.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/System/Library/Fonts/Supplemental/Arial.ttf",
    ]
)

# 1400×240：嵌入 PDF 时按 760pt×130pt 放置
W, H = 1400, 240
img = Image.new("RGB", (W, H), (255, 255, 255))
draw = ImageDraw.Draw(img)
title_font = ImageFont.truetype(TITLE_FONT, 80)
sub_font = ImageFont.truetype(SUB_FONT, 28)

draw.text((2, 22), "Quiet Power Controller", font=title_font, fill=(31, 42, 46))
draw.rounded_rectangle([4, 138, 82, 143], radius=2, fill=(30, 111, 104))
draw.text((3, 160), "FIELD SPECIFICATION  ·  NW-204  ·  REV C", font=sub_font, fill=(108, 121, 128))

out = FIXTURES / "spec-title.jpg"
img.save(out, quality=96, subsampling=0)
print(f"wrote {out} ({out.stat().st_size} bytes)")
