/**
 * 基础工具：时间、原子写、日志。
 * 这个文件没有业务逻辑。
 */
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function clock(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`
}

/** 原子写：先写临时文件再改名，半路崩掉也不会留下半个文件。 */
export function writeAtomic(file, content) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, content, 'utf8')
  try {
    renameSync(tmp, file)
  } catch {
    try {
      unlinkSync(file)
    } catch {
      // 本来就不存在
    }
    renameSync(tmp, file)
  }
}

/** 截断到指定长度，不切半个字。 */
export function clip(text, max) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(0, max - 1))}…`
}

export function createLogger({ quiet = false, prefix = 'feel' } = {}) {
  const write = (tag, message) => {
    if (quiet) return
    process.stderr.write(`${clock()} ${prefix}[${tag}] ${message}\n`)
  }
  return {
    info: (m) => write('..', m),
    ok: (m) => write('ok', m),
    warn: (m) => write('!!', m),
    err: (m) => write('XX', m),
  }
}
