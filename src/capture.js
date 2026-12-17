/**
 * 截图来源。
 *
 * 两种都能用：
 *   - capture：插件自己起一个 PowerShell 子进程，按间隔把屏幕截成 JPEG 的 base64，
 *     一行一帧从 stdout 流出来。不需要任何依赖，坏了自己重启。
 *   - push：录像软件 / 别的程序把帧 POST 到 /feel/frame，插件只负责收。
 *
 * 这里不做任何图像处理（不涉及 CV）：截到什么就原样送去给工蜂看。
 */
import { spawn } from 'node:child_process'

/** 立刻截一张，读完就退。给 `feel` 工具的 look 用。 */
export function grabOnce({ scriptPath, width = 1280, quality = 55, timeoutMs = 8_000 }) {
  return new Promise((resolve) => {
    const args = [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath,
      '-Once',
      '-Width',
      String(width),
      '-Quality',
      String(quality),
    ]
    let settled = false
    const child = spawn('powershell.exe', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let buffer = ''
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        try {
          child.kill()
        } catch {
          // 已经走了
        }
        resolve(null)
      }
    }, timeoutMs)

    child.stdout.setEncoding('ascii')
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      const index = buffer.indexOf('\n')
      if (index >= 0 && !settled) {
        settled = true
        clearTimeout(timer)
        resolve(buffer.slice(0, index).trim())
      }
    })
    child.on('error', () => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve(null)
      }
    })
    child.on('exit', () => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve(buffer.trim() === '' ? null : buffer.trim())
      }
    })
  })
}

export function createCapture({ scriptPath, intervalMs, width, quality, onFrame, onError, log }) {
  let child = null
  let stopping = false
  let restartTimer = null
  let buffer = ''

  function launch() {
    if (stopping) return
    buffer = ''
    const args = [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath,
      '-IntervalMs',
      String(intervalMs),
      '-Width',
      String(width),
      '-Quality',
      String(quality),
    ]
    child = spawn('powershell.exe', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })

    child.stdout.setEncoding('ascii')
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line.length > 200) onFrame(line)
        index = buffer.indexOf('\n')
      }
      if (buffer.length > 4_000_000) buffer = ''
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      const text = String(chunk).trim()
      if (text !== '') onError?.(text.slice(0, 300))
    })

    child.on('error', (error) => {
      onError?.(String(error?.message ?? error))
    })

    child.on('exit', (code) => {
      child = null
      if (stopping) return
      log?.warn?.(`截图进程退出（code=${code}），2 秒后重启`)
      restartTimer = setTimeout(launch, 2_000)
      if (typeof restartTimer?.unref === 'function') restartTimer.unref()
    })
  }

  function start() {
    stopping = false
    if (child === null) launch()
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

  return { start, stop, running: () => child !== null }
}
