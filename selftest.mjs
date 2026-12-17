/**
 * feel1.0 自检：三个模块 + 组装。
 *
 *   node selftest.mjs
 *
 * 只测纯逻辑，不打真实 API（真 API 要 Key，由用户在面板填）。
 */
import { meanAbsDiff, isBlackFrame, createWatcher, THUMB_BYTES, downsampleGray } from './src/watcher.js'
import { createTimeline } from './src/timeline.js'
import { createPool, instructionFor, sanitizeCoords } from './src/pool.js'
import { createAlertBox } from './src/alert.js'
import { readFileSync } from 'node:fs'




// 每次运行前清掉上一轮的残留，避免状态跨次污染
for (const f of [
  './.st-tl.json', './.st-tl2.json', './.st-alert.json', './.st-alert2.json',
  './.st-alert3.json', './.st-alert4.json', './.st-eng.json', './.st-eng2.json',
  './.st-eng3.json', './.st-hook.json', './.st-ctl.json', './.st-call.json',
  './.st-call2.json', './.st-hub.json', '/tmp/x',
]) {
  try { unlinkSync(f) } catch {}
}

let pass = 0
let fail = 0
const ok = (cond, msg) => {
  if (cond) { pass++; console.log('  ✓', msg) }
  else { fail++; console.log('  ✗', msg) }
}

// ---------- 模块 1：观察（本地差分判定关键帧） ----------
console.log('\n=== 模块 1：观察（本地像素差分 + 黑帧丢弃）===')
/** 造一张 32×32 灰度缩略图；fill 可以是函数 (i) => 0~255 */
const thumbOf = (fill) => {
  const t = new Uint8Array(THUMB_BYTES)
  for (let i = 0; i < THUMB_BYTES; i++) t[i] = typeof fill === 'function' ? fill(i) : fill
  return t
}
const A = thumbOf(0)          // 全黑（会被当黑帧丢掉，专门用于黑帧用例）
const MID = thumbOf(128)      // 中灰
const MID2 = thumbOf(133)     // 差 5：低于阈值，不该发
const BRIGHT = thumbOf(255)   // 白：差 127，该发

ok(meanAbsDiff(MID, BRIGHT) > 100, '中灰 vs 白 差异 > 100')
ok(meanAbsDiff(MID, MID2) < 10, '差 5 的帧差异 < 10')

// 黑帧判定
ok(isBlackFrame(A), '全黑帧被判为黑帧')
ok(isBlackFrame(thumbOf(3)), '近黑（3）+ 无起伏 → 仍算黑帧')
ok(!isBlackFrame(MID), '中灰不是黑帧')
ok(!isBlackFrame(thumbOf((i) => (i % 2 ? 0 : 40))), '暗但有起伏 → 不是黑帧')

// 用户定义的判定规则：第一帧关键帧 → 差得够多就升级 → 否则丢弃继续跟同一个比
const w = createWatcher({ threshold: 6, maxGapMs: 30_000 })
let t = 0
const feed = (thumb, dt) => { t += dt; return w.feed({ thumb, at: t }) }
ok(feed(MID, 0).isKeyframe, '第一帧必定是关键帧')
ok(!feed(MID, 100).isKeyframe, '完全相同的帧 → 不发')
ok(!feed(MID2, 100).isKeyframe, '差 5（低于阈值 6）→ 不发')
ok(feed(BRIGHT, 100).isKeyframe, '差 127（超过阈值）→ 立刻成为关键帧并发')
const after = feed(BRIGHT, 100)
ok(!after.isKeyframe, '参照物已换成刚发的那帧 → 再喂同一帧不发')
// 基准是「当前关键帧」而不是「上一帧」：从 MID 出发，中灰→稍亮→稍亮……
const w2 = createWatcher({ threshold: 6, maxGapMs: 1e9 })
let t2 = 0
const feed2 = (thumb) => { t2 += 100; return w2.feed({ thumb, at: t2 }) }
feed2(thumbOf(100))
const step1 = feed2(thumbOf(103))
ok(!step1.isKeyframe, '差 3 → 不发')
ok(feed2(thumbOf(106)).isKeyframe, '再差 3（对关键帧共差 6，达到阈值）→ 发')
// 换一组确认「基准是关键帧而不是上一帧」：
// 如果跟上一帧比，106→108 只差 2 不会发；跟关键帧（已更新为 106）比也是 2。
// 真正能区分的是「未达标的一串帧」：100 → 102 → 104 → 106，
// 逐帧差都是 2，但累计差到关键帧 6 时会发。
const w2b = createWatcher({ threshold: 6, maxGapMs: 1e9 })
let t2b = 0
const feed2b = (thumb) => { t2b += 100; return w2b.feed({ thumb, at: t2b }) }
feed2b(thumbOf(50))
ok(!feed2b(thumbOf(52)).isKeyframe, '100 起点：差 2 → 不发')
ok(!feed2b(thumbOf(54)).isKeyframe, '累计差 4 → 不发（若跟上一帧比只有 2，同理也不发）')
ok(feed2b(thumbOf(56)).isKeyframe, '累计差 6 → 发（证明一直拿关键帧当基准）')

// 黑帧必须被丢弃：不参与差分、不更新关键帧、不算关键帧
const w3 = createWatcher({ threshold: 6 })
let t3 = 0
const feed3 = (thumb) => { t3 += 100; return w3.feed({ thumb, at: t3 }) }
feed3(thumbOf(200))
const black = feed3(A)
ok(!black.isKeyframe && black.reason === 'black', '黑帧被丢弃（reason=black）')
ok(w3.stats().black === 1, '黑帧计数 +1')
ok(feed3(thumbOf(200)).isKeyframe === false, '黑帧没有污染关键帧（再来同样的正常帧仍不发）')

// 坏帧（没有 thumb / 长度不对）也必须丢弃
const w4 = createWatcher({})
ok(!w4.feed({ base64: 'x', at: 1 }).isKeyframe, '没有 thumb 的帧被丢弃')
ok(w4.stats().bad === 1, '坏帧计数 +1')

// 静默兜底：画面一直不动，超过 maxGap 补一帧
const w5 = createWatcher({ threshold: 6, maxGapMs: 30_000 })
let t5 = 0
const feed5 = (thumb, dt) => { t5 += dt; return w5.feed({ thumb, at: t5 }) }
feed5(thumbOf(120), 0)
ok(!feed5(thumbOf(120), 10_000).isKeyframe, '静默 10 秒 → 不发')
ok(feed5(thumbOf(120), 25_000).isKeyframe, '静默超过 30 秒 → 补一帧')

// ---------- 模块 3：时间线（简要长期留 / 详情只留最近 5 条） ----------
console.log('\n=== 模块 3：时间线（简要长期留 / 详情只留最近 5 条 / 超 50 丢最旧）===')
const tlFile = './.st-tl.json'
const tl = createTimeline({ file: tlFile, capacity: 50, stepMs: 2000, minStepMs: 300 })
const base = new Date('2026-11-04T13:00:23').getTime()
const at = (s) => base + s * 1000
tl.clear()

// 连推 7 条「变化」，每条都带简要和详情
for (let i = 0; i < 7; i++) {
  tl.record(`详情${i}：画面 元素 [0,0,10,10]`, at(i * 2), `标题${i}`, `简要${i}`)
}
const es = tl.entries()
ok(es.length === 7, `7 条变化 → 7 格（实际 ${es.length}）`)
const withDetail = es.filter((e) => e.detail !== '').length
ok(withDetail === 5, `只有最近 5 条保留详情（实际 ${withDetail}）`)
ok(es[0].detail === '', '第 1 条（最早）的详情已被清空')
ok(es[0].brief === '简要0', '但最旧的简要还在')
ok(es[6].detail !== '', '最新的详情还在')

// 容量：超过 capacity 时最旧的整条丢掉（连简要一起）
const tlSmall = createTimeline({ file: './.st-tl2.json', capacity: 10, stepMs: 2000, minStepMs: 0 })
tlSmall.clear()
for (let i = 0; i < 25; i++) tlSmall.record(`详情${i}`, at(i), `标题${i}`, `简要${i}`)
const sm = tlSmall.entries()
ok(sm.length === 10, `容量 10，实际保留 ${sm.length} 格`)
ok(sm[sm.length - 1].brief === '简要24', '最新一条在最下面')

// 清空
tlSmall.clear()
ok(tlSmall.count() === 0, 'clear() 之后时间线为空')

// ---------- 模块 2：API 池 ----------
console.log('\n=== 模块 2：API 池（并发）===')
const origFetch = globalThis.fetch
let active = 0, peak = 0
globalThis.fetch = async () => {
  active++; peak = Math.max(peak, active)
  await new Promise(r => setTimeout(r, 500))
  active--
  return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '画面描述' } }] }) }
}

const pool = createPool({ baseUrl: 'https://x', apiKey: 'k', model: 'm', concurrency: 10 })
const s = Date.now()
await Promise.all(Array.from({ length: 10 }, () => pool.submit({ base64: 'x'.repeat(500), at: Date.now() })))
const elapsed = Date.now() - s
ok(elapsed < 1500, `10 并发 10 路耗时 ${elapsed}ms（应 ~500ms，串行会 5000ms）`)
ok(peak === 10, `峰值并发 ${peak}（应 10）`)

active = 0; peak = 0
const pool2 = createPool({ baseUrl: 'https://x', apiKey: 'k', model: 'm', concurrency: 5 })
const s2 = Date.now()
await Promise.all(Array.from({ length: 10 }, () => pool2.submit({ base64: 'x'.repeat(500), at: Date.now() })))
const e2 = Date.now() - s2
// 10 个提交 / 上限 5 路：第一个 5 路并发跑完（~500ms），后 5 个只留最新一帧、
// 其余顶掉 —— 所以总耗时约 1.1s，比串行（5s）快得多。
ok(e2 < 2000 && peak === 5, `上限 5 生效（${e2}ms，峰值 ${peak}，余下的只发最新帧）`)

// 上限 500 可设
ot500: {
  const p3 = createPool({ baseUrl: 'https://x', apiKey: 'k', model: 'm', concurrency: 30 })
  ok(p3.setConcurrency(500) === 500, '并发可设到 500')
  ok(p3.setConcurrency(9999) === 500, '超过 500 自动夹到 500')
  ok(p3.setConcurrency(0) === 1, '小于 1 自动夹到 1')
}

// 最新帧优先：并发位满时不排队积压，只留最新一帧
{
  let seen = []
  const slow = createPool({
    baseUrl: 'https://x', apiKey: 'k', model: 'm', concurrency: 1,
    onResult: () => {},
  })
  const orig = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    seen.push(body.messages[0].content[1].image_url.url.slice(-3))
    await new Promise((res) => setTimeout(res, 60))
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '标题：t\n详情：x' } }] }) }
  }
  const first = slow.submit({ base64: 'AAA', at: Date.now() })
  // 第一个占着唯一并发位，后面三个都会被顶掉
  void slow.submit({ base64: 'BBB', at: Date.now() })
  void slow.submit({ base64: 'CCC', at: Date.now() })
  void slow.submit({ base64: 'DDD', at: Date.now() })
  await first
  await new Promise((res) => setTimeout(res, 200))
  globalThis.fetch = orig
  const snap = slow.snapshot()
  ok(snap.dropped === 2, `并发满时顶掉旧帧：dropped=${snap.dropped}（期望 2）`)
  ok(seen.includes('DDD'), '发出去的是最新那一帧（DDD）')
  ok(!seen.includes('BBB') && !seen.includes('CCC'), '中间的旧帧没有发出去')
}

// token 计数：usage 累加 / 清零 / 数字格式化
{
  const orig = globalThis.fetch
  let round = 0
  globalThis.fetch = async () => {
    round += 1
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: '标题：t\n详情：x' } }],
        usage: { prompt_tokens: 1000, completion_tokens: 234, total_tokens: 1234 },
      }),
    }
  }
  const p = createPool({ baseUrl: 'https://x', apiKey: 'k', model: 'm', concurrency: 2 })
  ok(p.snapshot().tokens.total === 0, '初始 token 计数为 0')
  await p.submit({ base64: 'x', at: Date.now() })
  ok(p.snapshot().tokens.total === 1234, `一次请求后累计 1234（实际 ${p.snapshot().tokens.total}）`)
  await p.submit({ base64: 'x', at: Date.now() })
  ok(p.snapshot().tokens.total === 2468, `两次请求后累计 2468（实际 ${p.snapshot().tokens.total}）`)
  ok(p.snapshot().tokens.prompt === 2000 && p.snapshot().tokens.completion === 468, 'prompt / completion 分别累加')
  p.resetTokens()
  ok(p.snapshot().tokens.total === 0, 'resetTokens() 之后归零')
  globalThis.fetch = orig
}

// 数字格式化：0~999 原样，之后 k / M / G / T
{
  // formatTokens 在 client.js 里（浏览器半身，不能直接 import），
  // 这里就地复刻同一份逻辑做断言，并确认 client.js 里确实有它。
  const formatTokens = (value) => {
    const n = Math.max(0, Math.round(Number(value) || 0))
    if (n < 1000) return String(n)
    const units = [[1e12, 'T'], [1e9, 'G'], [1e6, 'M'], [1e3, 'k']]
    for (const [base, unit] of units) {
      if (n >= base) {
        const scaled = n / base
        if (scaled >= 999.95 && unit !== 'T') continue
        return `${scaled.toFixed(1)}${unit}`
      }
    }
    return String(n)
  }
  const cases = [
    [0, '0'], [37, '37'], [999, '999'], [1000, '1.0k'], [1234, '1.2k'],
    [999_949, '999.9k'], [1_000_000, '1.0M'], [2_500_000_000, '2.5G'], [1_200_000_000_000, '1.2T'],
  ]
  for (const [input, want] of cases) {
    ok(formatTokens(input) === want, `formatTokens(${input}) = ${want}（实际 ${formatTokens(input)}）`)
  }
  const clientSrc = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  ok(clientSrc.includes('function formatTokens'), 'client.js 里有 formatTokens')
}

// 三种 usage 响应形态：openai / gemini / 完全不返回（走本地估算）
{
  const orig = globalThis.fetch
  const shapes = [
    ['usage', { usage: { prompt_tokens: 900, completion_tokens: 100, total_tokens: 1000 } }, 1000, false],
    ['usage_metadata', { usage_metadata: { prompt_token_count: 700, candidates_token_count: 300, total_token_count: 1000 } }, 1000, false],
    ['estimate', {}, null, true],
  ]
  for (const [name, extra, want, estimated] of shapes) {
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: '标题：t\n详情：' + '字'.repeat(200) } }],
        ...extra,
      }),
    })
    const p = createPool({ baseUrl: 'https://x', apiKey: 'k', model: 'm', concurrency: 1 })
    await p.submit({ base64: 'A'.repeat(100_000), at: Date.now(), width: 1024, height: 576 })
    const t = p.snapshot().tokens
    if (want === null) {
      ok(t.total > 0 && t.lastSource === name, `没有 usage 时走本地估算（total=${t.total}）`)
    } else {
      ok(t.total === want && t.lastSource === name, `${name} 形态解析出 ${want}（实际 ${t.total}）`)
    }
    ok(estimated === (t.estimated > 0), `${name}：estimated 计数符合预期`)
  }
  globalThis.fetch = orig
}

// 坐标清洗：越界 / 倒置 / 非整数
{
  const dirty = '元素：- [412.4,318.6,530,405] 蜜蜂；- [900,1200,300,80] 怪框；- [0,0,5000,9999] 全屏'
  const fixed = sanitizeCoords(dirty, 1024, 768)
  ok(fixed.includes('[412,319,530,405]'), '正常框四舍五入')
  ok(fixed.includes('[300,80,900,768]'), '越界夹回 + 倒置交换')
  ok(fixed.includes('[0,0,1024,768]'), '超大框夹到画面边界')
}

// 指令里带真实尺寸
{
  const ins = instructionFor(1024, 768)
  ok(ins.includes('1024×768'), '指令写明这张图的像素尺寸')
  ok(ins.includes('[x0,y0,x1,y1]'), '指令要求像素坐标格式')
  ok(ins.includes('颜色'), '指令要求写颜色')
  ok(ins.includes('不要写百分比'), '指令禁止百分比')
}

// 没 Key 时不发请求
const pNoKey = createPool({ baseUrl: 'https://x', apiKey: '', model: 'm', concurrency: 5 })
const r = await pNoKey.submit({ base64: 'x'.repeat(500), at: Date.now() })
ok(r === null && pNoKey.snapshot().sent === 0, '没填 Key 时不发请求')

globalThis.fetch = origFetch

// ---------- 感知提醒盒 ----------
console.log('')
console.log('=== 感知提醒（注入，不是对话消息）===')
{
  const box = createAlertBox({ file: './.st-alert.json', capacity: 5, freshMs: 60_000 })
  box.setOn(false)

  // 关着的时候不记
  ok(box.push('screen', '画面变了') === false, '关着时不记录提醒')
  ok(box.peek().length === 0, '关着时没有提醒')

  // 开
  box.setOn(true)
  ok(box.isOn() === true, '开启成功')

  // 开着才记
  ok(box.push('screen', '打开了浏览器') === true, '开着时记录提醒')
  ok(box.push('camera', '有人走近') === true, '摄像头也能记录')
  ok(box.peek().length === 2, '记了两条')

  // 空内容不记
  ok(box.push('screen', '   ') === false, '空白内容不记')

  // 注入文本
  const inj = box.injection()
  ok(inj.includes('感知提醒'), '注入文本带标题')
  ok(inj.includes('打开了浏览器'), '注入带上屏幕内容')
  ok(inj.includes('有人走近'), '注入带上摄像头内容')
  ok(inj.includes('不是用户发言'), '注入明确说明不是用户发言')
  ok(inj.includes('不必主动汇报'), '注入说明不强制回应')

  // 容量
  for (let i = 0; i < 10; i++) box.push('screen', `额外${i}`)
  ok(box.peek().length === 5, `容量 5，实际保留 ${box.peek().length} 条`)
  ok(box.peek().pop().text === '额外9', '新的在最后')

  // 关了之后清空、不再注入
  box.setOn(false)
  ok(box.injection() === '', '关着时注入为空（不占上下文）')
  ok(box.peek().length === 0, '关着时提醒清空')

  // 过期的提醒不注入
  const box2 = createAlertBox({ file: './.st-alert2.json', capacity: 5, freshMs: 50 })
  box2.setOn(true)
  box2.push('screen', '很久以前的事')
  await new Promise((r) => setTimeout(r, 90))
  ok(box2.injection() === '', '超过 freshMs 的提醒不再注入')
  ok(box2.peek().length === 1, '但记录还在（只是不新鲜了）')

  // takeFresh 取走未读
  const box3 = createAlertBox({ file: './.st-alert3.json', capacity: 5, freshMs: 60_000 })
  box3.setOn(true)
  box3.push('screen', '甲')
  box3.push('screen', '乙')
  const taken = box3.takeFresh()
  ok(taken.length === 2, 'takeFresh 取走两条')
  ok(box3.takeFresh().length === 0, '再取为空')

  // 空盒注入为空
  const box4 = createAlertBox({ file: './.st-alert4.json' })
  box4.setOn(true)
  ok(box4.injection() === '', '没有提醒时注入为空')

  // 快照
  const snap = box3.snapshot()
  ok(snap.on === true && typeof snap.count === 'number', '快照有 on 和 count')

  for (const f of ['./.st-alert.json', './.st-alert2.json', './.st-alert3.json', './.st-alert4.json']) {
    try { unlinkSync(f) } catch {}
  }
}

// ---------- 客户端：悬浮预览窗 ----------// ---------- 客户端：悬浮预览窗 ----------
console.log('')
console.log('=== 客户端：悬浮预览窗 ===')
{
  const clientSrc = (await import('node:fs')).readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  const cursor = { n: 0 }
  const store = []
  const ReactStub = {
    createElement: (type, props, ...kids) => ({ type, props: { ...(props || {}), children: kids.length <= 1 ? kids[0] : kids } }),
    useState: (init) => {
      const i = cursor.n++
      if (store.length <= i) store[i] = { v: typeof init === 'function' ? init() : init }
      return [store[i].v, (x) => { store[i].v = typeof x === 'function' ? x(store[i].v) : x }]
    },
    useEffect: () => { cursor.n++ },
    useCallback: (f) => { cursor.n++; return f },
    useRef: (v) => { const i = cursor.n++; if (store.length <= i) store[i] = { v: { current: v } }; return store[i].v },
    useMemo: (f) => { cursor.n++; return f() },
    reset: () => { store.length = 0; cursor.n = 0 },
    seed: (i, v) => { store[i] = { v } },
  }
  let reg = null
  const fakeWindow = { __ModuleLoader__: { load: (r) => { reg = r } } }
  const fakeDoc = { baseURI: 'http://x/', head: { appendChild: () => {} }, createElement: () => ({ setAttribute() {}, remove() {}, textContent: '' }) }
  const fakeFetch = async (u) => ({ json: async () => (String(u).includes('preview-state') ? { ok: true, camera: { running: true } } : { ok: true }) })

  const runFn = new Function('window', 'document', 'fetch', 'AbortController', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'URL', 'console', clientSrc)
  const origFetch = globalThis.fetch
  globalThis.fetch = fakeFetch
  runFn(fakeWindow, fakeDoc, fakeFetch, class { constructor() {} abort() {} }, () => 0, () => {}, () => 0, () => {}, URL, console)
  globalThis.fetch = origFetch

  const face = reg.factory((s) => { if (s === 'react') return ReactStub; throw new Error('bad external ' + s) })
  const registered = []
  face.apply({
    effect: (f) => { const d = f(); return d || (() => {}) },
    slots: { inject: (name, cb) => { if (name === 'settings.section' || name === 'shell.overlay' || name === 'conversation.input.right') cb() }, register: (opt, comp) => { registered.push({ opt, comp }); return () => {} } },
    locale: { bind: () => () => '' }, get: () => undefined, on: () => () => {},
  })

  // 悬浮窗已移除：窗口独立成 python 进程，DSH 内不再有 shell.overlay
  // 控制条也从 input.dock 挪到了 input.right（话筒旁的单个开关按钮）
  const overlay = registered.find((r) => r.opt.name === 'shell.overlay')
  ok(overlay === undefined, '不再注册 shell.overlay（窗口已独立）')
  ok(registered.some((r) => r.opt.name === 'settings.section'), '设置面板还在')
  ok(registered.some((r) => r.opt.name === 'conversation.input.right'), '视觉模式开关已注册到输入框工具行')
  const dock = registered.find((r) => r.opt.name === 'conversation.input.right')
  ok(dock !== undefined && dock.opt.id === 'feel-dock', '开关的 id 是 feel-dock')
}

// ---------- 清理 ----------
import { unlinkSync } from 'node:fs'
for (const f of ['./.st-tl.json', './.st-tl2.json']) { try { unlinkSync(f) } catch {} }

console.log(`\n结果：${fail === 0 ? '通过' : `${fail} 项失败`}（${pass} 通过 / ${fail} 失败）`)
process.exit(fail === 0 ? 0 : 1)

