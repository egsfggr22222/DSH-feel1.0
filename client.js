/**
 * feel1.0 — Client half（设置页）。
 *
 * 面板只做四件事：
 *   1. 填 API Key（官方通道，用户自己的）；
 *   2. 调并发数（1~500，即时生效）；
 *   3. 两个开关（屏幕 / 摄像头）；
 *   4. 看状态：关键帧率、在飞请求、时间线有几格。
 *
 * 一切取数走本包自己的 /feel/* 同源路由，不需要 host.call。
 */
window.__ModuleLoader__.load({
  id: 'dsh-feel',
  factory(require) {
    'use strict'

    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const SECTION_ID = 'feel'

    const ZH = {
      nav: 'feel1.0 屏幕感知',
      title: 'feel1.0',
      subtitle: '让 AI 看见你此刻的屏幕和摄像头：它能读到画面里发生了什么，并随时和你聊。',
      loading: '读取中…',
      retry: '重试',
      refresh: '刷新',
      'error.prefix': '出错了：',
      'state.on': '观察中',
      'state.off': '已停止',
      'act.start': '开始',
      'act.stop': '停止',
      'group.api': 'API 通道',
      'group.pool': '并发（工蜂数量）',
      'group.channels': '两条通道',
      'group.detect': '摄像头检测',
      'group.timeline': '时间线',
      'api.baseUrl': '接口地址',
      'api.model': '模型',
      'api.key': 'API Key',
      'api.keyPlaceholder': '粘贴你的 Key（只存在本机 ~/.dsh/feel/api.json）',
      'api.save': '保存 Key',
      'api.saving': '保存中…',
      'api.saved': '已保存',
      'api.hasKey': '已配置（尾号 {tail}）',
      'api.noKey': '还没有填 Key —— 填了才能开通道',
      'pool.hint': '同时最多发多少个请求。上限 500。改完立刻生效，不用重启。',
      'pool.unit': '路',
      'pool.apply': '应用',
      'ch.screen': '屏幕',
      'ch.camera': '摄像头',
      'ch.screenTitle': '屏幕通道',
      'ch.cameraTitle': '摄像头通道',
      'ch.screenHint': '看你的屏幕。关键帧写进 feel-screen，2 秒一格。',
      'ch.cameraHint': '看你的摄像头。关键帧写进 feel-camera，2 秒一格。',
      'kpi.frames': '收到帧',
      'kpi.keyframes': '关键帧',
      'kpi.diff': '当前差异',
      'kpi.inflight': '在飞',
      'kpi.latency': '平均延迟',
      'kpi.slots': '时间线',
      'kpi.failed': '失败',
      'unit.line': '格',
      'detect.hint': '逐个设备、逐个后端试着打开并真读一帧，只列出确实能用的。',
      'detect.run': '检测可用摄像头',
      'detect.busy': '检测中…',
      'detect.none': '没找到能用的摄像头（没插、被占用，或没装 opencv-python）。',
      'window.open': '启动窗口',
      'window.opening': '正在启动…',
      'window.failed': '启动失败',
      'window.already': '窗口已经开着',
      'window.started': '窗口已启动',
      'timeline.empty': '（还没有记录：观察没开，或者还没有任何一帧被判定为变化。）',
      'preview.title': '摄像头实时预览（要关掉它请在面板里关摄像头通道）',
      'preview.shrink': '缩成小圆点',
      'preview.expand': '展开',
      'preview.noSignal': '没有画面',
      'empty': '暂无数据',
    }

    const EN = {
      nav: 'feel1.0 Screen Sense',
      title: 'feel1.0',
      subtitle: 'Let the AI see your screen and camera right now — it reads what\'s happening and talks with you.',
      loading: 'Loading…',
      retry: 'Retry',
      refresh: 'Refresh',
      'error.prefix': 'Error: ',
      'state.on': 'Watching',
      'state.off': 'Stopped',
      'act.start': 'Start',
      'act.stop': 'Stop',
      'group.api': 'API channel',
      'group.pool': 'Concurrency (workers)',
      'group.channels': 'Channels',
      'group.detect': 'Camera detection',
      'group.timeline': 'Timeline',
      'api.baseUrl': 'Endpoint',
      'api.model': 'Model',
      'api.key': 'API key',
      'api.keyPlaceholder': 'Paste your key (stored only at ~/.dsh/feel/api.json)',
      'api.save': 'Save key',
      'api.saving': 'Saving…',
      'api.saved': 'Saved',
      'api.hasKey': 'Configured (…{tail})',
      'api.noKey': 'No key yet — required before any channel can start',
      'pool.hint': 'Max requests in flight. Up to 500. Applies immediately.',
      'pool.unit': 'slots',
      'pool.apply': 'Apply',
      'ch.screen': 'Screen',
      'ch.camera': 'Camera',
      'ch.screenTitle': 'Screen channel',
      'ch.cameraTitle': 'Camera channel',
      'ch.screenHint': 'Watches your screen. Keyframes land in feel-screen, one per 2s.',
      'ch.cameraHint': 'Watches your camera. Keyframes land in feel-camera, one per 2s.',
      'kpi.frames': 'Frames',
      'kpi.keyframes': 'Keyframes',
      'kpi.diff': 'Current diff',
      'kpi.inflight': 'In flight',
      'kpi.latency': 'Avg latency',
      'kpi.slots': 'Timeline',
      'kpi.failed': 'Failed',
      'unit.line': 'slots',
      'detect.hint': 'Tries every index and backend, and only lists those that actually return a frame.',
      'detect.run': 'Detect cameras',
      'detect.busy': 'Detecting…',
      'detect.none': 'No usable camera (not connected, busy, or opencv-python missing).',
      'window.open': 'Open window',
      'window.opening': 'Opening…',
      'window.failed': 'Failed to open',
      'window.already': 'Window is already open',
      'window.started': 'Window opened',
      'timeline.empty': '(No records yet: watching is off, or no frame has been judged as changed.)',
      'preview.title': 'Live camera preview (turn the camera channel off in the panel to hide it)',
      'preview.shrink': 'Shrink to a dot',
      'preview.expand': 'Expand',
      'preview.noSignal': 'No signal',
      'empty': 'No data yet',
    }

    const CSS = `
.feel_page { display: flex; flex-direction: column; gap: 18px; padding: 4px 2px 32px; }
.feel_head { display: flex; flex-direction: column; gap: 6px; }
.feel_title { font-size: 19px; font-weight: 600; color: var(--dsw-alias-label-primary); margin: 0; }
.feel_sub { font-size: 13px; line-height: 1.6; color: var(--dsw-alias-label-secondary); margin: 0; }
.feel_bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.feel_pill { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px;
  font-size: 12px; border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); }
.feel_pill .feel_dot { width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); }
.feel_pill.on .feel_dot { background: var(--dsw-alias-state-success-primary); }
.feel_pill.on { color: var(--dsw-alias-label-primary); }
.feel_btn { appearance: none; cursor: pointer; font: inherit; font-size: 13px; padding: 6px 14px; border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary); transition: border-color .15s, background .15s; }
.feel_btn:hover:not(:disabled) { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); }
.feel_btn:disabled { opacity: .55; cursor: default; }
/*
 * 按钮统一一套样式：primary 不带任何视觉差异。
 *
 * 之前 .primary 用品牌色描边 + 加粗字重，夹在一堆普通描边按钮里，
 * 「保存 Key」看着比旁边的「应用」「检测」都重一档。
 * 现在边框、字重、字号全一样，primary 只是个语义标记。
 */
.feel_btn.primary { }
.feel_input { font: inherit; font-size: 13px; padding: 6px 10px; border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary); min-width: 240px; flex: 1; }
.feel_input.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
.feel_card { border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1); padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; }
.feel_cardhead { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.feel_cardtitle { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.feel_hint { font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-secondary); margin: 0; }
.feel_kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(88px, 1fr)); gap: 10px; }
.feel_kpi { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 10px 12px;
  background: var(--dsw-alias-bg-layer-2); display: flex; flex-direction: column; gap: 3px; }
.feel_kpilabel { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.feel_kpivalue { font-size: 17px; font-weight: 600; color: var(--dsw-alias-label-primary); font-variant-numeric: tabular-nums; }
.feel_kpivalue small { font-size: 11px; font-weight: 400; color: var(--dsw-alias-label-secondary); margin-left: 2px; }
.feel_rows { display: flex; flex-direction: column; gap: 6px; }
.feel_row { display: flex; align-items: center; gap: 10px; font-size: 12.5px; padding: 7px 10px;
  border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); }
.feel_row .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px;
  color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.feel_row .grow { flex: 1; min-width: 0; }
.feel_row .dim { color: var(--dsw-alias-label-secondary); white-space: nowrap; font-variant-numeric: tabular-nums; }
.feel_row .good { color: var(--dsw-alias-state-success-primary); }
.feel_timeline { margin: 0; padding: 10px 12px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1); font-size: 12px; line-height: 1.75;
  color: var(--dsw-alias-label-secondary); white-space: pre-wrap; word-break: break-word;
  max-height: 360px; overflow: auto; }
/* 小窗口开关按钮样式 */
.feel_dock { display: flex; align-items: center; gap: 8px;
  padding: 6px 10px; margin: 0 0 8px; border-radius: 10px; flex-wrap: wrap;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l2); font-size: 12px; }
.feel_dock_tag { font-size: 11px; letter-spacing: .06em; padding: 2px 8px;
  border-radius: 999px; color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-layer-3, rgba(255,255,255,.06)); }
.feel_dock_dot { display: inline-flex; align-items: center; gap: 4px;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.feel_dock_dot::before { content: ''; width: 6px; height: 6px; border-radius: 50%;
  background: currentColor; opacity: .35; }
.feel_dock_dot.on { color: var(--dsw-alias-state-success-primary); }
.feel_dock_dot.on::before { opacity: 1; }
.feel_dock_btn { padding: 3px 9px; border-radius: 7px; cursor: pointer;
  font-size: 12px; color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-1, transparent);
  border: 1px solid var(--dsw-alias-border-l2); }
.feel_dock_btn:hover { background: var(--dsw-alias-bg-layer-3, rgba(255,255,255,.08)); }
.feel_dock_btn.primary { border-color: var(--dsw-alias-state-success-primary);
  color: var(--dsw-alias-state-success-primary); }
.feel_dock_gap { flex: 1 1 auto; }
/* 视觉模式的四个开关：圆形图标按钮，开着时高亮 */
.feel_sw { display: inline-flex; align-items: center; justify-content: center;
  width: 30px; height: 30px; padding: 0; border-radius: 50%; cursor: pointer;
  font-size: 14px; line-height: 1; background: transparent;
  color: var(--dsw-alias-label-secondary);
  border: 1px solid var(--dsw-alias-border-l1); transition: all .15s; }
.feel_sw:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l2); }
.feel_sw.on { color: var(--dsw-alias-state-success-primary);
  border-color: var(--dsw-alias-state-success-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 16%, transparent); }
/* 长任务状态条：👀/🥽 开着时挂在 dock 下方，像工具执行中的持续状态 */
.feel_watch { display: flex; align-items: center; gap: 6px;
  font-size: 11.5px; color: var(--dsw-alias-label-secondary);
  padding: 3px 10px 0; user-select: none; }
.feel_watch_dot { width: 7px; height: 7px; border-radius: 50%;
  background: var(--dsw-alias-state-success-primary);
  animation: feel_pulse 1.6s ease-in-out infinite; }
@keyframes feel_pulse { 0%, 100% { opacity: .35 } 50% { opacity: 1 } }
/* token 数字：等宽，涨的时候不会被撑得左右乱跳 */
.feel_watch_tokens { color: var(--dsw-alias-label-primary); font-weight: 600;
  font-variant-numeric: tabular-nums; }
.feel_err { font-size: 12.5px; color: var(--dsw-alias-state-error-primary); }
.feel_ok { font-size: 12.5px; color: var(--dsw-alias-state-success-primary); }
/* 右上角悬浮预览窗：无边框、圆角、可缩成小圆点、不能关闭 */
.feel_preview { position: fixed; top: 14px; right: 14px; z-index: 60;
  width: 208px; border-radius: 14px; overflow: hidden;
  box-shadow: 0 8px 28px rgba(0,0,0,.42); background: #0d0f14;
  border: none; outline: none; transition: width .18s ease, height .18s ease; }
.feel_preview_img { display: block; width: 100%; height: auto; border-radius: 14px; }
.feel_preview.mini { width: 44px; height: 44px; border-radius: 50%; }
.feel_preview.mini .feel_preview_img { width: 44px; height: 44px; object-fit: cover; }
.feel_preview_min { position: absolute; right: 5px; top: 5px; width: 20px; height: 20px;
  border: none; border-radius: 50%; cursor: pointer; font-size: 12px; line-height: 1;
  background: rgba(0,0,0,.55); color: #fff; opacity: 0; transition: opacity .15s; padding: 0; }
.feel_preview:hover .feel_preview_min { opacity: 1; }
.feel_preview.mini .feel_preview_min { opacity: 1; right: -2px; top: -2px; background: rgba(0,0,0,.8); }
.feel_preview_err { position: absolute; inset: 0; display: flex; align-items: center;
  justify-content: center; font-size: 11px; color: #9aa3b2; text-align: center; padding: 8px; }
.feel_preview.mini .feel_preview_err { display: none; }
/* 电话按钮：接通时变绿、有呼吸感 */
.feel_call { display: inline-flex; align-items: center; gap: 8px; appearance: none; cursor: pointer;
  font: inherit; font-size: 13px; padding: 7px 16px; border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary); transition: border-color .15s, background .15s; }
.feel_call:hover:not(:disabled) { border-color: var(--dsw-alias-border-l2); }
.feel_call:disabled { opacity: .55; cursor: default; }
.feel_call.on { border-color: var(--dsw-alias-state-success-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent); }
.feel_callicon { font-size: 14px; line-height: 1; }
/* 输入框里的电话按钮：话筒左边、圆形、紧凑 */
.feel_callbtn { position: relative; display: inline-flex; align-items: center; justify-content: center;
  width: 30px; height: 30px; padding: 0; border-radius: 50%; cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l1); background: transparent;
  color: var(--dsw-alias-label-secondary); font-size: 15px; line-height: 1;
  transition: color .15s, border-color .15s, background .15s; }
.feel_callbtn:hover:not(:disabled) { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l2); }
.feel_callbtn:disabled { opacity: .5; cursor: default; }
.feel_callbtn.on { color: var(--dsw-alias-state-success-primary);
  border-color: var(--dsw-alias-state-success-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 16%, transparent); }
.feel_callbtnicon { display: block; transform: translateY(-0.5px); }
.feel_callbtnbadge { position: absolute; top: -3px; right: -3px; min-width: 14px; height: 14px;
  border-radius: 7px; padding: 0 3px; font-size: 9px; line-height: 14px; text-align: center;
  background: var(--dsw-alias-brand-primary); color: #fff; font-variant-numeric: tabular-nums; }
@media (prefers-color-scheme: light) { .feel_page { color-scheme: light; } }
`

    function pick(dict, key) {
      const value = dict[key]
      return typeof value === 'string' ? value : undefined
    }

    function interpolate(text, vars) {
      if (typeof text !== 'string' || vars === undefined || vars === null) return text
      return text.replace(/\{(\w+)\}/g, (whole, name) => (vars[name] === undefined ? whole : String(vars[name])))
    }

    /**
     * 判断一段文字是不是插件发来的唤醒信号。
     *
     * 后端发的正文是「不可见分隔符 + 点 + 不可见分隔符」，
     * 这里剥掉分隔符再看是不是就一个点 —— 用户不会打出这个组合，
     * 所以不会误伤真实消息。
     */
    function isSignalText(value) {
      if (typeof value !== 'string') return false
      return value.replace(/\u2063/g, '').trim() === '\u00b7'
    }

    function makeT(ctx) {
      let bound = null
      try {
        if (ctx && ctx.locale && typeof ctx.locale.bind === 'function') bound = ctx.locale.bind('feel')
      } catch {
        bound = null
      }
      return function t(key, vars) {
        if (typeof bound === 'function') {
          try {
            const value = bound(key, vars)
            if (typeof value === 'string' && value !== '' && value !== key) return value
          } catch {
            // 落到内置字典
          }
        }
        const text = pick(ZH, key) ?? pick(EN, key) ?? String(key)
        return interpolate(text, vars)
      }
    }

    function apiBase() {
      try {
        return new URL('feel', document.baseURI).pathname
      } catch {
        return '/feel'
      }
    }

    function request(path, init) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      const timer = setTimeout(() => controller && controller.abort(), 120_000)
      return fetch(apiBase() + path, {
        ...init,
        headers: { 'content-type': 'application/json', ...(init && init.headers) },
        credentials: 'same-origin',
        redirect: 'error',
        signal: controller ? controller.signal : undefined,
      })
        .then((response) => response.json())
        .finally(() => clearTimeout(timer))
    }

    /**
     * token 数字给人看的写法：0 ~ 999 原样，之后 k / M / G / T，保留一位小数。
     *
     * 为什么要「从整数开始」而不是一上来就 k：状态条每秒刷一次，
     * 打开观察后第一秒就该看到数字在动（37 → 148 → 512），而不是长时间停在 0。
     */
    function formatTokens(value) {
      const n = Math.max(0, Math.round(Number(value) || 0))
      if (n < 1000) return String(n)
      const units = [
        [1e12, 'T'],
        [1e9, 'G'],
        [1e6, 'M'],
        [1e3, 'k'],
      ]
      for (const [base, unit] of units) {
        if (n >= base) {
          const scaled = n / base
          // 999.95k 会被四舍五入成 1000.0k，进一位到 M
          if (scaled >= 999.95 && unit !== 'T') continue
          return `${scaled.toFixed(1)}${unit}`
        }
      }
      return String(n)
    }

    function fmtMs(value) {
      const n = Number(value)
      if (!Number.isFinite(n) || n <= 0) return '—'
      return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`
    }

    function Kpi({ label, value, unit }) {
      return h(
        'div',
        { className: 'feel_kpi' },
        h('span', { className: 'feel_kpilabel' }, label),
        h('b', { className: 'feel_kpivalue' }, value, unit ? h('small', null, unit) : null),
      )
    }

    function Card({ title, hint, children }) {
      return h(
        'section',
        { className: 'feel_card' },
        // 标题为空就不渲染那一行 —— 否则会留一个空 div 白占高度。
        title
          ? h('div', { className: 'feel_cardhead' }, h('span', { className: 'feel_cardtitle' }, title))
          : null,
        hint ? h('p', { className: 'feel_hint' }, hint) : null,
        children,
      )
    }

    /**
     * 小窗口开关：挂在 composer 工具行右侧。
     *
     * 用户的要求是「所有操控都在这个模式里」——开摄像头、开屏幕、
     * 打开独立小窗口都放这里，不用再去设置页翻。
     *
     * 只在有通道在跑的时候出现，不然会白占一行。
     */
    /* ================= 视觉模式 ================= */

    /*
     * 视觉模式是外部观察者的显示器：
     *   · 对话区整块由我们画：用户右边、观察者左边，都带气泡
     *   · 输入框用 DSH 原厂那个，一个字都不改
     *   · 提交后由 feel-vision-host 在 agent/pre-step 拦下，转交观察者
     */

    const VISION_CSS = `
/*
 * 视觉模式隐藏清单已清空 —— agent 是 DSH 原生的：
 *   · 模型选择器：保留（用户自选模型）
 *   · 权限选择器：保留（agent 会调工具，权限由用户控）
 *   · 工作区芯片：保留（工作区本来就相关）
 *   · 欢迎页大标题：保留（原样）
 *
 * **不藏模式切换按钮（conversation.hero.agentPreset）**：
 *   那是唯一能把模式切回去的入口。
 *
 * 特别地：**不藏 conversation.session**。
 * 它是 DSH 消息流的容器，DSH 用 ResizeObserver 观测它和 composerSeat
 * 来算 --dsh-composer-height 等布局变量；display:none 会让测量归零，
 * 整块内容区尺寸错乱。
 */

/*
 * 视觉模式下只留「视觉」标签。
 *
 * 不能按「第几个」判断 —— viewTabs() 不排序、按注册顺序返回，
 * 内置 chat 总是排在前面。之前用 :not(:first-child) 正好把「视觉」藏了、
 * 把「对话」留下，所以界面上一直显示「对话」。
 *
 * 按 id 精确隐藏：DSH 给每个标签写 data-view-id（下面确认过属性名），
 * 没有这个属性时退回按位置——藏掉第一个和第三个。
 */
html[data-feel-vision="on"] [data-conversation-tabs] > button[role="tab"]:not([aria-selected="true"]) {
  display: none !important;
}

/*
 * 面板：**不用 position:absolute，不覆盖任何东西**。
 *
 * 之前用 absolute 铺满内容区，即使加了 pointer-events:none，
 * 仍然会影响 DSH 的布局测量（它有 ResizeObserver 在算尺寸），
 * 表现就是整块界面点不动。这里改回普通文档流：面板占自己那一行的高度，
 * 排在输入栏上方，谁都不挡。
 */
.fv_shell { display: flex; flex-direction: column; width: 100%;
  min-height: 0; flex: 1 1 auto; }

/* 对话流 */
.fv_scroll { flex: 1 1 auto; overflow-y: auto; min-height: 0;
  padding: 6px 2px 12px; }
.fv_scroll::-webkit-scrollbar { width: 8px; }
.fv_scroll::-webkit-scrollbar-thumb { background: var(--dsw-alias-border-l2); border-radius: 8px; }
.fv_scroll::-webkit-scrollbar-track { background: transparent; }

/* 消息行 */
.fv_row { display: flex; margin-bottom: 14px; }
.fv_row.me { justify-content: flex-end; }

/*
 * 观察者：**没有气泡**，就是一段文字贴在左边。
 * 纯文本，不加底色、不加边框 —— 用户明确要求「AI 发的没有气泡」。
 */
.fv_row.them .fv_bubble {
  background: none;
  border: none;
  padding: 2px 0;
  color: var(--dsw-alias-label-primary, #e6e8ee);
}
/*
 * 用户：浅灰气泡，靠右。
 * 用带回退的颜色，避免主题变量缺失时变成透明/白底白字看不清。
 */
.fv_row.me .fv_bubble {
  background: var(--dsw-alias-bg-layer-2, #2b2f3a);
  color: var(--dsw-alias-label-primary, #e6e8ee);
  border: 1px solid var(--dsw-alias-border-l1, #3a3f4b);
  border-bottom-right-radius: 5px;
}
.fv_bubble { max-width: min(74%, 640px); padding: 10px 14px;
  font-size: 14px; line-height: 1.62; white-space: pre-wrap; word-break: break-word;
  border-radius: 14px; }
.fv_time { font-size: 10.5px; margin-top: 5px; font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary, #7b8496); }
.fv_row.me .fv_time { text-align: right; }

.fv_err { padding: 0 2px 8px; font-size: 12px; color: var(--dsw-alias-state-error-primary); }
`

    function hms(ms) {
      const d = new Date(Number(ms) || 0)
      const p = (n) => String(n).padStart(2, '0')
      return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    }

    /** 这个 sessionId 是不是视觉模式的会话。 */
    async function isVisionSession(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return false
      try {
        const json = await request(`/mode?sessionId=${encodeURIComponent(sessionId)}`, { method: 'GET' })
        if (json?.ok !== true) return false
        return String(json.preset ?? '') === 'vision'
      } catch {
        return false
      }
    }

    /** 视觉会话的 key：用 DSH 会话 id 隔离，每个会话一份独立上下文。 */
    function visionKeyOf(sessionId) {
      return typeof sessionId === 'string' && sessionId !== '' ? sessionId : ''
    }

    /** 我们自己注册的视图 id（conversation.view）。 */
    const VISION_VIEW_ID = 'feel-vision-view'

    /**
     * 清掉之前钉过的视图偏好。
     *
     * 早期版本把会话视图钉成 feel-vision-view（写 localStorage），
     * 后来对话改走原生渲染、那个视图不再需要 —— 但残留的偏好还在，
     * 切换会话时会落进空的「视觉」标签页。这里看到一次清一次。
     */
    function clearPinnedVisionView(sessionId) {
      if (typeof localStorage === 'undefined') return
      if (typeof sessionId !== 'string' || sessionId === '') return
      const key = `dsh.conversation.${sessionId}`
      try {
        const raw = localStorage.getItem(key)
        if (raw === null) return
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return
        if (parsed.view !== VISION_VIEW_ID) return
        parsed.view = 'chat'
        localStorage.setItem(key, JSON.stringify(parsed))
      } catch {
        /* 清不掉就算了 */
      }
    }

    /*
     * 输入框：**不接管，直接用 DSH 原生那个。**
     *
     * 提交后消息会进 DSH 的 agent，但视觉模式下 preset 挂了 feel-vision-host，
     * 它在 agent/pre-step 里拦下这一步（不调 next()），agent 不会调模型；
     * 然后把文字转交外部观察者。
     *
     * 所以这里不需要任何 composer 相关代码 —— 原生输入框照常用。
     */


    /**
     * 视觉模式下的四个开关。
     *
     * 用户要求：视觉模式的对话框里多这几个开关，替换掉原来那个「小窗口」按钮
     * （小窗口已删掉，摄像头画面不再需要它）。
     *
     *   📷 摄像头        开 / 关设备
     *   🖥 视频窗口      开关独立的画面窗口（不再是原来那个 Tk 小窗口，是 /feel/window 页面）
     *   🤖 摄像头 AI     摄像头通道的记忆/描述
     *   🖥✨ 桌面 AI     屏幕通道的记忆/描述
     *
     * 只有「摄像头 AI」或「桌面 AI」开着时，观察者才会主动轮询画面并说话；
     * 都关着的时候它就是普通对话，不会主动找你。
     */
    function FeelDock({ sessionId }) {
      const [state, setState] = useState(undefined)
      const [inVision, setInVision] = useState(null)

      /*
       * 这些开关**只属于视觉模式**：其它模式（标准 / 创造 / 服从…）一个都不要出现。
       *
       * sessionId 优先用 props（register 的 inject 给的，准）。
       * 拿不到才退回读 DOM —— 那条路只在主面板可见时有效。
       */
      useEffect(() => {
        let stopped = false
        const check = async () => {
          let id = typeof sessionId === 'string' ? sessionId : ''
          if (id === '') {
            const nodes = document.querySelectorAll('[data-conversation-session]')
            for (const el of nodes) {
              const value = el.getAttribute('data-conversation-session') ?? ''
              if (value === '') continue
              const rect = el.getBoundingClientRect()
              if (rect.width < 40 || rect.height < 40) continue
              id = value
              break
            }
          }
          if (id === '') {
            if (!stopped) setInVision(false)
            return
          }
          try {
            const json = await request(`/mode?sessionId=${encodeURIComponent(id)}`, { method: 'GET' })
            if (stopped) return
            setInVision(String(json?.preset ?? '') === 'vision')
          } catch {
            /* 后端抖动时保持现状 */
          }
        }
        void check()
        const timer = setInterval(check, 1500)
        return () => {
          stopped = true
          clearInterval(timer)
        }
      }, [sessionId])

      useEffect(() => {
        let stopped = false
        const poll = async () => {
          try {
            const json = await request('/panel', { method: 'GET' })
            if (stopped) return
            setState(json)
          } catch {
            /* 后端没起来就维持现状 */
          }
        }
        void poll()
        const timer = setInterval(poll, 2500)
        return () => {
          stopped = true
          clearInterval(timer)
        }
      }, [sessionId])

      // 不在视觉模式 → 什么都不渲染（其它模式一点都不要出现）
      if (inVision !== true) return null
      if (state === undefined) return null

      const switches = state?.switches ?? {}
      // cameraDevice 由后端返回：摄像头采集进程是否在跑
      const deviceOn = switches.cameraDevice === true

      // 长任务状态：看哪条通道开着（像工具执行的持续状态）。
      const watching = []
      if (switches.camera === true) watching.push('摄像头')
      if (switches.screen === true) watching.push('屏幕')

      /** 改通道开关（camera / screen）：控制工蜂进程 + 轮询。 */
      const setChannel = async (channel, on) => {
        try {
          await request('/switch', {
            method: 'POST',
            body: JSON.stringify({ channel, on }),
          })
        } catch {
          /* 下次轮询会修正 */
        }
      }

      /** 开关摄像头采集设备（产生帧的那个进程）。 */
      const setDevice = async (on) => {
        try {
          await request('/camera-device', {
            method: 'POST',
            body: JSON.stringify({ on }),
          })
        } catch {
          /* 下次轮询会修正 */
        }
      }

      /*
       * 四个按钮。tooltip 只写名称。
       */
      const btn = (key, icon, label, active, onClick) =>
        h(
          'button',
          {
            key,
            className: active ? 'feel_sw on' : 'feel_sw',
            title: label,
            onClick,
          },
          icon,
        )

      return h(
        'div',
        { className: 'feel_dock' },
        /*
         * 📷 摄像头：采集进程的开关。关掉就没有帧，没有画面、没有 AI。
         */
        btn('device', '📷', '摄像头', deviceOn, () => void setDevice(!deviceOn)),

        /*
         * 📺 画面窗口：只负责显示，不影响采集。
         */
        btn('window', '📺', '画面窗口', false, () => {
          // 从插件后端起窗（系统默认浏览器打开），不走 DSH 前端。
          void request('/open-window', { method: 'POST' }).catch(() => {})
        }),

        /*
         * 👀 摄像头视觉：让 AI 看摄像头。
         */
        btn('cameraai', '👀', '摄像头视觉', switches.camera === true, () => {
          void setChannel('camera', switches.camera !== true)
        }),

        /*
         * 👁 屏幕视觉：让 AI 看屏幕，和摄像头独立。
         */
        btn('screenai', '👁', '屏幕视觉', switches.screen === true, () => {
          void setChannel('screen', switches.screen !== true)
        }),
      )
    }

    /** 长任务状态条：挂在视觉模式输入框上方，显示观察中状态和观察者最近一句。 */
    function FeelWatchBar({ sessionId }) {
      const [state, setState] = useState(undefined)
      const [inVision, setInVision] = useState(false)

      // 只在视觉模式的会话里显示 —— 其它模式一律不渲染（污染过其他对话）。
      useEffect(() => {
        let stopped = false
        const check = async () => {
          let id = typeof sessionId === 'string' ? sessionId : ''
          if (id === '') {
            const nodes = document.querySelectorAll('[data-conversation-session]')
            for (const el of nodes) {
              const value = el.getAttribute('data-conversation-session') ?? ''
              if (value === '') continue
              const rect = el.getBoundingClientRect()
              if (rect.width < 40 || rect.height < 40) continue
              id = value
              break
            }
          }
          if (id === '') {
            if (!stopped) setInVision(false)
            return
          }
          try {
            const json = await request(`/mode?sessionId=${encodeURIComponent(id)}`, { method: 'GET' })
            if (stopped) return
            setInVision(String(json?.preset ?? '') === 'vision')
          } catch {
            /* 后端抖动时保持现状 */
          }
        }
        void check()
        const timer = setInterval(check, 1500)
        return () => {
          stopped = true
          clearInterval(timer)
        }
      }, [sessionId])

      useEffect(() => {
        let stopped = false
        const poll = async () => {
          try {
            const json = await request('/panel', { method: 'GET' })
            if (stopped) return
            setState(json)
          } catch {
            /* 后端没起来就维持现状 */
          }
        }
        void poll()
        const timer = setInterval(poll, 2500)
        return () => {
          stopped = true
          clearInterval(timer)
        }
      }, [])

      if (inVision !== true) return null
      if (state === undefined) return null
      const switches = state?.switches ?? {}
      const watching = []
      if (switches.camera === true) watching.push('摄像头')
      if (switches.screen === true) watching.push('屏幕')
      if (watching.length === 0) return null

      // 显示「这次观察烧掉多少 token」。数字来自工蜂池的累计计数，
      // 两条通道合成一个数；两条全关后再开任一条会从 0 重新开始。
      const used = state?.tokens?.total ?? 0
      return h(
        'div',
        { className: 'feel_watch' },
        h('span', { className: 'feel_watch_dot' }),
        h('span', null, `观察中（${watching.join(' + ')} · 已用 `),
        h('b', { className: 'feel_watch_tokens' }, formatTokens(used)),
        h('span', null, ' tokens）'),
      )
    }

    function FeelPanel({ t }) {
      const [data, setData] = useState(undefined)
      const [error, setError] = useState('')
      const [note, setNote] = useState('')
      const [busy, setBusy] = useState('')
      const [keyDraft, setKeyDraft] = useState('')
      const [concDraft, setConcDraft] = useState('')
      const [cameras, setCameras] = useState(undefined)
      const [camBusy, setCamBusy] = useState(false)
      const [runtime, setRuntime] = useState(undefined)
      const [rtBusy, setRtBusy] = useState(false)
      // 起窗口那一瞬的忙状态，防止连点开出一堆进程
      const [winBusy, setWinBusy] = useState(false)
      const alive = useRef(true)

      useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      const load = useCallback(async (silent) => {
        try {
          const json = await request('/panel', { method: 'GET' })
          if (!alive.current) return
          if (json?.ok !== true) throw new Error(json?.error || 'panel failed')
          setData(json)
          setError('')
        } catch (caught) {
          if (!alive.current) return
          if (!silent) setError(String((caught && caught.message) || caught))
        }
      }, [])

      /*
       * 运行时（Python + OpenCV）的状态。
       *
       * 下载时后端在跑长任务，前端得一直盯着 —— 所以下载期间
       * 单独开一个更密的轮询（500ms），平时跟主面板一起慢慢刷就行。
       */
      const loadRuntime = useCallback(async () => {
        try {
          const json = await request('/runtime', { method: 'GET' })
          if (!alive.current) return
          if (json?.ok === true) setRuntime(json)
        } catch {
          /* 后端抖动时保留上一次的状态 */
        }
      }, [])

      useEffect(() => {
        void loadRuntime()
        const downloading = rtBusy || runtime?.job?.running === true
        const period = downloading ? 500 : 4000
        const timer = setInterval(() => void loadRuntime(), period)
        return () => clearInterval(timer)
      }, [loadRuntime, rtBusy, runtime?.job?.running])

      const installRuntime = useCallback(async () => {
        setRtBusy(true)
        setError('')
        setNote('')
        try {
          const json = await request('/runtime/install', { method: 'POST' })
          if (json?.ok !== true) throw new Error(json?.error || 'install failed')
          await loadRuntime()
        } catch (caught) {
          setError(String((caught && caught.message) || caught))
        } finally {
          setRtBusy(false)
        }
      }, [loadRuntime])

      /** 只装 ffmpeg：屏幕录屏要用，和 Python 那套分开。 */
      const installFfmpeg = useCallback(async () => {
        setRtBusy(true)
        setError('')
        setNote('')
        try {
          const json = await request('/runtime/ffmpeg', { method: 'POST' })
          if (json?.ok !== true) throw new Error(json?.error || 'install failed')
          await loadRuntime()
        } catch (caught) {
          setError(String((caught && caught.message) || caught))
        } finally {
          setRtBusy(false)
        }
      }, [loadRuntime])

      useEffect(() => {
        void load(false)
        const timer = setInterval(() => void load(true), 3000)
        return () => clearInterval(timer)
      }, [load])

      const saveKey = useCallback(async () => {
        if (keyDraft.trim() === '') {
          setError('Key 不能为空')
          return
        }
        setBusy('key')
        setError('')
        setNote('')
        try {
          const json = await request('/key', { method: 'POST', body: JSON.stringify({ key: keyDraft.trim() }) })
          if (!alive.current) return
          if (json?.ok !== true) throw new Error(json?.error || '保存失败')
          setKeyDraft('')
          setNote(t('api.saved'))
          await load(false)
        } catch (caught) {
          if (alive.current) setError(String((caught && caught.message) || caught))
        } finally {
          if (alive.current) setBusy('')
        }
      }, [keyDraft, load, t])

      const applyConcurrency = useCallback(async () => {
        const value = Number(concDraft)
        if (!Number.isFinite(value) || value < 1 || value > 500) {
          setError('并发数要在 1~500 之间')
          return
        }
        setBusy('conc')
        setError('')
        setNote('')
        try {
          const json = await request('/concurrency', { method: 'POST', body: JSON.stringify({ value }) })
          if (!alive.current) return
          if (json?.ok !== true) throw new Error(json?.error || '设置失败')
          setNote(`并发已设为 ${json.concurrency}`)
          await load(false)
        } catch (caught) {
          if (alive.current) setError(String((caught && caught.message) || caught))
        } finally {
          if (alive.current) setBusy('')
        }
      }, [concDraft, load])

      // 观察者轮询间隔（秒）：它隔多久「看一眼」画面主动说话。
      const [intervalDraft, setIntervalDraft] = useState('')
      const applyInterval = useCallback(async () => {
        const value = Number(intervalDraft)
        if (!Number.isFinite(value) || value < 3 || value > 60) {
          setError('间隔要在 3~60 秒之间')
          return
        }
        setBusy('interval')
        setError('')
        setNote('')
        try {
          const json = await request('/observer-interval', { method: 'POST', body: JSON.stringify({ value }) })
          if (!alive.current) return
          if (json?.ok !== true) throw new Error(json?.error || '设置失败')
          setNote(`观察者轮询间隔已设为 ${json.observerIntervalSec} 秒`)
          await load(false)
        } catch (caught) {
          if (alive.current) setError(String((caught && caught.message) || caught))
        } finally {
          if (alive.current) setBusy('')
        }
      }, [intervalDraft, load])

      const flip = useCallback(
        async (channelKey, on) => {
          setBusy(`switch:${channelKey}`)
          setError('')
          setNote('')
          try {
            const json = await request('/switch', { method: 'POST', body: JSON.stringify({ channel: channelKey, on }) })
            if (!alive.current) return
            if (json?.ok !== true) throw new Error(json?.error || '开关失败')
            await load(false)
          } catch (caught) {
            if (alive.current) setError(String((caught && caught.message) || caught))
          } finally {
            if (alive.current) setBusy('')
          }
        },
        [load],
      )

      const detectCameras = useCallback(async () => {
        setCamBusy(true)
        setError('')
        try {
          const json = await request('/cameras', { method: 'GET' })
          if (!alive.current) return
          setCameras(Array.isArray(json?.cameras) ? json.cameras : [])
          if (json?.ok !== true) setError(String(json?.error || '检测失败'))
        } catch (caught) {
          if (alive.current) {
            setCameras([])
            setError(String((caught && caught.message) || caught))
          }
        } finally {
          if (alive.current) setCamBusy(false)
        }
      }, [])

      /**
       * 启动「摄像头帧差调试窗口」。
       *
       * 那是隔壁 33333333333333 里的独立程序（自己的 node 服务 + pywebview 窗口），
       * 不属于本插件。这里只把它拉起来，不接管它的任何参数。
       * 后端管着进程：已经开着就直接回 already，不会开第二个。
       */
      const openDebugWindow = useCallback(async () => {
        setWinBusy(true)
        setError('')
        setNote('')
        try {
          const json = await request('/open-debug-window', { method: 'POST' })
          if (!alive.current) return
          if (json?.ok !== true) throw new Error(json?.error || t('window.failed'))
          setNote(json?.already === true ? t('window.already') : t('window.started'))
        } catch (caught) {
          if (alive.current) setError(String((caught && caught.message) || caught))
        } finally {
          if (alive.current) setWinBusy(false)
        }
      }, [t])

      /** 清除记录：两条通道的时间线清空，token 计数归零。 */
      const clearRecords = useCallback(async () => {
        setBusy('clear')
        setError('')
        setNote('')
        try {
          const json = await request('/clear', { method: 'POST' })
          if (json?.ok !== true) throw new Error(json?.error || '清除失败')
          setNote('记录已清除')
          await load(false)
        } catch (caught) {
          if (alive.current) setError(String((caught && caught.message) || caught))
        } finally {
          if (alive.current) setBusy('')
        }
      }, [load])

      if (data === undefined) {
        return h(
          'div',
          { className: 'feel_page' },
          h('div', { className: 'feel_head' },
            h('h2', { className: 'feel_title' }, t('title')),
            h('p', { className: 'feel_sub' }, t('subtitle'))),
          h('p', { className: 'feel_hint' }, error === '' ? t('loading') : `${t('error.prefix')}${error}`),
          h('div', { className: 'feel_bar' },
            h('button', { className: 'feel_btn', onClick: () => void load(false) }, t('retry'))),
        )
      }

      const switches = data.switches || { screen: false, camera: false }
      const api = data.api || {}
      const pool = data.pool || {}
      const channels = data.channels || {}
      // 两条通道有没有一条开着。目前 UI 用不上，但先留着 ——
      // 别处（或以后）可能要它，删了会让整块逻辑莫名其妙地挂掉。
      const anyOn = switches.screen === true || switches.camera === true

      const channelCard = (key, ch, title, hint) => {
        const c = ch || {}
        const w = c.watcher || {}
        const p = c.pool || {}
        const tl = c.timeline || {}
        return h(
          Card,
          { title, hint },
          h(
            'div',
            { className: 'feel_bar' },
            h(
              'span',
              { className: `feel_pill${switches[key] === true ? ' on' : ''}` },
              h('i', { className: 'feel_dot' }),
              switches[key] === true ? `${t('state.on')}${c.uptimeSec ? ` · ${c.uptimeSec}s` : ''}` : t('state.off'),
            ),
            h(
              'button',
              {
                className: `feel_btn${switches[key] === true ? '' : ' primary'}`,
                disabled: busy !== '' || (switches[key] !== true && api.hasKey !== true),
                onClick: () => void flip(key, switches[key] !== true),
              },
              switches[key] === true ? t('act.stop') : t('act.start'),
            ),
          ),
          h(
            'div',
            { className: 'feel_kpis', style: { marginTop: '10px' } },
            h(Kpi, { label: t('kpi.frames'), value: String(w.framesSeen ?? 0) }),
            h(Kpi, { label: t('kpi.keyframes'), value: String(w.keyframes ?? 0) }),
            h(Kpi, { label: t('kpi.diff'), value: (Number(w.lastDiff) || 0).toFixed(0) }),
            h(Kpi, { label: t('kpi.inflight'), value: `${p.inFlight ?? 0}/${p.concurrency ?? 0}` }),
            h(Kpi, { label: t('kpi.latency'), value: fmtMs(p.avgLatencyMs) }),
            h(Kpi, { label: t('kpi.failed'), value: String(p.failed ?? 0) }),
            h(Kpi, { label: t('kpi.slots'), value: String(tl.count ?? 0), unit: t('unit.line') }),
          ),
          h('p', { className: 'feel_hint' }, `${c.skill || ''}${p.lastError ? ` · ${p.lastError}` : ''}`),
        )
      }

      return h(
        'div',
        { className: 'feel_page' },
        h('div', { className: 'feel_head' },
          h('h2', { className: 'feel_title' }, t('title')),
          h('p', { className: 'feel_sub' }, t('subtitle'))),

        error === '' ? null : h('p', { className: 'feel_err' }, `${t('error.prefix')}${error}`),
        note === '' ? null : h('p', { className: 'feel_ok' }, note),


        h(
          Card,
          { title: t('group.api'), hint: api.hasKey ? t('api.hasKey', { tail: api.keyTail }) : t('api.noKey') },
          h('p', { className: 'feel_hint' }, `${t('api.baseUrl')}：${api.baseUrl || '—'} · ${t('api.model')}：${api.model || '—'}`),
          h(
            'div',
            { className: 'feel_bar' },
            h('input', {
              className: 'feel_input mono',
              type: 'password',
              placeholder: t('api.keyPlaceholder'),
              value: keyDraft,
              onChange: (e) => setKeyDraft(e.target.value),
              onKeyDown: (e) => {
                if (e.key === 'Enter') void saveKey()
              },
            }),
            h(
              'button',
              { className: 'feel_btn primary', disabled: busy === 'key', onClick: () => void saveKey() },
              busy === 'key' ? t('api.saving') : t('api.save'),
            ),
          ),
        ),

        h(
          Card,
          { title: '工蜂数量' },
          h(
            'div',
            { className: 'feel_bar' },
            h('input', {
              className: 'feel_input',
              type: 'number',
              min: 1,
              max: 500,
              value: concDraft === '' ? String(pool.concurrency ?? 30) : concDraft,
              onChange: (e) => setConcDraft(e.target.value),
            }),
            h(
              'button',
              { className: 'feel_btn', disabled: busy === 'conc', onClick: () => void applyConcurrency() },
              t('pool.apply'),
            ),
            h('span', { className: 'feel_hint' }, '1 ~ 500'),
          ),
          // 观察者轮询间隔：它隔多久看一眼画面主动说话。
          h(
            'div',
            { className: 'feel_bar', style: { marginTop: '8px' } },
            h('input', {
              className: 'feel_input',
              type: 'number',
              min: 3,
              max: 60,
              value: intervalDraft === '' ? String(data?.observerIntervalSec ?? 15) : intervalDraft,
              onChange: (e) => setIntervalDraft(e.target.value),
            }),
            h(
              'button',
              { className: 'feel_btn', disabled: busy === 'interval', onClick: () => void applyInterval() },
              '应用',
            ),
            h('span', { className: 'feel_hint' }, '3 ~ 60 秒'),
          ),
        ),

        channelCard('screen', channels.screen, t('ch.screenTitle'), ''),
        channelCard('camera', channels.camera, t('ch.cameraTitle'), ''),

        /*
         * 记录：清空两条通道的时间线（顺带把 token 计数归零）。
         * 时间线是内存里的，清了就真的从头开始。
         */
        h(
          Card,
          { title: '记录' },
          h('p', { className: 'feel_hint' },
            '清空时间线（两条通道一起），token 计数从 0 重新开始。'),
          h('div', { className: 'feel_bar' },
            h('button', {
              className: 'feel_btn',
              disabled: busy === 'clear',
              onClick: () => void clearRecords(),
            }, busy === 'clear' ? '清除中…' : '清除记录')),
        ),

        /*
         * 摄像头检测：保留卡片外壳，但不要标题，只留按钮和检测结果。
         */
        h(
          Card,
          { title: '' },
          h('div', { className: 'feel_bar' },
            h('button', { className: 'feel_btn', disabled: camBusy, onClick: () => void detectCameras() },
              camBusy ? t('detect.busy') : t('detect.run'))),
          cameras === undefined
            ? null
            : cameras.length === 0
              ? h('p', { className: 'feel_hint' }, t('detect.none'))
              : h('div', { className: 'feel_rows', style: { marginTop: '8px' } },
                  cameras.map((cam) =>
                    h('div', { className: 'feel_row', key: `cam-${cam.index}` },
                      h('span', { className: 'dim good' }, '✓'),
                      h('span', { className: 'mono grow' }, cam.label || `摄像头 ${cam.index}`),
                      h('span', { className: 'dim' }, `index ${cam.index}`)))),
        ),

        /*
         * 启动窗口：夹在「检测可用摄像头」和「运行依赖」两张卡片之间。
         *
         * 打开的是隔壁 33333333333333 里那个「摄像头帧差调试窗口」，
         * 不是本插件自己的画面窗 —— 这里只替用户把它拉起来。
         */
        h(
          Card,
          { title: '' },
          h('div', { className: 'feel_bar' },
            h('button', {
              className: 'feel_btn',
              disabled: winBusy,
              onClick: () => void openDebugWindow(),
            }, winBusy ? t('window.opening') : t('window.open'))),
        ),

        /*
         * 依赖安装：两块，分开装。
         *
         *   ffmpeg   —— 屏幕**录屏**要用（现在是连续推帧，不是逐张截图）
         *   Python   —— 摄像头要用（OpenCV）
         *
         * 都是点一下按钮，插件自己下到插件目录里，装完就能用。
         * 每块三个状态：没装（按钮）/ 下载中（进度条）/ 已装好（打勾）。
         */
        h(
          Card,
          { title: '运行依赖' },
          (() => {
            const job = runtime?.job || {}
            const downloading = job.running === true || rtBusy
            const failed = job.phase === 'error' && job.error !== ''
            const pct = Math.max(0, Math.min(100, Number(job.percent) || 0))
            const ff = runtime?.ffmpeg || {}
            const pyReady = runtime?.ready === true

            const progress = () =>
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                h('div', {
                  style: {
                    position: 'relative',
                    height: '10px',
                    borderRadius: '5px',
                    background: 'var(--dsw-alias-bg-layer-2)',
                    overflow: 'hidden',
                  },
                }, h('div', {
                  style: {
                    width: `${pct}%`,
                    height: '100%',
                    borderRadius: '5px',
                    background: 'var(--dsw-alias-brand-primary)',
                    transition: 'width .3s ease',
                  },
                })),
                h('div', { className: 'feel_hint' },
                  `${Math.round(pct)}% · ${job.message || '下载中…'}`),
              )

            const row = (key, label, detail, done) =>
              h('div', { className: 'feel_row', key },
                h('span', { className: 'dim good' }, done ? '✓' : '·'),
                h('span', { className: 'grow' }, label),
                h('span', { className: 'dim' }, detail))

            // ffmpeg 那块：已经能用（插件内或系统）就只报来源
            const ffmpegBlock = ff.ready === true
              ? row('ff', '录屏（ffmpeg）', ff.source === 'bundled' ? `${ff.sizeMB || 0} MB` : '系统 ffmpeg', true)
              : downloading
                ? progress()
                : h('div', { className: 'feel_bar', key: 'ff' },
                    h('span', { className: 'grow' }, '录屏（ffmpeg）没装 —— 屏幕会退回慢速截图'),
                    h('button', {
                      className: 'feel_btn primary',
                      disabled: rtBusy,
                      onClick: () => void installFfmpeg(),
                    }, '下载 ffmpeg'))

            // Python 那块：摄像头用
            const pythonBlock = pyReady
              ? row('py', '摄像头（Python + OpenCV）', `${runtime.sizeMB || 0} MB`, true)
              : downloading
                ? null
                : h('div', { className: 'feel_bar', key: 'py' },
                    h('span', { className: 'grow' }, '摄像头（Python + OpenCV）没装'),
                    h('button', {
                      className: 'feel_btn',
                      disabled: rtBusy,
                      onClick: () => void installRuntime(),
                    }, '下载 Python'))

            return h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
              ffmpegBlock,
              pythonBlock,
              failed
                ? h('p', { className: 'feel_hint' }, `上次下载失败：${job.error}`)
                : ff.ready !== true && !downloading
                  ? h('p', { className: 'feel_hint' },
                      'ffmpeg 约 80 MB，装在插件目录里，不影响系统；装好屏幕就是录屏（流畅连续帧）。')
                  : null,
            )
          })(),
        ),
      )
    }


    /**
     * 把插件自己发的「·」换成一条「观察」标签。
     *
     * DSH 的消息入口只有 PromptContentPart（text / image / file），投进去必然
     * 渲染成用户气泡；官方没给「换个样式」的接口（conversation.chat.node 的
     * user 键被占用，替换等于重写整个用户气泡，风险太大）。
     *
     * 但对话区是普通 DOM，所以这里做一件很轻的事：
     *   · 盯住对话流的 DOM；
     *   · 找到正文**恰好是一个点**的元素；
     *   · 把那条消息的气泡藏起来，就地换成一个「观察」小标签。
     *
     * 判据苛刻到「正文恰好等于 '·'」，不会误伤任何真实消息 ——
     * 用户不会发一个孤零零的点来找我们。
     */
    return {
      inject: ['slots'],
      apply(ctx) {
        const t = makeT(ctx)

        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-plugin', 'dsh-feel')
          style.textContent = CSS
          document.head.appendChild(style)
          return () => style.remove()
        }, 'feel: panel styles')

        // 视觉视图的样式：单独一个 style 标签，和面板样式互不影响。
        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-plugin', 'dsh-feel-vision')
          style.textContent = VISION_CSS
          document.head.appendChild(style)
          return () => style.remove()
        }, 'feel: vision styles')

        /*
         * 视觉模式的标记：**按当前正在看的会话判断**，不是全局。
         *
         * 之前的错误：
         *   问后端「有没有视觉会话」，只要有一个就挂全局标记，
         *   于是切回标准模式时，后台那个视觉会话还活着 → 标记不撤 →
         *   标准模式的按钮也被藏了。用户看到的就是「进一次就全删了」。
         *
         * 现在：
         *   1. 从 DOM 读当前会话 id —— DSH 在对话容器上写了
         *      data-conversation-session="<id>"（源码确认）；
         *   2. 拿这个 id 精确问后端 /feel/mode?sessionId=xxx；
         *   3. 只有它是 vision 才挂标记，切走就立刻撤掉。
         *
         * 变化检测放在这里是为了避免每次轮询都重设属性（会触发无谓的重排）。
         */
        ctx.effect(() => {
          let stopped = false
          let last = null

          /**
           * 当前正在看的会话 id。
           *
           * DSH 在对话容器上写了 data-conversation-session="<id>"。
           * 主区域是单面板（layout 的 activePanelId），正常情况下只有一个；
           * 但侧栏/嵌入视图也可能带这个属性，所以优先取可见的那个。
           */
          const currentSessionId = () => {
            const nodes = document.querySelectorAll('[data-conversation-session]')
            for (const el of nodes) {
              const value = el.getAttribute('data-conversation-session') ?? ''
              if (value === '') continue
              // 跳过被隐藏的（侧栏折叠、面板未激活等）
              const rect = el.getBoundingClientRect()
              if (rect.width < 40 || rect.height < 40) continue
              return value
            }
            return ''
          }

          const tick = async () => {
            if (stopped) return
            const id = currentSessionId()

            // 没有会话 → 不是视觉模式。
            if (id === '') {
              if (last !== false) {
                last = false
                document.documentElement.removeAttribute('data-feel-vision')
              }
              return
            }

            try {
              const json = await request(`/mode?sessionId=${encodeURIComponent(id)}`)
              if (stopped) return
              const on = String(json?.preset ?? '') === 'vision'

              // 无论哪个模式，都把残留的「视觉」视图偏好清掉：
              // 标准模式显示「视觉」标签、视觉模式落在空标签页，都是它造成的。
              clearPinnedVisionView(id)
              if (on !== last) {
                last = on
                if (on) document.documentElement.setAttribute('data-feel-vision', 'on')
                else document.documentElement.removeAttribute('data-feel-vision')
              }
            } catch {
              /* 后端抖动时保持现状，避免闪烁 */
            }
          }

          void tick()
          const timer = setInterval(tick, 1200)
          return () => {
            stopped = true
            clearInterval(timer)
            document.documentElement.removeAttribute('data-feel-vision')
          }
        }, 'feel: vision flag')

        /*
         * 视觉模式的四个开关：挂在输入框工具行右侧。
         *
         * 只在视觉模式下显示 —— 其它模式保持原样，不加任何东西。
         */
        ctx.slots.inject('conversation.input.right', () => {
          try {
            return ctx.slots.register(
              {
                name: 'conversation.input.right',
                id: 'feel-dock',
                order: 90,
                // 同 hero.options：渲染时传的是空对象，sessionId 要从 inject 拿。
                inject: (sessionId) => ({ sessionId }),
              },
              (props) => h(FeelDock, { sessionId: props?.sessionId }),
            )
          } catch (caught) {
            console.error('[feel] conversation.input.right registration failed:', caught)
            return () => {}
          }
        })

        // 长任务状态条：观察者开着时挂在输入框上方（像工具执行的持续状态）。
        ctx.slots.inject('conversation.input.left', () => {
          try {
            return ctx.slots.register(
              {
                name: 'conversation.input.left',
                id: 'feel-watch',
                order: 80,
                inject: (sessionId) => ({ sessionId }),
              },
              (props) => h(FeelWatchBar, { sessionId: props?.sessionId }),
            )
          } catch (caught) {
            console.error('[feel] conversation.input.left registration failed:', caught)
            return () => {}
          }
        })

        ctx.slots.inject('settings.section', () => {
          try {
            return ctx.slots.register(
              { name: 'settings.section', id: SECTION_ID, order: 37, label: () => t('nav') },
              (props) => h(FeelPanel, { ...props, t }),
            )
          } catch (caught) {
            console.error('[feel] settings.section registration failed:', caught)
            return () => {}
          }
        })


      },
    }
  },
})
