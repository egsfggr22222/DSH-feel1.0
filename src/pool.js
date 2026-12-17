/**
 * API 池模块：把关键帧丢给 N 个并发请求，拿回一段描述。
 *
 * 这一层刻意**不经过 DSH**：DSH 的 system prompt、skill、工具表一个字都不带，
 * 发出去的就是「一张图 + 一句要求」。这是速度的来源 —— 请求体小，
 * 首字延迟低，而且不会因为上下文越长越慢。
 *
 * 并发模型：
 *   - `concurrency` 就是同时在飞的请求数（面板里可调，上限 500）；
 *   - 关键帧进来立刻占一个空位发出去，**不排队等前一个人**；
 *   - 全部并发位占满时才短暂等待，等最早完成的那个让位。
 *
 * 网络参数按「大通道」配：
 *   - keep-alive 复用连接，避免每帧重新握手；
 *   - 图片用 quality 调过的小尺寸 JPEG，base64 直传；
 *   - 流式读取，正文一到就收，不等整包。
 */
import { clip } from './util.js'

/**
 * 真正发给模型的那句话。没有 system prompt，没有历史，没有工具。
 *
 * 两个硬要求：
 *   1. **坐标是这张图自己的像素**，形如 [x0,y0,x1,y1]，不要百分比、不要方位词；
 *   2. **颜色必须写清楚**：主体色 / 次要色 / 关键部位色，能分辨就给近似十六进制。
 *
 * 600 token 是上限不是目标：末尾写了「够用就停」，免得模型凑字数拖慢首字。
 *
 * @param width  这张图的像素宽（0 = 未知，退化成相对描述）
 * @param height 这张图的像素高
 */
export function instructionFor(width, height) {
  const w = Number.isFinite(width) && width > 0 ? Math.round(width) : 0
  const h = Number.isFinite(height) && height > 0 ? Math.round(height) : 0
  const head = w > 0 && h > 0
    ? `这张图是 ${w}×${h} 像素，坐标原点在左上角，x 向右、y 向下。`
    : '这张图是一张画面，坐标原点在左上角，x 向右、y 向下。'
  const range = w > 0 && h > 0 ? `（x 在 0~${w}，y 在 0~${h}）` : ''

  return [
    head + `坐标一律写成 [x0,y0,x1,y1] ${range}，是这张图自身的像素值。`,
    '不要写百分比，不要写方位词（左上 / 右下 之类）。',
    '',
    '严格按下面的格式回答，不要多余的话：',
    '',
    '标题：<一句话，不超过 20 字，概括画面>',
    '简要：<不超过 40 字：谁在做什么、大致在画面什么位置。这一行会长期留着>',
    '详情：',
    '  画面：<整体是什么场景、有几个人、光线、氛围>',
    '  元素：<最多 8 个，按面积从大到小，每个一行>',
    '    - [x0,y0,x1,y1] 蜜蜂：颜色 <主体色 / 次要色 / 关键部位各自的颜色>；<形态、朝向、正在做什么>',
    '  文字：[x0,y0,x1,y1] 「内容」（颜色 <…>）；能看清的逐条列，看不清就不写',
    '',
    '规则：',
    '  · **就看这一张图**：你拿到的只有提示词和这一张图片，没有上一帧、没有历史；',
    '    所以不要写「变了」「没变」「比刚才」，只描述这张图此刻是什么样。',
    '  · **先写简要，再写详情**：简要必须让人一眼知道「谁在干什么、大概在哪」。',
    '  · 每个元素必须给坐标，没把握也给最接近的框；框要包住这个元素。',
    '  · 颜色必须写清楚：主色、次色、关键部位颜色；能分辨就给近似十六进制值，',
    '    分辨不出就给准确色名（深红 / 米白 / 墨绿 / 半透明灰白…）。',
    '  · 禁止「一些」「若干」「附近」「那边」这类模糊词。',
    '  · 写得具体，但够用就停 —— 不要为了凑字数重复描述。',
    '  · 不要解释你怎么看的，不要说「我估计」。',
  ].join('\n')
}

/** 兼容老调用点：不带尺寸时的默认指令。 */
const INSTRUCTION = instructionFor(0, 0)

/**
 * 把模型给的坐标框清洗一遍。
 *
 * 模型偶尔会给出越界、倒置、非整数的框。坐标是给 agent 当参考用的，
 * 错了会误导，所以这里统一修：
 *   - 非整数 → 四舍五入；
 *   - x0 > x1 / y0 > y1 → 交换；
 *   - 超出画面 → 夹到 [0, W] / [0, H]；
 *   - 整组格式完全不像坐标的，原样保留（不丢描述）。
 *
 * 认得的形式：`[x0,y0,x1,y1]`，逗号或空格分隔都行。
 *
 * @param text   详情正文
 * @param width  画面像素宽（0 = 未知，只做整数化 / 交换，不做夹取）
 * @param height 画面像素高
 */
export function sanitizeCoords(text, width, height) {
  const source = String(text ?? '')
  const w = Number.isFinite(width) && width > 0 ? Math.round(width) : 0
  const h = Number.isFinite(height) && height > 0 ? Math.round(height) : 0

  const clamp = (value, max) => {
    if (max <= 0) return value
    return Math.min(max, Math.max(0, value))
  }

  return source.replace(/\[\s*(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)\s*\]/g,
    (whole, a, b, c, d) => {
      let x0 = Math.round(Number(a))
      let y0 = Math.round(Number(b))
      let x1 = Math.round(Number(c))
      let y1 = Math.round(Number(d))
      if (![x0, y0, x1, y1].every(Number.isFinite)) return whole
      if (x0 > x1) [x0, x1] = [x1, x0]
      if (y0 > y1) [y0, y1] = [y1, y0]
      x0 = clamp(x0, w)
      x1 = clamp(x1, w)
      y0 = clamp(y0, h)
      y1 = clamp(y1, h)
      return `[${x0},${y0},${x1},${y1}]`
    })
}

/**
 * 关思考的请求参数。
 *
 * 不同模型关思考的写法不一样，所以这里一次给全套，网关会挑它认的那个：
 *   reasoning_effort: 'none' / 'off'  —— OpenAI 风格
 *   thinking: { type: 'disabled' }    —— CodeBuddy 官方风格（你给的那份文档里的写法）
 *   chat_template_kwargs.enable_thinking: false —— 部分开源模型
 *
 * 不认的字段一般被网关忽略，不会报错；认的那个生效就不思考了。
 * 思考关掉之后，延迟能砍掉一大半，字数也不会被思考挤掉。
 */
/**
 * 把模型的回答拆成「标题 / 简要 / 详情」。
 *
 * 模型被要求按 `标题：… / 简要：… / 详情：…` 的格式回答：
 *   · 标题 → 窗口上显示的那一句；
 *   · 简要 → 时间线长期保留的一行（≤40 字）；
 *   · 详情 → 只有最近几条才保留（坐标、颜色都在这）。
 *
 * 万一模型没守格式，就把整段都当详情、简要取第一句，别丢内容。
 */
export function splitAnswer(answer) {
  const text = String(answer ?? '').trim()
  if (text === '') return { title: '', brief: '', detail: '' }

  const titleMatch = text.match(/标题\s*[：:]\s*(.+)/)
  const briefMatch = text.match(/简要\s*[：:]\s*(.+)/)
  const detailMatch = text.match(/详情\s*[：:]\s*([\s\S]+)/)

  const detail = detailMatch === null ? text : detailMatch[1].trim()
  const title = titleMatch === null ? firstSentence(text) : titleMatch[1].trim()
  // 简要：优先取「简要：」那一行；没有就用标题；再没有就取详情开头
  const brief = briefMatch !== null
    ? briefMatch[1].trim()
    : (titleMatch !== null ? title : firstSentence(text))

  return { title: clip(title, 40), brief: clip(brief, 60), detail }
}

/** 取第一句，用来兜底当标题。 */
function firstSentence(text) {
  const cut = text.split(/[。！？\n]/)[0]
  return (cut === undefined ? text : cut).trim()
}

/** 截断用 util.js 里已有的 clip，这里不再重复定义。 */

const NO_THINK = {
  reasoning_effort: 'none',
  thinking: { type: 'disabled' },
  chat_template_kwargs: { enable_thinking: false },
}

export function createPool({
  baseUrl,
  apiKey,
  model,
  concurrency = 30,
  timeoutMs = 60_000,
  maxOutputTokens,
  onResult,
  onError,
  log,
}) {
  const root = String(baseUrl ?? '').replace(/\/+$/, '')
  /** 正在飞的请求数 */
  let inFlight = 0
  /** 等空位的排队者 */
  const waiters = []
  /**
   * 「最新帧优先」的待发队列。
   *
   * 并发位满的时候，旧帧堆着没意义 —— 画面早就变了。所以这里只留
   * **一帧**：新帧进来直接顶掉还没发出去的旧帧（stats.dropped 记数）。
   * 这样出去的永远是最新画面，延迟不会被积压拖长。
   */
  let pending = null
  let stopping = false

  const stats = {
    sent: 0,
    done: 0,
    failed: 0,
    dropped: 0,
    lastLatencyMs: 0,
    totalLatencyMs: 0,
    lastError: '',
  }

  /**
   * token 累计（这一次「观察」期间的）。
   *
   * 不落盘：只在内存里加。什么时候清零由外面决定 ——
   * 两条通道全关之后再开任一条，就算新的一次观察（见 channel.js 的 resetTokens）。
   * 单位是 token 本身，不做任何缩放，所以数字会一帧一帧往上跳，不会长时间不动。
   */
  const tokens = { prompt: 0, completion: 0, total: 0, estimated: 0 }
  /** 最近一次请求拿到的 usage 原文（诊断用，看得出是「没返回」还是「字段名不对」）。 */
  let lastUsage = null
  let lastSource = ''

  /**
   * 从响应里抠出 usage。
   *
   * 不同网关传的位置和字段名都不一样，一次全试：
   *   OpenAI     { usage: { prompt_tokens, completion_tokens, total_tokens } }
   *   choices 内 payload.choices[0].usage
   *   Gemini 风   { usage_metadata: { prompt_token_count, candidates_token_count, total_token_count } }
   *   平铺       { prompt_tokens, completion_tokens }
   *
   * @returns {{prompt, completion, total, source}|null}
   */
  function extractUsage(payload) {
    if (payload === null || typeof payload !== 'object') return null
    const candidates = [
      ['usage', payload.usage],
      ['choices[0].usage', payload.choices?.[0]?.usage],
      ['usage_metadata', payload.usage_metadata],
      ['flat', payload],
    ]
    for (const [source, raw] of candidates) {
      if (raw === null || typeof raw !== 'object') continue
      const prompt = Number(raw.prompt_tokens ?? raw.prompt_token_count ?? raw.input_tokens) || 0
      const completion = Number(raw.completion_tokens ?? raw.candidates_token_count ?? raw.output_tokens) || 0
      const total = Number(raw.total_tokens ?? raw.total_token_count) || prompt + completion
      if (prompt + completion + total === 0) continue
      return { prompt, completion, total, source }
    }
    return null
  }

  /**
   * 服务端不返回 usage 时的本地估算。
   *
   * 拿不到真值也得让界面上的数字动起来，否则「一直是 0」看起来像坏了。
   * 口径（粗估，只用于展示）：
   *   图片：base64 长度 × 0.75 得字节数，按每 1000 字节约 1 个 token 折算
   *         （1024 宽的 JPEG 约 75KB → 约 75 token 的字节项，再加尺寸项）
   *   指令：按画面宽度粗算的文字量
   *   输出：字符数 / 2
   */
  function estimateUsage(job, answer) {
    const bytes = Math.floor((job.base64?.length ?? 0) * 0.75)
    // 图片 token 的量级和「压缩后的字节数」挂钩，但不同视觉模型差得很远：
    // 拿主流视觉模型的实测值当锚（1024 宽 JPEG 约 75KB ≈ 500~800 token），
    // 再按实际字节数线性放大，宁可比真实值虚高一点也不要低估。
    const imageTokens = Math.round((bytes / 1024) * 8 + 150)
    const prompt = imageTokens + 200
    const completion = Math.max(20, Math.round(String(answer ?? '').length / 2))
    return { prompt, completion, total: prompt + completion, source: 'estimate' }
  }

  function addUsage(usage) {
    if (usage === null || typeof usage !== 'object') return
    tokens.prompt += usage.prompt
    tokens.completion += usage.completion
    tokens.total += usage.total
    if (usage.source === 'estimate') tokens.estimated += 1
    lastUsage = { ...usage }
    lastSource = usage.source
  }

  function release() {
    inFlight -= 1
    // 有空位了：先把排队等空位的人放进来（人不会太多，最多并发数）
    const next = waiters.shift()
    if (next !== undefined) {
      next()
      return
    }
    // 没人等空位，但有一帧在等：把它发出去
    if (pending !== null) {
      const job = pending
      pending = null
      void run(job)
    }
  }

  function acquire() {
    if (inFlight < concurrency) {
      inFlight += 1
      return Promise.resolve(true)
    }
    return new Promise((resolve) => waiters.push(resolve))
  }

  /**
   * 发一帧。
   *
   * 有并发位就立刻占位发出；没有并发位就把这一帧放进「最新帧」槽，
   * 顶掉槽里那帧（如果是旧的话），等哪个请求结束再自动发。
   * 调用方不需要 await —— 它不阻塞采集循环。
   *
   * @param job.base64   JPEG 的 base64（不带 data: 前缀）
   * @param job.at       这一帧被拍到的时间
   * @param job.width    这张图的像素宽（写进指令，坐标以它为准）
   * @param job.height   这张图的像素高
   * @returns {Promise<{text, ms, model, at}|null>} 失败返回 null，不抛
   */
  async function submit(job) {
    if (stopping) return null
    if (apiKey === '') {
      stats.lastError = '还没填 API Key'
      return null
    }
    if (inFlight < concurrency) {
      inFlight += 1
      return run(job)
    }
    // 满了：只保留最新一帧
    if (pending !== null) stats.dropped += 1
    pending = job
    return null
  }

  /** 真正发请求。调用前必须已经占好并发位。 */
  async function run(job) {
    const startedAt = Date.now()
    stats.sent += 1
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)

    try {
      const body = {
        model,
        stream: false,
        temperature: 0.2,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: instructionFor(job.width, job.height) },
              { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${job.base64}` } },
            ],
          },
        ],
        // 关掉思考：不同模型写法不同，一次给全套，网关挑它认的那个。
        // 关掉之后延迟能砍掉一大半，字数也不会被思考挤没。
        ...NO_THINK,
      }
      // 600 是**上限**，不是目标长度：指令里已写明「够用就停，不要凑字」。
      // 写不满 600 是正常的；给到 600 只是为了不把坐标和颜色拦腰截断。
      const cap = Number.isFinite(maxOutputTokens) && maxOutputTokens > 0 ? maxOutputTokens : 600
      body.max_tokens = cap

      const response = await fetch(`${root}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
          // 复用连接，省掉每帧的 TLS 握手
          connection: 'keep-alive',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })

      const text = await response.text()
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`)
        error.status = response.status
        throw error
      }

      let payload
      try {
        payload = JSON.parse(text)
      } catch {
        throw new Error(`不是 JSON：${text.slice(0, 120)}`)
      }
      const message = payload?.choices?.[0]?.message ?? {}
      // 只取 content。reasoning_content 一律不读 —— 思考过程不是画面描述。
      const content = Array.isArray(message.content)
        ? message.content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('')
        : message.content
      const answer = typeof content === 'string' ? content.trim() : ''
      if (answer === '') {
        const finish = payload?.choices?.[0]?.finish_reason
        throw new Error(`正文为空${finish === 'length' ? '（被输出上限截断）' : ''}`)
      }

      const ms = Date.now() - startedAt
      stats.done += 1
      stats.lastLatencyMs = ms
      stats.totalLatencyMs += ms
      stats.lastError = ''
      const split = splitAnswer(answer)
      // 坐标清洗：把越界 / 倒置的框夹回画面范围，坏框改好但不丢描述
      const detail = sanitizeCoords(split.detail, job.width, job.height)
      // token 累计：服务端给了 usage 就用真值；没给就按本地口径估一个，
      // 保证界面上的数字一直在涨（estimated 计数记着有多少帧是估的）。
      addUsage(extractUsage(payload) ?? estimateUsage(job, answer))
      // onResult 和返回值都给拆分后的：text=详情（给 agent），title=短标题（给窗口）
      onResult?.({
        text: detail,
        title: split.title,
        brief: split.brief,
        ms,
        model,
        at: job.at,
        reason: job.reason ?? '',
        usage: payload?.usage,
      })
      return { text: detail, title: split.title, brief: split.brief, ms, model, at: job.at }
    } catch (error) {
      stats.failed += 1
      stats.lastError = String(error?.message ?? error).slice(0, 200)
      onError?.(stats.lastError)
      return null
    } finally {
      clearTimeout(timer)
      release()
    }
  }

  function snapshot() {
    const done = Math.max(1, stats.done)
    return {
      model,
      concurrency,
      inFlight,
      queued: waiters.length + (pending === null ? 0 : 1),
      sent: stats.sent,
      done: stats.done,
      failed: stats.failed,
      dropped: stats.dropped,
      avgLatencyMs: Math.round(stats.totalLatencyMs / done),
      lastLatencyMs: stats.lastLatencyMs,
      lastError: stats.lastError,
      hasKey: apiKey !== '',
      tokens: {
        prompt: tokens.prompt,
        completion: tokens.completion,
        total: tokens.total,
        estimated: tokens.estimated,
        lastUsage,
        lastSource,
      },
    }
  }

  /** 清零 token 计数（新一次观察开始时调用）。 */
  function resetTokens() {
    tokens.prompt = 0
    tokens.completion = 0
    tokens.total = 0
    tokens.estimated = 0
    lastUsage = null
    lastSource = ''
  }

  function stop() {
    stopping = true
    pending = null
    while (waiters.length > 0) waiters.shift()()
  }

  function resume() {
    stopping = false
  }

  /** 换并发数。已经发出的请求不打断，新进来的按新上限排队。 */
  function setConcurrency(next) {
    const value = Math.max(1, Math.min(500, Math.floor(Number(next) || 1)))
    concurrency = value
    // 上限调大时，把排队的人放进来
    while (inFlight < concurrency && waiters.length > 0) {
      const wake = waiters.shift()
      wake()
    }
    return concurrency
  }

  return { submit, snapshot, resetTokens, stop, resume, setConcurrency, getConcurrency: () => concurrency }
}

export { INSTRUCTION }
