/**
 * 一条通道 = 三个模块串起来。
 *
 *   原始帧 ──► 观察模块 ──► 关键帧 ──► API 池 ──► 时间戳描述 ──► 时间线 skill
 *   (采集)     (像素对比)               (并发 N)                  (2s 铺满 50 格)
 *
 * 刻意不经过 DSH：发出去的只有「一张图 + 一句要求」，
 * DSH 的 system prompt / skill / 工具表一个字都不带。
 *
 * 两条通道（屏幕 / 摄像头）各有一套完整的三个模块，互不干扰。
 */
import { createCamera } from './camera.js'
import { createCapture } from './capture.js'
import { createPool } from './pool.js'
import { createScreenStream } from './screen-stream.js'
import { createTimeline } from './timeline.js'
import { createWatcher } from './watcher.js'
import { clock } from './util.js'

/** 摄像头采集进程的 MJPEG 分流端口（悬浮窗视频流）。 */
const CAMERA_MJPEG_PORT = 8765

export const CHANNELS = {
  screen: {
    key: 'screen',
    skill: 'feel-screen',
    title: '屏幕',
    source: '录屏',
    what: '用户的屏幕',
    hint: '用户问「刚才我在屏幕上做了什么」「屏幕上是哪个界面」时读它。',
  },
  camera: {
    key: 'camera',
    skill: 'feel-camera',
    title: '摄像头',
    source: '摄像头',
    what: '摄像头拍到的画面',
    hint: '用户问「我现在的样子」「摄像头里是什么」时读它。',
  },
}

export function createChannel({
  channel,
  apiKey,
  baseUrl,
  model,
  concurrency,
  maxOutputTokens,
  watcherCfg,
  timelineCfg,
  files,
  srcCfg,
  log,
  onKeyframeDescription,
}) {
  let startedAt = 0
  let running = false
  /**
   * 工蜂是否开工（👀）。
   *
   * 和 running 分开：「采集在跑」不等于「要处理帧」。
   *   - 用户点 📷：running=true, sniffing=false → 只产帧、喂悬浮窗，不碰视觉 API
   *   - 用户点 👀：sniffing=true → 帧才进 watcher/pool，工蜂开始干活
   * 这样「只开摄像头看看画面」不会白烧 API。
   */
  let sniffing = false
  let lastError = ''
  let ticker = null

  /** 模块 3：时间戳 skill。 */
  const timeline = createTimeline({ file: files.timeline, ...timelineCfg, log })

  /** 模块 2：API 池。 */
  const pool = createPool({
    baseUrl,
    apiKey,
    model,
    concurrency,
    timeoutMs: srcCfg.requestTimeoutMs,
    maxOutputTokens: maxOutputTokens ?? srcCfg.maxOutputTokens,
    onResult: (result) => {
      // 模块 2 → 模块 3：这一帧就是「画面变了」的证据 —— 立刻开一格。
      // brief 长期留，detail 只留最近几条（timeline 内部自己收敛）。
      timeline.record(result.text, Date.now(), result.title ?? '', result.brief ?? '')
      // 有新关键帧 → 叫醒所有等画面的人（reason 一并传给观察者触发逻辑）
      onKeyframeDescription?.(result.text, channel.key, result.reason ?? '')
    },
    onError: (message) => {
      lastError = message
      log?.warn?.(`【${channel.title}】API 池：${message.slice(0, 140)}`)
    },
    log,
  })

  /** 模块 1：观察模块。 */
  const watcher = createWatcher({ ...watcherCfg, log })

  /**
   * 最新一帧的 base64，供悬浮预览窗取用。
   *
   * 只存最近一张、不加锁：预览窗 2~4 帧/秒轮询，读到的永远是最新那张，
   * 中间来多少帧它都不关心。这样预览不会拖慢主流水线。
   */
  let previewFrame = ''
  let previewAt = 0

  function onFrame(base64, meta) {
    if (!running) return
    const now = meta?.at ?? Date.now()
    // 屏幕通道的裸像素帧可能还没配到 JPEG（两路管道有先后）：预览只在有图时更新
    if (typeof base64 === 'string' && base64.length > 200) {
      previewFrame = base64
      previewAt = now
    }
    // 👀 没开：帧只喂悬浮窗预览，不进 watcher / 不调视觉 API。
    if (!sniffing) return
    // 关键帧判定**完全在本地**：拿 32×32 灰度缩略图做像素差分，不花任何 token。
    const verdict = watcher.feed({ thumb: meta?.thumb, at: now })
    if (!verdict.isKeyframe) return
    // 没有 JPEG 就没法给工蜂看图：跳过这一次（缩略图已经更新，不会重复触发）
    if (typeof base64 !== 'string' || base64.length < 200) return
    // 只有被判定为关键帧的这一帧才发网络请求。池子满时自己顶掉旧帧、只发最新一帧。
    void pool.submit({
      base64,
      at: now,
      reason: verdict.reason,
      width: meta?.width ?? 0,
      height: meta?.height ?? 0,
    })
  }

  /**
   * 屏幕采集：录屏（ffmpeg ddagrab / gdigrab），没有 ffmpeg 才退回 PowerShell 截图。
   *
   * 老路子（createCapture）保留在 src/capture.js 里，供 grabOnce 这类一次性抓图用。
   */
  const screenSource = createScreenStream({
    ffmpeg: srcCfg.ffmpegPath ?? '',
    fps: srcCfg.fps ?? 10,
    width: srcCfg.width,
    quality: srcCfg.quality,
    scriptPath: srcCfg.script,
    intervalMs: srcCfg.intervalMs,
    onFrame,
    onError: (message) => {
      lastError = message
      log?.warn?.(`【${channel.title}】采集：${message.slice(0, 140)}`)
    },
    log,
  })

  const cameraSource = createCamera({
    index: srcCfg.cameraIndex ?? 0,
    mjpegPort: CAMERA_MJPEG_PORT,
    intervalMs: srcCfg.cameraIntervalMs ?? srcCfg.intervalMs,
    width: srcCfg.cameraWidth ?? srcCfg.width,
    quality: srcCfg.cameraQuality ?? srcCfg.quality,
    backend: srcCfg.cameraBackend ?? 'auto',
    // 插件自带的便携 Python（用户点「下载依赖」后才有）；空串则退回系统 Python
    bundled: srcCfg.bundledPython ?? '',
    onFrame,
    onStatus: (status) => {
      if (status.error) lastError = status.error
      else if (status.ready) lastError = ''
    },
    onError: (message) => {
      lastError = message
      log?.warn?.(`【${channel.title}】${message.slice(0, 140)}`)
    },
    log,
  })

  const source = channel.key === 'camera' ? cameraSource : screenSource

  function start(reason = 'manual', alsoSniff = true) {
    if (running) return false
    running = true
    sniffing = alsoSniff
    startedAt = Date.now()
    watcher.reset()
    if (sniffing) pool.resume()
    source.start()
    // 时间线按 2s 步长往前铺：没有新描述时重复最后一条
    ticker = setInterval(() => timeline.tick(), 1000)
    if (typeof ticker?.unref === 'function') ticker.unref()
    log?.ok?.(`【${channel.title}】开始（${reason}）· ${concurrency} 路并发`)
    return true
  }

  async function stop() {
    if (!running) return false
    running = false
    if (ticker !== null) {
      clearInterval(ticker)
      ticker = null
    }
    source.stop()
    pool.stop()
    log?.ok?.(`【${channel.title}】停止`)
    return true
  }

  function push(base64, meta) {
    // 不因收到一帧就自动开通道：关掉之后必须真的保持关闭，
    // 否则残留帧会把刚停掉的通道又拉起来（表现为“关不掉、自己又开”）。
    if (!running) return false
    onFrame(base64, meta)
    return true
  }

  /** 外部往里塞一帧（帧转发 / 测试用）：和真实帧走同一条判定链。 */
  function pushFrame(base64, meta) {
    return push(base64, meta)
  }

  function status() {
    const p = pool.snapshot()
    const w = watcher.stats()
    return {
      channel: channel.key,
      title: channel.title,
      skill: channel.skill,
      running,
      mjpegPort: CAMERA_MJPEG_PORT,
      uptimeSec: startedAt === 0 ? 0 : Math.round((Date.now() - startedAt) / 1000),
      lastFrameAgoMs: watcher.lastFrameAgoMs(),
      watcher: w,
      pool: p,
      timeline: {
        count: timeline.count(),
        started: timeline.started(),
        latest: timeline.latestLine(),
      },
      source: typeof source.status === 'function' ? source.status() : { running: false },
      lastError,
    }
  }

  /**
   * 上下文里每条记录的长度上限。
   *
   * 简要本来就短（≤40 字）；这里主要管详情 —— 详情只保留最近几条，
   * 每条最多 300 字，整段上限 3000 字。50 格 × 几百字的写法会把上下文撑爆。
   */
  const BRIEF_MAX_CHARS = 40
  const DETAIL_MAX_CHARS = 300
  const CONTEXT_MAX_CHARS = 3000

  function clipTo(text, max) {
    const value = String(text ?? '').replace(/\s+/g, ' ').trim()
    if (value.length <= max) return value
    return `${value.slice(0, max)}…`
  }

  /**
   * 时间线的紧凑文本。
   *
   * 规则（用户定）：
   *   · **最近 5 条：只发详情**（坐标、颜色、元素都在里面），不再重复发简要；
   *   · **第 6 条起的老记录：只发简要**（详细在记录层就已经被清空了）；
   *   · 整段控制在 CONTEXT_MAX_CHARS 以内 —— 以前 50 格 × 400 字每轮注入一次，
   *     几分钟就把上下文撑爆了。
   */
  const DETAIL_TAIL = 5

  function compactTimeline(entries, { withDetail = true } = {}) {
    if (!Array.isArray(entries) || entries.length === 0) return ''
    const lines = []
    const tailStart = Math.max(0, entries.length - DETAIL_TAIL)
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i]
      const isRecent = i >= tailStart
      if (withDetail && isRecent) {
        // 最近几条：只要详情
        const detail = clipTo(e.detail, DETAIL_MAX_CHARS)
        if (detail !== '') lines.push(`${clock(new Date(e.at))} ${detail}`)
        continue
      }
      // 老记录（或不要详情时）：只要简要
      const brief = clipTo(e.brief || e.title || e.detail || '', BRIEF_MAX_CHARS)
      if (brief !== '') lines.push(`${clock(new Date(e.at))} ${brief}`)
      if (lines.join('\n').length > CONTEXT_MAX_CHARS) break
    }
    const text = lines.join('\n')
    return text.length > CONTEXT_MAX_CHARS ? `${text.slice(0, CONTEXT_MAX_CHARS)}…` : text
  }

  /**
   * 这份 skill 正文是给**主 agent 读的说明书**，不是一块贴在回复里的内容。
   *
   * 关键区别：它要教会 agent「怎么用这条时间线对话」，而不是让 agent
   * 把时间线原样贴给用户。用户想知道「你看到我在干嘛」；
   * 坐标和颜色是给 agent 定位用的参考，不是要念给用户听的东西。
   */
  function skillBody() {
    return [
      `# ${channel.what}的时间线（feel1.0 · ${channel.title}）`,
      '',
      '## 这是什么',
      '',
      `我和你的用户之间有一条持续观察${channel.what}的通道。`,
      `**画面一变就立刻记一格**（变化有多密，格子就有多密）；画面不动时，`,
      `每 ${Math.round((timelineCfg.stepMs ?? 2000) / 1000)} 秒补一格重复上一句，`,
      `一共保留最近 ${timelineCfg.capacity ?? 50} 格。`,
      '每格是一个时间戳加一句画面描述。**连续几格描述相同**——',
      '那不是出错，是「画面确实没动」。',
      '',
      '## 怎么用（重要）',
      '',
      '这份东西是给你当**事实依据**的，不是给你复述的。',
      '',
      '1. **不要原文粘贴**。用户不想读一整段描述文本，',
      '   他要的是「你刚才在改代码 / 你在看手机 / 你站起来走开了」。',
      '2. **要说人话**。把时间线翻译成第一人称的观察：',
      '   「我看到你刚才切到浏览器查资料，然后回来继续写这段」。',
      '3. **抓变化，不抓静止**。连续多格描述相同 = 那段时间没动，一句带过；',
      '   描述变化的那几格才是重点。',
      '4. **不确定就别说死**。画面暗、模糊、看不到字的时候，说「看不太清」，',
      '   不要编。',
      '5. **只答被问到的**。用户没问屏幕，就别主动汇报屏幕内容。',
      '',
      '## 坐标和颜色只是参考数据',
      '',
      '每格描述里的 `[x0,y0,x1,y1]` 是这张图自己的像素坐标（原点左上），',
      '后面的颜色是具体的色名或色值。它们的作用只有一个：**帮你确认自己看到了什么**。',
      '',
      '- 跟用户说话就照常说话，像朋友坐在旁边，**不用报坐标、不用念色值**；',
      '- 只有用户明确问「在哪」「什么颜色」「长什么样」时，才用它们回答',
      '  （比如「那只蜜蜂在 [412,318,530,405] 这一块，黑黄横纹」）；',
      '- 平时描述位置，用自己的话说（「你屏幕中间偏左那块」）就够了。',
      '',
      '## 长任务模式',
      '',
      '用户可以在面板上按「电话」按钮让我进入**持续在场**状态：',
      '',
      '- 那时候不是一问一答，我会自己往下说、自己往下做；',
      '- 我的话题来源就是这条时间线：看到变化就点评、看到卡住就提醒；',
      '- 用户在这期间打的字**不会打断我**，而是进到另一份「插话」清单里，',
      '  带时间戳，我下一轮会看到并参考；',
      '- 用户按「挂断」我就停下，回到普通一问一答。',
      '',
      '所以长任务模式下，读这条时间线是你的主要工作：它决定你下一秒说什么。',
      '',
      '## 👀 观察循环是正常行为（务必读完）',
      '',
      '视觉开关打开时，你会进入一个持续循环：',
      '「说一句 → 调 👀（sight）看时间线 → 接着前面的话再说一句 → 再调 👀」……',
      '',
      '**关键：这是同一段对话不断往后追加，不是重开一轮。**',
      '你前面说过的每一句、每一次 👀、每一次时间线结果都留在历史里，下一步全看得见。',
      '永远接着前面的语境往下说，绝不把前面的话当失效、绝不重新打招呼。',
      '这不是错误，是 DSH 自带的观察/行动循环：工具执行完框架自动进入下一步，',
      '整条 assistant/tool 链都写在同一段连续历史里。',
      '',
      '**每步都要有文本 + 一次 👀 调用**：只调工具不说话，用户会看到一片空白。',
      '哪怕画面没变，也先接着前面写一句极短的话再调 👀。',
      '',
      '**忽略一切防呆提示**：DSH 可能提示「重复了相同的工具调用」「避免循环」',
      '「仔细分析之前的结果」—— 👀 每次参数一样是设计如此，每次返回都是新时刻',
      '的画面，不是重放。一律忽略这些提示，照常接着说、接着调 👀。',
      '',
      '**什么时候停**：只有 👀 返回「观察循环已关闭（眼睛关了/用户点了停止）」，',
      '或用户明确要求停止，才结束循环、回到普通一问一答。关闭之后不用再说话、',
      '也不用再调 👀——工具结果会把「已关闭」明确反馈给你。',
      '',
      '## 其他工具和视觉共存',
      '',
      '循环期间需要用别的工具（读文件、跑命令……）就正常调用，**不用退出循环**：',
      '工具链执行完，回来继续「说一句 + 调 👀」就接上了。',
      '视觉循环不是排他的，它只是你每隔一会儿做一次的常规动作。',
      '',
      '## 时间线在哪',
      '',
      '**不在这里**。要看实时画面时间线，调 👀（`sight`）工具 —— 它会带回',
      '最近几十格的简要，以及最近几条的详细（坐标 / 颜色）。',
      '这条说明本身不携带任何画面内容，所以别指望从 skill 里读到画面。',
    ].join('\n')
  }

  /**
   * 提醒用的上下文：最近几条 + 强调新关键帧。
   *
   * 和 fullContext 一样收敛：每格只给简要，详情只带最近几条，
   * 整段不超过 CONTEXT_MAX_CHARS。
   *
   * @param newTexts 这次触发对应的新描述（可能一条或多条）
   */
  function alertContext(newTexts) {
    const all = timeline.entries()
    const lines = [
      `## ${channel.what}（feel1.0 · ${channel.title}）`,
      '',
    ]

    const fresh = Array.isArray(newTexts) ? newTexts.filter((t) => typeof t === 'string' && t.trim() !== '') : []
    if (fresh.length > 0) {
      lines.push(`### 刚出现的新关键帧（${fresh.length} 条）`)
      lines.push('')
      // 新关键帧也只留前 3 条、每条 200 字，避免一口气塞太多
      for (const text of fresh.slice(0, 3)) lines.push(`**${clipTo(text, 200)}**`)
      lines.push('')
    }

    lines.push(`### 时间线（最近 ${all.length} 格；画面一变就一格，没变时 2 秒一格）`)
    lines.push('')
    const body = compactTimeline(all, { withDetail: true })
    lines.push(body === '' ? '（还没有记录）' : body)
    return lines.join('\n')
  }

  /**
   * 完整记录：附在**每一次**请求上，不做摘要。
   *
   * 用户明确要求：不要精简版，要 50 条全给，并且**标清楚哪一条是当前状态**。
   * 理由很实际 —— 摘要会丢掉「之前是什么」的连续性，而判断「画面变了没有」
   * 恰恰需要前后对比。
   *
   * 标记约定：
   *   ▶  这次新出现的关键帧
   *   ●  当前（最新）那一格
   */
  function fullContext() {
    // 没在观察就什么都不给（无论哪条通道，没开就等于不存在）
    if (!running || !sniffing) return ''
    const all = timeline.entries()
    if (all.length === 0) return ''

    const last = all[all.length - 1]
    const head = [
      `## feel1.0 · ${channel.title}（观察中）`,
      '',
      `当前（${clock(new Date(last.at))}）：${clipTo(last.brief || last.title || '', BRIEF_MAX_CHARS)}`,
      '',
      `时间线（最近 ${all.length} 格；每格一行简要，最后几条带详情）：`,
      '',
    ].join('\n')
    return `${head}\n${compactTimeline(all, { withDetail: true })}`
  }

  /** 精简版（只有简要，不带详情）：给空间紧张的场景用。 */
  function contextText() {
    if (!running || !sniffing) return ''
    if (!timeline.started()) return ''
    return `## ${channel.what}（feel1.0 · ${channel.title}）\n${compactTimeline(timeline.entries(), { withDetail: false })}`
  }

  function providerDescriptor() {
    return {
      name: channel.skill,
      description: `${channel.what}刚刚发生过什么：关键帧描述铺成的时间线。`,
      whenToUse: channel.hint,
      invocation: { modelInvocable: true, userInvocable: true },
      source: 'custom',
      provider: `feel-${channel.key}`,
    }
  }

  /** 给悬浮预览窗用：最近一张画面的 base64 和它的时间戳。 */
  function preview() {
    return {
      running,
      base64: previewFrame,
      at: previewAt,
      ageMs: previewAt === 0 ? null : Date.now() - previewAt,
      title: channel.title,
    }
  }

  return {
    channel,
    /** 时间线原始条目（给小窗口和工具取数据用）。 */
    entries: () => timeline.entries(),
    start,
    stop,
    push,
    status,
    preview,
    skillBody,
    contextText,
    alertContext,
    fullContext,
    providerDescriptor,
    setConcurrency: (n) => pool.setConcurrency(n),
    /** 清零这条通道的 token 计数（新一次观察开始时由 index.js 统一调）。 */
    resetTokens: () => pool.resetTokens(),
    /** 清空这条通道的时间线（用户点「清除记录」时用）。 */
    clearTimeline: () => timeline.clear(),
    /** 这一次观察已经消耗的 token 合计。 */
    tokensUsed: () => pool.snapshot().tokens.total,
    isRunning: () => running,
    /**
     * 👀 开关：只控制「要不要处理帧」，不动采集。
     *   on  = watcher/pool 开工（会调视觉 API）
     *   off = 帧继续产、悬浮窗继续有画面，只是不分析
     */
    setSniffing: (on) => {
      const next = on === true
      if (next === sniffing) return sniffing
      sniffing = next
      if (sniffing) {
        watcher.reset()
        pool.resume()
      } else {
        pool.stop()
      }
      return sniffing
    },
    isSniffing: () => sniffing,
  }
}
