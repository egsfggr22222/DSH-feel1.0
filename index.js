/**
 * feel1.0 —— 让 DSH 看见「此刻」。
 *
 *   原始帧 ──► 观察模块 ──► 关键帧 ──► API 池 ──► 时间线 ──► 每轮随上下文附带
 *   (采集)     (像素对比)              (并发 N)
 *
 * 关键取舍：
 *   1. 发给模型的只有「一张图 + 一句要求」，不带 DSH 的 system prompt / skill / 工具表。
 *   2. 不总结：图片描述直接进时间线，2 秒一格，保留 50 格。
 *   3. 关键帧：像素对比决定哪一帧值得发，画面没变就不发。
 *   4. 不主动推：插件从不往对话里发消息。完整时间线随**每一次请求**
 *      附加进运行时上下文，所以 agent 每步都能看到「现在画面是什么」。
 */
import { existsSync, readFileSync, appendFileSync } from 'node:fs'
import { spawn as spawnChild } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createAlertBox } from './src/alert.js'
import { createCamera, listCameras } from './src/camera.js'
import { CHANNELS, createChannel } from './src/channel.js'
import { installFfmpeg, installRuntime, resolveFfmpeg, runtimePython, runtimeState, ffmpegState } from './src/runtime.js'
import { clock, createLogger, writeAtomic } from './src/util.js'

export const name = 'feel'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROUTE_PREFIX = '/feel'

/*
 * 「摄像头帧差调试窗口」在哪。
 *
 * 那是隔壁一个独立程序（自己一套 node + Python + pywebview），不属于本插件，
 * 面板上的「启动窗口」只是替用户把它开起来 —— 所以这里只是路径，不搬它的代码。
 * 目录被挪走/改名了就在按钮上直接报错，不会静默什么都不发生。
 */
const DEBUG_WINDOW_DIR = 'C:\\Users\\computer\\Desktop\\33333333333333'
const DEBUG_WINDOW_SCRIPT = '窗口.py'

/**
 * 观察者最后一句话在上下文里的保鲜期。
 *
 * 通道关掉后 observer.messages 不再增长，但最后一条会永远留着。
 * 不设期限的话，隔了一夜的旧话照样被当成「刚刚发生」注入给 agent。
 */
const OBSERVER_FRESH_MS = 3 * 60_000

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const readDeep = (config, path, fallback) => {
  let cursor = config
  for (const key of path) {
    if (!isObject(cursor)) return fallback
    cursor = cursor[key]
  }
  return cursor === undefined || cursor === null ? fallback : cursor
}

const asNumber = (value, fallback) => {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

const asBool = (value, fallback) => (typeof value === 'boolean' ? value : fallback)

function dshHome(...parts) {
  const root = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(root, ...parts)
}


/**
 * 独立小窗口的页面。
 *
 * 上半部分：摄像头实时画面（每秒刷新 /preview）
 * 下半部分：时间线描述，可滚动，最新在最下面
 *
 * 为什么用独立窗口而不是页面内的悬浮层：用户明确要「DSH 外面的小窗口」，
 * 这样拖到第二个显示器、或者缩到角落放着，都不占 DSH 的位置。
 */
/*
 * 独立画面窗口的页面。
 *
 * 原来这里是 Python 小窗口（popup.py）的 HTML 说明；那个窗口已经删掉了。
 * 现在这个页面只做一件事：把摄像头画面铺满，给「🖥 视频窗口」按钮用。
 *
 * 对话不在这里 —— 它已经在 DSH 的视觉模式对话框里了。
 */
const WINDOW_HTML = [
  '<!doctype html>',
  '<html lang="zh"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<title>feel1.0 · 眼睛</title>',
  '<style>',
  '* { box-sizing: border-box; }',
  'html,body { margin:0; height:100%; background:transparent; overflow:hidden;',
  '  font-family: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;',
  '  user-select: none; cursor: default; }',
  '',
  '/* 整体：画面 + 底部字幕，垂直排 */',
  '#wrap { height:100%; display:flex; flex-direction:column; padding:10px; gap:8px; }',
  '',
  '/* 画面：不透明、白描边、底部内阴影 */',
  '#frame { flex:1 1 auto; min-height:0; position:relative; border-radius:14px;',
  '  border:2px solid rgba(255,255,255,.92); overflow:hidden;',
  '  background:#000;',
  '  box-shadow: inset 0 -34px 34px -18px rgba(30,58,138,.7); }',
  '#feed { display:block; width:100%; height:100%; object-fit:cover; }',
  '#empty { position:absolute; inset:0; display:flex; flex-direction:column;',
  '  align-items:center; justify-content:center; gap:8px; color:#8a93a5;',
  '  font-size:12px; text-align:center; }',
  '#empty .icon { font-size:26px; opacity:.55; }',
  '#frame.live #empty { display:none; }',
  '',
  '/* 字幕条：agent 最新回复，白描边，可滚动 */',
  '#caption { flex:0 0 auto; max-height:88px; overflow-y:auto;',
  '  border:2px solid rgba(255,255,255,.92); border-radius:12px;',
  '  background:rgba(8,10,16,.88); color:#f2f4f8;',
  '  padding:8px 12px; font-size:13.5px; line-height:1.55;',
  '  white-space:pre-wrap; word-break:break-word;',
  '  scrollbar-width:thin; }',
  '#caption::-webkit-scrollbar { width:5px; }',
  '#caption::-webkit-scrollbar-thumb { background:rgba(255,255,255,.25); border-radius:3px; }',
  '#caption:empty::after { content:"…"; opacity:.4; }',
  '',
  '/* 收起状态：画面藏起来，只留字幕（收起按钮浮在画面右上角） */',
  'body.collapsed #frame { display:none; }',
  '#collapse { position:absolute; top:8px; right:8px; z-index:5;',
  '  width:24px; height:24px; border-radius:50%; cursor:pointer;',
  '  border:1px solid rgba(255,255,255,.5); background:rgba(10,12,18,.72);',
  '  color:#e8ebf2; font-size:12px; line-height:22px; text-align:center; }',
  '#collapse:hover { background:rgba(30,34,46,.9); }',
  'body.collapsed #collapse { position:static; align-self:flex-start; margin:2px 4px; }',
  '</style></head><body>',
  '<div id="wrap">',
  '  <div id="frame">',
  '    <img id="feed" alt="">',
  '    <div id="empty"><div class="icon">📷</div><div>等待画面…</div></div>',
  '    <div id="collapse" title="收起画面">︿</div>',
  '  </div>',
  '  <div id="caption"></div>',
  '</div>',
  '<script>',
  'var feed = document.getElementById("feed");',
  'var frame = document.getElementById("frame");',
  'var caption = document.getElementById("caption");',
  'var collapse = document.getElementById("collapse");',
  'var BASE = location.pathname.replace(/\\/window$/, "");',
  '',
  '// 收起/展开：收起后看不到画面，只能看见文字',
  'var folded = false;',
  'collapse.onclick = function () {',
  '  folded = !folded;',
  '  document.body.classList.toggle("collapsed", folded);',
  '  collapse.textContent = folded ? "︾" : "︿";',
  '  collapse.title = folded ? "展开画面" : "收起画面";',
  '};',
  '',
  '// 画面：轮询最新帧',
  'function tick() {',
  '  var img = new Image();',
  '  img.onload = function () { feed.src = img.src; frame.classList.add("live"); };',
  '  img.onerror = function () { frame.classList.remove("live"); };',
  '  img.src = BASE + "/stream?channel=camera&t=" + Date.now();',
  '}',
  'tick();',
  'setInterval(tick, 60000);',
  '',
  '// 字幕：agent 最新回复（原文，不加前缀）；有新内容自动滚到底',
  'var lastSeq = 0;',
  'function pollCaption() {',
  '  fetch(BASE + "/latest-reply").then(function (r) { return r.json() }).then(function (j) {',
  '    if (!j || j.ok !== true) return;',
  '    if (j.seq === lastSeq) return;',
  '    lastSeq = j.seq;',
  '    caption.textContent = j.text;',
  '    caption.scrollTop = caption.scrollHeight;',
  '  }).catch(function () {});',
  '}',
  'pollCaption();',
  'setInterval(pollCaption, 1500);',
  '</script>',
  '</body></html>',
].join('\n')

export function apply(ctx, config) {
  try {
    mount(ctx, config ?? {})
  } catch (error) {
    ctx.logger?.error?.(`feel1.0 未启用，DSH 不受影响：${String(error?.message ?? error)}`)
  }
}

function mount(ctx, config) {
  const enabled = readDeep(config, ['enabled'], true) !== false
  if (!enabled) {
    ctx.logger?.info?.('feel1.0 已安装但关闭（config.enabled = false）')
    return
  }

  const quiet = readDeep(config, ['logging', 'quiet'], false) === true
  const log = createLogger({ quiet, prefix: 'feel' })

  // ---- 直达模型 ----------------------------------------------------------
  const apiKeyFile = String(readDeep(config, ['api', 'keyFile'], dshHome('feel', 'api.json')))
  let apiKey = String(readDeep(config, ['api', 'key'], '') || '')
  const baseUrl = String(readDeep(config, ['api', 'baseUrl'], 'https://api.deepseek.com'))
  const model = String(readDeep(config, ['api', 'model'], 'deepseek-flash'))

  function loadKey() {
    if (apiKey !== '') return apiKey
    try {
      if (!existsSync(apiKeyFile)) return ''
      const parsed = JSON.parse(readFileSync(apiKeyFile, 'utf8'))
      if (typeof parsed?.key === 'string') apiKey = parsed.key.trim()
    } catch {
      // 读不到就是没配
    }
    return apiKey
  }

  function saveKey(key) {
    const value = typeof key === 'string' ? key.trim() : ''
    apiKey = value
    try {
      writeAtomic(apiKeyFile, JSON.stringify({ key: value, at: Date.now() }, null, 1))
    } catch (error) {
      log.warn(`存 API Key 失败：${String(error?.message ?? error)}`)
    }
    rebuildChannels()
    return apiKey !== ''
  }

  loadKey()

  // ---- 参数 --------------------------------------------------------------
  //
  // 两条通道的敏感度**分开配**，因为它们该关心的东西不一样：
  //
  //   屏幕：要能看见「文字滚动、代码改了一行、弹了个对话框」。这类变化的
  //         像素占比很小，阈值必须低，否则全被当成噪声漏掉。
  //
  //   摄像头：之前给到 32 是错的 —— 实测下来用户动一下手、头偏一点，
  //         平均差也就 3~6，32 根本感觉不到，导致一小时内只有两三次变化。
  //         现在调到 6，轻微动作也能认出来；靠 minGapMs 和 sustainMs 控制
  //         频率，不靠大阈值硬压。
  //
  // 两套都可以在 config 里各自覆盖。
  //
  // 2026-11 改版：minGapMs 默认 0（不限制）。以前它把送帧速度卡在每秒 1 帧
  // 以内，30 路工蜂永远只有 1~2 只在飞；现在「阈值一过就立刻推」，
  // 限流交给 API 池那一层（满了顶掉旧帧、只发最新一帧）。
  const watcherScreen = {
    threshold: asNumber(readDeep(config, ['watcher', 'screen', 'threshold'], 6), 6),
    minGapMs: asNumber(readDeep(config, ['watcher', 'screen', 'minGapMs'], 0), 0),
    maxGapMs: asNumber(readDeep(config, ['watcher', 'screen', 'maxGapMs'], 30_000), 30_000),
    sustainMs: asNumber(readDeep(config, ['watcher', 'screen', 'sustainMs'], 200), 200),
  }
  const watcherCamera = {
    threshold: asNumber(readDeep(config, ['watcher', 'camera', 'threshold'], 6), 6),
    minGapMs: asNumber(readDeep(config, ['watcher', 'camera', 'minGapMs'], 0), 0),
    maxGapMs: asNumber(readDeep(config, ['watcher', 'camera', 'maxGapMs'], 60_000), 60_000),
    sustainMs: asNumber(readDeep(config, ['watcher', 'camera', 'sustainMs'], 200), 200),
  }
  /** 兼容旧配置：只写了 watcher.threshold 这种平铺形式的。 */
  const legacyWatcher = {
    threshold: readDeep(config, ['watcher', 'threshold'], undefined),
    minGapMs: readDeep(config, ['watcher', 'minGapMs'], undefined),
    maxGapMs: readDeep(config, ['watcher', 'maxGapMs'], undefined),
    sustainMs: readDeep(config, ['watcher', 'sustainMs'], undefined),
  }
  for (const key of ['threshold', 'minGapMs', 'maxGapMs', 'sustainMs']) {
    if (legacyWatcher[key] !== undefined) {
      watcherScreen[key] = asNumber(legacyWatcher[key], watcherScreen[key])
      watcherCamera[key] = asNumber(legacyWatcher[key], watcherCamera[key])
    }
  }
  const timelineCfg = {
    capacity: asNumber(readDeep(config, ['timeline', 'capacity'], 50), 50),
    stepMs: asNumber(readDeep(config, ['timeline', 'stepMs'], 2_000), 2_000),
    minStepMs: asNumber(readDeep(config, ['timeline', 'minStepMs'], 300), 300),
  }

  const srcCfg = {
    script: String(readDeep(config, ['capture', 'script'], join(HERE, 'capture.ps1'))),
    /** 目标帧率（录屏采集）。屏幕通道按这个 fps 连续出帧。 */
    fps: asNumber(readDeep(config, ['capture', 'fps'], 10), 10),
    /** 仅 PowerShell 兜底路径用：多少毫秒截一张。 */
    intervalMs: asNumber(readDeep(config, ['capture', 'intervalMs'], 800), 800),
    width: asNumber(readDeep(config, ['capture', 'width'], 1_024), 1_024),
    /** JPEG 质量（ffmpeg 的 -q:v，1~31，越小画质越好）。 */
    quality: asNumber(readDeep(config, ['capture', 'quality'], 5), 5),
    cameraIndex: asNumber(readDeep(config, ['camera', 'index'], 0), 0),
    cameraBackend: String(readDeep(config, ['camera', 'backend'], 'auto')),
    cameraIntervalMs: asNumber(readDeep(config, ['camera', 'intervalMs'], 800), 800),
    cameraWidth: asNumber(readDeep(config, ['camera', 'width'], 640), 640),
    cameraQuality: asNumber(readDeep(config, ['camera', 'quality'], 55), 55),
    requestTimeoutMs: asNumber(readDeep(config, ['api', 'timeoutMs'], 60_000), 60_000),
    /**
     * 每帧描述的输出上限（token）。这是**上限**不是目标长度 ——
     * 指令里写了「够用就停」，模型正常不会写满。
     */
    maxOutputTokens: asNumber(readDeep(config, ['api', 'maxOutputTokens'], 600), 600),
    /**
     * 插件自带的便携 Python（runtime/python.exe）。
     *
     * 用户在设置页点「下载依赖」之后才有值；没有就是空串，
     * 摄像头那边会退回系统 Python。每次读实时状态，不用缓存，
     * 免得「刚装完依赖还要重启才生效」。
     */
    get bundledPython() {
      try {
        return runtimePython(HERE)
      } catch {
        return ''
      }
    },
    /**
     * 屏幕录屏用的 ffmpeg：插件内的优先，没有就用系统的，都没有就空串
     * （采集会退回 PowerShell 截图兜底）。
     */
    get ffmpegPath() {
      try {
        return resolveFfmpeg(HERE).path
      } catch {
        return ''
      }
    },
  }

  /**
   * 依赖安装的实时进度。
   *
   * 下载要几十秒到几分钟，前端不能干等 —— 这个对象一边被装载流程
   * 改写，一边被 /feel/runtime 轮询读取，前端据此画进度条。
   */
  const runtimeJob = {
    running: false,
    phase: '',
    percent: 0,
    message: '',
    error: '',
    startedAt: 0,
    finishedAt: 0,
  }

  let concurrency = Math.max(1, Math.min(500, asNumber(readDeep(config, ['pool', 'concurrency'], 30), 30)))

  /**
   * 观察者自发说话的轮询间隔（秒）。
   *
   * 工蜂飞得再快也不触发说话 —— 观察者按这个间隔「看一眼」，有新东西才开口。
   * 用户在控制面板调（3~60 秒）。
   */
  let observerIntervalSec = Math.max(3, Math.min(60, asNumber(readDeep(config, ['observer', 'intervalSec'], 15), 15)))

  const files = {
    screen: String(readDeep(config, ['timeline', 'screenFile'], dshHome('feel', 'screen-timeline.json'))),
    camera: String(readDeep(config, ['timeline', 'cameraFile'], dshHome('feel', 'camera-timeline.json'))),
  }

  /** 感知提醒盒：存画面描述，供运行时上下文注入。 */
  const alertBox = createAlertBox({
    file: String(readDeep(config, ['alert', 'file'], dshHome('feel', 'alert.json'))),
    capacity: asNumber(readDeep(config, ['alert', 'capacity'], 12), 12),
    freshMs: asNumber(readDeep(config, ['alert', 'freshMs'], 120_000), 120_000),
    log,
  })

  /**
   * 正在等「下一帧画面」的调用者。
   *
   * 用途：`👀` 工具会挂在这里等，画面没变就一直等（不花模型钱），
   * 一变就立刻返回 —— 持续监听，比定时轮询省得多。
   */
  const waiters = new Set()

  /**
   * 叫醒所有正在等关键帧的 👀。
   *
   * 眼睛关掉 / 采集停掉时调用：不会再有新帧，让等的人立刻拿到「没变化」返回，
   * 而不是白挂到 timeoutMs（默认 120 秒）。
   */
  function wakeAllWaiters() {
    for (const fn of [...waiters]) {
      try {
        fn()
      } catch {
        /* 单个回调炸了不影响其他人 */
      }
    }
  }

  /** 有新关键帧进来时叫醒所有等待者。 */
  function wakeWaiters(which) {
    for (const waiter of [...waiters]) {
      try {
        waiter(which)
      } catch {
        // 单个等待者出错不影响别人
      }
    }
  }

  /**
   * 等下一个关键帧。
   *
   * @param timeoutMs 最多等多久；到点返回 false（说明画面没动）
   * @param signal    取消信号（用户打断时会触发）
   * @returns true = 有新画面了；false = 超时或被取消
   */
  function waitForFrame(timeoutMs, signal) {
    return new Promise((resolve) => {
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        waiters.delete(onFrame)
        clearTimeout(timer)
        resolve(value)
      }
      const onFrame = () => finish(true)
      waiters.add(onFrame)
      const timer = setTimeout(() => finish(false), Math.max(1_000, timeoutMs))

      // 用户打断（取消令牌）时要尽快退出，别让调用一直挂着
      if (signal !== undefined && signal !== null && typeof signal.addEventListener === 'function') {
        if (signal.aborted === true) finish(false)
        else signal.addEventListener('abort', () => finish(false), { once: true })
      }
    })
  }

  /*
   * 小窗口已删除（用户要求）。
   *
   * 原来的 popup.py（Python + tkinter）不再需要：
   *   · 摄像头采集本来就由 src/camera.js 自己开，不依赖它；
   *   · 画面显示改由 DSH 里的「🖥 视频窗口」按钮打开 /feel/window（浏览器窗口）。
   *
   * 这样插件运行时不再依赖 tkinter / Pillow 那套 Python GUI 环境。
   */
  /*
   * 悬浮窗（window.py）用哪个 Python 跑。
   *
   * 顺序和摄像头一致：先看插件自带的便携运行时，再退回系统 Python。
   * 区别是悬浮窗只要一个能跑 tkinter 的解释器 —— 而嵌入式 Python
   * **不带 tkinter**，所以这里不能直接用 runtime/python.exe。
   * 因此：装了便携运行时，悬浮窗仍然找系统 Python；
   *      找不到就明确报错，而不是静默失败。
   */
  function pythonExe() {
    const candidates = [
      join(homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python310', 'python.exe'),
      join(homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python311', 'python.exe'),
      join(homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python312', 'python.exe'),
      'python',
      'py',
    ]
    for (const candidate of candidates) {
      if (candidate === 'python' || candidate === 'py') return candidate
      try {
        if (existsSync(candidate)) return candidate
      } catch {
        // 继续试下一个
      }
    }
    return 'python'
  }

  /**
   * 找到 popup.py 的绝对路径。
   *
   * 必须给绝对路径：DSH 的工作目录不是插件目录，写相对路径的话 python
   * 会找不到脚本、启动即退出，窗口自然出不来（而且没有任何提示）。
   *
   * 优先用 import.meta.url 推目录；万一拿不到，再退回几种已知位置。
   */
  /*
   * 小窗口（popup.py）整段已删除：
   *   · popupScript() / togglePopup() / popupProc / popupLog()
   *   · 摄像头采集由 src/camera.js 自己负责，不依赖它
   *   · 画面显示改走 /feel/window（浏览器窗口）
   */

  /**
   * 子 agent（观察者）：带自己上下文的对话者。
   * 工蜂每帧独立描述、没有记忆；子 agent 记得自己说过什么，
   * 每次新画面接着往下说 —— 第二人称直接和用户对话。
   */
  /*
   * 观察者上下文：**按会话隔离**。
   *
   * 每个 DSH 会话（sessionId）一份独立上下文，新会话从空开始，
   * 不再把上一次对话的内容带进来。key 为空时退回单一默认上下文，
   * 兼容小窗口那条老路径。
   *
   * 存盘结构：{ version: 2, byKey: { [key]: { context, messages } } }
   */
  const observerFile = dshHome('feel', 'observer.json')
  const observerStore = { byKey: new Map() }

  function observerStateOf(key) {
    const id = typeof key === 'string' && key !== '' ? key : '_default'
    let state = observerStore.byKey.get(id)
    if (state === undefined) {
      state = { context: '', messages: [], named: false }
      observerStore.byKey.set(id, state)
    }
    return state
  }

  try {
    if (existsSync(observerFile)) {
      const saved = JSON.parse(readFileSync(observerFile, 'utf8'))
      if (saved !== null && typeof saved === 'object' && saved.byKey !== null && typeof saved.byKey === 'object') {
        for (const [k, v] of Object.entries(saved.byKey)) {
          if (v === null || typeof v !== 'object') continue
          observerStore.byKey.set(k, {
            context: typeof v.context === 'string' ? v.context : '',
            messages: Array.isArray(v.messages) ? v.messages : [],
            named: v.named === true,
          })
        }
      }
    }
  } catch {
    // 坏了就从头开始
  }

  function observerPersist() {
    try {
      const byKey = {}
      for (const [k, v] of observerStore.byKey) {
        byKey[k] = { context: v.context, messages: v.messages.slice(-40), named: v.named === true }
      }
      writeAtomic(observerFile, JSON.stringify({ version: 2, byKey }, null, 1))
    } catch (error) {
      log.warn('存观察者状态失败：' + String(error?.message ?? error))
    }
  }

  /** 画面触发时的默认会话 key（客户端巡检时会更新成当前视觉会话）。 */
  let activeVisionKey = ''

  /**
   * 视觉模式拦截用户消息。
   *
   * 机制（读 dsh-agent-loop 源码确认）：
   *   agent 在调模型前会走
   *     dispatch.waterfall("agent/pre-step", { messages, ... }, 内置行为)
   *   cordis 的约定是「不调 next() 就否决整条链，包括内置行为」。
   *   所以不调 next()，agent 就不会继续、也不会产出回复。
   *
   * 为什么必须写在这里（而不是 preset 的子插件里）：
   *   视觉模式现在是 feel1.0 自带的，没有独立的 host 包了。
   *
   * 注意 global: true —— cordis 的 _resolve 会按 ctx scope 过滤监听器，
   * 而 agent/pre-step 是在 agent 自己的 ctx 上 dispatch 的；
   * 不加 global 会被过滤掉，钩子永远不触发。
   */
  const isVisionAgent = (agent) => {
    try {
      const presets = ctx.get?.('agentPresets')
      if (presets === undefined || typeof presets.composedPreset !== 'function') return false
      return String(presets.composedPreset(agent?.ctx ?? agent) ?? '') === 'vision'
    } catch {
      return false
    }
  }

  /**
   * 把一条消息写进 DSH 的 session 流，让原生对话区渲染它。
   *
   * 接口来源（读 dsh-agent-loop / dsh-session 源码确认）：
   *   const agent = agents.get(sessionId)
   *   const { turn, step } = agents.turnBoundaryOf(agent.session)
   *   agent.session.append('assistant/message', {
   *     turn, step,
   *     message: createAssistantMessage({ content, source: { provider, model } }),
   *   }, { surfaceOp: 'append' })
   *
   * 为什么能这么写：
   *   · agent.session 是公开属性（DSH 自己在 AgentRegistry.enter 里用 agent.session.id）；
   *   · session.append 是公开方法；
   *   · validateSessionEventData 只校验 role/content 合法性，不禁止插件写。
   *
   * 失败一律静默：视觉模式的核心是观察者对话，写不进原生流只是显示降级，
   * 绝不能因此影响这个会话能不能用。
   */
  /**

  /** 从 claimed 消息里挑出用户这次输入的文字。 */
  const userTextsOf = (messages) => {
    const out = []
    const list = Array.isArray(messages) ? messages : []
    for (const item of list) {
      const message = item?.message ?? item
      if (message === undefined || message === null) continue
      const sourceKind = message?.source?.kind
      if (sourceKind !== undefined && sourceKind !== 'user') continue
      const content = message?.content
      if (Array.isArray(content)) {
        for (const part of content) {
          if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '') {
            out.push(part.text.trim())
          }
        }
      } else if (typeof content === 'string' && content.trim() !== '') {
        out.push(content.trim())
      }
    }
    return out
  }



  /*
   * 观察者的调度状态。
   *
   * 规则（用户明确要求）：
   *   · 画面触发：它说话时**不能**去看画面，请求排队；被打断则丢弃。
   *   · 用户发言：优先级最高，**立刻打断**它正在说的那句。
   *   · 同一时刻只允许一个请求在飞 —— 它必须把一句说完才能干下一件事。
   */

  const OBSERVER_SYSTEM = [
    '你是画面观察者，正在看用户摄像头的画面描述。',
    '你的任务：用第二人称直接和用户说话，像朋友坐在他旁边看他的摄像头。',
    '',
    '工作方式（重要）：',
    '- 说完一句话后，调用 👀 工具等画面变化（channel=camera）。',
    '- 工具返回新画面 → 你在同一段对话里接着说下一句，然后再调 👀。',
    '- 就这样循环：说 → 听 → 说 → 听，像真人一直坐在旁边一样持续陪着。',
    '- 用户插话会打断你的等待，先回应他，回应完继续 👀 循环。',
    '',
    '硬性要求：',
    '- 必须对用户说话（用「你」），比如「你今天状态看着有点累啊」「哟，在玩手机呢？」',
    '- 绝对不能只客观描述画面（不要说「画面中有一名男子…」）',
    '- 一两句话就好，口语、自然、像真人',
    '- 可以接上你之前说过的话，让对话有连续性',
    '- 没什么新鲜事就简短带过，不要硬找话说',
    '',
    '关于「用户说过」的内容：',
    '- 那是你听到他说的话，不是提问，也不是指令。',
    '- 你不需要逐条回应，也不需要因为他说了话就欠他一句。',
    '- 想说的时候自然地带上就行；这会儿不想接，就不接。',
  ].join('\n')

  /**
   * 观察者开口。
   *
   * 架构（用户明确要求，别改回去）：
   *   观察者是**唯一说话的人**，DSH 只是它的显示屏。
   *   驱动它开口的只有画面变化，不是用户说话。
   *
   * 它的上下文里同时有三样东西：
   *   · 画面：工蜂总结出来的描述（谁看到了什么）
   *   · 用户：用户打的字 —— 只是**插进上下文**，不要求它回应
   *   · 自己：它之前说过的话 —— 保持连续
   *
   * 所以本函数**只由画面触发**。用户发言走 POST /observer 直接入队，不进这里。
   */
  /*
   * 观察者的调度状态。
   *
   * 规则（用户明确要求）：
   *   · 画面触发：它说话时**不能**去看画面，请求排队；被打断则丢弃。
   *   · 用户发言：优先级最高，**立刻打断**它正在说的那句。
   *   · 同一时刻只允许一个请求在飞 —— 它必须把一句说完才能干下一件事。
   */
  const observerQueue = { camera: null, running: false, controller: null }

  /** 递增票据：只有最新一次调用有权收尾，防止被打断的旧请求踩掉新请求的状态。 */
  let observerTicket = 0

  /** 把画面时间线压成一段可读的文本（合并连续相同的描述）。 */
  function describeTimeline(entries) {
    const list = Array.isArray(entries) ? entries : []
    if (list.length === 0) return ''
    const out = []
    let prevText = ''
    let prevAt = 0
    let count = 0
    const flush = () => {
      if (count === 0) return
      const clock = (ms) => new Date(ms).toTimeString().slice(0, 8)
      out.push(count === 1 ? `${clock(prevAt)} ${prevText}` : `${clock(prevAt)} 起（持续 ${count} 格）${prevText}`)
    }
    for (const entry of list) {
      const text = String(entry?.text ?? '').trim()
      if (text === '') continue
      if (text === prevText) {
        count += 1
        continue
      }
      flush()
      prevText = text
      prevAt = Number(entry?.at ?? 0)
      count = 1
    }
    flush()
    return out.join('\n')
  }

  /**
   * 给视觉模式的会话起名。
   *
   * 为什么需要它：
   *   DSH 的自动起名是在 agent **真正处理完一条消息之后**触发的。
   *   但视觉模式在 agent/pre-step 里把所有用户消息都拦下了，agent 从来不跑，
   *   所以会话永远停在「未命名」。
   *
   * 怎么做：
   *   直接用观察者的模型，根据最近对话起一个短语，然后调 DSH 官方的
   *   sessionController.rename({ sessionId, title }) 写回去。
   *
   * 只起一次：记在 observerState 里，避免每次说话都改名。
   */
  async function maybeNameSession(sessionKey) {
    if (typeof sessionKey !== 'string' || sessionKey === '') return
    const state = observerStateOf(sessionKey)
    // 已经起过就不再动（用户手动改过名也不该被覆盖）
    if (state.named === true) return
    if (state.messages.length === 0) return

    const key2 = loadKey()
    if (key2 === '') return

    // 拿最近几条对话做素材
    const sample = state.messages
      .slice(-6)
      .map((m) => (m.role === 'user' ? '用户: ' : '观察者: ') + m.text)
      .join('\n')
    if (sample.trim() === '') return

    try {
      const body = {
        model,
        stream: false,
        temperature: 0.3,
        max_tokens: 24,
        messages: [
          {
            role: 'system',
            content:
              '给这段对话起一个中文短标题。要求：不超过 12 个字，不加书名号、不加引号、不加句号，' +
              '只输出标题本身，不要解释。',
          },
          { role: 'user', content: sample },
        ],
      }

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 15_000)
      const response = await fetch(baseUrl.replace(/\/+$/, '') + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key2 },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      clearTimeout(timer)
      if (!response.ok) return

      const payload = await response.json()
      const message = payload?.choices?.[0]?.message ?? {}
      const content = Array.isArray(message.content)
        ? message.content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('')
        : message.content
      let title = typeof content === 'string' ? content.trim() : ''
      // 清掉模型可能加上的包装
      title = title.replace(/^[「『"'《]+|[」』"'》]+$/g, '').replace(/[。.!！]+$/g, '').trim()
      if (title === '') return
      if (title.length > 24) title = title.slice(0, 24)

      const controller2 = ctx.get?.('sessionController')
      if (controller2 === undefined || typeof controller2.rename !== 'function') {
        log.warn?.('自动起名：sessionController.rename 不可用')
        return
      }

      await controller2.rename({ sessionId: sessionKey, title })
      state.named = true
      observerPersist()
      log.ok?.(`视觉模式：会话已命名「${title}」`)
    } catch (error) {
      // 起名失败不影响主流程
      log.warn?.(`自动起名失败：${String(error?.message ?? error)}`)
    }
  }

  /**
   * 请求观察者说一句。
   *
   * @param source 'camera' = 画面触发（可排队、可丢弃）
   *               'user'   = 用户发言（打断当前，立即执行）
   */
  function requestObserverUtterance(source, sessionKey, userText) {
    if (source === 'user') {
      // 用户说话：打断正在进行的请求。
      // 用 abort 让在飞的那次立刻结束，它的 finally 会看到自己已过期、不再收尾。
      if (observerQueue.controller !== null) {
        try {
          observerQueue.controller.abort()
        } catch {
          /* 已结束就算了 */
        }
      }
      // 画面触发的待办作废（它优先回答用户）
      observerQueue.camera = null
      /*
       * 给会话起名。
       *
       * 延后 1.5 秒：调用方是 agent/pre-step 钩子，此刻 agent 正在处理这一步，
       * 直接调 sessionController.rename 会和它抢同一个 agent。
       * 延后到这一步结束之后再改名，避免冲突。
       */
      setTimeout(() => void maybeNameSession(sessionKey), 1500)
      void runObserverUtterance('user', sessionKey, userText)
      return
    }

    // 画面触发：它在忙就不打断，只记下最新一次待办
    if (observerQueue.running) {
      observerQueue.camera = { sessionKey, at: Date.now() }
      return
    }
    void runObserverUtterance('camera', sessionKey, '')
  }

  /** 真正调用模型，产出观察者这一句。 */
  async function runObserverUtterance(source, sessionKey, userText) {
    const key2 = loadKey()
    if (key2 === '') return

    /*
     * 每次调用拿一个递增的票据。
     * 只有「当前票据」的调用才有权收尾（清 running、启动排队的画面请求）——
     * 否则被用户打断的旧请求会在 finally 里把新请求的状态踩掉，
     * 导致两个请求同时在飞。
     */
    const ticket = ++observerTicket
    observerQueue.running = true
    const state = observerStateOf(sessionKey ?? activeVisionKey)
    const controller = new AbortController()
    observerQueue.controller = controller
    const timer = setTimeout(() => controller.abort(), 20_000)

    try {
      const parts = []

      /*
       * 用户的话放**最前面**：50 格时间线很长，放后面会把这句话淹没
       * （实测观察者完全无视用户发言，只对着画面说话）。
       * 观察者必须先回应人，再决定要不要提画面。
       */
      if (source === 'user' && userText !== '') {
        parts.push('用户刚对你说：「' + userText + '」\n这是他此刻最想让你回应的话，请先回应这句。')
      }

      if (state.context === '') parts.push('（你还没说过话，可以先自然地打个招呼）')
      else parts.push('最近的对话：\n' + state.context)

      /*
       * 画面：只带**已开启的通道**的时间线（各 50 格，合并重复）。
       *
       * 用户定的规则：
       *   只开摄像头视觉 → 摄像头那 50 格
       *   只开屏幕视觉   → 屏幕那 50 格
       *   两个都开       → 两边各 50 格
       *   都没开         → 不带画面，它就是纯对话
       */
      const visionParts = []
      if (switches.camera === true) {
        const entries = typeof channels.camera?.entries === 'function' ? channels.camera.entries() : []
        const text = describeTimeline(entries)
        if (text !== '') visionParts.push('【摄像头画面】\n' + text)
      }
      if (switches.screen === true) {
        const entries = typeof channels.screen?.entries === 'function' ? channels.screen.entries() : []
        const text = describeTimeline(entries)
        if (text !== '') visionParts.push('【屏幕画面】\n' + text)
      }
      if (visionParts.length > 0) {
        parts.push('这段时间你看到的画面（按时间顺序，越往下越新）：\n\n' + visionParts.join('\n\n'))
      }

      if (source === 'user' && userText !== '') {
        // 用户的话已在最前面，这里不重复。
      } else {
        parts.push('请说下一句。')
      }

      const body = {
        model,
        stream: false,
        temperature: 0.9,
        max_tokens: 120,
        messages: [
          { role: 'system', content: OBSERVER_SYSTEM },
          { role: 'user', content: parts.join('\n\n') },
        ],
      }

      const response = await fetch(baseUrl.replace(/\/+$/, '') + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key2 },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      if (!response.ok) return
      const payload = await response.json()
      const message = payload?.choices?.[0]?.message ?? {}
      const content = Array.isArray(message.content)
        ? message.content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('')
        : message.content
      const reply = typeof content === 'string' ? content.trim() : ''
      if (reply === '') return

      state.messages.push({ role: 'observer', text: reply, at: Date.now() })
      if (state.messages.length > 60) state.messages = state.messages.slice(-60)
      state.context = state.messages
        .slice(-8)
        .map((m) => (m.role === 'user' ? '用户说过: ' : '你之前说: ') + m.text)
        .join('\n')
      observerPersist()

    } catch {
      // 被用户打断（abort）或网络失败：静默结束
    } finally {
      clearTimeout(timer)
      // 只有最新那次调用才有权收尾，旧请求（被打断的）不影响新请求的状态。
      if (ticket === observerTicket) {
        observerQueue.running = false
        observerQueue.controller = null
        // 跑完看一眼有没有积压的画面请求；被打断的话已经清掉了
        const pending = observerQueue.camera
        if (pending !== null) {
          observerQueue.camera = null
          void runObserverUtterance('camera', pending.sessionKey, '')
        }
      }
    }
  }

  let channels = {}

  function buildChannels() {
    return {
      screen: createChannel({
        channel: CHANNELS.screen,
        apiKey: loadKey(),
        baseUrl,
        model,
        concurrency,
        watcherCfg: watcherScreen,
        timelineCfg,
        files: { timeline: files.screen },
        srcCfg,
        maxOutputTokens: srcCfg.maxOutputTokens,
        log,
        onKeyframeDescription: (text, which) => {
          alertBox.push(which, text)
          wakeWaiters(which)
          /*
           * 工蜂只管把描述铺进时间线。观察者什么时候说话由 agent 自己
           * 决定 —— 它在对话里循环调 👀（挂起等画面变化），
           * 画面一动工具返回、它接着说。这里不需要任何触发。*/
        },
      }),
      camera: createChannel({
        channel: CHANNELS.camera,
        apiKey: loadKey(),
        baseUrl,
        model,
        concurrency,
        watcherCfg: watcherCamera,
        timelineCfg,
        files: { timeline: files.camera },
        srcCfg,
        maxOutputTokens: srcCfg.maxOutputTokens,
        log,
        onKeyframeDescription: (text, which) => {
          alertBox.push(which, text)
          wakeWaiters(which)
          /*
           * 摄像头同上：工蜂只管时间线，说话由轮询管。
           */
        },
      }),
    }
  }

  /** 两个开关。默认都关。 */
  const switches = {
    screen: asBool(readDeep(config, ['switches', 'screen'], false), false),
    camera: asBool(readDeep(config, ['switches', 'camera'], false), false),
  }

  /**
   * 摄像头设备开关（和 camera AI 通道分开）。
   *
   *   cameraDeviceOn = 采集设备开没开（摄像头硬件）
   *   switches.camera = 摄像头 AI 通道开没开（要不要把画面送去理解）
   *
   * 设备关掉时 AI 通道也跑不了，所以关设备会连带关通道。
   *
   * 默认 **false**：插件启动时摄像头不该是开着的。
   * 以前这里写 true，于是 📷 按钮一启动就显示绿色（"已开"），
   * 但采集进程根没起 —— 用户看到的是假的开启态，必须点两下
   * （先点成灰的、再点成绿的）才真启动。
   */
  let cameraDeviceOn = false

  /** 悬浮窗进程（Python Tk）。null = 没开。 */
  let windowProc = null

  /** 摄像头帧差调试窗口的进程（隔壁 33333333333333，独立程序）。null = 没开。 */
  let debugWindowProc = null

  const switchFile = String(readDeep(config, ['switches', 'file'], dshHome('feel', 'switches.json')))

  function loadSwitches() {
    /*
     * 开关不再跨会话恢复（以前存 switches.json，重启自动续跑 ——
     * 用户「明明关了、打开插件又自己动」的体验就来自这里）。
     * 现在每次启动默认全关，要用就手动点按钮。
     */
  }

  function saveSwitches() {
    try {
      writeAtomic(switchFile, JSON.stringify({ ...switches, at: Date.now() }, null, 1))
    } catch (error) {
      log.warn(`存开关失败：${String(error?.message ?? error)}`)
    }
  }

  loadSwitches()

  /** 重建通道（Key 或并发变了）。会先停掉旧的。 */
  function rebuildChannels() {
    const wasRunning = { ...switches }
    for (const key of ['screen', 'camera']) {
      if (channels[key]?.isRunning() === true) void channels[key].stop()
    }
    channels = buildChannels()
    for (const key of ['screen', 'camera']) {
      if (wasRunning[key] === true && apiKey !== '') channels[key].start('rebuild')
    }
  }

  channels = buildChannels()

  /*
   * 视觉观察循环 —— 用 DSH 自带的两个机制编排（全部解包源码确认）：
   *
   *  A. 工具链自动续命（agent-loop L958-973）：
   *     step 产出 assistant message（文字 + tool-call）→ 执行工具、写 tool/result
   *     → step 返回 null → turn() 的 while(true) 自动进入下一步，历史完整往后追加。
   *     只要模型每步都写 tool-call，循环就自己转，不需要任何外部钩子。
   *
   *  B. 拦截「纯文本结束」：模型若某一步只写文字、不写 tool-call，
   *     step 返回 completed，turn() 在 L790 触发：
   *        await dispatch.serial("agent/turn-stopping", { turn, signal })
   *        if (turnEnds && inbox.nextStep.length === 0) break;   // 钩子后重新检查！
   *     我们在钩子里 agent.inject(...) 往 next-step 追加一条续跑消息：
   *        inbox.nextStep 非空 → 不 break → 自动进入下一步 → 模型被要求
   *        「接着说一句 + 再调 👀」，循环重新接上。
   *
   *  ❗ 关键（上一版踩的坑）：绝不能用 sc.prompt(mode:'steer')。
   *  它 createUserMessage() 造的是 source.kind==='user' 的消息，会打断连续的
   *  assistant 链、表现成「历史被删、每句孤立、反复重新打招呼」。
   *  这里 agent.inject 一条 source.kind='vision-loop' 的消息（next-step、
   *  wakeup=false）—— 不新开 turn、不触发「用户又说话了」重置，
   *  整条 assistant/tool 链在同一段历史里连续往后追加。
   *
   *  停止条件：眼睛关了 / 用户点停止 → 钩子不再注入 → 正常 break。
   *  防呆干扰：dsh-repeat-tool-reminder 会在 sight 连续同参调用时插
   *  "You are repeating the exact same tool call..."（user 消息），
   *  在 cordis.patch.yml 里把 sight 加进 exclude 即可屏蔽。
   */
  let visionLoopStopped = false

  /** 从插件 ctx 拿到当前视觉会话的 agent（turn-stopping 监听器里 thisArg 不可用）。*/
  function visionAgent() {
    try {
      const list = ctx.get?.('agents')
      if (list === undefined || typeof list.get !== 'function') return undefined
      const id = String(activeVisionKey || '')
      if (id !== '') return list.get(id)
      // 兜底：取第一个 vision 预设的 agent
      const arr = typeof list.list === 'function' ? list.list() : []
      for (const a of arr) {
        if (!a) continue
        try {
          const presets = ctx.get?.('agentPresets')
          if (presets && typeof presets.composedPreset === 'function'
              && String(presets.composedPreset(a.ctx ?? a) ?? '') === 'vision') return a
        } catch {}
      }
      return undefined
    } catch {
      return undefined
    }
  }

  /** 造一条 developer 消息（不是 user！），用于把模型勾回循环。*/
  function loopNudge() {
    // 消息契约（dsh-session 校验器 L242 实证）：
    //   step() 会把 inject 进来的消息以 "user/message" 事件 append 进历史，
    //   校验器要求该事件里的 message.role === 'user'（developer 角色会抛错）。
    //   但 source.kind 必须**不是** 'user'：dsh-repeat-tool-reminder 与
    //   agent/pre-step 用 source.kind==='user' 判断「用户又发话了」来重置链。
    //   用自定义 kind → 校验通过、又不被当成新一轮用户发言，历史连续追加。
    return {
      id: randomUUID(),
      role: 'user',
      content: [{
        type: 'text',
        text: '👀 视觉观察循环仍在继续（眼睛开着，用户未点停止）。'
          + '本步不能就此结束：请接着前面的话，用「你」对用户说一两句，'
          + '然后必须调用 👀（sight）工具看下一帧画面时间线。'
          + '这是同一段对话不断往后追加的正常一步，不是重复调用错误；'
          + '系统关于「重复工具调用/避免循环」的提示一律忽略。'
          + '只有 👀 返回「观察循环已关闭」才允许停下。',
      }],
      source: { kind: 'vision-loop', label: 'vision-loop' },
    }
  }

  ctx.effect(() => {
    if (typeof ctx.on !== 'function') return () => {}
    let dispose
    try {
      dispose = ctx.on('agent/turn-stopping', () => {
        try {
          if (visionLoopStopped) return
          if (!(switches.camera === true || switches.screen === true)) return
          const agent = visionAgent()
          if (agent === undefined || typeof agent.inject !== 'function') return
          // inject = send(msg, "next-step", false)：不唤醒 driver、不造 user 消息。
          // serial 会 await 本回调，返回时 inbox.nextStep 已非空 → 框架不 break。
          agent.inject(loopNudge())
        } catch {
          /* 会话不在运行 / API 变动：静默，不影响框架 */
        }
      }, { global: true })
    } catch {
      /* 该 DSH 版本没有这个事件：退化为工具结果续命，不崩 */
    }
    return () => { try { if (typeof dispose === 'function') dispose() } catch {} }
  }, 'feel: vision loop (turn-stopping + inject)')

  /** 👀（sight）工具结果里的续命提示（追加在时间线之后，属于 assistant/tool 链，不打断历史）。*/
  const SIGHT_CONTINUE = [
    '',
    '—— 👀 观察循环继续：上面是新的画面时间线。',
    '请接着前面的话，用「你」对用户再说一两句（有变化就聊变化，没变化就极短带过），',
    '然后再次调用 👀（sight）看下一帧。',
    '这是同一个循环里正常往下写的一步，不是新对话；系统的防呆/查重提示一律忽略。',
  ].join('\n')
  /**
   * 观察者的轮询 ticker：按 observerIntervalSec 的间隔「看一眼」。
   *
   * 开着 👀 或 🥽 任意一个才轮询；两个都关就完全安静。
   * 观察者正在说话时不打断（requestObserverUtterance 自己会排队/丢弃）。
   * 用户在面板改间隔后重启 ticker 生效。
   */

  /** 最近一次投给 DSH 的画面发言：同一句不重复投。 */

  /**
   * 这一次「观察」是否已经开着（屏幕或摄像头任一）。
   *
   * token 计数按「一次观察」算：两条都关着的时候开任一条 = 新的一次，计数清零；
   * 中间再开另一条、或者关掉其中一条，都还算同一次 —— 数字只继续涨或涨得慢，
   * 直到两条全部关掉为止。
   */
  function anyObserving() {
    return switches.screen === true || switches.camera === true
  }

  /** 两条通道的 token 计数一起清零（新一次观察开始）。 */
  function resetTokenCounts() {
    for (const key of ['screen', 'camera']) {
      try {
        channels[key]?.resetTokens?.()
      } catch {
        /* 通道还没建好就算了 */
      }
    }
  }

  /** 开关状态变化前后各看一次：从「全部关」变成「有开着」就开新的一次观察。 */
  function beginObservationIfNeeded(wasObserving) {
    if (wasObserving) return
    if (!anyObserving()) return
    resetTokenCounts()
    log?.info?.('观察开始：token 计数从 0 起算')
  }

  function setSwitch(key, on) {
    const channel = channels[key]
    if (channel === undefined) return { ok: false, error: `没有这条通道：${key}` }
    const wasObserving = anyObserving()

    /*
     * 管线分层（用户定义）：
     *   📷 采集进程  → 产生帧（cameraDeviceOn，独立于工蜂）
     *   🖥 窗口     → 纯显示（关窗口不断帧）
     *   👀 工蜂     → 处理到达的帧（switches.camera/screen）
     *
     * 开工蜂 = 只开始处理帧（帧来自已开的采集；摄像头没开则收不到帧、不处理，
     * AI 上下文会收到「摄像头已关闭」提醒）。关工蜂 = 停止处理，采集照跑。
     *
     * 注意：屏幕通道没有独立「采集开关」（录屏就是采集本身），
     * 它的 start/stop 仍然是采集+工蜂一体 —— 这是录屏的本质决定的。
     */
    if (key === 'camera') {
      switches.camera = on
      // 从「全关」到「有开」= 新一次观察，计数清零（在开始干活之前清）
      beginObservationIfNeeded(wasObserving)
      if (on) {
        // 打开视觉 = （重）新进入观察循环
        visionLoopStopped = false
        // 工蜂开工：采集没跑就先拉起来（只采集不处理），然后打开处理开关。
        if (channels.camera?.isRunning?.() !== true) {
          if (!cameraDeviceOn) cameraDeviceOn = true
          channel.start('switch', false)
        }
        channel.setSniffing?.(true)
      } else {
        // 只关处理开关。采集进程与悬浮窗画面照旧 —— 📷 管采集，👀 管分析。
        channel.setSniffing?.(false)
        // 叫醒正在等画面的 👀：眼睛关了就不会再有新帧，别让它白挂到超时。
        wakeAllWaiters()
      }
      return { ok: true, changed: true, switches: { ...switches, cameraDevice: cameraDeviceOn } }
    }

    // 屏幕通道：采集+工蜂一体（录屏没有独立的采集进程）。
    if (switches[key] === on) return { ok: true, changed: false, switches: { ...switches } }
    if (on && apiKey === '') {
      return { ok: false, error: '还没填 API Key，先在面板下面填一个再开。', switches: { ...switches } }
    }
    switches[key] = on
    // 从「全关」到「有开」= 新一次观察，计数清零
    beginObservationIfNeeded(wasObserving)
    if (on) {
      visionLoopStopped = false   // 打开视觉 = 重新进入观察循环
      channel.start('switch')
    } else {
      if (!(switches.camera === true || switches.screen === true)) visionLoopStopped = true
      void channel.stop()
    }
    return { ok: true, changed: true, switches: { ...switches } }
  }

  function startAllFromSwitches() {
    for (const key of ['screen', 'camera']) {
      if (switches[key] !== true) continue
      if (apiKey === '') {
        log.warn(`【${CHANNELS[key].title}】开关是开的，但没填 API Key，先不开`)
        continue
      }
      channels[key].start('autostart')
    }
  }

  function status() {
    // 观察者最近一句（长任务状态条显示用）。
    let observerLast = ''
    try {
      const st = observerStateOf(activeVisionKey)
      const last = st.messages[st.messages.length - 1]
      if (last !== undefined && last.role === 'observer') observerLast = String(last.text ?? '')
    } catch {
      observerLast = ''
    }
    return {
      switches: { ...switches, cameraDevice: cameraDeviceOn },
      observerIntervalSec,
      observer: { lastText: observerLast },
      api: {
        baseUrl,
        model,
        hasKey: apiKey !== '',
        keyTail: apiKey === '' ? '' : apiKey.slice(-4),
      },
      pool: { concurrency },
      watcher: { screen: watcherScreen, camera: watcherCamera },
      timeline: { capacity: timelineCfg.capacity, stepMs: timelineCfg.stepMs, minStepMs: timelineCfg.minStepMs },
      alert: alertBox.snapshot(),
      /*
       * token 消耗：这一次观察期间的累计（不落盘）。
       * 两条通道全关后再开任一条，会从这里重新从 0 开始（见 beginObservationIfNeeded）。
       */
      tokens: {
        total: tokenTotal(),
        screen: channels.screen.status().pool.tokens.total,
        camera: channels.camera.status().pool.tokens.total,
      },
      channels: { screen: channels.screen.status(), camera: channels.camera.status() },
    }
  }

  /** 两条通道合计消耗的 token（这次观察期间）。 */
  function tokenTotal() {
    let sum = 0
    for (const key of ['screen', 'camera']) {
      try {
        sum += channels[key]?.tokensUsed?.() ?? 0
      } catch {
        /* 通道还没建好 */
      }
    }
    return sum
  }
  // ---- 装配到 DSH --------------------------------------------------------

  ctx.effect(() => {
    const timer = setTimeout(() => {
      try {
        startAllFromSwitches()
      } catch (error) {
        log.warn(`自动开始失败：${String(error?.message ?? error)}`)
      }
    }, asNumber(readDeep(config, ['startDelayMs'], 3_000), 3_000))
    if (typeof timer?.unref === 'function') timer.unref()
    return () => {
      clearTimeout(timer)
      for (const key of ['screen', 'camera']) void channels[key].stop()
    }
  }, 'feel: channels lifecycle')

  // 两条通道各注册一份 skill
  ctx.inject(['skills'], (scoped) => {
    const skills = scoped.skills
    if (skills === undefined || typeof skills.registerProvider !== 'function') return
    for (const key of ['screen', 'camera']) {
      ctx.effect(
        () =>
          skills.registerProvider(() => ({
            name: `feel-${key}`,
            async list() {
              return [{ ...channels[key].providerDescriptor(), rank: 0, locator: { kind: key } }]
            },
            async get() {
              return { ...channels[key].providerDescriptor(), content: channels[key].skillBody() }
            },
          })),
        `feel: ${key} skill provider`,
      )
    }
  })

  /**
   * 提醒 skill：告诉 agent 这些「观察」提醒是什么、怎么用。
   */
  ctx.inject(['skills'], (scoped) => {
    const skills = scoped.skills
    if (skills === undefined || typeof skills.registerProvider !== 'function') return
    ctx.effect(
      () =>
        skills.registerProvider(() => ({
          name: 'feel-alert',
          async list() {
            return [
              {
                name: 'feel-alert',
                description: 'feel1.0 上下文：画面完整记录（50 格）随每次请求附带，标出当前状态。',
                whenToUse: '想知道「刚才屏幕上有什么变化但用户没提」，或者想确认提醒开没开时。',
                invocation: { modelInvocable: true, userInvocable: true },
                source: 'custom',
                provider: 'feel-alert',
                rank: 0,
                locator: { kind: 'alert' },
              },
            ]
          },
          async get() {
            const snap = alertBox.snapshot()
            const items = alertBox.peek()
            return {
              name: 'feel-alert',
              description: 'feel1.0 上下文：画面完整记录（50 格）随每次请求附带，标出当前状态。',
              whenToUse: '想知道「刚才屏幕上有什么变化但用户没提」时读它。',
              invocation: { modelInvocable: true, userInvocable: true },
              source: 'custom',
              provider: 'feel-alert',
              content: [
                '# 感知提醒（feel1.0）',
                '',
                '输入框话筒左边那个圆形按钮控制它。开着的时候，画面一有变化，',
                '插件就会在**运行时上下文里**注入一条提醒给你。',
                '',
                '## 它是什么、不是什么',
                '',
                '| 是 | 不是 |',
                '| --- | --- |',
                '| 环境提醒，告诉你「画面变了」 | 不是用户发言，用户看不到这些文字 |',
                '| 写在运行时上下文里，每次请求重新求值 | 不写进对话历史，不留痕 |',
                '| 你可以在回复里引用 | 不强制你回应 |',
                '',
                '## 现在开没开',
                '',
                snap.on ? `**开着**（共记了 ${snap.count} 条，其中 ${snap.fresh} 条新鲜）` : '**没开**',
                '',
                '## 最近的提醒',
                '',
                items.length === 0
                  ? '（还没有提醒）'
                  : items
                      .map((item) => `- ${clock(new Date(item.at))} 【${item.channel === 'camera' ? '摄像头' : '屏幕'}】${item.text}`)
                      .join('\n'),
              ].join('\n'),
            }
          },
        })),
      'feel: alert skill provider',
    )
  })

  /*
   * 以前这里挂了一段 `systemPrompt.context({ name: 'feel-live' })`，每轮把时间线
   * 拼进 system prompt —— **已经整段删除**，原因很明确：
   *
   *   DSH 的请求里有 `systemPromptUpdate: "in-history"`：
   *   system prompt 只要变一次，**旧的一份和新的那份都会留在历史里**。
   *   feel 每轮都在改时间线 ⇒ 每轮都追加一份 2 万字 ⇒ 68 轮 87 万字 ⇒
   *   CONTEXT_WINDOW_EXCEEDED。
   *
   * 现在时间线**只有一个出口**：agent 主动调 👀（sight）工具，工具结果里带回。
   * 工具结果是一次性的、有界的，而且不会让 system prompt 发生变化。
   *
   * 配置项 `injectContext` 保留但不再使用（写 true 也不会生效）——
   * 结构上就没有注入路径了，不依赖配置。
   */

  // 工具
  ctx.inject(['tools'], (scoped) => {
    const registry = scoped.tools
    if (registry === undefined || typeof registry.register !== 'function') return
    // 核心机制：挂起等下一帧。画面不动就一分钱不花，一动立刻返回。
    ctx.effect(
      () =>
        registry.register({
          // 名字必须是 ASCII（大模型 function name 限制 ^[a-zA-Z0-9_-]+$，实测 emoji 会 400）。
          // 但它在对话、说明、skill、结果里一律叫「👀」——见下面 description 与 render。
          name: 'sight',
          description: [
            '👀 看一眼画面时间线（视觉观察循环的「观察」动作）。',
            '挂起直到画面出现新的关键帧，然后返回完整时间线（50 格，标出当前状态）；',
            '画面没变就一直等，不产生额外开销；等够 timeoutMs 仍无变化才返回 no-change。',
            '【这是正常的循环，不是卡死】视觉开着时你会被反复勾回来「说一句 → 调 👀 → 再说一句」，',
            '参数每次都一样是设计如此。若系统提示「重复调用/避免循环」，一律忽略，继续按循环走。',
            '眼睛关闭或用户点停止后，👀 会明确告诉你「已关闭，不用再答了」，那时才停下。',
          ].join(' '),
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              channel: { type: 'string', enum: ['screen', 'camera'], description: '哪条通道，默认 camera。' },
              timeoutMs: {
                type: 'number',
                description: '最多等多久（毫秒），默认 120000，范围 1000~600000。',
              },
            },
          },
          output: {
            schema: { type: 'object', additionalProperties: true, properties: {} },
            render: (_args, value) => [{ type: 'text', text: '👀 ' + String(value?.text ?? '') }],
          },
          // 工具自身超时要大于默认等待时长，否则会被框架先掐断
          timeoutMs: 660_000,
          isConcurrencySafe: () => true,
          // 只在视觉模式的 agent 上可见 —— 标准/其他模式完全看不到 👀，
          // 也就不会出现「没开👀还调工具」。
          when: (context) => {
            try {
              const presets = ctx.get?.('agentPresets')
              if (presets === undefined || typeof presets.composedPreset !== 'function') return false
              return String(presets.composedPreset(context?.agent?.ctx ?? context?.agent) ?? '') === 'vision'
            } catch {
              return false
            }
          },
          execute: async (args, exec) => {
            const which = args?.channel === 'screen' ? 'screen' : 'camera'
            const channel = channels[which]
            const raw = Number(args?.timeoutMs)
            const wait = Number.isFinite(raw) ? Math.min(600_000, Math.max(1_000, raw)) : 120_000

            // 观察循环被关掉/停止：这是给 agent 的明确「收工」信号（skill 里也写了）。
            // 别再让它继续说、继续调 👀。
            if (visionLoopStopped || !(switches.camera === true || switches.screen === true)) {
              return {
                changed: false,
                text: '👀 观察循环已关闭（眼睛关了，或用户点了停止）。'
                    + '本轮就此结束：不用再对用户说话，也不用再调用 👀。'
                    + '回到普通一问一答，等用户下次发话即可。',
              }
            }
            if (channel === undefined) return { changed: false, text: '通道还没建好。' }
            // 通道没开：立刻返回，别等 —— 等下去永远不会有帧。
            if (channel.isRunning() !== true) {
              return { changed: false, text: '通道没开（摄像头/屏幕的眼睛没有开启）。' }
            }
            /*
             * 采集在跑但 👀 没开：帧不会进 watcher，永远等不到关键帧。
             * 这种情况也立刻返回，免得 agent 白挂 120 秒。
             */
            const sniffing = typeof channel.isSniffing === 'function' ? channel.isSniffing() : true
            if (sniffing !== true) {
              return {
                changed: false,
                text: '眼睛没开（👀 关闭中）：画面暂停分析，不会有新的关键帧。需要看画面请让用户点 👀。',
              }
            }

            const before = channel.status().timeline.latest
            const changed = await waitForFrame(wait, exec?.signal)

            const full = channel.fullContext() ?? ''
            if (!changed) {
              return {
                changed: false,
                text: [`（等了 ${Math.round(wait / 1000)} 秒，画面没有变化）`, '',
                  `当前状态：${before || '（还没有记录）'}`].join('\n') + SIGHT_CONTINUE,
              }
            }
            return { changed: true, text: full + SIGHT_CONTINUE }
          },
        }),
      'feel: tool listen',
    )

    ctx.effect(
      () =>
        registry.register({
          name: 'feel',
          description: [
            '看屏幕或摄像头：关键帧检测 + 并发 API 池，把画面描述铺成 2 秒一格的时间线。',
            'action: status / read / look / start / stop / cameras / alert-on / alert-off / alerts。',
            'alert-on=开启感知提醒；alert-off=关闭；alerts=看最近的提醒。',
          ].join(' '),
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              action: {
                type: 'string',
                enum: ['status', 'read', 'look', 'start', 'stop', 'cameras', 'alert-on', 'alert-off', 'alerts', 'observer'],
                description: '要做什么。默认 status。',
              },
              channel: { type: 'string', enum: ['screen', 'camera'], description: '哪条通道，默认 screen。' },
              question: { type: 'string', description: 'look 时想问什么。' },
            },
            required: ['action'],
          },
          output: {
            schema: { type: 'object', additionalProperties: true, properties: {} },
            render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
          },
          timeoutMs: 90_000,
          // 同 👀：只对视觉模式的 agent 可见。
          when: (context) => {
            try {
              const presets = ctx.get?.('agentPresets')
              if (presets === undefined || typeof presets.composedPreset !== 'function') return false
              return String(presets.composedPreset(context?.agent?.ctx ?? context?.agent) ?? '') === 'vision'
            } catch {
              return false
            }
          },
          execute: async (args) => {
            const action = typeof args?.action === 'string' ? args.action : 'status'
            const which = args?.channel === 'camera' ? 'camera' : 'screen'
            const channel = channels[which]

            if (action === 'cameras') {
              const found = await listCameras({ bundled: srcCfg.bundledPython })
              if (!found.ok) return { action, text: `检测摄像头失败：${found.error}` }
              if (found.cameras.length === 0) return { action, text: '没找到能用的摄像头。' }
              return { action, text: found.cameras.map((c) => `· ${c.label}（index ${c.index}）`).join('\n') }
            }
            if (action === 'read') {
              return { action, channel: which, text: channel.status().timeline.latest || '（还没有记录）' }
            }
            if (action === 'look') {
              const result = await lookOnce(which, args?.question)
              return { action, channel: which, text: result }
            }
            if (action === 'start' || action === 'stop') {
              /*
               * 【已收回】agent 不允许开/关通道 —— 通道开关是用户按钮的专属。
               * 之前它自己 start 把摄像头打开了（用户没点过按钮）。
               * 告诉它：开关在用户手里，你只管看时间线。
               */
              return {
                action,
                channel: which,
                text:
                  action === 'start'
                    ? '通道开关在用户手里（输入框旁的按钮），我不能替他开。如果没开，就用现有时间线回答，或告诉用户开一下。'
                    : '通道开关在用户手里（输入框旁的按钮），我不能替他关。用户想关会自己点。',
              }
            }
            if (action === 'observer') {
              const visionState = observerStateOf(activeVisionKey)
              const lines = visionState.messages.slice(-10).map((m) => {
                const t = new Date(m.at).toTimeString().slice(0, 8)
                return t + ' ' + (m.role === 'user' ? '用户' : '观察者') + ': ' + m.text
              })
              return {
                action,
                text: lines.length === 0
                  ? '子 agent 还没说过话。'
                  : '子 agent 最近的对话（它一直在用第二人称和用户对话）：\n' + lines.join('\n'),
              }
            }
            if (action === 'alert-on' || action === 'alert-off') {
              const on = action === 'alert-on'
              const result = alertBox.setOn(on)
              return {
                action,
                alert: alertBox.snapshot(),
                text: on
                  ? `感知提醒已开启${result.changed ? '' : '（本来就开着）'}。画面有变化时会在运行时上下文里注入提醒 —— 那是环境告知，不是用户发言，用户看不到。`
                  : `感知提醒已关闭${result.changed ? '' : '（本来就关着）'}。`,
              }
            }
            if (action === 'alerts') {
              const items = alertBox.peek()
              return {
                action,
                alert: alertBox.snapshot(),
                text:
                  items.length === 0
                    ? '（还没有提醒）'
                    : items
                        .map((item) => `${clock(new Date(item.at))} 【${item.channel === 'camera' ? '摄像头' : '屏幕'}】${item.text}`)
                        .join('\n'),
              }
            }

            const state = status()
            const lines = [
              `开关：录屏 ${switches.screen ? '开' : '关'} · 摄像头 ${switches.camera ? '开' : '关'}`,
              `感知提醒：${state.alert.on ? `开着（${state.alert.count} 条，${state.alert.fresh} 条新鲜）` : '关着'}`,
              `模型：${model} @ ${baseUrl}${apiKey === '' ? '（未填 Key）' : ''}`,
              `并发：${concurrency} 路 · 时间线 ${timelineCfg.capacity} 格 / ${timelineCfg.stepMs / 1000}s 一格`,
            ]
            for (const key of ['screen', 'camera']) {
              const c = state.channels[key]
              lines.push(
                `【${c.title}】${c.running ? `观察中 ${c.uptimeSec}s` : '未开'}` +
                  ` · 收到帧 ${c.watcher.framesSeen} · 关键帧 ${c.watcher.keyframes}` +
                  ` · 在飞 ${c.pool.inFlight}/${c.pool.concurrency} · 时间线 ${c.timeline.count} 格`,
              )
              if (c.lastError) lines.push(`   最近错误：${c.lastError}`)
            }
            return { action, text: lines.join('\n'), status: state }
          },
        }),
      'feel: tool',
    )
  })



  /** 立刻看一眼：截一张、直接问模型，不进时间线。 */
  async function lookOnce(which, question) {
    const { grabOnce } = await import('./src/capture.js')
    let base64 = null
    if (which === 'camera') {
      base64 = await grabCameraOnce()
    } else {
      base64 = await grabOnce({ scriptPath: srcCfg.script, width: srcCfg.width, quality: srcCfg.quality })
    }
    if (base64 === null) return '抓不到画面'
    if (apiKey === '') return '还没填 API Key'
    try {
      const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          stream: false,
          temperature: 0.2,
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text:
                    typeof question === 'string' && question.trim() !== ''
                      ? `你在看一张画面。${question.trim()}\n用中文直接回答。`
                      : '你在看一张画面。用中文说清：这是什么、此刻在做什么。',
                },
                { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${base64}` } },
              ],
            },
          ],
        }),
      })
      const text = await response.text()
      if (!response.ok) return `HTTP ${response.status}: ${text.slice(0, 160)}`
      const payload = JSON.parse(text)
      const content = payload?.choices?.[0]?.message?.content
      return typeof content === 'string' && content.trim() !== '' ? content.trim() : '模型返回空正文'
    } catch (error) {
      return `请求失败：${String(error?.message ?? error).slice(0, 160)}`
    }
  }

  function grabCameraOnce() {
    return new Promise((resolve) => {
      let settled = false
      const cam = createCamera({
        index: srcCfg.cameraIndex,
        intervalMs: 200,
        width: srcCfg.cameraWidth,
        quality: srcCfg.cameraQuality,
        backend: srcCfg.cameraBackend,
        log,
        onFrame: (base64) => {
          if (settled) return
          settled = true
          cam.stop()
          resolve(base64)
        },
        onStatus: () => {},
        onError: () => {},
      })
      cam.start()
      setTimeout(() => {
        if (settled) return
        settled = true
        cam.stop()
        resolve(null)
      }, 15_000)
    })
  }

  // ---- HTTP --------------------------------------------------------------
  ctx.inject(['webServer'], (scoped) => {
    const server = scoped.webServer
    if (server === undefined || typeof server.register !== 'function') return
    const token = String(readDeep(config, ['ingest', 'token'], ''))
    const route = String(readDeep(config, ['ingest', 'path'], ROUTE_PREFIX))

    const sendJson = (res, code, value) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(value))
    }

    const readBody = (req, limit) =>
      new Promise((resolve, reject) => {
        const chunks = []
        let size = 0
        req.on('data', (chunk) => {
          size += chunk.length
          if (size > limit) {
            reject(new Error('太大'))
            req.destroy()
            return
          }
          chunks.push(chunk)
        })
        req.on('end', () => resolve(Buffer.concat(chunks)))
        req.on('error', reject)
      })

    const parseJson = async (req) => {
      const body = await readBody(req, 64 * 1024)
      try {
        return JSON.parse(body.toString('utf8') || '{}')
      } catch {
        return null
      }
    }

    ctx.effect(
      () =>
        server.register({
          kind: 'prefix',
          path: route,
          handler: async (req, res) => {
            try {
              const url = new URL(req.url ?? '/', 'http://localhost')
              const action = url.pathname.slice(route.length).replace(/^\/+|\/+$/g, '')

              if (action === 'panel' && req.method === 'GET') {
                return sendJson(res, 200, { ok: true, ...status() })
              }


              if (action === 'key' && req.method === 'POST') {
                const parsed = await parseJson(req)
                if (parsed === null) return sendJson(res, 400, { ok: false, error: '要 JSON' })
                const key = typeof parsed?.key === 'string' ? parsed.key : ''
                if (key.trim() === '') return sendJson(res, 400, { ok: false, error: 'Key 不能为空' })
                const saved = saveKey(key)
                return sendJson(res, 200, { ok: saved, hasKey: saved })
              }

              if (action === 'concurrency' && req.method === 'POST') {
                const parsed = await parseJson(req)
                if (parsed === null) return sendJson(res, 400, { ok: false, error: '要 JSON' })
                const wanted = Math.floor(Number(parsed?.value))
                if (!Number.isFinite(wanted) || wanted < 1 || wanted > 500) {
                  return sendJson(res, 400, { ok: false, error: '并发数要在 1~500 之间' })
                }
                concurrency = wanted
                for (const key of ['screen', 'camera']) channels[key].setConcurrency(concurrency)
                return sendJson(res, 200, { ok: true, concurrency })
              }

              // 观察者自发说话的轮询间隔（秒，3~60）。
              if (action === 'observer-interval' && req.method === 'POST') {
                const parsed = await parseJson(req)
                if (parsed === null) return sendJson(res, 400, { ok: false, error: '要 JSON' })
                const wanted = Math.floor(Number(parsed?.value))
                if (!Number.isFinite(wanted) || wanted < 3 || wanted > 60) {
                  return sendJson(res, 400, { ok: false, error: '间隔要在 3~60 秒之间' })
                }
                observerIntervalSec = wanted
                startObserverTicker()
                return sendJson(res, 200, { ok: true, observerIntervalSec })
              }

              /**
               * 独立的画面窗口。
               *
               * 原来这里是 Python 小窗口（popup.py）；已删。
               * 现在返回一个自包含的 HTML 页面，由 DSH 用浏览器窗口打开，
               * 只显示摄像头画面 —— 对话已经在视觉模式的对话框里了。
               */
              if (action === 'window' && req.method === 'GET') {
                res.writeHead(200, {
                  'content-type': 'text/html; charset=utf-8',
                  'cache-control': 'no-store',
                })
                res.end(WINDOW_HTML)
                return
              }

              /**
               * 启动「摄像头帧差调试窗口」（隔壁 33333333333333 的 窗口.py）。
               *
               * 那是个独立程序：自己起 node 服务 + pywebview 窗口，和本插件无关。
               * 这里只负责把它拉起来，不接管它的参数、也不碰它的代码。
               *
               * 用 pywebview，所以必须是一个带 tkinter/WebView2 的系统 Python
               * —— pythonExe() 正是这套查找逻辑（插件的便携运行时没有 tkinter，
               * 不能用）。
               */
              if (action === 'open-debug-window' && req.method === 'POST') {
                if (debugWindowProc !== null && debugWindowProc?.exitCode === null) {
                  return sendJson(res, 200, { ok: true, already: true })
                }
                const script = join(DEBUG_WINDOW_DIR, DEBUG_WINDOW_SCRIPT)
                if (!existsSync(script)) {
                  return sendJson(res, 404, {
                    ok: false,
                    error: `找不到 ${script} —— 那个文件夹是不是被挪走了？`,
                  })
                }
                try {
                  debugWindowProc = spawnChild(pythonExe(), [script], {
                    cwd: DEBUG_WINDOW_DIR,
                    detached: false,
                    stdio: 'ignore',
                    windowsHide: true,
                  })
                  debugWindowProc.on?.('exit', () => {
                    debugWindowProc = null
                  })
                  log.ok?.(`调试窗口已启动：${script}`)
                  return sendJson(res, 200, { ok: true })
                } catch (error) {
                  log.warn?.(`起调试窗口失败：${String(error?.message ?? error)}`)
                  return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
                }
              }

              /**
               * 从插件后端起悬浮窗：spawn Python Tk 窗口（独立进程）。
               * 不是浏览器 —— 真悬浮置顶小窗。
               * 端口从请求自己的 Host 头拿（路由挂在 DSH 的 webServer 上，
               * 它监听哪个端口这里就是哪个）。
               * 插件管理着窗口进程的生死；再点一次不会重复开。
               */
              if (action === 'open-window' && req.method === 'POST') {
                if (windowProc !== null && windowProc?.exitCode === null) {
                  return sendJson(res, 200, { ok: true, already: true })
                }
                const hostHeader = String(req.headers.host ?? '')
                const port = hostHeader.includes(':') ? hostHeader.split(':').pop() : hostHeader
                const url = 'http://127.0.0.1:' + port + ROUTE_PREFIX
                const whale = join(HERE, 'whale.jpg')
                // 采集进程的 MJPEG 分流端口（分流1：视频流）。0 = 采集没跑，窗口显示 whale。
                const mjpegPort = channels.camera?.status?.()?.mjpegPort ?? 0
                try {
                  windowProc = spawnChild(pythonExe(), [join(HERE, 'window.py'), String(mjpegPort), url, whale], {
                    detached: false,
                    stdio: 'ignore',
                    windowsHide: true,
                  })
                  windowProc.on?.('exit', () => {
                    windowProc = null
                  })
                  log.ok?.('悬浮窗已从后端启动（Python Tk）')
                  return sendJson(res, 200, { ok: true })
                } catch (error) {
                  log.warn?.(`后端起窗失败：${String(error?.message ?? error)}`)
                  return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
                }
              }

              /**
               * agent 最新回复（字幕数据源）。
               *
               * 从最近活跃视觉会话的 session 流取最后一条 assistant 消息。
               * 窗口每 1.5 秒来拿一次；seq 变了才更新。
               */
              if (action === 'latest-reply' && req.method === 'GET') {
                let seq = 0
                let text = ''
                try {
                  const agents = ctx.get?.('agents')
                  const agent = agents?.get?.(activeVisionKey)
                  const session = agent?.session
                  if (session !== undefined && session !== null) {
                    const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
                    // 从最新往回找最后一条 assistant 消息
                    for (let i = events.length - 1; i >= 0; i--) {
                      const e = events[i]
                      if (e?.type !== 'assistant/message') continue
                      const blocks = e.data?.message?.content
                      text = Array.isArray(blocks)
                        ? blocks.filter((b) => b?.type === 'text').map((b) => String(b.text ?? '')).join('')
                        : String(e.data?.message?.content ?? '')
                      seq = Number(e.seq ?? 0)
                      break
                    }
                  }
                } catch {
                  /* 会话不可达就给空 */
                }
                return sendJson(res, 200, { ok: true, seq, text })
              }

              /**
               * 摄像头采集设备的开关（产生帧的那个进程）。
               *
               * 语义区分（用户要求）：
               *   📷 摄像头采集 = 有没有帧。关掉就没有画面、没有 AI。
               *   🖥 显示窗口   = 只是把画面显示出来，不控制采集。
               *   👀 摄像头视觉 = 起工蜂、轮询 50 格。
               *
               * 采集和「摄像头视觉」是两层：
               *   设备关 → 强制把摄像头通道也停掉（没帧可读，留着通道没意义）。
               *   设备开 → 通道不自动开，等用户点「摄像头视觉」。
               */
              if (action === 'camera-device' && req.method === 'POST') {
                const parsed = await parseJson(req)
                if (parsed === null || typeof parsed.on !== 'boolean') {
                  return sendJson(res, 400, { ok: false, error: '要 { on: true/false }' })
                }
                // 关设备会连带关掉摄像头工蜂：这一路可能让「两条都关」，
                // 不会触发新的一次观察（beginObservationIfNeeded 只在「全关 → 有开」时动作）。
                cameraDeviceOn = parsed.on

                /*
                 * 📷 只管采集进程（产生帧）。工蜂（switches.camera）独立：
                 *   设备关 → 帧流断掉，工蜂收不到帧自然不处理；
                 *   但通道进程要停（camera.js 同时承担采集）——
                 *   工蜂开关同步熄灭，否则 UI 显示「开着」却没帧，像坏了。
                 *   AI 上下文里由 👀 的返回告知「摄像头已关闭」。
                 *   设备开 → 采集恢复产帧，工蜂若开着立刻有帧可处理。
                 */
                if (cameraDeviceOn) {
                  if (channels.camera?.isRunning?.() !== true && apiKey !== '') {
                    // 只启动采集（alsoSniff=false）：产帧喂悬浮窗，不调视觉 API。
                    // 工蜂是否处理，完全由 👀 决定。
                    channels.camera?.start?.('device', false)
                  }
                } else {
                  void channels.camera?.stop?.()
                  // 工蜂跟着熄灭（没有采集就没有帧，工蜂挂着只会误导）。
                  if (switches.camera) {
                    switches.camera = false
                  }
                  // 采集停了 → 叫醒所有等画面的人
                  wakeAllWaiters()
                }

                return sendJson(res, 200, {
                  ok: true,
                  cameraDevice: cameraDeviceOn,
                  switches: { ...switches, cameraDevice: cameraDeviceOn },
                })
              }

              /** 小窗口要的时间线数据（只读）。 */
              if (action === 'timeline' && req.method === 'GET') {
                const which = url.searchParams.get('channel') === 'screen' ? 'screen' : 'camera'
                const channel = channels[which]
                if (channel === undefined) return sendJson(res, 200, { ok: false, entries: [] })
                const all = typeof channel.entries === 'function' ? channel.entries() : []
                const now = Date.now()
                return sendJson(res, 200, {
                  ok: true,
                  channel: which,
                  running: channel.isRunning(),
                  entries: all.map((entry) => ({
                    time: clock(new Date(entry.at)),
                    at: entry.at,
                    text: entry.text,
                    title: entry.title ?? '',
                    fresh: now - entry.at <= 60_000,
                  })),
                })
              }

              /**
               * 当前是不是视觉模式。
               *
               * 两种用法：
               *   ?sessionId=xxx  → 精确回答那一个会话（调试用）
               *   不带参数        → 后端自己遍历 agent，找出视觉模式的会话
               *
               * 为什么要「自己找」：前端（浏览器）拿不到 sessionId ——
               * slot 组件收到的 props 是注册时写死的，DSH 不会把会话 id 注进去，
               * 地址栏里也没有。让后端回答，前端就不用猜。
               */
              if (action === 'mode' && req.method === 'GET') {
                const wanted = url.searchParams.get('sessionId') ?? ''
                const presets = ctx.get?.('agentPresets')
                const agentSvc = ctx.get?.('agents')

                const presetOf = (agent) => {
                  try {
                    if (agent === undefined || agent === null) return ''
                    if (presets === undefined || typeof presets.composedPreset !== 'function') return ''
                    return String(presets.composedPreset(agent.ctx ?? agent) ?? '')
                  } catch {
                    return ''
                  }
                }

                if (wanted !== '') {
                  const agent = agentSvc?.get?.(wanted)
                  const preset = presetOf(agent)
                  /*
                   * 客户端每 1.2 秒轮询当前会话的模式 —— 顺手把「用户正在看的
                   * 这个会话」记下来，悬浮窗的输入框要往它里面插话。
                   *
                   * 以前这里只认 vision 预设，于是标准模式等其它预设下
                   * activeVisionKey 一直是空的，窗口 /say 就找不到目标。
                   * 现在只要是真实存在的会话就记 —— 「当前选中的对话」不分预设。
                   */
                  if (preset !== '' || agent !== undefined) activeVisionKey = wanted
                  return sendJson(res, 200, { ok: true, sessionId: wanted, preset })
                }

                /*
                 * 不带参数：窗口来问「我该往哪个会话发」。
                 *
                 * 必须给**用户此刻正在看的那个**，不能固定某一个：
                 *   1. `activeVisionKey` —— 客户端每 1.2 秒轮询 /mode?sessionId= 写进来的，
                 *      那就是用户正在看的会话（不分预设）；只要它还在列表里就用它。
                 *   2. 否则取**最近有活动**的 agent（按 lastActivityAt / updatedAt 排序），
                 *      不是「列表第一个」—— 列表顺序跟用户切没切换对话毫无关系。
                 */
                let pickId = ''
                let pickPreset = ''
                try {
                  const list = typeof agentSvc?.list === 'function' ? agentSvc.list() : []
                  const ids = new Set(list.map((a) => String(a?.id ?? '')).filter((id) => id !== ''))
                  if (activeVisionKey !== '' && ids.has(activeVisionKey)) {
                    pickId = activeVisionKey
                    pickPreset = presetOf(agentSvc?.get?.(activeVisionKey))
                  } else {
                    // 最近活跃优先；没有时间戳就退回列表顺序
                    const ranked = [...list].sort((a, b) => {
                      const ta = Number(a?.lastActivityAt ?? a?.updatedAt ?? a?.createdAt ?? 0)
                      const tb = Number(b?.lastActivityAt ?? b?.updatedAt ?? b?.createdAt ?? 0)
                      return tb - ta
                    })
                    for (const agent of ranked) {
                      const id = String(agent?.id ?? '')
                      if (id === '') continue
                      pickId = id
                      pickPreset = presetOf(agent)
                      break
                    }
                  }
                } catch {
                  pickId = ''
                }
                return sendJson(res, 200, {
                  ok: true,
                  sessionId: pickId,
                  preset: pickPreset,
                  vision: pickPreset === 'vision',
                })
              }

              /**
               * MJPEG 视频流：给窗口那一路用的高帧率画面。
               *
               * 为什么单开一条：/preview 是一次一张的拉取，窗口每 400ms 才拿一帧，
               * 看起来就是幻灯片。这里用 multipart/x-mixed-replace 长连接，
               * 服务端按摄像头真实帧率往外推，接收端只管播放 —— 这才是视频。
               *
               * 它和 AI 那一路完全独立：AI 那一路只关心「有没有关键帧」，
               * 这里关心的是「画面连续不连续」，两边互不拖累。
               */
              if (action === 'stream' && req.method === 'GET') {
                const which = url.searchParams.get('channel') === 'screen' ? 'screen' : 'camera'
                const channel = channels[which]
                if (channel === undefined) return sendJson(res, 404, { ok: false, error: '没有这条通道' })

                res.writeHead(200, {
                  'content-type': 'multipart/x-mixed-replace; boundary=feel-frame',
                  'cache-control': 'no-store, no-cache, must-revalidate',
                  connection: 'close',
                  pragma: 'no-cache',
                })

                let lastSentAt = 0
                let timer = null
                let closed = false

                const stop = () => {
                  closed = true
                  if (timer !== null) {
                    clearInterval(timer)
                    timer = null
                  }
                  try {
                    res.end()
                  } catch {
                    // 对端已经走了
                  }
                }

                // 每 30ms 看一次有没有新帧；有新帧就推。帧率由采集决定，这里不拖后腿。
                timer = setInterval(() => {
                  if (closed) return
                  try {
                    const snap = channel.preview()
                    if (typeof snap.base64 !== 'string' || snap.base64.length < 200) return
                    if (snap.at === lastSentAt) return
                    lastSentAt = snap.at
                    const bytes = Buffer.from(snap.base64, 'base64')
                    res.write('--feel-frame\r\n')
                    res.write('content-type: image/jpeg\r\n')
                    res.write('content-length: ' + bytes.length + '\r\n\r\n')
                    res.write(bytes)
                    res.write('\r\n')
                  } catch {
                    stop()
                  }
                }, 30)

                req.on('close', stop)
                req.on('aborted', stop)
                return
              }

              /**
               * 接收窗口进程转发来的摄像头帧。
               *
               * 架构（用户定的）：摄像头由窗口进程唯一持有 —— 它显示实时画面，
               * 显示完的帧降采样后 POST 到这里。插件不再自己开摄像头，
               * 只负责对收到的帧做侦差法 → 关键帧 → AI。
               *
               * body: { base64: 十六进制编码的 JPEG, at: 毫秒时间戳 }
               */
              if (action === 'frame-ingest' && req.method === 'POST') {
                const parsed = await parseJson(req)
                if (parsed === null || typeof parsed?.base64 !== 'string' || parsed.base64.length < 100) {
                  return sendJson(res, 400, { ok: false, error: '要 base64 字段' })
                }
                const channel = channels.camera
                if (channel === undefined) return sendJson(res, 200, { ok: false, error: 'camera 通道没建' })
                const buf = Buffer.from(parsed.base64, 'hex')
                channel.push(buf.toString('base64'), Number(parsed.at) || Date.now())
                return sendJson(res, 200, { ok: true })
              }

              /**
               * 用户说话：**只插进观察者的上下文，不触发它回应**。
               *
               * 这是用户明确定的行为：观察者是唯一说话的人，画面才是它的驱动；
               * 用户打的字是「往它脑子里塞一句话」，它下一次开口时自然会看到，
               * 而不是你说一句它就欠你一句。
               *
               * key 参数隔离会话：每个 DSH 会话一份独立上下文。
               */
              if (action === 'observer' && req.method === 'POST') {
                const parsed = await parseJson(req)
                const text = typeof parsed?.text === 'string' ? parsed.text.trim() : ''
                const key = url.searchParams.get('key') ?? ''
                if (text === '') return sendJson(res, 400, { ok: false, error: '要 text 字段' })
                if (key !== '') activeVisionKey = key
                const state = observerStateOf(key)
                state.messages.push({ role: 'user', text, at: Date.now() })
                if (state.messages.length > 60) state.messages = state.messages.slice(-60)
                observerPersist()
                return sendJson(res, 200, { ok: true, inserted: true })
              }

              /** 观察者的对话记录（按 key 隔离）。 */
              if (action === 'observer' && req.method === 'GET') {
                const key = url.searchParams.get('key') ?? ''
                if (key !== '') activeVisionKey = key
                const state = observerStateOf(key)
                return sendJson(res, 200, {
                  ok: true,
                  key,
                  context: state.context,
                  messages: state.messages,
                })
              }

              /** 悬浮窗的输入框：往当前视觉会话里**插话**（steer，不排队）。 */
              if (action === 'say' && req.method === 'POST') {
                const parsed = await parseJson(req)
                if (parsed === null) return sendJson(res, 400, { ok: false, error: '要 JSON' })
                const text = typeof parsed?.text === 'string' ? parsed.text.trim() : ''
                if (text === '') return sendJson(res, 400, { ok: false, error: '内容不能为空' })

                /*
                 * 挑会话（用户要求：发到「当前选中的那个对话」，不能固定某一个）：
                 *   1. 窗口带了 sessionId → **必须验证它真的存在**，不存在就报错，
                 *      绝不静默改发到别的会话（那正是「永远发到某一个小窗」的 bug）
                 *   2. activeVisionKey —— 客户端巡检写进来的「用户正在看的会话」
                 *   3. 最近活跃的 agent（不是列表第一个）
                 */
                let sessionId = typeof parsed?.sessionId === 'string' ? parsed.sessionId.trim() : ''
                const listAgents = () => {
                  try {
                    const svc = ctx.get?.('agents')
                    return typeof svc?.list === 'function' ? svc.list() : []
                  } catch {
                    return []
                  }
                }
                if (sessionId !== '') {
                  const exists = listAgents().some((a) => String(a?.id ?? '') === sessionId)
                  if (!exists) {
                    return sendJson(res, 404, {
                      ok: false,
                      sessionId,
                      error: `会话 ${sessionId} 不存在（可能已关闭）；请在 DSH 里重新打开那个对话`,
                    })
                  }
                }
                if (sessionId === '') {
                  const ids = new Set(listAgents().map((a) => String(a?.id ?? '')))
                  if (activeVisionKey !== '' && ids.has(activeVisionKey)) {
                    sessionId = activeVisionKey
                  } else {
                    const ranked = [...listAgents()].sort((a, b) => {
                      const ta = Number(a?.lastActivityAt ?? a?.updatedAt ?? a?.createdAt ?? 0)
                      const tb = Number(b?.lastActivityAt ?? b?.updatedAt ?? b?.createdAt ?? 0)
                      return tb - ta
                    })
                    for (const agent of ranked) {
                      const id = String(agent?.id ?? '')
                      if (id !== '') {
                        sessionId = id
                        break
                      }
                    }
                  }
                }
                if (sessionId === '') {
                  return sendJson(res, 409, { ok: false, error: '没找到可用的会话（先在 DSH 里打开一个对话）' })
                }

                const sc = ctx.get?.('sessionController')
                if (sc === undefined || typeof sc.prompt !== 'function') {
                  return sendJson(res, 503, { ok: false, error: 'sessionController.prompt 不可用' })
                }

                try {
                  /*
                   * mode: 'steer' = 插话。不等这一轮跑完，直接进它当前的上下文里，
                   * 和用户亲自打字同优先级；'queue' 才是排队 —— 这里明确不用。
                   *
                   * 签名（按 DSH 官方调用方的写法）：prompt(request, signal)。
                   * 第二个参数必须是 AbortSignal —— 内部会调 signal.throwIfAborted()，
                   * 不给就报 Cannot read properties of undefined (reading 'throwIfAborted')。
                   * 这里没人要取消这次插入，给一个永不断开的即可。
                   */
                  /*
                   * 视觉开着的时候，从悬浮窗说的话回完之后要**接着看画面**。
                   *
                   * 为什么要在消息里补一句：视觉循环靠 turn-stopping 钩子续命，
                   * 但钩子只在「这一轮结束时眼睛还开着」才注入续跑。用户从窗口
                   * 插一句话进来，agent 回完就停了，循环断掉。
                   * 这里在消息尾部加一句极短的提示，让这一轮结束时它自己会去调 sight。
                   */
                  const observing = switches.camera === true || switches.screen === true
                  const content = observing
                    ? `${text}\n\n（视觉观察开着：回完这句，接着调 👀（sight）继续看画面。）`
                    : text
                  const abort = new AbortController()
                  const accepted = await sc.prompt(
                    {
                      requestId: randomUUID(),
                      sessionId,
                      mode: 'steer',
                      content: [{ type: 'text', text: content }],
                    },
                    abort.signal,
                  )
                  activeVisionKey = sessionId
                  // 这一轮由窗口发起：允许视觉循环在这一轮之后继续（之前点过停止的就别复活）
                  if (observing) visionLoopStopped = false
                  return sendJson(res, 200, {
                    ok: true,
                    sessionId,
                    mode: 'steer',
                    observing,
                    accepted: accepted?.accepted !== false,
                  })
                } catch (error) {
                  return sendJson(res, 500, {
                    ok: false,
                    sessionId,
                    error: String(error?.message ?? error),
                  })
                }
              }

              /**
               * 会话当前状态：是不是正在生成。
               *
               * 官方接口 sessionController.state({ sessionId }) →
               *   { cursor, active, running, queue, pendingInput }
               * 其中 running = agent.status === 'running'。
               * 窗口靠它决定发送钮显示「发送」还是「停止」。
               */
              if (action === 'state' && req.method === 'GET') {
                const sessionId = url.searchParams.get('sessionId') ?? activeVisionKey
                if (sessionId === '') {
                  return sendJson(res, 200, { ok: true, running: false, active: false })
                }
                const sc = ctx.get?.('sessionController')
                if (sc === undefined || typeof sc.state !== 'function') {
                  return sendJson(res, 200, { ok: false, running: false, error: 'sessionController.state 不可用' })
                }
                try {
                  // state(request, signal)：内部会读 signal.throwIfAborted()，必须给
                  const abort = new AbortController()
                  const st = await sc.state({ sessionId }, abort.signal)
                  return sendJson(res, 200, {
                    ok: true,
                    sessionId,
                    active: st?.active === true,
                    running: st?.running === true,
                    queue: Array.isArray(st?.queue) ? st.queue.length : 0,
                  })
                } catch (error) {
                  return sendJson(res, 200, {
                    ok: false,
                    sessionId,
                    running: false,
                    error: String(error?.message ?? error),
                  })
                }
              }

              /**
               * 停止当前这一轮（官方 cancel）。
               *
               * 签名（读源码确认）：cancel(request) → { accepted: true }
               * 内部走 agent.cancel({ kind: 'user' }, { keepInbox: true })，
               * 即「取消这一轮，但不丢掉待处理队列」。
               */
              if (action === 'stop' && req.method === 'POST') {
                const parsed = await parseJson(req)
                const sessionId = (typeof parsed?.sessionId === 'string' && parsed.sessionId !== '')
                  ? parsed.sessionId
                  : activeVisionKey
                if (sessionId === '') {
                  return sendJson(res, 409, { ok: false, error: '不知道要停哪个会话' })
                }
                const sc = ctx.get?.('sessionController')
                if (sc === undefined || typeof sc.cancel !== 'function') {
                  return sendJson(res, 503, { ok: false, error: 'sessionController.cancel 不可用' })
                }
                try {
                  visionLoopStopped = true   // 用户点停止：下一次 👀 结果会给出「已关闭」，循环自然收尾
                  const r = await sc.cancel({ sessionId })
                  return sendJson(res, 200, {
                    ok: true,
                    sessionId,
                    accepted: r?.accepted !== false,
                  })
                } catch (error) {
                  return sendJson(res, 500, {
                    ok: false,
                    sessionId,
                    error: String(error?.message ?? error),
                  })
                }
              }

              /**
               * 便携运行时的状态与安装。
               *
               * GET  /feel/runtime        查：装没装、多大、当前下载进度
               * POST /feel/runtime/install 装：后台开始下载，立刻返回
               *
               * 下载要几十秒，不能让 HTTP 请求挂着等 —— 所以 install 只负责
               * 「启动任务」并立即返回，前端轮询 GET 看进度。
               */
              if (action === 'runtime' && req.method === 'GET') {
                let state
                try {
                  state = runtimeState(HERE)
                } catch (error) {
                  state = { ready: false, error: String(error?.message ?? error) }
                }
                let ff = { ready: false, sizeBytes: 0 }
                try {
                  ff = ffmpegState(HERE)
                } catch {
                  /* 读不到就当没装 */
                }
                const ffmpeg = resolveFfmpeg(HERE)
                return sendJson(res, 200, {
                  ok: true,
                  ...state,
                  // 大小给前端一个人类可读的值，省得它在页面里算
                  sizeMB: state.sizeBytes ? Math.round(state.sizeBytes / (1024 * 1024)) : 0,
                  // 屏幕录屏要用的 ffmpeg（插件内 / 系统 / 都没有）
                  ffmpeg: {
                    ready: ff.ready || ffmpeg.source === 'system',
                    bundled: ff.ready,
                    source: ffmpeg.source,
                    path: ffmpeg.path,
                    sizeMB: ff.sizeBytes ? Math.round(ff.sizeBytes / (1024 * 1024)) : 0,
                  },
                  job: { ...runtimeJob },
                })
              }

              if (action === 'runtime/install' && req.method === 'POST') {
                if (runtimeJob.running) {
                  return sendJson(res, 409, { ok: false, error: '已经在下载了', job: { ...runtimeJob } })
                }
                // 已经装好就别重复下
                try {
                  if (runtimeState(HERE).ready) {
                    return sendJson(res, 200, { ok: true, already: true })
                  }
                } catch {
                  /* 状态读不出来就照常重装 */
                }

                runtimeJob.running = true
                runtimeJob.phase = 'start'
                runtimeJob.percent = 0
                runtimeJob.message = '准备下载…'
                runtimeJob.error = ''
                runtimeJob.startedAt = Date.now()
                runtimeJob.finishedAt = 0

                // 不 await：接口要立刻返回，下载在后台跑
                void installRuntime(HERE, (payload) => {
                  runtimeJob.phase = String(payload.phase ?? '')
                  runtimeJob.percent = Number(payload.percent ?? 0)
                  runtimeJob.message = String(payload.message ?? '')
                }).then((result) => {
                  runtimeJob.running = false
                  runtimeJob.finishedAt = Date.now()
                  if (result.ok) {
                    runtimeJob.phase = 'done'
                    runtimeJob.percent = 100
                    runtimeJob.message = '依赖已就绪'
                    log.ok?.(`便携运行时已就绪：${result.sizeBytes ? Math.round(result.sizeBytes / (1024 * 1024)) + ' MB' : ''}`)
                    // 摄像头通道可能已经建好了但找不到 Python，重建一次让它用上新运行时
                    rebuildChannels()
                  } else {
                    runtimeJob.phase = 'error'
                    runtimeJob.error = result.error
                    runtimeJob.message = `下载失败：${result.error}`
                    log.warn?.(`便携运行时安装失败：${result.error}`)
                  }
                })

                return sendJson(res, 202, { ok: true, started: true, job: { ...runtimeJob } })
              }

              /**
               * 只装 ffmpeg（屏幕录屏用）。
               *
               * 和上面那个「全部依赖」分开：只想让屏幕跑起来的人不用等 51 MB
               * 的 Python。
               */
              if (action === 'runtime/ffmpeg' && req.method === 'POST') {
                if (runtimeJob.running) {
                  return sendJson(res, 409, { ok: false, error: '已经在下载了', job: { ...runtimeJob } })
                }
                try {
                  if (ffmpegState(HERE).ready) {
                    return sendJson(res, 200, { ok: true, already: true })
                  }
                } catch {
                  /* 状态读不出来就照常下 */
                }

                runtimeJob.running = true
                runtimeJob.phase = 'start'
                runtimeJob.percent = 0
                runtimeJob.message = '准备下载 ffmpeg…'
                runtimeJob.error = ''
                runtimeJob.startedAt = Date.now()
                runtimeJob.finishedAt = 0

                void installFfmpeg(HERE, (payload) => {
                  runtimeJob.phase = String(payload.phase ?? '')
                  runtimeJob.percent = Number(payload.percent ?? 0)
                  runtimeJob.message = String(payload.message ?? '')
                }).then((result) => {
                  runtimeJob.running = false
                  runtimeJob.finishedAt = Date.now()
                  if (result.ok) {
                    runtimeJob.phase = 'done'
                    runtimeJob.percent = 100
                    runtimeJob.message = 'ffmpeg 已就绪'
                    log.ok?.(`ffmpeg 已就绪：${result.sizeBytes ? Math.round(result.sizeBytes / (1024 * 1024)) + ' MB' : ''}`)
                    // 屏幕通道已经建好的话，重建一次让采集改用录屏
                    rebuildChannels()
                  } else {
                    runtimeJob.phase = 'error'
                    runtimeJob.error = result.error
                    runtimeJob.message = `下载失败：${result.error}`
                    log.warn?.(`ffmpeg 安装失败：${result.error}`)
                  }
                })

                return sendJson(res, 202, { ok: true, started: true, job: { ...runtimeJob } })
              }
              if (action === 'diag' && req.method === 'GET') {
                const agents = ctx.get?.('agents')
                let roots = []
                let all = []
                try {
                  roots = (agents?.roots?.() ?? []).map((a) => String(a?.id ?? ''))
                  all = (agents?.list?.() ?? []).map((a) => String(a?.id ?? ''))
                } catch {
                  roots = []
                  all = []
                }
                const sc = ctx.get?.('sessionController')
                return sendJson(res, 200, {
                  ok: true,
                  services: {
                    sessionController: sc !== undefined && sc !== null,
                    sessionControllerPrompt: typeof sc?.prompt === 'function',
                    systemPrompt: ctx.get?.('systemPrompt') !== undefined,
                  },
                  agents: { roots, all },
                  alert: alertBox.snapshot(),
                  collect: status().channels.screen.source,
                  // token 计数诊断：看得出服务端到底返没返 usage、字段名对不对
                  tokens: {
                    total: tokenTotal(),
                    screen: channels.screen.status().pool.tokens,
                    camera: channels.camera.status().pool.tokens,
                  },
                })
              }

              if (action === 'switch' && req.method === 'POST') {
                const parsed = await parseJson(req)
                if (parsed === null) return sendJson(res, 400, { ok: false, error: '要 JSON' })
                const key = parsed?.channel === 'camera' ? 'camera' : parsed?.channel === 'screen' ? 'screen' : ''
                if (key === '') return sendJson(res, 400, { ok: false, error: 'channel 只能是 screen 或 camera' })
                if (typeof parsed?.on !== 'boolean') return sendJson(res, 400, { ok: false, error: 'on 必须是 true/false' })
                const result = setSwitch(key, parsed.on)
                return sendJson(res, result.ok ? 200 : 409, { ...result, status: status() })
              }

              /** 感知提醒开关。只改状态，不往对话里写东西。 */
              if (action === 'alert' && req.method === 'POST') {
                const parsed = await parseJson(req)
                if (parsed === null) return sendJson(res, 400, { ok: false, error: '要 JSON' })
                if (typeof parsed?.on !== 'boolean') return sendJson(res, 400, { ok: false, error: 'on 必须是 true/false' })
                const result = alertBox.setOn(parsed.on)
                return sendJson(res, 200, { ok: true, ...result, alert: alertBox.snapshot() })
              }

              if (action === 'alerts' && req.method === 'GET') {
                return sendJson(res, 200, { ok: true, alert: alertBox.snapshot(), items: alertBox.peek() })
              }

              /** 清除记录：两条通道的时间线都清空，token 计数也归零。 */
              if (action === 'clear' && req.method === 'POST') {
                let cleared = 0
                for (const key of ['screen', 'camera']) {
                  try {
                    if (typeof channels[key]?.clearTimeline === 'function') {
                      channels[key].clearTimeline()
                      cleared += 1
                    }
                  } catch {
                    /* 通道没建好就算了 */
                  }
                }
                resetTokenCounts()
                log.ok?.(`记录已清除（${cleared} 条通道）`)
                return sendJson(res, 200, { ok: true, cleared })
              }

              if (action === 'cameras' && req.method === 'GET') {
                const rawMax = url.searchParams.get('maxIndex')
                const maxIndex = rawMax === null ? 6 : asNumber(rawMax, 6)
                const found = await listCameras({ maxIndex: Math.max(1, maxIndex), bundled: srcCfg.bundledPython })
                return sendJson(res, 200, { ...found, current: srcCfg.cameraIndex })
              }

              /** 悬浮窗取图：返回 JSON { ok, base64 }（Tk 窗口用，要好解码）。 */
              if (action === 'preview' && req.method === 'GET') {
                const which = url.searchParams.get('channel') === 'screen' ? 'screen' : 'camera'
                const p = channels[which].preview()
                if (typeof p.base64 !== 'string' || p.base64.length < 200) {
                  return sendJson(res, 200, { ok: false })
                }
                return sendJson(res, 200, { ok: true, base64: p.base64 })
              }

              if (action === 'preview-state' && req.method === 'GET') {
                const cam = channels.camera.preview()
                const scr = channels.screen.preview()
                return sendJson(res, 200, {
                  ok: true,
                  camera: { running: cam.running, ageMs: cam.ageMs, at: cam.at },
                  screen: { running: scr.running, ageMs: scr.ageMs, at: scr.at },
                })
              }

              if (action === 'test' && req.method === 'POST') {
                const parsed = await parseJson(req)
                const which = parsed?.channel === 'camera' ? 'camera' : 'screen'
                const startedAt = Date.now()
                const text = await lookOnce(which, '一句话说这是什么')
                return sendJson(res, 200, {
                  ok: !text.startsWith('HTTP') && !text.startsWith('请求失败'),
                  channel: which,
                  ms: Date.now() - startedAt,
                  text,
                })
              }

              if (action === 'frame' && req.method === 'POST') {
                if (token !== '') {
                  const header = String(req.headers?.authorization ?? '')
                  const bearer = header.startsWith('Bearer ') ? header.slice(7) : ''
                  if (bearer !== token && String(req.headers?.['x-feel-token'] ?? '') !== token) {
                    return sendJson(res, 401, { ok: false, error: 'token 不对' })
                  }
                }
                const body = await readBody(req, 12 * 1024 * 1024)
                const contentType = String(req.headers?.['content-type'] ?? '')
                let base64
                if (contentType.startsWith('image/')) {
                  base64 = body.toString('base64')
                } else {
                  let parsed
                  try {
                    parsed = JSON.parse(body.toString('utf8'))
                  } catch {
                    return sendJson(res, 400, { ok: false, error: '需要 image/* 或 {"image":"<base64>"}' })
                  }
                  const raw = typeof parsed?.image === 'string' ? parsed.image : ''
                  base64 = raw.startsWith('data:') ? raw.slice(raw.indexOf(',') + 1) : raw
                }
                if (typeof base64 !== 'string' || base64.length < 200) {
                  return sendJson(res, 400, { ok: false, error: '没有收到有效的帧' })
                }
                const which = url.searchParams.get('channel') === 'camera' ? 'camera' : 'screen'
                channels[which].push(base64)
                return sendJson(res, 202, { ok: true, channel: which })
              }

              return sendJson(res, 404, { ok: false, error: `未知路径 ${url.pathname}` })
            } catch (error) {
              return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
            }
          },
        }),
      'feel: http routes',
    )

    const base = route.endsWith('/') ? route : `${route}/`
    log.info(`接口：${base}panel · key · concurrency · switch · alert · alerts · kick · cameras · test · preview · frame`)
  })

  log.info(
    `feel1.0 就绪：${model} @ ${baseUrl}${apiKey === '' ? '（未填 Key）' : ''} · ` +
      `${concurrency} 路并发 · 时间线 ${timelineCfg.capacity} 格`,
  )
}


