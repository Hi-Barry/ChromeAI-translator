#!/usr/bin/env python3
"""
README 演示素材后期合成（Pillow，零 npm 依赖）

输入：scripts/demo/.capture/<take>/{meta.json,frames/*.jpg}（由 record.mjs 生成）
输出：docs/assets/demos/<clip>.gif

设计目标：
  - 软糖主题：奶油底 + 扁平粉彩形状、橙粉渐变胶囊、圆角窗口卡、真实扩展 UI 截图
  - 电影感：标题卡 / 内容交叉溶解、镜头缓推、AI 光标 + 点击涟漪、逐拍字幕
  - 可维护：全部由本脚本从原始录屏重新生成，素材不再手工剪辑

用法：
  python scripts/demo/compose.py                  # 全部片段
  python scripts/demo/compose.py selection pdf    # 只合成指定片段
  python scripts/demo/compose.py --fps 12 --colors 192
  python scripts/demo/compose.py --sheet          # 额外导出预览缩略图到 .capture/preview/
"""
from __future__ import annotations

import argparse
import bisect
import json
import math
import sys
from functools import lru_cache
from pathlib import Path

try:
    from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont
except ImportError:  # pragma: no cover
    print("缺少 Pillow。请先安装：python -m pip install pillow", file=sys.stderr)
    raise

DEMO_DIR = Path(__file__).resolve().parent
ROOT = DEMO_DIR.parents[1]
CAPTURE = DEMO_DIR / ".capture"
OUT_DIR = ROOT / "docs" / "assets" / "demos"
PREVIEW_DIR = CAPTURE / "preview"

# 画布尺寸（输出 GIF 的最终尺寸）
W, H = 1000, 712
CARD_X, CARD_Y, CARD_W, CARD_H = 36, 68, 928, 580
CAPTION_Y = 652
DEFAULT_FPS = 12.5
DEFAULT_COLORS = 224

# 软糖主题色（与 options.css :root 对齐）
CREAM = (255, 248, 242)
CREAM_2 = (252, 238, 228)
SURFACE = (255, 255, 255)
INK = (43, 45, 66)
INK_SOFT = (64, 68, 92)
MUTED = (141, 153, 174)
BORDER = (255, 227, 211)
ORANGE = (255, 138, 61)
PINK = (255, 93, 143)
PEACH = (255, 226, 211)

ICON_CACHE: dict[int, Image.Image] = {}


# ---------------------------------------------------------------------------
# 通用小工具
# ---------------------------------------------------------------------------

def clamp(value, low=0.0, high=1.0):
    return max(low, min(high, value))


def smoothstep(p):
    p = clamp(p)
    return p * p * (3 - 2 * p)


def ease_out_cubic(p):
    p = clamp(p)
    return 1 - (1 - p) ** 3


def lerp(a, b, p):
    return a + (b - a) * p


def find_font(candidates, label):
    for candidate in candidates:
        if candidate and Path(candidate).exists():
            return str(candidate)
    raise FileNotFoundError(f"找不到{label}字体，请安装中文字体（如 Microsoft YaHei / Noto Sans CJK）")


FONT_REG_PATH = find_font(
    [
        "C:/Windows/Fonts/msyh.ttc",
        "C:/Windows/Fonts/msyh.ttf",
        "/System/Library/Fonts/PingFang.ttc",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
    ],
    "常规",
)
FONT_BOLD_PATH = find_font(
    [
        "C:/Windows/Fonts/msyhbd.ttc",
        "C:/Windows/Fonts/msyhbd.ttf",
        "C:/Windows/Fonts/msyh.ttc",
        "/System/Library/Fonts/PingFang.ttc",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
        "/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc",
        "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
    ],
    "粗体",
)


@lru_cache(maxsize=128)
def font(size, bold=False):
    path = FONT_BOLD_PATH if bold else FONT_REG_PATH
    return ImageFont.truetype(path, int(round(size)))


def text_metrics(draw, text, f):
    box = draw.textbbox((0, 0), text, font=f)
    return box[2] - box[0], box[3] - box[1], box


def draw_text_center(draw, text, cx, cy, f, fill):
    """按可见字形的中心对齐（中文行高差异大，按 bbox 居中更稳）。"""
    tw, th, box = text_metrics(draw, text, f)
    draw.text((round(cx - tw / 2 - box[0]), round(cy - th / 2 - box[1])), text, font=f, fill=fill)


def rounded_mask(w, h, radius, ss=3):
    big = Image.new("L", (max(1, w * ss), max(1, h * ss)), 0)
    ImageDraw.Draw(big).rounded_rectangle([0, 0, w * ss - 1, h * ss - 1], radius=radius * ss, fill=255)
    return big.resize((w, h), Image.Resampling.LANCZOS)


def rounded_rect_rgba(w, h, radius, fill, outline=None, width=0, ss=3):
    big = Image.new("RGBA", (max(1, w * ss), max(1, h * ss)), (0, 0, 0, 0))
    d = ImageDraw.Draw(big)
    d.rounded_rectangle(
        [0, 0, w * ss - 1, h * ss - 1],
        radius=radius * ss,
        fill=fill,
        outline=outline,
        width=max(0, int(round(width * ss))),
    )
    return big.resize((w, h), Image.Resampling.LANCZOS)


def gradient_pill(w, h, radius, c1=ORANGE, c2=PINK):
    mask = rounded_mask(w, h, radius)
    grad = Image.new("RGB", (w, h), c1)
    mask_rgb = Image.new("RGB", (1, 1))
    wpx = grad.load()
    for y in range(h):
        t = y / max(1, h - 1)
        for x in range(w):
            u = clamp((x / max(1, w - 1)) * 0.45 + t * 0.55)
            wpx[x, y] = tuple(round(c1[i] + (c2[i] - c1[i]) * u) for i in range(3))
    out = grad.convert("RGBA")
    out.putalpha(mask)
    return out


def paste_shadow(dst, box, radius, color=(226, 137, 96, 80), offset=(0, 12), blur=26):
    layer = Image.new("RGBA", dst.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    x0, y0, x1, y1 = box
    d.rounded_rectangle(
        [x0, y0 + offset[1], x1, y1 + offset[1]],
        radius=radius,
        fill=color,
    )
    layer = layer.filter(ImageFilter.GaussianBlur(blur))
    return Image.alpha_composite(dst.convert("RGBA"), layer)


# ---------------------------------------------------------------------------
# 品牌元素
# ---------------------------------------------------------------------------


def candy_badge(size):
    """按扩展设置页的软糖 logo 风格绘制圆形「译」徽标。"""
    size = int(size)
    if size in ICON_CACHE:
        return ICON_CACHE[size]
    ss = 4
    big_size = size * ss
    mask = Image.new("L", (big_size, big_size), 0)
    ImageDraw.Draw(mask).ellipse([0, 0, big_size - 1, big_size - 1], fill=255)
    grad = Image.new("RGB", (big_size, big_size))
    px = grad.load()
    for y in range(big_size):
        for x in range(big_size):
            u = clamp((x / max(1, big_size - 1)) * 0.5 + (y / max(1, big_size - 1)) * 0.5)
            px[x, y] = tuple(round(ORANGE[i] + (PINK[i] - ORANGE[i]) * u) for i in range(3))
    badge = grad.convert("RGBA")
    badge.putalpha(mask)
    # 顶部柔光
    gloss = Image.new("RGBA", (big_size, big_size), (0, 0, 0, 0))
    gd = ImageDraw.Draw(gloss)
    gd.ellipse([int(big_size * 0.14), int(big_size * 0.07), int(big_size * 0.86), int(big_size * 0.62)], fill=(255, 255, 255, 44))
    gloss = gloss.filter(ImageFilter.GaussianBlur(big_size * 0.045))
    gloss.putalpha(ImageChops.multiply(gloss.getchannel("A"), mask))
    badge = Image.alpha_composite(badge, gloss)
    # 译 字
    d = ImageDraw.Draw(badge)
    f = font(big_size * 0.5, bold=True)
    draw_text_center(d, "译", big_size / 2, big_size / 2 - big_size * 0.01, f, (255, 255, 255, 255))
    badge = badge.resize((size, size), Image.Resampling.LANCZOS)
    ICON_CACHE[size] = badge
    return badge


def make_base(tag):
    """外层画布：奶油渐变 + 卡片投影 + 顶部品牌栏与右侧标签。"""
    # 扁平几何色块（大圆被画布裁切）替代大面积渐变：GIF 调色板下不会出现渐变色带
    bg = Image.new("RGB", (W, H), (255, 248, 242))
    bd = ImageDraw.Draw(bg)
    bd.ellipse([W - 370, -210, W + 170, 330], fill=(255, 231, 216))
    bd.ellipse([-170, H - 260, 280, H + 190], fill=(255, 226, 236))
    bd.ellipse([-110, -130, 210, 190], fill=(255, 243, 229))
    bd.ellipse([W - 170, H - 150, W + 40, H + 60], fill=(255, 240, 224))

    # 卡片扁平投影（两层错位色块，不依赖高斯模糊）
    shadow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    sd.rounded_rectangle(
        [CARD_X - 10, CARD_Y + 15, CARD_X + CARD_W + 10, CARD_Y + CARD_H + 25],
        radius=34,
        fill=(248, 229, 218, 255),
    )
    sd.rounded_rectangle(
        [CARD_X - 3, CARD_Y + 8, CARD_X + CARD_W + 3, CARD_Y + CARD_H + 17],
        radius=28,
        fill=(239, 208, 191, 255),
    )
    bg = Image.alpha_composite(bg.convert("RGBA"), shadow)

    # 卡片白底
    card_mask = rounded_mask(CARD_W, CARD_H, 22)
    bg.paste((255, 255, 252, 255), (CARD_X, CARD_Y), card_mask)

    # 顶部品牌栏
    badge = candy_badge(34)
    bg.alpha_composite(badge, (32, 12))
    d = ImageDraw.Draw(bg)
    d.text((74, 7), "AI 翻译助手", font=font(19, bold=True), fill=INK)
    d.text((75, 31), "AI Translator Helper", font=font(10), fill=MUTED)

    # 右侧标签
    if tag:
        tf = font(13, bold=True)
        tw, th, box = text_metrics(d, tag, tf)
        pill_h = 28
        pill_w = int(round(tw + 46))
        pill_x = W - 36 - pill_w
        pill_y = 15
        pill = rounded_rect_rgba(pill_w, pill_h, pill_h // 2, (255, 255, 255, 232), outline=BORDER + (255,), width=1.2)
        bg.alpha_composite(pill, (pill_x, pill_y))
        d = ImageDraw.Draw(bg)
        dot_cx, dot_cy = pill_x + 17, pill_y + pill_h // 2
        d.ellipse([dot_cx - 4, dot_cy - 4, dot_cx + 4, dot_cy + 4], fill=ORANGE)
        d.text((pill_x + 28, round(pill_y + (pill_h - th) / 2 - box[1])), tag, font=tf, fill=INK_SOFT)

    return bg.convert("RGB")


def make_border_overlay():
    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ss = 3
    big = Image.new("RGBA", (W * ss, H * ss), (0, 0, 0, 0))
    d = ImageDraw.Draw(big)
    x0, y0 = CARD_X * ss, CARD_Y * ss
    x1, y1 = (CARD_X + CARD_W) * ss - 1, (CARD_Y + CARD_H) * ss - 1
    d.rounded_rectangle([x0, y0, x1, y1], radius=22 * ss, outline=BORDER + (255,), width=round(1.4 * ss))
    layer = big.resize((W, H), Image.Resampling.LANCZOS)
    return layer


CARD_MASK = rounded_mask(CARD_W, CARD_H, 22)


def paste_card_content(base, content, border_overlay):
    frame = base.copy()
    frame.paste(content, (CARD_X, CARD_Y), CARD_MASK)
    frame = Image.alpha_composite(frame.convert("RGBA"), border_overlay).convert("RGB")
    return frame


# ---------------------------------------------------------------------------
# 标题卡（片头 / 片尾）
# ---------------------------------------------------------------------------


def build_title_card(spec):
    card_cfg = spec.get("card", {})
    w, h = CARD_W, CARD_H
    bg = Image.new("RGB", (w, h), (255, 251, 247))
    bd = ImageDraw.Draw(bg)
    bd.ellipse([w - 270, -150, w + 170, 290], fill=(255, 231, 217))
    bd.ellipse([-190, h - 260, 260, h + 190], fill=(255, 229, 239))
    bd.ellipse([-80, 80, 210, 370], fill=(255, 243, 228))

    cx = w // 2
    logo_size = int(card_cfg.get("logo_size", 96))
    logo_top = int(card_cfg.get("logo_top", 140))
    logo_cy = logo_top + logo_size // 2
    logo = candy_badge(logo_size)
    # 扁平白色圆形背板 + 错位色块投影
    backing = logo_size + 30
    bg = Image.alpha_composite(bg.convert("RGBA"), Image.new("RGBA", (w, h), (0, 0, 0, 0)))
    d0 = ImageDraw.Draw(bg)
    d0.ellipse(
        [cx - backing // 2, logo_cy - backing // 2 + 9, cx + backing // 2, logo_cy + backing // 2 + 9],
        fill=(244, 220, 207),
    )
    d0.ellipse(
        [cx - backing // 2, logo_cy - backing // 2, cx + backing // 2, logo_cy + backing // 2],
        fill=(255, 255, 255),
    )
    bg.alpha_composite(logo, (cx - logo_size // 2, logo_top))

    d = ImageDraw.Draw(bg)
    title = card_cfg.get("title", "AI 翻译助手")
    draw_text_center(d, title, cx, card_cfg.get("title_y", 282), font(card_cfg.get("title_size", 38), bold=True), INK)

    pill_text = card_cfg.get("pill", "")
    if pill_text:
        pf = font(card_cfg.get("pill_size", 18), bold=True)
        tw, th, box = text_metrics(d, pill_text, pf)
        pill_w = int(round(tw + 52))
        pill_h = 44
        pill = gradient_pill(pill_w, pill_h, pill_h // 2)
        px = int(round(cx - pill_w / 2))
        py = int(card_cfg.get("pill_y", 326))
        bg.alpha_composite(pill, (px, py))
        d = ImageDraw.Draw(bg)
        draw_text_center(d, pill_text, cx, py + pill_h / 2 + 1, pf, (255, 255, 255, 255))

    tagline = card_cfg.get("tagline", "Chrome 扩展 · 本地 AI + 任意 OpenAI 兼容模型")
    if tagline:
        draw_text_center(d, tagline, cx, card_cfg.get("tagline_y", 392), font(card_cfg.get("tagline_size", 13)), MUTED)

    features = card_cfg.get("features")
    if features:
        # 主视觉页（hero）：在 tagline 下方排 4 个功能胶囊
        chips = features if isinstance(features, list) else []
        cf = font(14, bold=True)
        widths = []
        for chip in chips:
            tw, th, box = text_metrics(d, chip, cf)
            widths.append(tw + 34)
        gap = 10
        total_w = sum(widths) + gap * (len(chips) - 1)
        x = int(cx - total_w / 2)
        cy = card_cfg.get("features_y", 440)
        for chip, cw in zip(chips, widths):
            box_img = rounded_rect_rgba(cw, 32, 16, (255, 255, 255, 214), outline=BORDER + (255,), width=1)
            bg.alpha_composite(box_img, (x, cy - 16))
            d = ImageDraw.Draw(bg)
            draw_text_center(d, chip, x + cw / 2, cy + 1, cf, INK_SOFT)
            x += cw + gap

    return bg.convert("RGB")


# ---------------------------------------------------------------------------
# 录屏 take 数据
# ---------------------------------------------------------------------------

TAKES: dict[str, dict] = {}


def load_take(name):
    if name in TAKES:
        return TAKES[name]
    folder = CAPTURE / name
    meta_path = folder / "meta.json"
    if not meta_path.exists():
        raise FileNotFoundError(f"缺少录屏元数据 {meta_path}，请先运行 node scripts/demo/record.mjs {name}")
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    meta["_dir"] = folder
    meta["_frame_times"] = [f["t"] for f in meta["frames"]]
    meta["_frame_files"] = [f["f"] for f in meta["frames"]]
    events = meta.get("events", [])
    meta["_cursor_events"] = [
        (e["t"], e["x"], e["y"])
        for e in events
        if e.get("type") in ("cursor", "move", "down", "up", "click") and isinstance(e.get("x"), (int, float))
    ]
    meta["_clicks"] = [(e["t"], e["x"], e["y"]) for e in events if e.get("type") == "click" and isinstance(e.get("x"), (int, float))]
    meta["_hides"] = [(e["t"], bool(e.get("hidden", True))) for e in events if e.get("type") == "cue:hideCursor"]
    meta["_focus"] = [e for e in events if e.get("type") == "cue:focus"]
    meta["_cams"] = build_camera_segments(meta)
    TAKES[name] = meta
    return meta


def build_camera_segments(meta):
    viewport = meta.get("viewport", {"width": 1280, "height": 800})
    vw, vh = viewport["width"], viewport["height"]

    def target_for(rect, zoom):
        zoom = max(0.5, float(zoom or 1.0))
        if rect:
            cx = rect.get("x", 0) + rect.get("w", vw) / 2
            cy = rect.get("y", 0) + rect.get("h", vh) / 2
        else:
            cx, cy = vw / 2, vh / 2
        vis_w, vis_h = vw / zoom, vh / zoom
        cx = clamp(cx, vis_w / 2, vw - vis_w / 2)
        cy = clamp(cy, vis_h / 2, vh - vis_h / 2)
        return (cx, cy, zoom)

    def lerp_cam(a, b, p):
        return (lerp(a[0], b[0], p), lerp(a[1], b[1], p), lerp(a[2], b[2], p))

    segments = []

    def cam_before(t):
        state = (vw / 2, vh / 2, 1.0)
        for seg in segments:
            if t < seg["t0"]:
                break
            if t >= seg["t1"]:
                state = seg["to"]
                continue
            p = (t - seg["t0"]) / max(1e-6, seg["t1"] - seg["t0"])
            state = lerp_cam(seg["from"], seg["to"], smoothstep(p))
            break
        return state

    for cue in sorted(meta["_focus"], key=lambda e: e["t"]):
        t0 = float(cue["t"])
        duration = max(0.02, float(cue.get("duration", 0.5)))
        start = cam_before(t0)
        target = target_for(cue.get("rect"), cue.get("zoom", 1.0))
        segments.append({"t0": t0, "t1": t0 + duration, "from": start, "to": target})
    return segments


def camera_at(meta, t):
    viewport = meta.get("viewport", {"width": 1280, "height": 800})
    vw, vh = viewport["width"], viewport["height"]
    state = (vw / 2, vh / 2, 1.0)

    def lerp_cam(a, b, p):
        return (lerp(a[0], b[0], p), lerp(a[1], b[1], p), lerp(a[2], b[2], p))

    for seg in meta["_cams"]:
        if t < seg["t0"]:
            break
        if t >= seg["t1"]:
            state = seg["to"]
            continue
        p = (t - seg["t0"]) / max(1e-6, seg["t1"] - seg["t0"])
        return lerp_cam(seg["from"], seg["to"], smoothstep(p))
    return state


def cursor_at(meta, t):
    events = meta["_cursor_events"]
    if not events:
        return None, 0.0
    times = [e[0] for e in events]
    idx = bisect.bisect_right(times, t) - 1
    if idx < 0:
        x, y = events[0][1], events[0][2]
    else:
        e = events[idx]
        x, y = e[1], e[2]
        if idx + 1 < len(events):
            ne = events[idx + 1]
            gap = ne[0] - e[0]
            if 0 < gap <= 0.16:
                p = clamp((t - e[0]) / gap)
                x = lerp(e[1], ne[1], p)
                y = lerp(e[2], ne[2], p)
    alpha = 1.0
    for ht, hidden in meta["_hides"]:
        if ht <= t:
            if hidden:
                alpha = clamp(1 - (t - ht) / 0.26)
            else:
                alpha = clamp((t - ht) / 0.26)
    return (x, y), alpha


def source_frame(meta, raw_t):
    times = meta["_frame_times"]
    if not times:
        raise RuntimeError(f"take {meta.get('name')} 没有帧")
    idx = bisect.bisect_right(times, raw_t) - 1
    idx = max(0, min(len(times) - 1, idx))
    path = meta["_dir"] / meta["_frame_files"][idx]
    return Image.open(path).convert("RGB")


# ---------------------------------------------------------------------------
# 光标 & 点击涟漪
# ---------------------------------------------------------------------------

CURSOR_TILES: dict[int, tuple[Image.Image, int, int]] = {}


def cursor_tile(height_px):
    """返回 (RGBA 光标贴图, hotspot_x, hotspot_y)。"""
    key = int(round(height_px * 2))
    if key in CURSOR_TILES:
        return CURSOR_TILES[key]
    unit = height_px / 24.0
    pad = max(2.0, unit * 2.2)
    width = int(math.ceil(15.2 * unit + pad * 2))
    height = int(math.ceil(21.8 * unit + pad * 2))
    ss = 4
    big = Image.new("RGBA", (width * ss, height * ss), (0, 0, 0, 0))
    pts_norm = [(0, 0), (0, 19.4), (5.2, 14.7), (8.6, 22.0), (11.6, 20.6), (8.3, 13.6), (15.2, 13.1)]
    pts = [
        ((pad + x * unit) * ss, (pad + y * unit) * ss)
        for x, y in pts_norm
    ]
    # 柔和投影
    shadow = Image.new("RGBA", big.size, (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    off = 1.5 * unit * ss
    sd.polygon([(x + off, y + off) for x, y in pts], fill=(30, 24, 22, 110))
    shadow = shadow.filter(ImageFilter.GaussianBlur(max(1.0, unit * 1.5 * ss)))
    big = Image.alpha_composite(big, shadow)
    d = ImageDraw.Draw(big)
    d.line(pts + [pts[0]], fill=(255, 255, 255, 255), width=max(1, int(round(2.0 * unit * ss))), joint="curve")
    d.polygon(pts, fill=(31, 36, 48, 255))
    # 左上高光
    d.line([pts[0], pts[1]], fill=(255, 255, 255, 70), width=max(1, int(round(0.8 * unit * ss))))
    tile = big.resize((width, height), Image.Resampling.LANCZOS)
    CURSOR_TILES[key] = (tile, int(round(pad)), int(round(pad)))
    return CURSOR_TILES[key]


def paste_ripple(overlay, cx, cy, radius, width_px, alpha):
    if alpha <= 0 or radius <= 0:
        return
    ss = 3
    ext = radius + width_px + 3
    size = int(math.ceil(ext * 2))
    tile = Image.new("RGBA", (size * ss, size * ss), (0, 0, 0, 0))
    d = ImageDraw.Draw(tile)
    c = size * ss / 2
    r = radius * ss
    w = max(1, int(round(width_px * ss)))
    # 橙色外环 + 粉色内环
    d.ellipse([c - r, c - r, c + r, c + r], outline=(255, 122, 74, int(210 * alpha)), width=w)
    inner = max(1, r - width_px * ss * 1.6)
    if inner > 2:
        d.ellipse([c - inner, c - inner, c + inner, c + inner], outline=(255, 93, 143, int(96 * alpha)), width=max(1, w // 2))
    tile = tile.resize((size, size), Image.Resampling.LANCZOS)
    overlay.alpha_composite(tile, (int(round(cx - size / 2)), int(round(cy - size / 2))))


def add_pointer_overlays(content, meta, raw_t, map_point, px_scale, clip_bounds=None):
    """在内容位图上叠光标和点击涟漪。map_point(cssX,cssY)->(outX,outY)；px_scale=css→输出像素。"""
    need_overlay = False
    pos, alpha = cursor_at(meta, raw_t)
    ripples = []
    for ct, cx, cy in meta.get("_clicks", []):
        age = raw_t - ct
        if 0 <= age <= 0.46:
            ripples.append((cx, cy, age / 0.46))
    if not ripples and (not pos or alpha <= 0.01):
        return content
    overlay = Image.new("RGBA", content.size, (0, 0, 0, 0))
    for (cx, cy, progress) in ripples:
        ox, oy = map_point(cx, cy)
        ease = ease_out_cubic(progress)
        radius = (6.0 + 22.0 * ease) * px_scale
        width = max(1.2, 2.2 * px_scale)
        a = (1 - progress) ** 1.4 * 0.95
        paste_ripple(overlay, ox, oy, radius, width, a)
        need_overlay = True
    if pos and alpha > 0.01:
        ox, oy = map_point(pos[0], pos[1])
        if clip_bounds is None or (clip_bounds[0] <= ox <= clip_bounds[2] and clip_bounds[1] <= oy <= clip_bounds[3]):
            tile, hx, hy = cursor_tile(26.0 * px_scale)
            if alpha < 0.999:
                tile = tile.copy()
                a_ch = tile.getchannel("A").point(lambda v: int(v * alpha))
                tile.putalpha(a_ch)
            overlay.alpha_composite(tile, (int(round(ox - hx)), int(round(oy - hy))))
            need_overlay = True
    if not need_overlay:
        return content
    return Image.alpha_composite(content.convert("RGBA"), overlay).convert("RGB")


# ---------------------------------------------------------------------------
# 版面渲染
# ---------------------------------------------------------------------------


def render_screen_content(meta, raw_t):
    camera = camera_at(meta, raw_t)
    cx, cy, zoom = camera
    viewport = meta.get("viewport", {"width": 1280, "height": 800})
    vw, vh = viewport["width"], viewport["height"]
    vis_w, vis_h = vw / zoom, vh / zoom
    left, top = cx - vis_w / 2, cy - vis_h / 2
    frame = source_frame(meta, raw_t)
    box = (
        left * frame.width / vw,
        top * frame.height / vh,
        (left + vis_w) * frame.width / vw,
        (top + vis_h) * frame.height / vh,
    )
    content = frame.resize((CARD_W, CARD_H), Image.Resampling.LANCZOS, box=box)
    scale = CARD_W / vis_w

    def map_point(sx, sy):
        return (sx - left) * scale, (sy - top) * scale

    content = add_pointer_overlays(content, meta, raw_t, map_point, scale, clip_bounds=(0, 0, CARD_W, CARD_H))
    return content


PANEL_CROP_H = 600
PANEL_WIDTH = round(430 * CARD_H / PANEL_CROP_H)


def load_panel_backdrop(meta):
    path = CAPTURE / "backdrop-article.jpg"
    if not path.exists():
        # 可选回退：用 selection 的第一帧
        sel = CAPTURE / "selection"
        try:
            sel_meta = load_take("selection")
            return source_frame(sel_meta, 0.0)
        except Exception:
            raise FileNotFoundError(f"缺少侧栏背景 {path}，请先运行 record.mjs sidepanel")
    return Image.open(path).convert("RGB")


def render_panel_content(meta, raw_t):
    """侧栏专用版式：左侧文章页静帧 + 右侧真实侧栏录屏（430×700 裁到 600 高）。"""
    panel_w = PANEL_WIDTH
    left_w = CARD_W - panel_w
    crop_h = PANEL_CROP_H
    backdrop = load_panel_backdrop(meta)
    # 左侧：按 left_w / CARD_H 的宽高比裁剪文章页中心区域
    target_aspect = left_w / CARD_H
    crop_w = min(backdrop.width, round(backdrop.height * target_aspect))
    # 左侧窗口从浏览器页面最左端取景：保住品牌栏与左侧留白，右侧被侧栏覆盖
    x0 = 0
    left_img = backdrop.resize((left_w, CARD_H), Image.Resampling.LANCZOS, box=(x0, 0, x0 + crop_w, backdrop.height))

    frame = source_frame(meta, raw_t)
    src_w = meta.get("viewport", {}).get("width", frame.width)
    frame = frame.crop((0, 0, min(frame.width, src_w), min(frame.height, crop_h)))
    panel = frame.resize((panel_w, CARD_H), Image.Resampling.LANCZOS)
    scale = CARD_H / crop_h

    def map_point(sx, sy):
        return left_w + sx * scale, sy * scale

    panel = add_pointer_overlays(
        panel,
        meta,
        raw_t,
        map_point,
        scale,
        clip_bounds=None,
    )
    # 将指针层限定在面板内：重新叠加（光标可能越过面板左缘，裁掉）
    content = Image.new("RGB", (CARD_W, CARD_H), (255, 252, 248))
    content.paste(left_img, (0, 0))
    # 左侧轻微压暗，突出侧栏
    dim = Image.new("RGBA", (CARD_W, CARD_H), (0, 0, 0, 0))
    dd = ImageDraw.Draw(dim)
    dd.rectangle([0, 0, left_w, CARD_H], fill=(68, 46, 34, 26))
    content = Image.alpha_composite(content.convert("RGBA"), dim).convert("RGB")
    # 面板阴影
    shadow = Image.new("RGBA", (CARD_W, CARD_H), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    sd.rectangle([left_w - 26, 0, left_w + 6, CARD_H], fill=(92, 58, 40, 72))
    shadow = shadow.filter(ImageFilter.GaussianBlur(14))
    right_img = Image.new("RGBA", (CARD_W, CARD_H), (0, 0, 0, 0))
    right_img.paste(panel, (left_w, 0))
    # 裁掉面板左侧的光标溢出
    mask_panel = Image.new("L", (CARD_W, CARD_H), 0)
    ImageDraw.Draw(mask_panel).rectangle([left_w, 0, CARD_W, CARD_H], fill=255)
    right_img.putalpha(ImageChops.multiply(right_img.getchannel("A"), mask_panel))
    content = Image.alpha_composite(content.convert("RGBA"), shadow)
    content = Image.alpha_composite(content, right_img).convert("RGB")
    return content


# ---------------------------------------------------------------------------
# 字幕条
# ---------------------------------------------------------------------------

CAPTION_CACHE: dict[tuple, Image.Image] = {}
CAPTION_STRIP_H = 60
CAPTION_STRIP_Y = CAPTION_Y


def make_caption_strip(text, active_idx, total):
    key = (text, active_idx, total)
    if key in CAPTION_CACHE:
        return CAPTION_CACHE[key]
    strip = Image.new("RGBA", (W, CAPTION_STRIP_H), (0, 0, 0, 0))
    # 自适应字号
    size = 17
    while size > 13:
        f = font(size, bold=True)
        tmp = ImageDraw.Draw(strip)
        tw, th, _ = text_metrics(tmp, text, f)
        if tw + 76 <= CARD_W - 120:
            break
        size -= 1
    f = font(size, bold=True)
    tmp = ImageDraw.Draw(strip)
    tw, th, box = text_metrics(tmp, text, f)
    pill_h = 39
    pill_w = int(round(16 + 8 + 9 + tw + 18))
    pill_x = CARD_X
    pill_y = 6
    # 胶囊阴影
    sh = Image.new("RGBA", (W, CAPTION_STRIP_H), (0, 0, 0, 0))
    sd = ImageDraw.Draw(sh)
    sd.rounded_rectangle([pill_x, pill_y + 4, pill_x + pill_w, pill_y + pill_h + 4], radius=pill_h // 2, fill=(88, 54, 38, 46))
    sh = sh.filter(ImageFilter.GaussianBlur(7))
    strip = Image.alpha_composite(strip, sh)
    pill = rounded_rect_rgba(pill_w, pill_h, pill_h // 2, (255, 255, 255, 244), outline=BORDER + (255,), width=1.2)
    strip.alpha_composite(pill, (pill_x, pill_y))
    d = ImageDraw.Draw(strip)
    dot_cx = pill_x + 22
    dot_cy = pill_y + pill_h // 2
    d.ellipse([dot_cx - 5, dot_cy - 5, dot_cx + 5, dot_cy + 5], fill=ORANGE)
    d.ellipse([dot_cx - 2, dot_cy - 2, dot_cx + 2, dot_cy + 2], fill=(255, 255, 255))
    d.text((pill_x + 33 - box[0], round(pill_y + (pill_h - th) / 2 - box[1])), text, font=f, fill=INK)

    # 右侧步骤点
    if total > 1:
        right = CARD_X + CARD_W - 6
        spacing = 15
        cy = pill_y + pill_h // 2
        ss = 4
        tile_w, tile_h = total * spacing + 20, 24
        dots = Image.new("RGBA", (tile_w * ss, tile_h * ss), (0, 0, 0, 0))
        dd = ImageDraw.Draw(dots)
        for i in range(total):
            cx = (tile_w - 12 - (total - 1 - i) * spacing) * ss
            ccx = (tile_w - 10 - (total - 1 - i) * spacing) * ss
            yy = (tile_h / 2) * ss
            if i == active_idx:
                rr = 4.4 * ss
                dd.ellipse([ccx - rr - 4 * ss, yy - rr - 4 * ss, ccx + rr + 4 * ss, yy + rr + 4 * ss], fill=(255, 138, 61, 38))
                dd.ellipse([ccx - rr, yy - rr, ccx + rr, yy + rr], fill=ORANGE + (255,))
            elif i < active_idx:
                rr = 3.0 * ss
                dd.ellipse([ccx - rr, yy - rr, ccx + rr, yy + rr], fill=(255, 154, 110, 255))
            else:
                rr = 3.0 * ss
                dd.ellipse([ccx - rr, yy - rr, ccx + rr, yy + rr], fill=(235, 222, 213, 255))
        dots = dots.resize((tile_w, tile_h), Image.Resampling.LANCZOS)
        strip.alpha_composite(dots, (right - tile_w + 10, pill_y + pill_h // 2 - tile_h // 2))

    CAPTION_CACHE[key] = strip
    return strip


def draw_caption(frame, caption, active_idx, total, alpha, slide):
    if not caption or alpha <= 0.01:
        return frame
    strip = make_caption_strip(caption, active_idx, total)
    if alpha < 0.999:
        strip = strip.copy()
        strip.putalpha(strip.getchannel("A").point(lambda v: int(v * alpha)))
    frame.paste(strip, (0, int(round(CAPTION_STRIP_Y + slide))), strip)
    return frame


# ---------------------------------------------------------------------------
# 片段组装
# ---------------------------------------------------------------------------

def materialize_parts(spec, fps):
    parts = []
    for index, cfg in enumerate(spec["parts"]):
        part = dict(cfg)
        part["index"] = index
        if part["kind"] == "card":
            part["duration"] = float(part.get("duration", 0.9))
        elif part["kind"] == "take":
            meta = load_take(part["name"])
            raw_start = float(part.get("raw_start", 0.0))
            raw_end = float(part.get("raw_end", meta["duration"]))
            raw_end = min(raw_end, float(meta["duration"]))
            if raw_end <= raw_start:
                raise ValueError(f"take {part['name']} 的时间范围无效：{raw_start}..{raw_end}")
            speed = float(part.get("speed", 1.0)) or 1.0
            part["meta"] = meta
            part["raw_start"] = raw_start
            part["raw_end"] = raw_end
            part["speed"] = speed
            part["duration"] = (raw_end - raw_start) / speed
            part["layout"] = part.get("layout", spec.get("layout", "screen"))
        else:
            raise ValueError(f"未知 part 类型：{part['kind']}")
        part["xf_after"] = float(part.get("xf", spec.get("transition", 0.34)))
        parts.append(part)

    # 计算重叠时间轴
    starts = []
    t = 0.0
    for i, part in enumerate(parts):
        starts.append(t)
        part["start"] = t
        t += part["duration"]
        if i < len(parts) - 1:
            xf = part["xf_after"]
            xf = max(0.0, min(xf, part["duration"] * 0.85, parts[i + 1]["duration"] * 0.85))
            part["xf_used"] = xf
            t -= xf
        else:
            part["xf_used"] = 0.0
    total = t
    return parts, total


def caption_timeline(spec, parts):
    caps = []
    for item in spec.get("captions", []):
        part = parts[item["part"]]
        if part["kind"] != "take":
            raise ValueError("字幕必须挂在 take part 上")
        start = part["start"] + (float(item["raw"]) - part["raw_start"]) / part["speed"]
        caps.append({"t": start, "text": item["text"]})
    caps.sort(key=lambda c: c["t"])
    # 去掉重复/过于接近的
    filtered = []
    for cap in caps:
        if filtered and cap["t"] - filtered[-1]["t"] < 0.12 and cap["text"] == filtered[-1]["text"]:
            continue
        filtered.append(cap)
    return filtered


def caption_state(caps, t):
    idx = -1
    for i, cap in enumerate(caps):
        if t + 1e-9 >= cap["t"]:
            idx = i
        else:
            break
    if idx < 0:
        return None
    local = t - caps[idx]["t"]
    alpha = smoothstep(clamp(local / 0.26))
    slide = (1 - ease_out_cubic(clamp(local / 0.26))) * 7.0
    return {
        "text": caps[idx]["text"],
        "index": idx,
        "count": len(caps),
        "alpha": alpha,
        "slide": slide,
    }


def render_part(part, local_t, base, border, title_content):
    if part["kind"] == "card":
        return paste_card_content(base, title_content, border)
    meta = part["meta"]
    raw_t = part["raw_start"] + local_t * part["speed"]
    if part["layout"] == "panel":
        content = render_panel_content(meta, raw_t)
    else:
        content = render_screen_content(meta, raw_t)
    return paste_card_content(base, content, border)


def build_frames(spec, fps, colors):
    parts, total = materialize_parts(spec, fps)
    caps = caption_timeline(spec, parts)
    base = make_base(spec.get("tag", ""))
    border = make_border_overlay()
    title_content = build_title_card(spec)
    n_frames = max(1, int(round(total * fps)))
    frames = []
    for i in range(n_frames):
        t = i / fps
        active = [p for p in parts if p["start"] - 1e-9 <= t < p["start"] + p["duration"] - 1e-9]
        if not active:
            active = [parts[-1]]
        # 权重（相邻两段交叉溶解；极端情况多段时按顺序混合）
        if len(active) == 1:
            rendered = render_part(active[0], t - active[0]["start"], base, border, title_content)
            content_weight = 0.0 if active[0]["kind"] == "card" else 1.0
        else:
            active_sorted = sorted(active, key=lambda p: p["start"])
            frames_parts = []
            weights = []
            for p in active_sorted:
                frames_parts.append(render_part(p, t - p["start"], base, border, title_content))
            if len(active_sorted) == 2:
                p0, p1 = active_sorted
                xf = p0.get("xf_used", 0.3) or 0.3
                w1 = smoothstep(clamp((t - p1["start"]) / max(1e-6, xf)))
                w0 = 1 - w1
                rendered = Image.blend(frames_parts[0], frames_parts[1], w1)
                content_weight = w0 * (0.0 if p0["kind"] == "card" else 1.0) + w1 * (
                    0.0 if p1["kind"] == "card" else 1.0
                )
            else:
                rendered = frames_parts[-1]
                content_weight = 0.0 if active_sorted[-1]["kind"] == "card" else 1.0
        cap = caption_state(caps, t)
        if cap and content_weight > 0.008:
            rendered = draw_caption(
                rendered,
                cap["text"],
                cap["index"],
                cap["count"],
                cap["alpha"] * content_weight,
                cap["slide"],
            )
        frames.append(rendered)
    return frames, total, parts, caps


# ---------------------------------------------------------------------------
# GIF 编码
# ---------------------------------------------------------------------------


def encode_gif(frames, out_path, fps, colors=224, dither=True):
    delay_ms = round(1000 / fps / 10) * 10
    # 合并连续相同帧
    unique = []
    durations = []
    for frame in frames:
        if unique and ImageChops.difference(frame, unique[-1]).getbbox() is None:
            durations[-1] += delay_ms
        else:
            unique.append(frame)
            durations.append(delay_ms)

    # 从抽样帧合成全局调色板
    sample_count = min(14, len(unique))
    if sample_count <= 0:
        raise RuntimeError("没有可编码的帧")
    indices = [round(i * (len(unique) - 1) / max(1, sample_count - 1)) for i in range(sample_count)]
    thumb_w, thumb_h = W // 2, H // 2
    strip = Image.new("RGB", (thumb_w * sample_count, thumb_h), (255, 255, 255))
    for i, idx in enumerate(indices):
        strip.paste(unique[idx].resize((thumb_w, thumb_h), Image.Resampling.BILINEAR), (i * thumb_w, 0))
    palette = strip.quantize(colors=colors, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)

    pframes = []
    pdurations = []
    last_bytes = None
    for frame, duration in zip(unique, durations):
        p = frame.quantize(palette=palette, dither=Image.Dither.FLOYDSTEINBERG if dither else Image.Dither.NONE)
        data = p.tobytes()
        if last_bytes is not None and data == last_bytes:
            pdurations[-1] += duration
        else:
            pframes.append(p)
            pdurations.append(duration)
            last_bytes = data

    out_path.parent.mkdir(parents=True, exist_ok=True)
    pframes[0].save(
        out_path,
        save_all=True,
        append_images=pframes[1:],
        duration=pdurations,
        loop=0,
        optimize=True,
        # disposal=1：保留上一帧，配合 Pillow 的 delta+transparency 优化，
        # 否则 Pillow 会退化成每帧整幅写入（实测 1000×712 的 10s 片约 20MB）。
        disposal=1,
    )
    return {
        "frames": len(pframes),
        "source_frames": len(frames),
        "duration_ms": sum(pdurations),
        "bytes": out_path.stat().st_size,
    }


def write_contact_sheet(frames, out_path, columns=4, thumb=(500, 356)):
    if not frames:
        return
    count = min(len(frames), 12)
    indices = [round(i * (len(frames) - 1) / max(1, count - 1)) for i in range(count)]
    rows = (count + columns - 1) // columns
    sheet = Image.new("RGB", (thumb[0] * columns, thumb[1] * rows), (22, 22, 24))
    d = ImageDraw.Draw(sheet)
    for k, idx in enumerate(indices):
        im = frames[idx].resize(thumb, Image.Resampling.LANCZOS)
        x = (k % columns) * thumb[0]
        y = (k // columns) * thumb[1]
        sheet.paste(im, (x, y))
        d.text((x + 8, y + 8), f"{idx}", fill=(255, 70, 70), font=font(13, bold=True))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out_path, quality=88)


# ---------------------------------------------------------------------------
# 片段脚本
# ---------------------------------------------------------------------------

DEFAULT_TAGLINE = "Chrome 扩展 · 本地 AI + 任意 OpenAI 兼容模型"

CLIPS = {
    "hero": {
        "file": "hero.gif",
        "tag": "功能总览",
        "card": {
            "pill": "四大核心功能 · 一屏看懂",
            "tagline": "本地离线 AI + 任意 OpenAI 兼容 LLM",
            "logo_size": 84,
            "logo_top": 132,
            "title_y": 262,
            "title_size": 40,
            "pill_y": 292,
            "pill_size": 19,
            "tagline_y": 360,
            "features": ["选区翻译", "划词翻译", "全文翻译", "PDF 翻译", "图片 OCR"],
            "features_y": 410,
        },
        "parts": [
            {"kind": "card", "duration": 1.5},
            {"kind": "take", "name": "region", "raw_start": 0.0, "raw_end": 8.2, "speed": 3.0, "xf": 0.32},
            {"kind": "take", "name": "selection", "raw_start": 1.2, "raw_end": 8.95, "speed": 2.4, "xf": 0.32},
            {"kind": "take", "name": "fullpage", "raw_start": 0.0, "raw_end": 8.75, "speed": 3.2, "xf": 0.32},
            {"kind": "take", "name": "pdf-translate", "raw_start": 3.55, "raw_end": 7.35, "speed": 1.8, "xf": 0.32},
            {"kind": "take", "name": "image", "raw_start": 3.25, "raw_end": 6.9, "speed": 1.75, "xf": 0.34},
            {"kind": "card", "duration": 1.5},
        ],
        "transition": 0.34,
        "captions": [
            {"part": 1, "raw": 0.0, "text": "选区翻译 · 整块点译"},
            {"part": 2, "raw": 1.2, "text": "划词翻译 · 流式弹窗"},
            {"part": 3, "raw": 2.9, "text": "全文翻译 · 一键整页"},
            {"part": 4, "raw": 3.55, "text": "PDF 翻译 · 原位浮层"},
            {"part": 5, "raw": 3.25, "text": "图片 OCR · 扫描件翻译"},
        ],
    },
    "region": {
        "file": "region.gif",
        "tag": "选区翻译",
        "card": {
            "title": "选区翻译",
            "pill": "选哪块，译哪块",
            "tagline": "点右下角「译」→ 文本选区翻译；整块译文就地插入",
            "features": ["整块翻译", "不用拖选文字", "原文保留", "内联代码原样", "其余页面不动"],
        },
        "parts": [
            {"kind": "card", "duration": 0.88},
            {"kind": "take", "name": "region", "raw_start": 0.0, "raw_end": 8.2, "speed": 0.9},
            {"kind": "card", "duration": 0.96},
        ],
        "transition": 0.34,
        "captions": [
            {"part": 1, "raw": 0.0, "text": "点页面右下角的「译」按钮"},
            {"part": 1, "raw": 1.32, "text": "菜单里选「文本选区翻译」"},
            {"part": 1, "raw": 3.28, "text": "鼠标悬停，整块高亮（不是拖选文字）"},
            {"part": 1, "raw": 4.67, "text": "点一下，整块内容就地翻译"},
            {"part": 1, "raw": 5.92, "text": "内联代码原样保留，其余页面不动"},
        ],
    },
    "selection": {
        "file": "selection.gif",
        "tag": "划词翻译",
        "card": {
            "title": "划词翻译",
            "pill": "选中文字，译文即来",
            "tagline": "拖选网页文字 → 点翻译图标 → 弹窗里流式输出",
            "features": ["任意网页", "流式输出", "思考计时", "一键复制", "原地更新"],
        },
        "parts": [
            {"kind": "card", "duration": 0.88},
            {"kind": "take", "name": "selection", "raw_start": 0.0, "raw_end": 15.85, "speed": 1.5},
            {"kind": "card", "duration": 0.96},
        ],
        "transition": 0.34,
        "captions": [
            {"part": 1, "raw": 0.0, "text": "划词翻译：拖选网页文字，翻译图标随即出现"},
            {"part": 1, "raw": 2.78, "text": "点一下图标，译文在弹窗里流式生成"},
            {"part": 1, "raw": 3.84, "text": "思考计时 + 流式输出，推理原文不渲染"},
            {"part": 1, "raw": 8.0, "text": "一键复制译文，结果自动缓存"},
            {"part": 1, "raw": 9.38, "text": "弹窗不关：继续划选下一段，译文原地更新"},
            {"part": 1, "raw": 12.15, "text": "边读边划，无需重复点图标"},
        ],
    },
    "fullpage": {
        "file": "page-translate.gif",
        "tag": "全文翻译",
        "card": {
            "title": "全文翻译",
            "pill": "一键整页，逐块落位",
            "tagline": "点右下角「译」→ 翻译整页；标题、正文、列表全部变成目标语言",
            "features": ["一键整页", "标题正文列表", "逐块落位", "译文贴原文", "右键还原"],
        },
        "parts": [
            {"kind": "card", "duration": 0.88},
            {"kind": "take", "name": "fullpage", "raw_start": 0.0, "raw_end": 8.75, "speed": 0.9},
            {"kind": "card", "duration": 0.96},
        ],
        "transition": 0.34,
        "captions": [
            {"part": 1, "raw": 0.0, "text": "点右下角「译」→ 菜单里选「翻译整页」"},
            {"part": 1, "raw": 3.0, "text": "整页逐块翻译：标题、正文、列表一起变中文"},
            {"part": 1, "raw": 7.66, "text": "右键 → 还原整页翻译，原文立即恢复"},
        ],
    },
    "pdf": {
        "file": "pdf.gif",
        "tag": "PDF 翻译",
        "card": {
            "title": "PDF 翻译",
            "pill": "PDF 原位翻译 · 一键去水印",
            "tagline": "PDF 直接在内置查看器中打开，译文以段落浮层贴在原文旁",
            "features": ["内置查看器", "一键去水印", "段落级浮层", "点击对照原文", "原文原位保留"],
        },
        "parts": [
            {"kind": "card", "duration": 0.88},
            {"kind": "take", "name": "pdf-watermark", "raw_start": 0.0, "raw_end": 1.7, "xf": 0.42},
            {"kind": "take", "name": "pdf-translate", "raw_start": 0.0, "raw_end": 7.6},
            {"kind": "card", "duration": 0.96},
        ],
        "transition": 0.34,
        "captions": [
            {"part": 1, "raw": 0.0, "text": "PDF 翻译：文件直接在内置查看器中打开"},
            {"part": 2, "raw": 0.05, "text": "右键 → PDF 去水印，浅色水印一键隐藏"},
            {"part": 2, "raw": 1.65, "text": "FAB → 翻译本页，段落级译文浮层"},
            {"part": 2, "raw": 4.35, "text": "译文贴段下方，点击可临时对照原文"},
        ],
    },
    "image": {
        "file": "image-translate.gif",
        "tag": "图片翻译",
        "card": {
            "pill": "图片选区 · OCR 翻译",
            "tagline": DEFAULT_TAGLINE,
        },
        "parts": [
            {"kind": "card", "duration": 0.88},
            {"kind": "take", "name": "image", "raw_start": 0.0, "raw_end": 7.15},
            {"kind": "card", "duration": 0.96},
        ],
        "transition": 0.34,
        "captions": [
            {"part": 1, "raw": 0.0, "text": "FAB → 图片选区翻译"},
            {"part": 1, "raw": 2.72, "text": "拖拽框选，松开即识别翻译"},
            {"part": 1, "raw": 5.0, "text": "扫描件 / 图片直接读出并翻译"},
        ],
    },
    "sidepanel": {
        "file": "sidepanel.gif",
        "tag": "侧边栏",
        "layout": "panel",
        "card": {
            "pill": "侧边栏流式翻译 · 历史记录",
            "tagline": DEFAULT_TAGLINE,
        },
        "parts": [
            {"kind": "card", "duration": 0.88},
            {"kind": "take", "name": "sidepanel", "raw_start": 0.0, "raw_end": 7.35},
            {"kind": "card", "duration": 0.96},
        ],
        "transition": 0.34,
        "captions": [
            {"part": 1, "raw": 0.0, "text": "侧边栏输入或粘贴要翻译的文本"},
            {"part": 1, "raw": 0.95, "text": "流式输出，结果区跟着译文生长"},
            {"part": 1, "raw": 3.88, "text": "翻译历史自动保存"},
            {"part": 1, "raw": 5.85, "text": "历史按天分组，点击条目回填结果"},
        ],
    },
    "options": {
        "file": "options.gif",
        "tag": "设置",
        "card": {
            "pill": "双引擎 · 软糖主题 · 可调开关",
            "tagline": DEFAULT_TAGLINE,
        },
        "parts": [
            {"kind": "card", "duration": 0.88},
            {"kind": "take", "name": "options", "raw_start": 0.0, "raw_end": 8.25},
            {"kind": "card", "duration": 0.96},
        ],
        "transition": 0.34,
        "captions": [
            {"part": 1, "raw": 0.0, "text": "本地离线 AI / 任意 OpenAI 兼容模型"},
            {"part": 1, "raw": 3.0, "text": "软糖 / 玻璃双主题，界面与行为开关"},
            {"part": 1, "raw": 5.35, "text": "流式输出 · 预翻译可按需开关"},
        ],
    },
}


def main():
    parser = argparse.ArgumentParser(description="合成 README 演示 GIF")
    parser.add_argument("clips", nargs="*", help="要合成的片段名（默认全部；可用 hero 等）")
    parser.add_argument("--fps", type=float, default=DEFAULT_FPS, help="输出帧率（GIF 延时按 10ms 对齐）")
    parser.add_argument("--colors", type=int, default=DEFAULT_COLORS, help="GIF 调色板颜色数")
    parser.add_argument(
        "--dither",
        action="store_true",
        help="启用 GIF 抖动（渐变/照片更细腻，但每帧噪声会让体积大数倍；默认不抖动，背景用扁平色块避免色带）",
    )
    parser.add_argument("--sheet", action="store_true", help="同时输出预览拼图到 .capture/preview/")
    parser.add_argument("--out", default=None, help="覆盖输出目录（调试用）")
    args = parser.parse_args()

    names = args.clips or list(CLIPS)
    out_dir = Path(args.out) if args.out else OUT_DIR
    out_dir.mkdir(parents=True, exist_ok=True)
    if args.sheet:
        PREVIEW_DIR.mkdir(parents=True, exist_ok=True)

    for name in names:
        if name not in CLIPS:
            print(f"未知片段：{name}（可用：{', '.join(CLIPS)}）", file=sys.stderr)
            sys.exit(2)
        spec = CLIPS[name]
        fps = args.fps
        print(f"[compose] {name} ...", flush=True)
        frames, total, parts, caps = build_frames(spec, fps, args.colors)
        out_path = out_dir / spec["file"]
        stats = encode_gif(frames, out_path, fps, colors=args.colors, dither=args.dither)
        if args.sheet:
            write_contact_sheet(frames, PREVIEW_DIR / f"{name}-sheet.jpg")
        try:
            shown = out_path.resolve().relative_to(ROOT)
        except ValueError:
            shown = out_path
        print(
            f"[done] {shown}  {stats['duration_ms'] / 1000:.2f}s  "
            f"{stats['frames']} frames  {stats['bytes'] / 1024 / 1024:.2f} MB  (raw {len(frames)} frames @ {fps:g}fps)",
            flush=True,
        )


if __name__ == "__main__":
    main()
