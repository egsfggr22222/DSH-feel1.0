#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
feel1.0 悬浮窗 —— 采集进程的显示消费者（帧分流的一份）。

流向（用户定稿）：
    采集进程（唯一持有摄像头，cap.read() 每帧）
      ├─ 帧的副本 → 本窗口显示（视频流）
      └─ 原图     → 插件 /frame-ingest → 帧差 → 工蜂 → agent

本窗口不碰摄像头：从采集进程的本地 MJPEG 端口读帧流（服务器推，
无轮询），解码即显示。采集进程没跑 → 显示 whale.jpg。

字幕：/latest-reply（seq 去重）。

字幕播放（用户定稿）：
  · 字幕区**固定高度**，不随字数变形。
  · 一段话放不下就分页：先显示第一页，停留够读完的时间，清空，
    再显示下一页 —— 和影视字幕一个节奏，不让人被迫读一堵墙。
  · 停留时长按公开的阅读速度推算（阅读 15 字符/秒 下界，
    另有最短 1.2 秒、每页最多 8 秒的护栏），见 _page_ms()。

外观（用户定稿）：
  · 没有系统标题栏 —— Win10 的 DWM 不支持给系统标题栏着色
    （DWMWA_CAPTION_COLOR 是 Win11 22000+ 的事），所以标题栏自己画。
  · 标题栏和字幕条是**同一条渐变**上的两段：整窗从上到下浅蓝 → 深蓝，
    这是按整个窗口高度算的一条连续色带，不是两块各自渐变的色块。
    中间被画面盖住，所以看起来就是「上面浅、下面深」的一条光。
  · 文字/按钮全白。
  · 画面与标题栏、字幕之间都不留缝。
  · 画面按「铺满宽度」缩放后**从顶部裁**（保留上半部分，不切脑袋）。
"""
import json
import re
import sys
import threading
import time
import tkinter as tk
import tkinter.font as tkfont
import urllib.request
import urllib.parse
from io import BytesIO

from PIL import Image, ImageDraw, ImageTk
# 窗口尺寸。整体比第一版小一号：360x374 → 304x300 左右，
# 放屏幕角落不显得占地方，字号保持原样（再缩就看不清了）。
WINDOW_W = 304
TITLE_H = 26
FRAME_H = 200
CAPTION_LINES = 2     # 字幕最多两排；塞不下的字不值当把窗口撑大
CAPTION_PAD_X = 12
CAPTION_PAD_Y = 6

# 字幕停留时间（公开字幕惯例）：
#   阅读速度取保守下界 15 字符/秒（BBC / Netflix 常用 15~20 CPS），
#   最短 1.2 秒（一闪而过看不清），单页最长 8 秒（再长就该翻页了）。
CAPTION_CPS = 15.0
CAPTION_MIN_MS = 1200
CAPTION_MAX_MS = 8000
CAPTION_BLANK_MS = 120   # 翻页之间清空一下，视觉上有断句感

# 输入框：浅灰胶囊底（左右留边、四角圆），深灰圆发送钮、白箭头
INPUT_H = 28            # 单行高：回车换行后靠滚轮翻，框本身不变形
INPUT_PAD_X = 12        # 胶囊距窗口左右边的距离（太贴边会顶出去）
INPUT_PAD_Y = 4         # 胶囊上下留白
INPUT_BG = '#eef0f2'    # 输入框底色（浅灰）
INPUT_FG = '#2b2f36'    # 输入的字（深灰）
INPUT_INSET = 7         # 字距胶囊左边缘
SEND_SIZE = 18
SEND_BG = '#4a4f57'     # 发送钮（深灰圆）
SEND_BG_HOVER = '#5c626c'
SEND_FG = '#ffffff'     # 上箭头（白）
FOLD_ICON = 12          # 收起钮的单线折角尺寸

# 配色：两个场景各一套。
#
# 收起（标题栏 + 字幕条连成一条）：顶端浅蓝 #3f83dd → 底端深蓝 #092759。
#   这是原来那条，收起时上下两段拼成一个整体，读起来最顺。
#
# 展开（中间隔着画面）：两段各自独立渐变，标题栏的**起始色比字幕条更深**。
#   画面上下各挂一块亮蓝太抢眼，标题栏压得最深，一眼就分得出上下两块。
C_TOP = '#3f83dd'
C_BOTTOM = '#092759'
C_TOP_DEEP = '#1f5299'     # 标题栏起点：比原来 #2b63b4 深一档
C_TOP_END = '#17427f'      # 标题栏终点
C_CAP_TOP = '#12376e'      # 字幕条起点：仍比标题栏暗，整体依旧上浅下深
C_CAP_END = '#071d45'      # 字幕条终点

C_BTN_HOVER = '#ffffff'   # 标题栏按钮悬停：白底
C_BTN_HOVER_FG = '#1a4d9e'
C_IMG_BG = '#0f3f8f'      # 画面区底色（无画面时用）
C_FG = '#ffffff'          # 全部文字（白）
C_HINT_FG = '#d6e6ff'     # 提示文字（浅蓝白）

# 后端起窗传的是「端口号」（如 8765）；这里拼成完整 URL。传完整 URL 也兼容。
_MP = sys.argv[1] if len(sys.argv) > 1 else ''
MJPEG = 'http://127.0.0.1:%s' % _MP if _MP.isdigit() else _MP
BASE = sys.argv[2] if len(sys.argv) > 2 else ''
WHALE = sys.argv[3] if len(sys.argv) > 3 else 'whale.jpg'


def _hex_rgb(color):
    value = color.lstrip('#')
    return (int(value[0:2], 16), int(value[2:4], 16), int(value[4:6], 16))


def _blend(c_from, c_to, t):
    """两个颜色之间取插值：t=0 → c_from，t=1 → c_to。"""
    t = 0.0 if t < 0 else (1.0 if t > 1 else t)
    a, b = _hex_rgb(c_from), _hex_rgb(c_to)
    return '#%02x%02x%02x' % tuple(
        int(round(x + (y - x) * t)) for x, y in zip(a, b)
    )


# 超采样倍数：先画 SS 倍大再缩回来，边缘靠缩放的抗锯齿变平滑。
# 4 倍在 22~26px 的尺寸上已经看不出锯齿，再大只是白费 CPU。
SS = 4


def _pill_image(w, h, color, ss=SS):
    """浅灰胶囊底（左右全圆、抗锯齿）。返回 1:1 的 PIL 图，失败返回 None。"""
    try:
        big = Image.new('RGBA', (w * ss, h * ss), (0, 0, 0, 0))
        draw = ImageDraw.Draw(big)
        draw.rounded_rectangle(
            (0, 0, w * ss - 1, h * ss - 1),
            radius=(h * ss) / 2, fill=color)
        return big.resize((w, h), Image.LANCZOS)
    except Exception:
        return None


def _chevron_image(size, color, down, ss=SS):
    """单线折角（收起钮）。down=True 尖朝下，False 尖朝上。

    跟发送钮一样走 Pillow 超采样：Canvas 的 create_line 在斜线上有台阶，
    8 倍放大能看出锯齿，缩回来就平滑了。
    """
    try:
        big = Image.new('RGBA', (size * ss, size * ss), (0, 0, 0, 0))
        draw = ImageDraw.Draw(big)
        s = size * ss
        w = max(int(round(s * 0.085)), 1)
        pad = s * 0.22
        if down:
            pts = [(pad, pad * 0.85), (s / 2, s - pad * 0.85),
                   (s - pad, pad * 0.85)]
        else:
            pts = [(pad, s - pad * 0.85), (s / 2, pad * 0.85),
                   (s - pad, s - pad * 0.85)]
        draw.line(pts, fill=color, width=w, joint='curve')
        # 线两端补圆头，免得看着像被刀切了
        for x, y in (pts[0], pts[-1]):
            draw.ellipse((x - w / 2, y - w / 2, x + w / 2, y + w / 2),
                         fill=color)
        return big.resize((size, size), Image.LANCZOS)
    except Exception:
        return None


def _send_image(size, bg, fg, ss=SS):
    """深灰圆 + 白色上箭头。箭头用多边形画，转角才不毛。

    形状参数都是按 size 的比例算的，改尺寸不用重调。
    """
    try:
        big = Image.new('RGBA', (size * ss, size * ss), (0, 0, 0, 0))
        draw = ImageDraw.Draw(big)
        s = size * ss
        draw.ellipse((0, 0, s - 1, s - 1), fill=bg)

        cx = s / 2.0
        # 箭头整体做成一个「上箭头」多边形：细杆 + 尖头，一次画完，
        # 比「一条线 + 一个三角」拼起来干净 —— 拼接处不会留台阶。
        # 22px 的钮很小，箭头要瘦要长，胖一点就变成一坨。
        shaft_w = s * 0.085          # 杆宽
        head_w = s * 0.24            # 箭头最宽处
        tip_y = s * 0.22             # 尖端
        shoulder_y = s * 0.47        # 箭头两翼的高度
        foot_y = s * 0.80            # 杆底
        r = shaft_w / 2.0
        draw.polygon([
            (cx, tip_y),
            (cx + head_w / 2, shoulder_y),
            (cx + r, shoulder_y),
            (cx + r, foot_y),
            (cx - r, foot_y),
            (cx - r, shoulder_y),
            (cx - head_w / 2, shoulder_y),
        ], fill=fg)
        return big.resize((size, size), Image.LANCZOS)
    except Exception:
        return None


def _stop_image(size, bg, fg, ss=SS):
    """停止钮：**圆包方**——圆角方形底 + 白色方块。

    底是圆角方形（半径约 28%，比纯圆方、比直角软）；
    中间一个白色实心方块是通用的停止记号。
    用户要的就是「圆包方」：外框不是纯圆，内里是个方的。
    """
    try:
        big = Image.new('RGBA', (size * ss, size * ss), (0, 0, 0, 0))
        draw = ImageDraw.Draw(big)
        s = size * ss
        draw.rounded_rectangle((0, 0, s - 1, s - 1), radius=s * 0.26, fill=bg)
        # 中间的方块：边长约 36%
        half = s * 0.18
        cx = s / 2.0
        draw.rounded_rectangle(
            (cx - half, cx - half, cx + half, cx + half),
            radius=s * 0.035, fill=fg)
        return big.resize((size, size), Image.LANCZOS)
    except Exception:
        return None


def _hwnd(win):
    """顶层窗口的 HWND（overrideredirect 之后 winfo_id() 是子窗口）。"""
    import ctypes
    win.update_idletasks()
    return (ctypes.windll.user32.GetParent(win.winfo_id())
            or win.winfo_id())


def _taskbar(win):
    """无边框窗口也要出现在任务栏，并且能最小化。

    overrideredirect 的窗口系统不给最小化按钮（WS_MINIMIZEBOX 被摘掉了），
    所以这里把它和 WS_SYSMENU 一起补回去，再登记成 APPWINDOW。
    只改样式、用 SetWindowPos(SWP_FRAMECHANGED) 让系统重算边框 ——
    不能用 withdraw/deiconify，那会打断最小化。
    """
    try:
        import ctypes
        GWL_STYLE = -16
        GWL_EXSTYLE = -20
        WS_MINIMIZEBOX = 0x00020000
        WS_SYSMENU = 0x00080000
        WS_EX_APPWINDOW = 0x00040000
        WS_EX_TOOLWINDOW = 0x00000080
        SWP_NOSIZE = 0x0001
        SWP_NOMOVE = 0x0002
        SWP_NOZORDER = 0x0004
        SWP_FRAMECHANGED = 0x0020

        hwnd = _hwnd(win)
        style = ctypes.windll.user32.GetWindowLongW(hwnd, GWL_STYLE)
        style |= WS_MINIMIZEBOX | WS_SYSMENU
        ctypes.windll.user32.SetWindowLongW(hwnd, GWL_STYLE, style)

        ex = ctypes.windll.user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
        ex = (ex & ~WS_EX_TOOLWINDOW) | WS_EX_APPWINDOW
        ctypes.windll.user32.SetWindowLongW(hwnd, GWL_EXSTYLE, ex)

        ctypes.windll.user32.SetWindowPos(
            hwnd, 0, 0, 0, 0, 0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED)
    except Exception:
        pass


class FloatingWindow:
    def __init__(self):
        self.root = tk.Tk()
        self.root.title('feel1.0 ·')
        self.root.overrideredirect(True)          # 不要系统标题栏，自己画
        self.root.attributes('-topmost', True)

        # 字幕固定两排：高度直接问 Tk 要「两排字实际占多高」，
        # 不靠 linespace 估 —— 估算会差几像素，最后一行就被裁掉半截。
        self._font_cap = tkfont.Font(family='Segoe UI', size=10)
        self._font_title = tkfont.Font(family='Segoe UI', size=9, weight='bold')
        probe = tk.Label(self.root, text='\n'.join(['中'] * CAPTION_LINES),
                         font=self._font_cap, justify=tk.LEFT,
                         padx=CAPTION_PAD_X, pady=CAPTION_PAD_Y)
        self._caption_h = probe.winfo_reqheight()
        probe.destroy()

        self.root.pack_propagate(False)
        # 无边框后系统不再替我们挑位置，默认搁右上角（不盖住对话区）。
        x = max(0, self.root.winfo_screenwidth() - WINDOW_W - 60)
        self._pos = [x, 80]

        self.folded = False
        self.live = False
        self._photo = None
        self._last_caption_seq = 0
        self._play_seq = 0     # 字幕播放的世代号：换新回复就把旧的播放作废
        self._slot_btn = None  # 输入区里两个 embed 图元的 id（复用，不重建）
        self._slot_entry = None
        self._pill_photo = None   # 胶囊底的 PhotoImage，必须留引用
        self._send_photo = None   # 发送钮的 PhotoImage，同上
        self._session_id = ''     # 当前会话 id（由 _track_session 定期问后端）
        self._running = False     # 这个会话是不是正在生成（按钮据此切换成停止）
        self._stop = threading.Event()
        self._drag = None

        # ── 标题栏（Canvas：渐变底 + 白字 + 白按钮）──
        self.title_canvas = tk.Canvas(self.root, height=TITLE_H, width=WINDOW_W,
                                      highlightthickness=0, bd=0,
                                      bg=C_TOP, cursor='arrow')
        self.title_canvas.pack(fill=tk.X, side=tk.TOP)
        self.title_canvas.create_text(
            12, TITLE_H / 2, text='feel1.0', anchor='w',
            fill=C_FG, font=self._font_title, tags=('title',))

        # 按钮从右往左排：关闭 / 最小化 / 收起（都是 Canvas 图元）
        # 收起钮的标记是**画出来的单线折角**，不用字符：︿ / ︾ 在 Segoe UI 里
        # 是 CJK 表现形，渲染出来是两杠或歪的，和旁边 ✕ ─ 不搭。
        self._btn_items = {}
        for name, glyph, cmd in (
            ('close', '✕', self._close),
            ('min', '─', self._minimize),
            ('fold', None, self.toggle_fold),
        ):
            self._btn_items[name] = self._make_button(name, glyph, cmd)

        self.title_canvas.bind('<Button-1>', self._drag_start)
        self.title_canvas.bind('<B1-Motion>', self._drag_move)

        # ── 字幕（先 pack 到底部，保证它永远贴底、不被画面挤掉）──
        # Canvas 而不是 Label：渐变底得自己画。文字用 canvas text 图元。
        self.cap_canvas = tk.Canvas(self.root, height=self._caption_h,
                                    width=WINDOW_W, highlightthickness=0,
                                    bd=0, bg=C_BOTTOM)
        self.cap_canvas.pack(fill=tk.X, side=tk.BOTTOM)
        self.cap_text = self.cap_canvas.create_text(
            CAPTION_PAD_X, CAPTION_PAD_Y, text='', anchor='nw',
            width=WINDOW_W - CAPTION_PAD_X * 2,
            fill=C_FG, font=self._font_cap, justify='left')
        # 量文字高度专用：离屏放一条，量完就清空
        self.cap_probe = self.cap_canvas.create_text(
            CAPTION_PAD_X, CAPTION_PAD_Y, text='', anchor='nw',
            width=WINDOW_W - CAPTION_PAD_X * 2,
            fill=C_FG, font=self._font_cap, justify='left', state='hidden')

        # ── 画面（固定高度，窗口变高变矮只发生在折叠时）──
        self.frame_bg = tk.Frame(self.root, bg=C_IMG_BG, height=FRAME_H,
                                 highlightthickness=0, bd=0)
        self.frame_bg.pack(fill=tk.X, side=tk.TOP, padx=0, pady=0)
        self.frame_bg.pack_propagate(False)

        self.canvas = tk.Canvas(self.frame_bg, bg=C_IMG_BG,
                                highlightthickness=0, bd=0,
                                width=WINDOW_W, height=FRAME_H)
        self.canvas.pack(fill=tk.BOTH, expand=True)

        self.empty_label = tk.Label(self.frame_bg, text='📷  等待画面…',
                                    bg=C_IMG_BG, fg=C_HINT_FG,
                                    font=self._font_cap.copy())
        self.empty_label.place(relx=0.5, rely=0.5, anchor='center')

        # ── 输入框（画面下面、字幕上面）：浅灰胶囊 + 深灰圆发送钮 ──
        # 发出去的内容一律走 /feel/say → sessionController.prompt(mode:'steer')，
        # 是**插话**不是排队：直接进当前上下文，和用户自己打字同优先级。
        #
        # 胶囊底用 Canvas 画（Frame 做不出圆角），Entry 再用 create_window
        # 嵌进去 —— 这样输入区是圆角浅灰条，不是一条横贯的白带。
        # 四周露出来的底色跟字幕条顶部一个色，视觉上连着。
        self.input_wrap = tk.Frame(self.root, bg=C_CAP_TOP, height=INPUT_H,
                                   highlightthickness=0, bd=0)
        self.input_wrap.pack(fill=tk.X, side=tk.TOP)
        self.input_wrap.pack_propagate(False)

        self.input_canvas = tk.Canvas(self.input_wrap, bg=C_CAP_TOP,
                                      highlightthickness=0, bd=0)
        self.input_canvas.pack(fill=tk.BOTH, expand=True, padx=INPUT_PAD_X,
                               pady=INPUT_PAD_Y)

        # 用 Text 而不是 Entry：Entry 装不下换行，回车只能当发送键。
        # Text 里回车就是普通换行，框的高度由 create_window 固定，
        # 内容多了自己滚，不会把框撑高（用户要求：换行但框不变形）。
        self.entry = tk.Text(self.input_canvas, bg=INPUT_BG, fg=INPUT_FG,
                             insertbackground=INPUT_FG, relief='flat', bd=0,
                             font=self._font_cap, highlightthickness=0,
                             wrap='word', undo=True, height=1, width=1,
                             padx=0, pady=0, spacing1=0, spacing3=0)
        # 回车保持换行（默认行为，不绑 _send）；Ctrl+回车才是发送。
        self.entry.bind('<Control-Return>', self._send)
        self.entry.bind('<Control-KP_Enter>', self._send)
        # 内容超出框高：框不变形，靠滚轮上下翻（用户要求）
        self.entry.bind('<MouseWheel>', self._on_wheel)
        self.entry.bind('<Button-4>', self._on_wheel)   # Linux 上滚
        self.entry.bind('<Button-5>', self._on_wheel)   # Linux 下滚
        # 光标动一下就跟着滚到可见处（打完回车视线在最后一行）
        self.entry.bind('<KeyRelease>', self._scroll_to_cursor)

        self.send_canvas = tk.Canvas(self.input_canvas, width=SEND_SIZE,
                                     height=SEND_SIZE, bg=INPUT_BG,
                                     highlightthickness=0, bd=0,
                                     cursor='hand2')
        self._draw_send_button()
        self.send_canvas.bind('<Button-1>', self._send)

        self._layout_input()
        # 首次 Configure 之前 Canvas 高度还是 1，量不到就把绘制推后一拍；
        # 之后每次 Configure 都会重画，缩放也不会错位。
        self.root.after(10, self._layout_input)
        self.input_canvas.bind('<Configure>', lambda _e: self._layout_input())

        self.root.protocol('WM_DELETE_WINDOW', self._close)

        self._apply_size()
        # 渐变要等窗口真的有了尺寸再画
        self.root.after(30, self._paint_gradient)

    def _layout_input(self):
        """按当前宽度重画胶囊底，并把 Entry / 发送钮摆到上面。

        宽度会随窗口缩放变，所以每次 Configure 都重画。
        图元 id 缓存下来复用 —— 每次都 create_window 会越堆越多空图元。
        """
        c = self.input_canvas
        w = max(c.winfo_width(), 1)
        h = max(c.winfo_height(), 1)
        if w <= 4 or h <= 4:
            return

        # 胶囊底交给 Pillow 渲染（超采样 + 抗锯齿），Canvas 自己画的两个
        # 半圆拼矩形在接缝处能看出直边，圆角也不圆。
        pill = _pill_image(w, h, INPUT_BG, SS)
        if pill is not None:
            self._pill_photo = ImageTk.PhotoImage(pill)
            c.delete('pill')
            c.create_image(0, 0, image=self._pill_photo, anchor='nw',
                           tags=('pill',))
            c.tag_lower('pill')
        else:
            # Pillow 出问题时退回老办法，至少不空白
            c.delete('pill')
            c.create_oval(0, 0, h, h, fill=INPUT_BG, outline='', tags=('pill',))
            c.create_oval(w - h, 0, w, h, fill=INPUT_BG, outline='',
                          tags=('pill',))
            c.create_rectangle(h / 2, 0, w - h / 2, h, fill=INPUT_BG,
                               outline='', tags=('pill',))
            c.tag_lower('pill')

        btn_x = w - SEND_SIZE - 7
        btn_y = (h - SEND_SIZE) / 2
        entry_w = max(int(btn_x - INPUT_INSET - 6), 10)

        if self._slot_btn is None:
            self._slot_btn = c.create_window(
                btn_x, btn_y, anchor='nw', window=self.send_canvas,
                width=SEND_SIZE, height=SEND_SIZE)
            self._slot_entry = c.create_window(
                INPUT_INSET, 0, anchor='nw', window=self.entry,
                width=entry_w, height=h)
        else:
            c.coords(self._slot_btn, btn_x, btn_y)
            c.coords(self._slot_entry, INPUT_INSET, 0)
            c.itemconfig(self._slot_entry, width=entry_w, height=h)
        c.tag_raise(self._slot_btn)
        c.tag_raise(self._slot_entry)

    # ---------- 输入框 / 发送 / 停止 ----------
    def _draw_send_button(self, hover=False):
        """按钮按状态画：空闲是「圆 + 上箭头」，生成中是「圆包方」。

        状态由 _poll_running() 每 1 秒问后端 /feel/state 得到，
        running 时点它 = 停止（sessionController.cancel）。
        """
        self.send_canvas.delete('all')
        busy = self._running
        bg = SEND_BG_HOVER if hover else SEND_BG

        if busy:
            img = _stop_image(SEND_SIZE, bg, SEND_FG, SS)
        else:
            img = _send_image(SEND_SIZE, bg, SEND_FG, SS)

        if img is None:
            # 兜底：手画一个，总比空着强
            c = self.send_canvas
            if busy:
                c.create_rectangle(2, 2, SEND_SIZE - 2, SEND_SIZE - 2,
                                   fill=bg, outline='')
                c.create_rectangle(SEND_SIZE * 0.32, SEND_SIZE * 0.32,
                                   SEND_SIZE * 0.68, SEND_SIZE * 0.68,
                                   fill=SEND_FG, outline='')
            else:
                c.create_oval(0, 0, SEND_SIZE, SEND_SIZE, fill=bg, outline='')
                c.create_line(SEND_SIZE / 2, SEND_SIZE - 7,
                              SEND_SIZE / 2, 7, fill=SEND_FG, width=2,
                              capstyle='round')
                c.create_line(SEND_SIZE / 2, 7, SEND_SIZE / 2 - 4, 11,
                              fill=SEND_FG, width=2, capstyle='round')
                c.create_line(SEND_SIZE / 2, 7, SEND_SIZE / 2 + 4, 11,
                              fill=SEND_FG, width=2, capstyle='round')
        else:
            self._send_photo = ImageTk.PhotoImage(img)
            self.send_canvas.create_image(0, 0, image=self._send_photo,
                                          anchor='nw')
        self.send_canvas.bind('<Enter>',
                              lambda _e: self._draw_send_button(True))
        self.send_canvas.bind('<Leave>',
                              lambda _e: self._draw_send_button(False))

    def _set_running(self, running):
        """生成状态变了就重画按钮（发送 ↔ 停止）。"""
        if self._running == running:
            return
        self._running = running
        self._draw_send_button()

    def _poll_running(self):
        """每秒问一次后端：这个会话是不是正在生成。

        官方接口是 sessionController.state({sessionId})，后端包装成 /feel/state。
        """
        def loop():
            while not self._stop.is_set():
                try:
                    url = BASE.rstrip('/') + '/state'
                    if self._session_id != '':
                        url += '?sessionId=' + urllib.parse.quote(self._session_id)
                    with urllib.request.urlopen(url, timeout=3) as r:
                        data = json.loads(r.read().decode('utf-8'))
                    self.root.after(0, lambda d=data: self._set_running(
                        d.get('running') is True))
                except Exception:
                    pass
                self._stop.wait(1.0)

        threading.Thread(target=loop, daemon=True).start()

    def _stop_generation(self):
        """点停止：调后端 /feel/stop → sessionController.cancel。"""
        def work():
            try:
                payload = {}
                if self._session_id != '':
                    payload['sessionId'] = self._session_id
                body = json.dumps(payload).encode('utf-8')
                req = urllib.request.Request(
                    BASE.rstrip('/') + '/stop', data=body, method='POST',
                    headers={'content-type': 'application/json'})
                with urllib.request.urlopen(req, timeout=8) as r:
                    r.read()
            except Exception:
                pass
            # 停完立刻复查一次状态，按钮马上回到发送
            self.root.after(300, self._refresh_running_once)

        threading.Thread(target=work, daemon=True).start()

    def _refresh_running_once(self):
        try:
            url = BASE.rstrip('/') + '/state'
            if self._session_id != '':
                url += '?sessionId=' + urllib.parse.quote(self._session_id)
            with urllib.request.urlopen(url, timeout=3) as r:
                data = json.loads(r.read().decode('utf-8'))
            self._set_running(data.get('running') is True)
        except Exception:
            self._set_running(False)

    def _on_wheel(self, event):
        """输入框里的滚轮：翻文字，不从窗口上滑过去。

        框是固定高度的，行数多了就只在这里面滚 —— 窗口和胶囊都不变形。
        """
        try:
            if getattr(event, 'num', None) == 4:
                self.entry.yview_scroll(-1, 'units')
            elif getattr(event, 'num', None) == 5:
                self.entry.yview_scroll(1, 'units')
            else:
                # Windows/macOS：delta 正负决定方向，120 是一格
                step = -1 if event.delta > 0 else 1
                self.entry.yview_scroll(step, 'units')
        except Exception:
            pass
        return 'break'

    def _scroll_to_cursor(self, _event=None):
        """让光标所在行留在可视范围内 —— 否则打满一屏后看不见自己在写什么。"""
        try:
            self.entry.see('insert')
        except Exception:
            pass

    def _send(self, _event=None):
        """点按钮 / Ctrl+回车。

        生成中 → 停止；空闲 → 插话发送（steer，不排队）。
        """
        if self._running:
            self._stop_generation()
            return 'break'
        text = self._entry_text().strip()
        if text == '':
            return 'break'
        self.entry.delete('1.0', tk.END)
        # 网络放到后台线程（_post_say 内部自己开线程），否则卡住界面
        self._post_say(text)
        return 'break'

    def _entry_text(self):
        """取输入框全部文字。Text 的 get 不带参数会抛错，得给范围。"""
        return self.entry.get('1.0', 'end-1c')

    def _post_say(self, text):
        """把输入框的字送到「用户此刻正在看的那个对话」。

        关键：**发送前实时问一次**当前会话，不能用缓存的 self._session_id ——
        那个值只在启动时取一次，用户切换对话后它不会跟着变，于是消息永远
        发到同一个旧会话里（就是「固定某一个窗口」这个 bug）。

        先问 /mode 不带参数（后端会给出「最近活跃 / 正在看」的会话），
        问不到就不带 sessionId，让后端自己决定。
        """
        def work():
            try:
                sid = self._ask_current_session()
                payload = {'text': text}
                if sid != '':
                    payload['sessionId'] = sid
                body = json.dumps(payload).encode('utf-8')
                req = urllib.request.Request(
                    BASE.rstrip('/') + '/say', data=body, method='POST',
                    headers={'content-type': 'application/json'})
                with urllib.request.urlopen(req, timeout=8) as r:
                    ok = r.status == 200
                    raw = r.read()
                # 后端会回 sessionId，更新缓存（只用于显示/停止，不用于路由）
                if ok and raw:
                    try:
                        data = json.loads(raw.decode('utf-8'))
                        if data.get('sessionId'):
                            self._session_id = str(data['sessionId'])
                    except Exception:
                        pass
            except Exception:
                ok = False
            if not ok:
                # 发失败就把字还回输入框，别让人白打一遍
                self.root.after(0, lambda: self._restore(text))

        threading.Thread(target=work, daemon=True).start()

    def _ask_current_session(self):
        """实时问后端：现在该发到哪个会话。

        /mode 不带参数时，后端返回「最近活跃 / 正在看的会话」（不是固定某一个）。
        问不到就返回空串，由后端自己兜底。
        """
        try:
            url = BASE.rstrip('/') + '/mode'
            with urllib.request.urlopen(url, timeout=3) as r:
                data = json.loads(r.read().decode('utf-8'))
            return str(data.get('sessionId') or '')
        except Exception:
            return ''

    def _track_session(self):
        """定期刷新当前会话 id（只用于「停止」按钮和状态查询，不用于决定发去哪）。

        发送时每次都重新问，所以这里慢一点也没关系。
        """
        def loop():
            while not self._stop.is_set():
                sid = self._ask_current_session()
                if sid != '':
                    self._session_id = sid
                self._stop.wait(3.0)

        threading.Thread(target=loop, daemon=True).start()

    def _restore(self, text):
        if self._entry_text().strip() == '':
            self.entry.insert('1.0', text)

    # ---------- 尺寸与渐变 ----------
    def _window_h(self):
        # 输入框只在展开时出现：收起就该只剩一条窄条，不该还挂着输入行
        return (TITLE_H + (0 if self.folded else FRAME_H + INPUT_H)
                + self._caption_h)

    def _apply_size(self):
        self.root.geometry('%dx%d+%d+%d' % (WINDOW_W, self._window_h(),
                                            self._pos[0], self._pos[1]))

    def _paint_gradient(self):
        """两种画法，看是否收起：

        收起（只有标题栏 + 字幕条，中间没有画面）：
            整窗还是一条**连续**的渐变 —— 两段共用同一个分母（窗口高度），
            标题栏画 0→TITLE_H，字幕条画它下面那一段，拼起来是一条。

        展开（中间隔着画面 + 输入框）：
            标题栏、字幕条各自**独立**渐变，各自从自己的顶到底走完一程。
            两段起点比收起时更深一点，免得画面上下两块太亮的蓝抢注意力。
            中间被画面隔开，本来就接不上，硬接反而在画面上下露出两截深色。

        输入框不参与渐变（它是浅灰的实底），所以收起时窗口高度里也不算它。
        一格一格的矩形，不是 line：line 的 (0,y)-(W,y+1) 是**斜线**，
        逐行只盖住左半边，右半边会露出画布底色，看着就是一条横线。
        """
        try:
            if self.folded:
                total = max(self._window_h(), 1)
                self._fill_grad(self.title_canvas, 0, TITLE_H,
                                0, total, C_TOP, C_BOTTOM)
                self._fill_grad(self.cap_canvas, 0, self._caption_h,
                                TITLE_H, total, C_TOP, C_BOTTOM)
            else:
                self._fill_grad(self.title_canvas, 0, TITLE_H,
                                0, TITLE_H, C_TOP_DEEP, C_TOP_END)
                self._fill_grad(self.cap_canvas, 0, self._caption_h,
                                0, self._caption_h, C_CAP_TOP, C_CAP_END)

            # 文字/按钮要浮在渐变上面
            self.title_canvas.tag_raise('title')
            for items in self._btn_items.values():
                for item in items:
                    self.title_canvas.tag_raise(item)
            self.cap_canvas.tag_raise(self.cap_text)
            self.cap_canvas.tag_raise(self.cap_probe)
        except Exception:
            pass

    def _fill_grad(self, canvas, y0, y1, offset, total, c_top, c_bottom):
        """在 canvas 的 [y0,y1) 区间铺渐变。

        offset/total：这段在整条渐变里的位置（收起时用得上）。
        c_top/c_bottom：这条渐变自己的起止色。
        """
        canvas.delete('grad')
        for y in range(y0, y1):
            t = (offset + (y - y0)) / float(total)
            canvas.create_rectangle(
                0, y, WINDOW_W, y + 1, fill=_blend(c_top, c_bottom, t),
                outline='', tags=('grad',))
        canvas.tag_lower('grad')

    # ---------- 标题栏按钮 ----------
    def _make_button(self, name, glyph, command):
        """画一个按钮：白色 glyph + 一块透明热区，悬停时反白。

        glyph 为 None 时画「单线折角」（收起钮用）——展开/收起都只是把
        折角翻个面，笔形完全一样，看起来是一个东西在转，不是两个字符。
        """
        c = self.title_canvas
        # 从右往左：关闭在最右
        order = {'close': 0, 'min': 1, 'fold': 2}[name]
        cx = WINDOW_W - 20 - order * 30
        cy = TITLE_H / 2
        rect = c.create_rectangle(cx - 13, cy - 9, cx + 13, cy + 9,
                                  fill='', outline='', tags=('btn', name))
        if glyph is None:
            # 收起钮：Pillow 渲染的单线折角，展开/收起只是翻个面
            img = _chevron_image(FOLD_ICON, C_FG, down=False)
            if img is not None:
                self._fold_up = ImageTk.PhotoImage(img)
                self._fold_down = ImageTk.PhotoImage(
                    _chevron_image(FOLD_ICON, C_FG, down=True) or img)
                text = c.create_image(cx, cy, image=self._fold_up,
                                      tags=('btn', name))
            else:
                text = c.create_line(
                    cx - 4, cy + 2.5, cx, cy - 3.5, cx + 4, cy + 2.5,
                    fill=C_FG, width=1.6, capstyle='round', joinstyle='round',
                    tags=('btn', name))
        else:
            text = c.create_text(cx, cy, text=glyph, fill=C_FG,
                                 font=self._font_title, tags=('btn', name))

        def click(_e):
            command()
            return 'break'

        c.tag_bind(name, '<Button-1>', click)
        c.tag_bind(name, '<Enter>', lambda _e: self._hover(name, True))
        c.tag_bind(name, '<Leave>', lambda _e: self._hover(name, False))
        return (rect, text)

    def _flip_fold_button(self):
        """把收起钮的折角翻个面：展开时朝上（︿），收起时朝下（︾）。

        用的是同一张图的两个朝向，笔形、粗细、端点完全一致 ——
        看着是一个东西在翻，不是换了两个字符。
        """
        rect, item = self._btn_items['fold']
        c = self.title_canvas
        if c.type(item) != 'image':
            # 兜底分支（Canvas 线条）：只改三个点的 y
            cx = WINDOW_W - 20 - 2 * 30
            cy = TITLE_H / 2
            if self.folded:
                c.coords(item, cx - 4, cy - 2.5, cx, cy + 3.5, cx + 4, cy - 2.5)
            else:
                c.coords(item, cx - 4, cy + 2.5, cx, cy - 3.5, cx + 4, cy + 2.5)
            return
        try:
            c.itemconfig(item, image=self._fold_down if self.folded
                         else self._fold_up)
        except Exception:
            pass

    def _hover(self, name, on):
        rect, text = self._btn_items[name]
        c = self.title_canvas
        try:
            c.itemconfig(rect, fill='#ffffff' if on else '')
            if c.type(text) == 'line':
                c.itemconfig(text, fill=C_BTN_HOVER_FG if on else C_FG)
            else:
                c.itemconfig(text, fill=C_BTN_HOVER_FG if on else C_FG)
        except Exception:
            pass

    # ---------- 拖动 / 最小化 / 关闭 ----------
    def _drag_start(self, event):
        # 点在按钮上就别拖窗（按钮自己会处理）
        tags = self.title_canvas.gettags('current')
        if 'btn' in tags:
            self._drag = None
            return
        self._drag = (event.x_root - self.root.winfo_x(),
                      event.y_root - self.root.winfo_y())

    def _drag_move(self, event):
        if self._drag is None:
            return
        x = event.x_root - self._drag[0]
        y = event.y_root - self._drag[1]
        self._pos = [x, y]
        self.root.geometry('+%d+%d' % (x, y))

    def _minimize(self):
        try:
            import ctypes
            ctypes.windll.user32.ShowWindow(_hwnd(self.root), 6)  # SW_MINIMIZE
        except Exception:
            pass

    def _close(self):
        self._stop.set()
        self.root.destroy()

    # ---------- 字幕：固定两排，放不下就分页轮播 ----------
    def _measure(self, text):
        """一段文字在字幕区里占多高（像素）。"""
        self.cap_canvas.itemconfig(self.cap_probe, text=text, state='normal')
        box = self.cap_canvas.bbox(self.cap_probe)
        self.cap_canvas.itemconfig(self.cap_probe, text='', state='hidden')
        return 0 if box is None else box[3] - box[1]

    def _caption_room(self):
        return self._caption_h - CAPTION_PAD_Y

    def _set_caption_text(self, text):
        self.cap_canvas.itemconfig(self.cap_text, text=text)

    def _set_caption(self, text):
        """收到一条新回复：从头开始播。

        同一条回复（seq 没变）不会重复调这里；一有新的就打断当前播放，
        立刻从第一页开始 —— 旧话说一半就该让位给新的。
        """
        self._play_seq += 1
        token = self._play_seq
        value = (text or '').strip()
        if value == '':
            self._set_caption_text('')
            return
        self._play_pages(self._paginate(value), token)

    def _paginate(self, text):
        """按可视区把文字切成若干页（每页最多 CAPTION_LINES 行）。

        切点优先落在标点/换行后，找不到再硬切 —— 免得一行字从中间断开。
        """
        pages = []
        rest = re.sub(r'[ \t]+', ' ', text).strip()
        room = self._caption_room()
        guard = 0
        while rest and guard < 500:
            guard += 1
            if self._measure(rest) <= room:
                pages.append(rest)
                break
            # 二分找「这一页最多能放多少字」
            low, high = 1, len(rest)
            while low < high:
                mid = (low + high + 1) // 2
                if self._measure(rest[:mid]) <= room:
                    low = mid
                else:
                    high = mid - 1
            cut = max(1, low)
            # 往回找标点，让这一页读起来是完整句子
            window = max(1, cut // 3)
            for i in range(cut, max(0, cut - window), -1):
                if rest[i - 1] in '，。！？；、,.;!?…—）)」』”"':
                    cut = i
                    break
            page = rest[:cut].strip()
            rest = rest[cut:].strip()
            if page == '':
                page, rest = rest[:cut], rest[cut:]
            pages.append(page)
        return pages

    def _page_ms(self, page):
        """这一页该停多久：按阅读速度算，夹在最短/最长之间。"""
        chars = len(page.strip())
        ms = int(chars / CAPTION_CPS * 1000)
        return max(CAPTION_MIN_MS, min(CAPTION_MAX_MS, ms))

    def _play_pages(self, pages, token):
        """逐页显示：亮 → 停够 → 清空 → 下一页；最后一页停着不动。"""
        if token != self._play_seq:
            return
        if not pages:
            self._set_caption_text('')
            return
        page = pages[0]
        self._set_caption_text(page)
        if len(pages) == 1:
            return   # 只有一页：停在这，不再动

        def clear():
            if token != self._play_seq:
                return
            # 先清空一下再出下一页，读起来有断句感
            self._set_caption_text('')
            self.root.after(CAPTION_BLANK_MS, next_page)

        def next_page():
            if token != self._play_seq:
                return
            self._play_pages(pages[1:], token)

        self.root.after(self._page_ms(page), clear)

    # ---------- 显示线程：读 MJPEG 流（服务器推，一次连接持续到断开） ----------
    def _stream_loop(self):
        while not self._stop.is_set():
            got_frame = False
            try:
                # urllib 对 multipart 流：一个连接读到底，边界由内容解析
                # 超时 3 秒：摄像头关掉后不再出帧，read 会一直阻塞，靠这个超时跳出去切 whale
                with urllib.request.urlopen(MJPEG, timeout=3) as r:
                    buf = b''
                    last_at = time.time()
                    while not self._stop.is_set():
                        chunk = r.read(4096)
                        if not chunk:
                            break
                        last_at = time.time()
                        buf += chunk
                        # 从缓冲里提取所有完整 JPEG（FFD8 ... FFD9）
                        while True:
                            start = buf.find(b'\xff\xd8')
                            end = buf.find(b'\xff\xd9', start + 2)
                            if start < 0 or end < 0:
                                break
                            jpeg = buf[start:end + 2]
                            buf = buf[end + 2:]
                            got_frame = True
                            self._show(jpeg)
                        # 摄像头关了：连接还在但不再有新帧 → 主动断开，去显示 whale
                        if time.time() - last_at > 2.0:
                            break
            except Exception:
                pass
            # 没拿到任何新帧 = 摄像头关了 / 采集没跑 / 重启中 → 显示 whale
            if not got_frame:
                self.live = False
                self._show_whale()
            self._stop.wait(1.0)

    def _show(self, jpeg):
        try:
            img = Image.open(BytesIO(jpeg)).convert('RGB')
            self.root.after(0, self._draw, img)
        except Exception:
            pass

    def _show_whale(self):
        try:
            with open(WHALE, 'rb') as f:
                img = Image.open(BytesIO(f.read())).convert('RGB')
            self.root.after(0, self._draw, img)
        except Exception:
            pass

    # ---------- 主线程：画 ----------
    def _draw(self, img):
        try:
            fh = max(self.frame_bg.winfo_height(), 1)
            fw = max(self.frame_bg.winfo_width(), 1)
            if fw > 4 and fh > 4:
                # 铺满宽度，高度多出来的部分**从顶部裁掉**：
                # 人像/玩偶的主体在上半部分，居中裁会把脑袋切了。
                scale = max(fw / img.width, fh / img.height)
                img = img.resize((int(img.width * scale) + 1,
                                  int(img.height * scale) + 1))
                left = (img.width - fw) // 2 if img.width > fw else 0
                top = 0
                img = img.crop((left, top, left + fw, top + fh))
                self._photo = ImageTk.PhotoImage(img)
                self.canvas.delete('all')
                self.canvas.create_image(0, 0, image=self._photo, anchor='nw')
                if not self.live:
                    self.live = True
                    self.empty_label.place_forget()
        except Exception:
            pass

    # ---------- 字幕 ----------
    def _caption_loop(self):
        while not self._stop.is_set():
            if not BASE:
                self._stop.wait(2)
                continue
            try:
                with urllib.request.urlopen(BASE + '/latest-reply', timeout=2) as r:
                    data = json.loads(r.read().decode('utf-8'))
                if data and data.get('ok') is True:
                    seq = data.get('seq', 0)
                    if seq != self._last_caption_seq:
                        self._last_caption_seq = seq
                        text = str(data.get('text') or '')
                        self.root.after(0, lambda t=text: self._set_caption(t))
            except Exception:
                pass
            self._stop.wait(1.0)

    def toggle_fold(self, _=None):
        self.folded = not self.folded
        self._flip_fold_button()
        if self.folded:
            self.frame_bg.pack_forget()
            self.input_wrap.pack_forget()
        else:
            # 先让输入框回到 TOP 序列里，再把画面插到它前面 ——
            # before= 要求参照物已经 pack，所以顺序不能颠倒。
            self.input_wrap.pack(fill=tk.X, side=tk.TOP, before=self.cap_canvas)
            self.frame_bg.pack(fill=tk.X, side=tk.TOP, padx=0, pady=0,
                               before=self.input_wrap)
        self._apply_size()
        # 窗口矮了，渐变要按新高度重画，否则底部那段接不上
        self.root.after(20, self._paint_gradient)


def main():
    win = FloatingWindow()
    threading.Thread(target=win._stream_loop, daemon=True).start()
    threading.Thread(target=win._caption_loop, daemon=True).start()
    win._track_session()
    win._poll_running()
    # 无边框窗口要重新登记任务栏（否则最小化后找不回来）
    win.root.after(120, lambda: _taskbar(win.root))
    win.root.mainloop()


if __name__ == '__main__':
    main()
