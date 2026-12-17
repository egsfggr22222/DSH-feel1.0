/**
 * 屏幕录屏采集：常驻一个采集进程，连续往外吐 JPEG。
 *
 * 以前是「每 0.8 秒截一张快照」—— 一秒最多 1.25 帧，30 路工蜂永远用不满。
 * 现在改成**流式**：进程一直跑，帧从 stdout 二进制管道里连续出来，
 * Node 侧按 JPEG 的 SOI(FFD8) / EOI(FFD9) 边界切帧，切到一帧回调一次。
 *
 * 采集源按下面的顺序挑，前一个起不来就换下一个：
 *   1. ffmpeg + ddagrab   桌面复制 API（GPU 取帧，最省 CPU）
 *   2. ffmpeg + gdigrab   GDI 抓屏（Windows 通用）
 *   3. PowerShell         老路子，最后兜底（机器上没有 ffmpeg 时）
 *
 * 为什么用二进制管道而不是 base64 文本：
 *   一帧 1024 宽 JPEG 约 100KB，base64 后 133KB 的字符串还要逐字符解析；
 *   二进制直接 Buffer 拼接 + 找边界，快得多，也不会在管道里被换行截断。
 */
import { spawn } from 'node:child_process'

/** JPEG 边界 */
const SOI = Buffer.from([0xff, 0xd8])
const EOI = Buffer.from([0xff, 0xd9])
/** 32×32 灰度缩略图的边长与字节数（和 watcher 里的一致） */
const THUMB = 32
const THUMB_BYTES = THUMB * THUMB

/**
 * 屏幕录屏采集器。
 *
 * @param options.ffmpeg     ffmpeg 可执行文件路径（空串 = 没有，直接走 PowerShell）
 * @param options.fps        目标帧率（默认 10）
 * @param options.width      目标宽度（等比缩放，-1 表示按 ffmpeg 自己算）
 * @param options.quality    JPEG 质量 1~31（ffmpeg 的 -q:v，数字越小画质越好，默认 5）
 * @param options.scriptPath 兜底用的 capture.ps1 路径
 * @param options.onFrame    (base64, meta) => void   meta = { width, height, at, source }
 * @param options.onError    (message) => void
 */
export function createScreenStream({
  ffmpeg = '',
  fps = 10,
  width = 1024,
  quality = 5,
  scriptPath,
  intervalMs = 800,
  onFrame,
  onError,
  log,
} = {}) {
  let child = null
  let stopping = false
  let restartTimer = null
  let source = ''
  /** 当前用的采集后端：'ddagrab' | 'gdigrab' | 'powershell' */
  let backend = ''
  /** 二进制缓冲：不够一帧就继续收 */
  let buffer = Buffer.alloc(0)
  let frames = 0
  let startedAt = 0

  /**
   * 从原始像素缓冲里切出一帧。
   *
   * 帧长 = 宽 × 高 × 3，而宽高只有 ffmpeg 知道。用「宽度已知」这一点反推：
   * ffmpeg 的 scale 输出宽度 = width，高度按 -2 对齐（偶数）。
   * 这里用一个探索方式：先假定高度是偶数且在合理范围，找到能整除缓冲长度的组合。
   * 更稳的做法是让 ffmpeg 直接告诉我们 —— 用 `-f rawvideo` 时没有头信息，
   * 所以下面按「每帧字节数」= 已确定的宽 × 高 × 3 来切。
   */
  let frameBytes = 0
  let rawWidth = 0
  let rawHeight = 0
  /** JPEG 流缓冲（fd2） */
  let jpegBuffer = Buffer.alloc(0)
  /** 最近一张完整 JPEG（和裸像素帧按到达顺序配对） */
  let latestJpeg = null

  /** 从 JPEG 缓冲里取出**最后一张完整**的图（中间的旧图直接丢）。 */
  function takeLastJpeg() {
    let last = null
    for (;;) {
      const start = jpegBuffer.indexOf(SOI)
      if (start < 0) {
        jpegBuffer = Buffer.alloc(0)
        return last ?? latestJpeg
      }
      const end = jpegBuffer.indexOf(EOI, start + 2)
      if (end < 0) {
        jpegBuffer = jpegBuffer.subarray(start)
        return last ?? latestJpeg
      }
      last = Buffer.from(jpegBuffer.subarray(start, end + 2))
      jpegBuffer = jpegBuffer.subarray(end + 2)
    }
  }

  function drainRawFrames() {
    if (frameBytes === 0) {
      // 尺寸还没定：从 JPEG 那一路的 SOF 段里读（那是 ffmpeg 自己写的真实宽高）。
      // 绝不能拿「缓冲区长度 ÷ 宽度」去猜 —— 缓冲区里可能堆着半帧，猜出来是错的，
      // 结果每帧起点错位，比的是错位的像素，画面不动也会一直判成「变了」。
      if (latestJpeg === null) return
      const size = jpegSize(latestJpeg)
      if (size === null || !(size.width > 0) || !(size.height > 0)) return
      if (size.width !== width) {
        // JPEG 那一路也被缩放到 width 了，两者应当一致；不一致就按 JPEG 的来
        log?.warn?.(`屏幕采集：JPEG 宽度 ${size.width} 与期望 ${width} 不一致，按 JPEG 的算`)
      }
      rawWidth = size.width
      rawHeight = size.height
      frameBytes = rawWidth * rawHeight * 3
      log?.info?.(`屏幕采集：帧尺寸 ${rawWidth}×${rawHeight}（${frameBytes} 字节/帧）`)
      // 裸像素那一路从第 0 字节开始才是对齐的：此前收到的先丢掉
      buffer = Buffer.alloc(0)
      return
    }
    while (buffer.length >= frameBytes) {
      const frame = buffer.subarray(0, frameBytes)
      buffer = buffer.subarray(frameBytes)
      emitRawFrame(frame, rawWidth, rawHeight)
    }
  }

  /**
   * 从 JPEG 的 SOF 段里读宽高。
   *
   * 不引第三方解码库：SOF0/1/2 段里就是 2 字节高 + 2 字节宽（大端）。
   * 读不到就返回 null —— 坐标校验那边会用兜底尺寸。
   */
  function jpegSize(buf) {
    let i = 2
    while (i < buf.length - 9) {
      if (buf[i] !== 0xff) {
        i += 1
        continue
      }
      const marker = buf[i + 1]
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2
        continue
      }
      if (marker === 0xda) return null // 到了扫描数据，后面没有尺寸段了
      const len = (buf[i + 2] << 8) | buf[i + 3]
      // SOF0..SOF15，排除 DHT(C4) / JPG(C8) / DAC(CC)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const height = (buf[i + 5] << 8) | buf[i + 6]
        const width = (buf[i + 7] << 8) | buf[i + 8]
        return { width, height }
      }
      i += 2 + len
    }
    return null
  }

  /**
   * 一帧画面出炉：算出 32×32 灰度缩略图，连 JPEG 一起交给上层。
   *
   * 缩略图是**关键帧判定的唯一依据**（本地差分，不花 token），
   * 所以这里必须给真像素 —— 以前用 base64 的字节指纹冒充「像素」，
   * 结果几乎每帧都被判成变化，等于每张都发。
   */
  /**
   * 一帧画面出炉：交给上层。
   *
   * 关键：缩略图**必须来自真实像素**，不能拿 JPEG 字节凑。
   * 现在 ffmpeg 输出的是 rgb24 裸像素，这里按 32×32 块取平均灰度 ——
   * 画面不动时 MAE 就是 0，不会再「没动也判成变了」。
   *
   * @param rgb   宽度×高度×3 的裸像素
   * @param w
   * @param h
   */
  function emitRawFrame(rgb, w, h) {
    frames += 1
    const thumb = downsampleGray(rgb, w, h)
    // 同一帧的 JPEG 从另一路管道取（可能落后一两帧，用于工蜂描述足够）
    const jpeg = latestJpeg
    onFrame?.(jpeg === null ? null : jpeg.toString('base64'), {
      width: w,
      height: h,
      at: Date.now(),
      source: backend,
      thumb,
    })
  }

  /**
   * 把 rgb24 裸像素按 32×32 块取平均灰度。
   *
   * 块平均而不是取中心点：块平均对压缩噪声、鼠标抖动更稳，
   * 而且画面真的变了（换窗口、滚网页）时差异依然明显。
   */
  function downsampleGray(rgb, width, height) {
    const out = new Uint8Array(THUMB_BYTES)
    if (!(width > 0) || !(height > 0)) return out
    const bw = width / THUMB
    const bh = height / THUMB
    for (let ty = 0; ty < THUMB; ty += 1) {
      const y0 = Math.floor(ty * bh)
      const y1 = Math.min(height, Math.max(y0 + 1, Math.floor((ty + 1) * bh)))
      for (let tx = 0; tx < THUMB; tx += 1) {
        const x0 = Math.floor(tx * bw)
        const x1 = Math.min(width, Math.max(x0 + 1, Math.floor((tx + 1) * bw)))
        let sum = 0
        let n = 0
        for (let y = y0; y < y1; y += 1) {
          let at = (y * width + x0) * 3
          for (let x = x0; x < x1; x += 1) {
            // 灰度：0.299R + 0.587G + 0.114B（整数近似）
            sum += (rgb[at] * 77 + rgb[at + 1] * 150 + rgb[at + 2] * 29) >> 8
            at += 3
            n += 1
          }
        }
        out[ty * THUMB + tx] = n > 0 ? Math.round(sum / n) : 0
      }
    }
    return out
  }

  // ---- ffmpeg -------------------------------------------------------------

  /**
   * ffmpeg 参数：**同时输出两路**。
   *
   *   pipe:1  rawvideo  rgb24      → 只用来算 32×32 灰度缩略图（差分判定）
   *   pipe:2  mjpeg                → 发给工蜂的图（描述用）
   *
   * 为什么这么拆：JPEG 是压缩流，同一画面重新编码后字节也会有差异，
   * 拿它做「变没变」的判断等于在比压缩噪声 —— 画面静止也会天天判成「变了」。
   * 差分必须用裸像素（没动就是 0），而工蜂要的又是 JPEG，所以两路一起出。
   */
  /**
   * ffmpeg 参数：**两路输出，不做缩放**。
   *
   *   pipe:1  rawvideo  rgb24  → 只用来算 32×32 灰度缩略图（差分判定）
   *   pipe:2  mjpeg            → 发给工蜂的图（描述用）
   *
   * 分辨率就是屏幕原始分辨率，ffmpeg 自己知道，不需要我们传，也不缩放。
   */
  function ffmpegArgs(kind) {
    const input = kind === 'ddagrab'
      ? ['-f', 'lavfi', '-i', `ddagrab=0:framerate=${fps},hwdownload,format=bgra`]
      : ['-f', 'gdigrab', '-framerate', String(fps), '-i', 'desktop']
    return [
      '-hide_banner', '-loglevel', 'error',
      ...input,
      // 输出 1：裸像素（差分用），保持原始分辨率
      '-map', '0:v', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
      // 输出 2：JPEG（发给工蜂），同样原始分辨率
      '-map', '0:v', '-c:v', 'mjpeg', '-q:v', String(quality), '-f', 'image2pipe', 'pipe:2',
    ]
  }

  function launchFfmpeg(kind) {
    if (stopping) return
    backend = kind
    source = ffmpeg
    buffer = Buffer.alloc(0)
    jpegBuffer = Buffer.alloc(0)
    frameBytes = 0
    log?.info?.(`屏幕采集：ffmpeg ${kind} · ${fps}fps · ${width}px`)

    let alive = false
    const proc = spawn(ffmpeg, ffmpegArgs(kind), {
      // fd0 ignore, fd1 裸像素, fd2 JPEG, fd3 日志
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    child = proc

    proc.stdout.on('data', (chunk) => {
      alive = true
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
      // 管道里积太多说明下游跟不上：丢掉旧的，只处理最新的
      if (buffer.length > 16 * 1024 * 1024) buffer = buffer.subarray(buffer.length - 4 * 1024 * 1024)
      drainRawFrames()
    })

    // fd2：JPEG 流（工蜂用）。按 FFD8…FFD9 切片。
    // 尺寸也在这条流里定（SOF 段是 ffmpeg 写的真实宽高）。
    proc.stdio[2].on('data', (chunk) => {
      jpegBuffer = jpegBuffer.length === 0 ? chunk : Buffer.concat([jpegBuffer, chunk])
      if (jpegBuffer.length > 8 * 1024 * 1024) jpegBuffer = jpegBuffer.subarray(jpegBuffer.length - 2 * 1024 * 1024)
      latestJpeg = takeLastJpeg()
      // 尺寸定下来之后，把裸像素缓冲按帧长切齐
      drainRawFrames()
    })

    // fd3：ffmpeg 的 stderr
    proc.stdio[3].on('data', (chunk) => {
      const text = String(chunk).trim()
      if (text !== '') onError?.(`ffmpeg(${kind})：${text.slice(0, 300)}`)
    })

    proc.on('error', (error) => {
      onError?.(String(error?.message ?? error))
    })

    proc.on('exit', (code) => {
      child = null
      if (stopping) return
      // 一帧都没吐出来就退了：说明这个后端在这台机器上不可用，换下一个
      if (!alive) {
        log?.warn?.(`ffmpeg ${kind} 起不来（code=${code}），换下一个采集源`)
        nextBackend(kind)
        return
      }
      log?.warn?.(`ffmpeg ${kind} 退出（code=${code}），2 秒后重启`)
      restartTimer = setTimeout(() => launchFfmpeg(kind), 2_000)
      if (typeof restartTimer?.unref === 'function') restartTimer.unref()
    })
  }

  // ---- PowerShell 兜底 ----------------------------------------------------

  function launchPowershell() {
    if (stopping) return
    backend = 'powershell'
    source = scriptPath
    buffer = Buffer.alloc(0)
    log?.info?.(`屏幕采集：PowerShell 截图兜底（${intervalMs}ms 一张）`)

    const args = [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', scriptPath,
      '-IntervalMs', String(intervalMs),
      '-Width', String(width),
      '-Quality', '50',
    ]
    const proc = spawn('powershell.exe', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    child = proc

    // capture.ps1 吐的是 base64 文本，一行一帧
    let text = ''
    proc.stdout.setEncoding('ascii')
    proc.stdout.on('data', (chunk) => {
      text += chunk
      let index = text.indexOf('\n')
      while (index >= 0) {
        const line = text.slice(0, index).trim()
        text = text.slice(index + 1)
        if (line.length > 200) {
          frames += 1
          const raw = Buffer.from(line, 'base64')
          const size = jpegSize(raw) ?? { width: 0, height: 0 }
          const thumb = thumbFromJpeg(raw, size.width, size.height)
          onFrame?.(line, { ...size, at: Date.now(), source: backend, thumb })
        }
        index = text.indexOf('\n')
      }
      if (text.length > 4_000_000) text = ''
    })

    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (chunk) => {
      const t = String(chunk).trim()
      if (t !== '') onError?.(`截图进程：${t.slice(0, 300)}`)
    })

    proc.on('error', (error) => onError?.(String(error?.message ?? error)))

    proc.on('exit', (code) => {
      child = null
      if (stopping) return
      log?.warn?.(`截图进程退出（code=${code}），2 秒后重启`)
      restartTimer = setTimeout(launchPowershell, 2_000)
      if (typeof restartTimer?.unref === 'function') restartTimer.unref()
    })
  }

  /** 按 ddagrab → gdigrab → PowerShell 的顺序换后端。 */
  function nextBackend(from) {
    if (from === 'ddagrab') return launchFfmpeg('gdigrab')
    if (from === 'gdigrab') return launchPowershell()
    return launchPowershell()
  }

  function start() {
    stopping = false
    startedAt = Date.now()
    frames = 0
    if (child !== null) return
    if (ffmpeg !== '') launchFfmpeg('ddagrab')
    else launchPowershell()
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
  }

  return {
    start,
    stop,
    running: () => child !== null,
    status: () => ({
      running: child !== null,
      backend,
      source,
      fps,
      width,
      frames,
      uptimeSec: startedAt === 0 ? 0 : Math.round((Date.now() - startedAt) / 1000),
    }),
  }
}

export { SOI, EOI }
