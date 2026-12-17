/**
 * 观察模块：从原始帧里挑出「关键帧」。
 *
 * **关键帧判定完全在本地做**，一个 token 都不花：
 *   采集进程给出每帧的 32×32 灰度缩略图（camera 那边在 Python 里算，
 *   screen 那边在 Node 里从 RGB 裸帧算），这里只做纯像素统计：
 *
 *   1. 第一帧：没有参照物，直接是关键帧；
 *   2. 之后的每一帧，都跟**当前关键帧**算平均绝对差（MAE，0~255）；
 *   3. MAE ≥ threshold → 这一帧升为新的关键帧 → 交给 API 池去描述；
 *      后面的帧就跟这个新的关键帧比；
 *   4. MAE < threshold → 丢弃，继续跟同一个关键帧比。
 *
 * 只有第 3 步通过的那一帧才会发网络请求，其余全是本地计算。
 *
 * 另外还有两道保护：
 *   - **黑帧丢弃**：全黑 / 接近全黑的帧（采集进程启动、切换、抓屏失败时会出现），
 *     直接丢掉 —— 不参与差分、不更新关键帧、不发 API。否则它会成为一个
 *     「关键帧」，让后面正常的画面全都变成「变化」，甚至把黑屏描述给用户。
 *   - **静默兜底**：画面一直不动时，每 maxGapMs 也补一帧，
 *     保证时间线上留着「这段时间确实没变」这个事实。
 */

/** 缩略图边长。32×32 = 1024 个采样点，足够看出「换了个窗口」这种变化。 */
const THUMB = 32
/** 32×32 灰度缩略图的字节长度。 */
export const THUMB_BYTES = THUMB * THUMB

/** 判为黑帧的亮度上限（0~255 的平均值）。 */
const BLACK_MEAN = 8
/** 判为黑帧的标准差上限：全黑画面几乎没起伏，标准差接近 0。 */
const BLACK_STD = 3

/**
 * 把 RGBA / RGB 的像素降采样成 32×32 灰度。
 *
 * 按块取中心点：比求平均值快得多，对「变没变」这个判断足够。
 *
 * @param pixels  Uint8Array / Buffer，按 channels 排列
 * @param width
 * @param height
 * @param channels 3(RGB) 或 4(RGBA)
 * @returns {Uint8Array} 32×32 灰度，长度固定 1024
 */
export function downsampleGray(pixels, width, height, channels = 4) {
  const out = new Uint8Array(THUMB_BYTES)
  if (!(width > 0) || !(height > 0)) return out
  const stepX = width / THUMB
  const stepY = height / THUMB
  for (let ty = 0; ty < THUMB; ty += 1) {
    for (let tx = 0; tx < THUMB; tx += 1) {
      const sx = Math.min(width - 1, Math.floor((tx + 0.5) * stepX))
      const sy = Math.min(height - 1, Math.floor((ty + 0.5) * stepY))
      const at = (sy * width + sx) * channels
      const r = pixels[at] ?? 0
      const g = pixels[at + 1] ?? 0
      const b = pixels[at + 2] ?? 0
      out[ty * THUMB + tx] = Math.round((r * 299 + g * 587 + b * 114) / 1000)
    }
  }
  return out
}

/** 平均绝对差，0~255。越大越不同。 */
export function meanAbsDiff(a, b) {
  if (a.length !== b.length || a.length === 0) return 255
  let sum = 0
  for (let i = 0; i < a.length; i += 1) sum += Math.abs(a[i] - b[i])
  return sum / a.length
}

/**
 * 判断一帧灰度缩略图是不是黑帧（全黑 / 接近全黑）。
 *
 * 采集进程刚启动、切后端、抓屏失败时都会吐出纯黑帧。这类帧：
 *   · 没有任何画面信息，描述出来是浪费钱；
 *   · 一旦被当成关键帧，后面正常画面就全成了「变化」，会刷屏。
 *
 * @param thumb 32×32 灰度
 * @returns {boolean}
 */
export function isBlackFrame(thumb) {
  if (!(thumb instanceof Uint8Array) || thumb.length !== THUMB_BYTES) return true
  let sum = 0
  for (let i = 0; i < THUMB_BYTES; i += 1) sum += thumb[i]
  const mean = sum / THUMB_BYTES
  if (mean > BLACK_MEAN) return false
  let variance = 0
  for (let i = 0; i < THUMB_BYTES; i += 1) {
    const d = thumb[i] - mean
    variance += d * d
  }
  return Math.sqrt(variance / THUMB_BYTES) < BLACK_STD
}

/**
 * 造一个观察器。
 *
 * 判定规则（用户定义，别改）：
 *   · 第一帧 → 关键帧；
 *   · 每帧和**当前关键帧**比 32×32 灰度 MAE；
 *   · MAE ≥ threshold → 这帧成为新关键帧 → 发送；
 *   · 否则丢弃，继续跟同一个关键帧比。
 *
 * @param options.threshold   MAE 阈值。0~255，越大越省。默认 6。
 * @param options.maxGapMs    画面一直不动时，最多隔这么久补一帧。默认 30000ms。
 * @param options.blackFrames 连续多少帧是黑的就记一条警告（不掉线）。默认 30。
 */
export function createWatcher({
  threshold = 6,
  maxGapMs = 30_000,
  blackFrames = 30,
  log,
} = {}) {
  /** 上一次认定为关键帧的那张缩略图。null = 还没见过任何帧。 */
  let keyframe = null
  let lastKeyAt = 0
  let lastFrameAt = 0
  /** 连续黑帧计数（用于提示，不影响判定） */
  let blackRun = 0
  const stats = {
    framesSeen: 0,
    keyframes: 0,
    skipped: 0,
    forced: 0,
    black: 0,
    bad: 0,
    lastDiff: 0,
  }

  /**
   * 喂一帧进来。
   *
   * frame.thumb 必须是 32×32 灰度（由采集侧算好）；没有 thumb 的帧一律当坏帧丢弃 ——
   * 宁可不发，也不能拿「猜的」当差分依据。
   *
   * @returns {{isKeyframe: boolean, diff: number, reason: string, thumb: Uint8Array|null}}
   */
  function feed(frame) {
    const now = frame.at ?? Date.now()
    stats.framesSeen += 1
    lastFrameAt = now

    const thumb = frame.thumb
    if (!(thumb instanceof Uint8Array) || thumb.length !== THUMB_BYTES) {
      stats.bad += 1
      return { isKeyframe: false, diff: 0, reason: 'bad', thumb: null }
    }

    // ── 黑帧：直接丢，不参与差分、不更新关键帧 ──────────────────
    if (isBlackFrame(thumb)) {
      stats.black += 1
      blackRun += 1
      if (blackRun === blackFrames) {
        log?.warn?.(`连续 ${blackFrames} 帧是黑帧（采集进程可能没抓到画面）`)
      }
      return { isKeyframe: false, diff: 0, reason: 'black', thumb }
    }
    blackRun = 0

    // ── 第一帧：没有参照物，必然是关键帧 ────────────────────────
    if (keyframe === null) {
      keyframe = thumb
      lastKeyAt = now
      stats.keyframes += 1
      stats.lastDiff = 0
      return { isKeyframe: true, diff: 0, reason: 'first', thumb }
    }

    // ── 和「当前关键帧」比，差得够多就升级为新的关键帧 ──────────
    const diff = meanAbsDiff(thumb, keyframe)
    stats.lastDiff = diff

    if (diff >= threshold) {
      keyframe = thumb
      lastKeyAt = now
      stats.keyframes += 1
      return { isKeyframe: true, diff, reason: 'changed', thumb }
    }

    // ── 画面没变：静默太久才补一帧，保证时间线不断 ──────────────
    if (now - lastKeyAt >= maxGapMs) {
      keyframe = thumb
      lastKeyAt = now
      stats.keyframes += 1
      stats.forced += 1
      return { isKeyframe: true, diff, reason: 'maxgap', thumb }
    }

    stats.skipped += 1
    return { isKeyframe: false, diff, reason: 'same', thumb }
  }

  return {
    feed,
    stats: () => ({ ...stats, hasKeyframe: keyframe !== null }),
    reset: () => {
      keyframe = null
      lastKeyAt = 0
      lastFrameAt = 0
      blackRun = 0
    },
    lastFrameAgoMs: () => (lastFrameAt === 0 ? null : Date.now() - lastFrameAt),
    /** 当前关键帧的缩略图（调试用）。 */
    currentKeyframe: () => keyframe,
  }
}
