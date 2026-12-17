/**
 * 提醒盒：插件那边一有动静，就在这里记一笔，等注入给 agent。
 *
 * 形态很简单：
 *   · 用户点按钮 → 开启「感知提醒」；
 *   · 每有一帧被判为变化、且模型给出了描述 → 记一条提醒（带时间戳）；
 *   · agent 每次请求时，运行时上下文里会带上这些提醒 —— 这就是「注入」。
 *
 * **不是对话消息**：它不进 user/assistant 历史，用户界面上看不到这些内容，
 * 只有模型在组装请求时能读到。所以它可以频繁刷新而不污染对话。
 *
 * 和之前几版的区别：
 *   · 不做长任务、不做待命循环、不阻塞；
 *   · 不拦截用户消息 —— 用户照常说话，那是正常的对话；
 *   · 提醒只是「告诉你有动静」，要不要回应由 agent 自己决定。
 */
import { readFileSync } from 'node:fs'
import { clock, writeAtomic } from './util.js'

const DEFAULT_CAPACITY = 12
/** 只注入这么新的提醒（毫秒）。太旧的没意义，还会一直占着上下文。 */
const DEFAULT_FRESH_MS = 120_000

export function createAlertBox({ file, capacity = DEFAULT_CAPACITY, freshMs = DEFAULT_FRESH_MS, log }) {
  /** 是否开启提醒。 */
  let on = false
  let since = 0
  /** [{ at, channel, text, read }] */
  let alerts = []

  const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()

  function load() {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      on = raw?.on === true
      since = Number.isFinite(raw?.since) ? raw.since : 0
      if (Array.isArray(raw?.alerts)) {
        alerts = raw.alerts
          .filter((item) => typeof item?.text === 'string' && Number.isFinite(item?.at))
          .map((item) => ({ at: item.at, channel: item.channel ?? 'screen', text: item.text, read: item.read === true }))
      }
    } catch {
      on = false
      since = 0
      alerts = []
    }
  }

  function persist() {
    try {
      writeAtomic(file, JSON.stringify({ version: 1, on, since, alerts }, null, 1))
    } catch (error) {
      log?.warn?.(`写提醒盒失败：${String(error?.message ?? error)}`)
    }
  }

  /** 按钮：开 / 关。 */
  function setOn(next) {
    const value = next === true
    if (on === value) return { on, since, changed: false }
    on = value
    since = value ? Date.now() : 0
    if (!value) alerts = []
    persist()
    log?.info?.(value ? '感知提醒：已开启' : '感知提醒：已关闭')
    return { on, since, changed: true }
  }

  /**
   * 记一条新关键帧。
   *
   * **不去重、不折叠**：每条新关键帧都照实记下来。用户明确要求过，
   * 插件自己的记录要完整 —— 画面没动时它照常攒，只是不提醒 agent。
   *
   * @returns 是否记下了
   */
  function push(channel, text, at = Date.now()) {
    if (!on) return false
    const value = clean(text)
    if (value === '') return false
    alerts.push({ at, channel, text: value, read: false })
    while (alerts.length > capacity) alerts.shift()
    persist()
    return true
  }

  /** 取走新鲜且未读的提醒（注入时用），顺手标记已读。 */
  function takeFresh(now = Date.now()) {
    const fresh = alerts.filter((item) => item.read !== true && now - item.at <= freshMs)
    if (fresh.length === 0) return []
    for (const item of alerts) item.read = true
    persist()
    return fresh.map((item) => ({ ...item }))
  }

  /** 只看不取（面板展示用）。 */
  function peek() {
    return alerts.map((item) => ({ ...item }))
  }

  function clear() {
    alerts = []
    persist()
  }

  /**
   * 注入给模型的那段文字。没有新鲜提醒就返回空串 —— 空串不占上下文。
   *
   * 措辞刻意写得像「系统提示」而不是「对话」：告诉它有动静，
   * 但不要求它必须回应（用户可能正忙着）。
   */
  function injection(now = Date.now()) {
    if (!on) return ''
    const fresh = alerts.filter((item) => item.read !== true && now - item.at <= freshMs)
    if (fresh.length === 0) return ''
    const lines = [
      '## 感知提醒（feel1.0）',
      '',
      `这段时间画面有新关键帧，共 ${fresh.length} 条。这些是**环境提醒**，不是用户发言。`,
      '',
    ]

    // 完整列出，不折叠 —— 用户要的就是完整记录。
    for (const item of fresh) {
      const where = item.channel === 'camera' ? '摄像头' : '屏幕'
      lines.push(`- ${clock(new Date(item.at))} 【${where}】${item.text}`)
    }
    lines.push('')
    lines.push('要不要在回复里提到由你判断；用户没问就不必主动汇报。')
    return lines.join('\n')
  }

  function snapshot() {
    const now = Date.now()
    return {
      on,
      since,
      count: alerts.length,
      fresh: alerts.filter((item) => item.read !== true && now - item.at <= freshMs).length,
    }
  }

  load()

  return {
    setOn,
    push,
    takeFresh,
    peek,
    clear,
    injection,
    snapshot,
    isOn: () => on,
    since: () => since,
  }
}