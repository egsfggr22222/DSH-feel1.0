/**
 * 时间戳特殊 skill 模块。
 *
 * 这是给主 agent 读的那份 skill。它的内容不是「若干段总结」，而是一条
 * **按 2 秒步长铺满的时间线**，每个时间戳后面挂一段画面描述。
 *
 * 填充规则（v2：变化驱动）：
 *
 *   1. **画面一变就开一格**：描述一到，立刻在当前时刻开一个新时间戳，
 *      不跟任何网格对齐 —— 变化有多密，格子就有多密；
 *   2. 两道闸：`minStepMs`（默认 300ms，太近就并进上一格，防刷屏）、
 *      `capacity`（默认 50 格，超了从最旧的丢）；
 *   3. **画面没动**时才走 2 秒一步的骨架：`tick()` 每 1 秒被调用一次，
 *      按 `stepMs` 把时间戳补到「现在」，每格重复最后一条描述 ——
 *      这样「一直没变」这个事实本身也留在时间线上。
 *
 * 历史格子不会被新描述改写（除非落在 minStepMs 窗口内，那是合并，不是改写历史）。
 *
 * 每条记录三样东西：
 *   brief   简要（≤40 字：谁在做什么、大概在哪）—— **长期保留**
 *   detail  详细（坐标、颜色、元素）—— **只保留最近 DETAIL_KEEP 条**，更早的清空
 *   超过 capacity（默认 50）时，最旧的那条整个丢掉（连简要一起）
 */
import { clock, writeAtomic } from './util.js'

/** 默认步长：静默时 2 秒补一格。 */
const DEFAULT_STEP_MS = 2_000
/** 默认保留 50 个时间戳。 */
const DEFAULT_CAPACITY = 50
/** 两条「变化格」之间至少隔这么久，防止高帧率下刷屏。 */
const DEFAULT_MIN_STEP_MS = 300
/** 最近多少条保留「详细」，更早的只留简要。 */
const DEFAULT_DETAIL_KEEP = 5

export function createTimeline({
  file,
  capacity = DEFAULT_CAPACITY,
  stepMs = DEFAULT_STEP_MS,
  minStepMs = DEFAULT_MIN_STEP_MS,
  detailKeep = DEFAULT_DETAIL_KEEP,
  log,
}) {
  /** [{ at, title, brief, detail }]，按 at 升序。 */
  let entries = []
  /** 当前「最新的那条描述」，静默兜底格继承它。 */
  let latest = ''
  /** 已铺到的最后一个时间戳（毫秒）。0 = 还没开始。 */
  let cursor = 0

  function load() {
    try {
      const raw = JSON.parse(readFileSyncSafe(file))
      if (Array.isArray(raw?.entries)) {
        entries = raw.entries
          .filter((e) => Number.isFinite(e?.at))
          .map((e) => ({
            at: e.at,
            title: String(e?.title ?? ''),
            // 兼容旧格式（只有 text）：当成简要 + 详情
            brief: String(e?.brief ?? e?.text ?? '').slice(0, 60),
            detail: String(e?.detail ?? e?.text ?? ''),
          }))
      }
      if (typeof raw?.latest === 'string') latest = raw.latest
      if (Number.isFinite(raw?.cursor)) cursor = raw.cursor
      // 老文件里详情可能堆了很多，读进来先收敛一次
      settle()
    } catch {
      entries = []
    }
  }

  function persist() {
    try {
      writeAtomic(
        file,
        JSON.stringify({ version: 3, entries, latest, cursor, capacity, stepMs, minStepMs, detailKeep }, null, 1),
      )
    } catch (error) {
      log?.warn?.(`写时间线失败：${String(error?.message ?? error)}`)
    }
  }

  /**
   * 静默兜底：从 cursor 起按 stepMs 把时间戳补到 `now`，每格重复最新描述的简要。
   *
   * 这只是「画面一直没动」时的骨架。真正的变化格由 record() 直接开，
   * 不对齐这个网格 —— 变化什么时候来，格子就什么时候开。
   *
   * 不变量：cursor 永远等于**最后一格**的时间戳，否则骨架会补出一串落后的重复格。
   * 兜底格**不带详情**：它只是重复「没变」，没有新信息。
   */
  function fillTo(now) {
    if (latest === '') return 0
    const lastEntry = entries[entries.length - 1]
    const brief = lastEntry?.brief ?? latest.slice(0, 40)
    if (cursor === 0) {
      cursor = now
      entries.push({ at: now, title: brief, brief, detail: '' })
      trim()
      return 1
    }
    let added = 0
    while (cursor + stepMs <= now) {
      cursor += stepMs
      entries.push({ at: cursor, title: brief, brief, detail: '' })
      added += 1
    }
    if (added > 0) trim()
    return added
  }

  function trim() {
    while (entries.length > capacity) entries.shift()
  }

  /**
   * 一条记录的统一入口：{ at, title, brief, detail }。
   *
   * brief 会一直在（长期保留，给 agent 看「刚才发生了什么」）；
   * detail（坐标、颜色、元素）**只保留最近 DETAIL_KEEP 条**，
   * 更早的自动清成空串 —— 上下文压力主要就来自这些长长的详情。
   */
  function entryOf(at, title, brief, detail) {
    return {
      at,
      title: String(title ?? '').replace(/\s+/g, ' ').trim(),
      brief: String(brief ?? '').replace(/\s+/g, ' ').trim(),
      detail: String(detail ?? '').trim(),
    }
  }

  /** 把超出「最近 N 条」的详情删掉（只留简要），并在超容量时丢最旧的。 */
  function settle() {
    for (let i = 0; i < entries.length; i += 1) {
      const keep = i >= entries.length - detailKeep
      if (!keep && entries[i].detail !== '') entries[i].detail = ''
    }
    while (entries.length > capacity) entries.shift()
  }

  /**
   * 收到一条「画面变了」的描述 —— 这一刻**立刻开一格**。
   *
   * 变化有多密，格子就有多密；只有 minStepMs 那道闸（太近就并进上一格）。
   *
   * @param detail 详情（坐标、颜色…）—— 只有最近的几条会保留
   * @param at     这一帧被拍到的时间
   * @param title  给窗口显示的短标题
   * @param brief  简要（长期保留的那一行）
   */
  function record(detail, at = Date.now(), title = '', brief = '') {
    const value = String(detail ?? '').replace(/\s+/g, ' ').trim()
    const shortBrief = String(brief ?? '').replace(/\s+/g, ' ').trim()
    // 详情和简要都空才算空记录
    if (value === '' && shortBrief === '') return false
    latest = value !== '' ? value : shortBrief

    const last = entries[entries.length - 1]
    if (last !== undefined && at - last.at < minStepMs) {
      // 太密：并进最后一格（保留较早的时间戳，不制造锯齿）
      last.detail = value
      if (shortBrief !== '') last.brief = shortBrief
      if (String(title ?? '').trim() !== '') last.title = String(title).trim()
      if (at > cursor) cursor = at
      settle()
      persist()
      return true
    }
    entries.push(entryOf(at, title || shortBrief, shortBrief || value.slice(0, 40), value))
    cursor = at
    settle()
    persist()
    return true
  }

  /**
   * 兼容旧调用点（静默骨架等）：只给一段文字时，当详情 + 简要。
   */
  function push(text, at = Date.now(), title = '') {
    return record(text, at, title, String(text ?? '').slice(0, 40))
  }

  /**
   * 定时调用：把时间线推到当下。
   * 没有新描述时就是重复最后一条 —— 这正是要的行为。
   */
  function tick(now = Date.now()) {
    const added = fillTo(now)
    if (added > 0) persist()
    return added
  }

  function clear() {
    entries = []
    latest = ''
    cursor = 0
    persist()
  }

  /**
   * 给人 / 给 agent 看的正文：时间戳 + 简要；只有最近几条才带详细。
   *
   * 输出形态：
   *   12:00:01  男子低头看手机，画面中部
   *   12:00:36  切到代码编辑器，全屏
   *     详情：画面：… 元素：…
   */
  function render() {
    if (entries.length === 0) {
      return '（还没有记录：观察没开，或者还没有任何一帧被判定为变化。）'
    }
    const lines = []
    for (const e of entries) {
      const brief = e.brief || e.title || ''
      lines.push(`${clock(new Date(e.at))} ${brief}`)
      if (e.detail !== '') lines.push(`  详情：${e.detail}`)
    }
    return lines.join('\n')
  }

  /** 最新一格的简要（状态条 / 窗口显示用）。 */
  function latestLine() {
    if (entries.length === 0) return ''
    const last = entries[entries.length - 1]
    const brief = last.brief || last.title || ''
    return `${clock(new Date(last.at))} ${brief}`
  }

  load()

  return {
    push,
    record,
    tick,
    clear,
    render,
    latestLine,
    count: () => entries.length,
    entries: () => entries.map((e) => ({ ...e })),
    latest: () => latest,
    /** 第一条描述是否已经到过 */
    started: () => latest !== '',
  }
}

import { readFileSync } from 'node:fs'

function readFileSyncSafe(file) {
  return readFileSync(file, 'utf8')
}
