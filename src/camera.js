/**
 * 摄像头采集：把摄像头画面变成一帧一帧的 JPEG(base64)，格式和截图那条路完全一样。
 *
 * 适配所有机器，不假设 index 0 就是对的：
 *   1. **枚举**：逐个 index、逐个后端（DSHOW / MSMF / ANY）试着打开，
 *      真能读到一帧才算存在。很多机器上 index 0 是虚拟摄像头或被占用的，
 *      直接把 0 号当唯一选项会「打不开」。
 *   2. **挑选**：优先挑有名字的物理摄像头，跳过常见的虚拟设备
 *      （OBS Virtual Camera、ManyCam、Snap Camera 之类）。
 *   3. **报上去**：把找到的清单交给面板，用户可以自己选，而不是被动用默认值。
 *
 * 用 Python + OpenCV 而不是 PowerShell：Windows 上 PS 取摄像头要么走
 * Windows.Media.Capture（异步、难拿单帧），要么装第三方驱动。
 */
import { spawn } from 'node:child_process'

const CAMERA_SCRIPT = String.raw`
import base64, json, sys, time

def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

try:
    import cv2
except Exception as exc:
    emit({"error": "opencv-missing", "detail": str(exc)})
    sys.exit(2)

mode = sys.argv[1]
args = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}

BACKENDS = []
for name in ("CAP_DSHOW", "CAP_MSMF", "CAP_ANY"):
    value = getattr(cv2, name, None)
    if isinstance(value, int):
        BACKENDS.append((name, value))

def backend_name(cap):
    try:
        raw = int(cap.getBackendName()) if hasattr(cap, "getBackendName") else ""
    except Exception:
        raw = ""

def probe(index, backend, need_frame=True):
    """真打开并读一帧才算可用 —— 只 isOpened() 会误报虚拟设备。"""
    cap = cv2.VideoCapture(index, backend)
    if not cap.isOpened():
        cap.release()
        return None
    if need_frame:
        ok, frame = cap.read()
        if not ok or frame is None:
            cap.release()
            return None
        h, w = frame.shape[:2]
        info = {"width": int(w), "height": int(h)}
    else:
        info = {}
    try:
        raw = cap.getBackendName()
        info["backend"] = str(raw) if raw else ""
    except Exception:
        info["backend"] = ""
    cap.release()
    return info

# ---------- 枚举模式 ----------
if mode == "list":
    limit = int(args.get("maxIndex", 6))
    found = []
    seen = set()
    for index in range(limit):
        for name, value in BACKENDS:
            info = probe(index, value)
            if info is None:
                continue
            key = index
            if key in seen:
                break          # 同一个 index 换后端能开，说明是一个设备
            seen.add(key)
            merged = {"index": index, "backend": name, "width": info.get("width"), "height": info.get("height")}
            found.append(merged)
            break
    emit({"cameras": found})
    sys.exit(0)

# ---------- 采集模式 ----------
index = int(args.get("index", 0))
interval = float(args.get("intervalMs", 2000)) / 1000.0
width = int(args.get("width", 640))
quality = int(args.get("quality", 60))
backend_pref = args.get("backend", "auto")
# 悬浮窗的 MJPEG 分流端口（0 = 不开）。
# 帧分流：每一帧 cap.read() 后，① 画进 MJPEG 流（给窗口，视频丝滑）
# ② 原图照旧走 stdout 给插件（帧差→工蜂）。两份消费互不干扰。
mjpeg_port = int(args.get("mjpegPort", 0))

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

_mjpeg_jpeg = None          # 最新一帧的 JPEG 字节
_mjpeg_lock = threading.Lock()
_mjpeg_boundary = "feel-frame"

class _MjpegHandler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type",
                         "multipart/x-mixed-replace; boundary=" + _mjpeg_boundary)
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            while True:
                with _mjpeg_lock:
                    frame = _mjpeg_jpeg
                if frame is None:
                    time.sleep(0.05)
                    continue
                self.wio = self.wfile
                self.wfile.write(("--%s\r\n" % _mjpeg_boundary).encode())
                self.wfile.write(b"Content-Type: image/jpeg\r\n")
                self.wfile.write(("Content-Length: %d\r\n\r\n" % len(frame)).encode())
                self.wfile.write(frame)
                self.wfile.write(b"\r\n")
                time.sleep(0.03)   # ~30fps 推送上限
        except Exception:
            return

def _start_mjpeg(port):
    try:
        srv = ThreadingHTTPServer(("127.0.0.1", port), _MjpegHandler)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        return srv
    except Exception:
        return None

_mjpeg_srv = _start_mjpeg(mjpeg_port) if mjpeg_port else None
if _mjpeg_srv:
    emit({"ready": True, "mjpeg": mjpeg_port})

order = BACKENDS if backend_pref == "auto" else [b for b in BACKENDS if b[0] == backend_pref] or BACKENDS
cap = None
for name, value in order:
    candidate = cv2.VideoCapture(index, value)
    if candidate.isOpened():
        ok, _ = candidate.read()
        if ok:
            cap = candidate
            if _mjpeg_srv is None:
                emit({"ready": True, "index": index, "backend": name})
            break
    candidate.release()

if cap is None:
    emit({"error": "cannot-open", "index": index})
    sys.exit(3)

failures = 0
while True:
    ok, frame = cap.read()
    if not ok or frame is None:
        failures += 1
        if failures >= 5:
            emit({"error": "read-failed"})
            cap.release()
            sys.exit(4)
        time.sleep(0.3)
        continue
    failures = 0
    h, w = frame.shape[:2]
    if w > width:
        frame = cv2.resize(frame, (width, int(h * width / w)), interpolation=cv2.INTER_AREA)
    # 32×32 灰度缩略图：关键帧判定用（本地差分，不花 token）。
    # 在 OpenCV 里算，比在 Node 里解 JPEG 快得多，而且是真的像素。
    small = cv2.resize(frame, (32, 32), interpolation=cv2.INTER_AREA)
    gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
    thumb_hex = gray.tobytes().hex()
    ok, buf = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
    if not ok:
        continue
    # 分流 1：MJPEG 流（窗口的视频消费，同一帧的副本）
    if _mjpeg_srv is not None:
        with _mjpeg_lock:
            _mjpeg_jpeg = buf.tobytes()
    # 分流 2：stdout —— 一行 JSON：{w, h, t(缩略图 hex), f(JPEG base64)}
    #            以前是纯 base64，现在把缩略图一起带上，Node 侧不用再解图。
    hh, ww = frame.shape[:2]
    payload = {"w": int(ww), "h": int(hh), "t": thumb_hex,
               "f": base64.b64encode(buf.tobytes()).decode("ascii")}
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()
    time.sleep(interval)
`

/**
 * 候选解释器。
 *
 * 顺序：插件自带的便携运行时（用户点了「下载依赖」才有）→ 环境变量 → PATH。
 * 便携运行时排最前：它就是为「机器上没 Python / 没装 cv2」准备的，
 * 装好了就该优先用，不该被系统里某个缺 cv2 的解释器抢走。
 */
function pythonCandidates(bundled = '') {
  const list = []
  if (typeof bundled === 'string' && bundled !== '') list.push(bundled)
  for (const key of ['FEEL_PYTHON', 'PYTOOLS_PYTHON']) {
    const value = process.env[key]
    if (typeof value === 'string' && value.trim() !== '') list.push(value.trim())
  }
  list.push('python', 'python3', 'py')
  return [...new Set(list)]
}

/**
 * 跑一段一次性 Python（枚举摄像头用），拿到第一行 JSON 就返回。
 * 换解释器再试，因为「机器上有 python」不等于「那个 python 装了 cv2」。
 */
export function listCameras({ timeoutMs = 25_000, maxIndex = 6, bundled = '' } = {}) {
  const args = JSON.stringify({ maxIndex })
  return new Promise((resolve) => {
    const candidates = pythonCandidates(bundled)
    let attempt = 0
    let settled = false

    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }

    const tryNext = () => {
      if (settled) return
      const python = candidates[attempt]
      attempt += 1
      if (python === undefined) {
        finish({ ok: false, error: '找不到能跑 OpenCV 的 Python', cameras: [] })
        return
      }

      let buffer = ''
      let child
      try {
        child = spawn(python, ['-c', CAMERA_SCRIPT, 'list', args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      } catch {
        tryNext()
        return
      }

      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // 已经走了
        }
        tryNext()
      }, timeoutMs)

      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        buffer += chunk
        const newline = buffer.indexOf('\n')
        if (newline < 0) return
        const line = buffer.slice(0, newline).trim()
        clearTimeout(timer)
        try {
          const parsed = JSON.parse(line)
          if (Array.isArray(parsed.cameras)) {
            finish({
              ok: true,
              python,
              cameras: parsed.cameras.map((cam) => ({
                index: cam.index,
                backend: cam.backend ?? '',
                width: cam.width ?? null,
                height: cam.height ?? null,
                label: labelFor(cam),
              })),
            })
            return
          }
          if (parsed.error === 'opencv-missing') {
            // 这个解释器没装 cv2，换下一个
            tryNext()
            return
          }
          finish({ ok: false, error: parsed.detail ?? parsed.error ?? '未知错误', cameras: [] })
        } catch {
          finish({ ok: false, error: `解析失败：${line.slice(0, 120)}`, cameras: [] })
        }
      })

      child.on('error', () => {
        clearTimeout(timer)
        tryNext()
      })

      child.on('exit', () => {
        clearTimeout(timer)
        if (!settled) tryNext()
      })
    }

    tryNext()
  })
}

/** 给摄像头起一个给用户看的名字。设备真名要平台 API，这里用位置+分辨率说明。 */
function labelFor(cam) {
  const parts = [`摄像头 ${cam.index}`]
  if (cam.width && cam.height) parts.push(`${cam.width}×${cam.height}`)
  if (cam.backend) parts.push(cam.backend.replace(/^CAP_/, ''))
  return parts.join(' · ')
}

export function createCamera({
  index = 0,
  mjpegPort = 0,
  intervalMs = 2_000,
  width = 640,
  quality = 60,
  backend = 'auto',
  // 插件自带的便携 Python（用户点「下载依赖」后才有）；空串则退回系统 Python
  bundled = '',
  onFrame,
  onStatus,
  onError,
  log,
}) {
  let child = null
  let stopping = false
  let restartTimer = null
  let buffer = ''
  let ready = false
  let lastError = ''

  function launch(attempt = 0) {
    if (stopping) return
    const candidates = pythonCandidates(bundled)
    const python = candidates[attempt]
    if (python === undefined) {
      lastError = '找不到能跑 OpenCV 的 Python'
      onError?.(lastError)
      onStatus?.({ ready: false, error: lastError })
      return
    }

    buffer = ''
    ready = false
    const args = JSON.stringify({ index, intervalMs, width, quality, backend, mjpegPort })
    child = spawn(python, ['-c', CAMERA_SCRIPT, 'run', args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })

    child.stdout.setEncoding('ascii')
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      let at = buffer.indexOf('\n')
      while (at >= 0) {
        const line = buffer.slice(0, at).trim()
        buffer = buffer.slice(at + 1)
        at = buffer.indexOf('\n')
        if (line === '') continue
        // 子进程的行有两种：状态 JSON（有 error / ready 字段）和帧 JSON（{w,h,t,f}）。
        // 判据：带 ready / error 的当状态，带 f（base64 帧）的当帧。
        if (line.startsWith('{')) {
          let parsed
          try {
            parsed = JSON.parse(line)
          } catch {
            continue
          }
          if (parsed.error !== undefined || parsed.ready === true) {
            if (parsed.error) {
              lastError = describeCameraError(parsed)
              onError?.(lastError)
              onStatus?.({ ready: false, error: lastError })
            } else if (parsed.ready) {
              ready = true
              lastError = ''
              onStatus?.({ ready: true, index: parsed.index, backend: parsed.backend, mjpeg: parsed.mjpeg })
              log?.ok?.(`摄像头 ${parsed.index ?? index} 已就绪（${parsed.backend ?? 'mjpeg'}）`)
            }
            continue
          }
          // 帧：{w, h, t: 缩略图 hex, f: JPEG base64}
          if (ready && typeof parsed.f === 'string' && parsed.f.length > 200) {
            const thumb = typeof parsed.t === 'string' && parsed.t.length === 2048
              ? Uint8Array.from(Buffer.from(parsed.t, 'hex'))
              : null
            onFrame?.(parsed.f, {
              width: Number(parsed.w) || 0,
              height: Number(parsed.h) || 0,
              at: Date.now(),
              source: 'camera',
              thumb,
            })
          }
          continue
        }
        // 兼容老的纯 base64 行（旧版子进程）：没有 thumb，watcher 会当坏帧丢弃
        if (line.length > 200 && ready) onFrame(line, { at: Date.now(), source: 'camera', thumb: null })
      }
      if (buffer.length > 4_000_000) buffer = ''
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      const text = String(chunk).trim()
      if (text !== '') log?.warn?.(`摄像头子进程：${text.slice(0, 200)}`)
    })

    child.on('error', (error) => {
      lastError = String(error?.message ?? error)
      onError?.(lastError)
    })

    child.on('exit', (code) => {
      child = null
      ready = false
      if (stopping) return
      const next = attempt + 1
      if (code !== 0 && next < candidates.length) {
        log?.warn?.(`摄像头用 ${python} 起不来（code=${code}），换下一个解释器`)
        launch(next)
        return
      }
      log?.warn?.(`摄像头进程退出（code=${code}），3 秒后重启`)
      restartTimer = setTimeout(() => launch(0), 3_000)
      if (typeof restartTimer?.unref === 'function') restartTimer.unref()
    })
  }

  function describeCameraError(status) {
    if (status.error === 'opencv-missing') return '这个 Python 没装 opencv-python（pip install opencv-python）'
    if (status.error === 'cannot-open') return `打不开摄像头 ${status.index}（被别的程序占用，或者没有这个设备）`
    if (status.error === 'read-failed') return '摄像头读不到画面（可能被别的程序抢占了）'
    return `摄像头错误：${status.error}`
  }

  function start() {
    stopping = false
    if (child === null) launch(0)
  }

  function stop() {
    stopping = true
    if (restartTimer !== null) {
      clearTimeout(restartTimer)
      restartTimer = null
    }
    if (child !== null) {
      try {
        child.kill()
      } catch {
        // 已经走了
      }
      child = null
    }
    ready = false
  }

  return {
    start,
    stop,
    running: () => child !== null,
    ready: () => ready,
    status: () => ({ running: child !== null, ready, error: lastError, index, backend, bundled }),
  }
}
