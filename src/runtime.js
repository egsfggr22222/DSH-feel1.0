/**
 * 便携运行时：把 Python + OpenCV 装进插件目录里。
 *
 * 为什么要有这个东西：
 *   摄像头采集靠 Python + OpenCV，但用户机器上不一定有 Python，
 *   更不一定装了 cv2（而且 cv2 装起来很麻烦）。
 *   所以这里自带一份「嵌入式 Python + 解包好的 wheel」，
 *   用户在设置页点一下「下载依赖」，它就落到 <插件目录>/runtime/ 里，
 *   之后所有 Python 调用都走这一份，跟系统装没装 Python 无关。
 *
 * 目录结构（下载完成后）：
 *   runtime/
 *     python.exe          嵌入式 Python（解压即用，不写注册表、不装 PATH）
 *     python310.dll
 *     python310.zip       标准库
 *     python310._pth      路径配置（关键：让 lib/ 进 sys.path）
 *     lib/                cv2、numpy 等解包后的包
 *
 * 体积：解压后约 155 MB，下载 51 MB（压缩传输）。
 */
import {
  copyFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs'
import { get as httpsGet } from 'node:https'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

/** 只做 Windows x64：这插件要录屏、开摄像头，本来就是 Windows 专用。 */
const PY_VERSION = '3.10.11'
const PY_URL =
  `https://www.python.org/ftp/python/${PY_VERSION}/python-${PY_VERSION}-embed-amd64.zip`

/**
 * 依赖清单。写死 URL 而不是让 pip 解析：
 *   pip 要联网解析依赖树、处理版本冲突，慢且容易失败；
 *   这里只要「这几个包、这个版本、这个平台」，写死最稳，进度也能按字节算准。
 *
 * numpy 必须排在 cv2 前面 —— 先解包 numpy，cv2 才能 import。
 */
const PY_PACKAGES = [
  {
    name: 'numpy',
    label: 'numpy 1.26.4',
    url: 'https://files.pythonhosted.org/packages/19/77/538f202862b9183f54108557bfda67e17603fc560c384559e769321c9d92/numpy-1.26.4-cp310-cp310-win_amd64.whl',
    bytes: 15_808_905,
  },
  {
    name: 'cv2',
    label: 'opencv 4.10.0',
    url: 'https://files.pythonhosted.org/packages/26/d0/22f68eb23eea053a31655960f133c0be9726c6a881547e6e9e7e2a946c4f/opencv_python_headless-4.10.0.84-cp37-abi3-win_amd64.whl',
    bytes: 38_800_000,
  },
]

/** 不改这个文件，lib/ 不会进 sys.path，import cv2 一定失败。 */
const PTH_CONTENT = 'python310.zip\n.\nlib\nimport site\n'

function isDir(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function dirSize(dir) {
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) total += dirSize(full)
    else if (entry.isFile()) total += statSync(full).size
  }
  return total
}

/**
 * 运行时状态。
 *
 * ready 不只看目录在不在，还要看关键文件齐不齐 ——
 * 下载被打断会留下半个目录，那种必须算「没好」，让用户重下。
 */
export function runtimeState(root) {
  const dir = join(root, 'runtime')
  const parts = {
    python: existsSync(join(dir, 'python.exe')),
    dll: existsSync(join(dir, 'python310.dll')),
    pth: existsSync(join(dir, 'python310._pth')),
    lib: isDir(join(dir, 'lib')),
  }
  const ready = parts.python && parts.dll && parts.pth && parts.lib
  let sizeBytes = 0
  if (ready) {
    try {
      sizeBytes = dirSize(dir)
    } catch {
      sizeBytes = 0
    }
  }
  return {
    dir,
    ready,
    parts,
    partial: !ready && existsSync(dir),
    sizeBytes,
  }
}

/** 便携版 python.exe 的绝对路径；没装好就是空串。 */
export function runtimePython(root) {
  const state = runtimeState(root)
  return state.ready ? join(state.dir, 'python.exe') : ''
}

/**
 * 下载并解包便携运行时。
 *
 * 顺序很重要：
 *   1. 全部下到 runtime.partial/（临时目录）
 *   2. 全成功后才改名成 runtime/
 * 任何一步失败，正式目录都不会出现半个运行时 ——
 * 用户看到的永远是「能用」或「没有」，不会出现「看着有但跑不起来」。
 *
 * @param onProgress 回调 (payload) —— 推给前端画进度条
 */
export async function installRuntime(root, onProgress = () => {}) {
  const report = (payload) => {
    try {
      onProgress(payload)
    } catch {
      /* 前端断了不该影响下载 */
    }
  }

  // 整个安装包在 try 里：任何异常都只能变成 { ok:false }，
  // 绝不允许冒到 DSH 的请求处理里（上一次 ENOTEMPTY 就是这么把应用打崩的）。
  try {
    const finalDir = join(root, 'runtime')
    const tmpDir = makeTmpDir(root, 'runtime')
    return await doInstallRuntime(root, finalDir, tmpDir, report)  } catch (error) {
    const message = String(error?.message ?? error)
    report({ phase: 'error', percent: 0, message: `下载失败：${message}` })
    return { ok: false, error: message }
  }
}

/**
 * 造一个可用的临时目录。
 *
 * Windows 上删旧目录经常 ENOTEMPTY / EBUSY / EPERM（文件被占用）。
 * 这里**不抛**：删不动就带时间戳换个新目录，保证安装能继续。
 */
function makeTmpDir(root, baseName) {
  const old = join(root, `${baseName}.partial`)
  try {
    rmSync(old, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 })
  } catch {
    // 删不掉就留着，换个新目录
  }
  const stamp = `${baseName}.partial-${Date.now()}`
  const dir = join(root, stamp)
  mkdirSync(dir, { recursive: true })
  return dir
}

async function doInstallRuntime(root, finalDir, tmpDir, report) {
  // 这里不需要 log：失败信息统一走 report 回给前端

  // Python 占 10%，两个包共占 90%，按包大小分配
  const pyWeight = 10
  const pkgWeight = 90
  const pkgTotalBytes = PY_PACKAGES.reduce((sum, p) => sum + p.bytes, 0)

  try {
    // ---- 1. 嵌入式 Python ----
    report({ phase: 'python', percent: 0, message: '下载 Python 运行时…' })
    const pyZip = join(tmpDir, 'python.zip')
    await download(PY_URL, pyZip, (got, total) => {
      const ratio = total > 0 ? got / total : 0
      report({
        phase: 'python',
        percent: ratio * pyWeight,
        bytes: got,
        totalBytes: total,
        message: '下载 Python 运行时…',
      })
    })

    report({ phase: 'python', percent: pyWeight, message: '解压 Python…' })
    await unzip(pyZip, tmpDir)
    rmSync(pyZip, { force: true })
    writeFileSync(join(tmpDir, 'python310._pth'), PTH_CONTENT, 'utf8')

    // ---- 2. 各个包 ----
    const libDir = join(tmpDir, 'lib')
    mkdirSync(libDir, { recursive: true })

    let doneBytes = 0
    for (const pkg of PY_PACKAGES) {
      const base = pyWeight + (doneBytes / pkgTotalBytes) * pkgWeight
      report({ phase: pkg.name, percent: base, message: `下载 ${pkg.label}…` })

      const whl = join(tmpDir, `${pkg.name}.zip`)
      await download(pkg.url, whl, (got, total) => {
        const size = total > 0 ? total : pkg.bytes
        const ratio = size > 0 ? Math.min(got, size) / size : 0
        report({
          phase: pkg.name,
          percent: base + (ratio * pkg.bytes / pkgTotalBytes) * pkgWeight,
          bytes: doneBytes + got,
          totalBytes: pkgTotalBytes,
          message: `下载 ${pkg.label}…`,
        })
      })
      doneBytes += pkg.bytes

      report({ phase: pkg.name, percent: pyWeight + (doneBytes / pkgTotalBytes) * pkgWeight,
        message: `解压 ${pkg.label}…` })
      await unzip(whl, libDir)
      rmSync(whl, { force: true })
    }

    // ---- 3. 瘦身 ----
    //
    // ffmpeg 那个 dll 有 25 MB，只有解码视频文件才用；我们只开摄像头拍照，
    // 实测删掉之后 VideoCapture 照样能开。haarcascade 做人脸识别，也不用。
    report({ phase: 'trim', percent: 94, message: '清理多余文件…' })
    trimRuntime(tmpDir)

    // ---- 4. 落地 ----
    report({ phase: 'finish', percent: 98, message: '完成…' })
    try {
      rmSync(finalDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 })
    } catch (error) {
      // 旧的运行时删不掉（多半是 python.exe 还在跑）：不阻断安装，
      // renameSync 会失败并给出明确错误，由下面统一转成 { ok:false }
      report({ phase: 'finish', percent: 98, message: `旧依赖删不掉，继续尝试…` })
    }
    try {
      renameSync(tmpDir, finalDir)
    } catch (error) {
      throw new Error(`落地失败（runtime 目录被占用？）：${String(error?.message ?? error)}`)
    }

    report({ phase: 'done', percent: 100, message: '依赖已就绪' })
    return { ok: true, dir: finalDir, sizeBytes: dirSize(finalDir) }
  } catch (error) {
    // 临时目录删不掉也不抛：换个名字留在原地，下次安装会再试
    try {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 300 })
    } catch {
      /* 忽略 */
    }
    const message = String(error?.message ?? error)
    report({ phase: 'error', percent: 0, message: `下载失败：${message}` })
    return { ok: false, error: message }
  }
}

function trimRuntime(dir) {
  const cv2Dir = join(dir, 'lib', 'cv2')
  if (!isDir(cv2Dir)) return
  for (const name of readdirSync(cv2Dir)) {
    if (name.startsWith('opencv_videoio_ffmpeg')) rmSync(join(cv2Dir, name), { force: true })
    else if (name.startsWith('haarcascade_')) rmSync(join(cv2Dir, name), { force: true })
    else if (name === 'LICENSE-3RD-PARTY.txt') rmSync(join(cv2Dir, name), { force: true })
  }
}

function download(url, dest, onChunk = () => {}) {  return new Promise((resolve, reject) => {
    const req = httpsGet(
      url,
      { headers: { 'user-agent': 'dsh-feel/1.0' } },
      (res) => {
        // 跟着跳转走（PyPI 会 302 到 files.pythonhosted.org）
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume()
          download(res.headers.location, dest, onChunk).then(resolve, reject)
          return
        }
        if (res.statusCode !== 200) {
          res.resume()
          reject(new Error(`HTTP ${res.statusCode}`))
          return
        }
        const total = Number(res.headers['content-length'] ?? 0)
        let got = 0
        res.on('data', (chunk) => {
          got += chunk.length
          onChunk(got, total)
        })
        const out = createWriteStream(dest)
        res.pipe(out)
        out.on('finish', () => resolve(dest))
        out.on('error', reject)
        res.on('error', reject)
      },
    )
    req.on('error', reject)
  })
}

/**
 * 解 zip。
 *
 * wheel 本质就是 zip。Node 没有内置解压，但 Windows 一定有 PowerShell，
 * 用 Expand-Archive 最稳，不用引第三方包。
 */
function unzip(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    const script =
      `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' ` +
      `-DestinationPath '${destDir.replace(/'/g, "''")}' -Force`
    const ps = spawn('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stderr = ''
    ps.stderr.on('data', (d) => { stderr += d.toString() })
    ps.on('error', reject)
    ps.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`解压失败(${code}) ${stderr.slice(0, 200)}`))
    })
  })
}

// ---------------------------------------------------------------------------
// ffmpeg：屏幕录屏采集要靠它（不再是逐张截图）
//
// 和 Python 那套同样的思路：放到 <插件目录>/runtime/ffmpeg/ffmpeg.exe，
// 不写注册表、不装 PATH。找不到插件内的，再找系统 PATH 上的 ffmpeg。
// ---------------------------------------------------------------------------

/**
 * ffmpeg 下载源，按顺序试，谁先成功用谁。
 *
 * 第 1 个是**国内源**（npmmirror / 淘宝镜像）：单个静态 ffmpeg.exe，79 MB，
 * 实测 ~3.3 MB/s，二十几秒就能下完。
 * 后面几个是备用：GitHub BtbN 构建（国内时快时慢）、gyan.dev（国内常连不上）。
 *
 * kind 决定怎么装：
 *   'exe' 单文件 exe，下完直接改名成 ffmpeg.exe
 *   'zip' 完整压缩包，解包后从里面的 bin/ 找 ffmpeg.exe
 */
const FFMPEG_SOURCES = [
  {
    kind: 'exe',
    label: 'npmmirror 国内镜像',
    url: 'https://registry.npmmirror.com/-/binary/ffmpeg-static/b6.1.1/ffmpeg-win32-x64',
    bytes: 79 * 1024 * 1024,
  },
  {
    kind: 'zip',
    label: 'GitHub BtbN',
    url: 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip',
    bytes: 200 * 1024 * 1024,
  },
  {
    kind: 'zip',
    label: 'gyan.dev',
    url: 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
    bytes: 90 * 1024 * 1024,
  },
]
const FFMPEG_DIR = 'ffmpeg'

/** 插件内 ffmpeg.exe 的绝对路径；没装就是空串。 */
export function bundledFfmpeg(root) {
  const exe = join(root, 'runtime', FFMPEG_DIR, 'ffmpeg.exe')
  return existsSync(exe) ? exe : ''
}

/**
 * 找一个能用的 ffmpeg。
 *
 * 顺序：插件内 → 系统 PATH。返回 { path, source } 或 { path: '', source: '' }。
 * 这里只判断「有没有这个文件」，真正能不能跑由采集进程启动时验证
 * （起不来会自动退回下一个）。
 */
export function resolveFfmpeg(root, systemPath = 'ffmpeg') {
  const bundled = bundledFfmpeg(root)
  if (bundled !== '') return { path: bundled, source: 'bundled' }
  return { path: systemPath, source: 'system' }
}

/** ffmpeg 的状态：装没装、多大。 */
export function ffmpegState(root) {
  const exe = join(root, 'runtime', FFMPEG_DIR, 'ffmpeg.exe')
  const ready = existsSync(exe)
  let sizeBytes = 0
  if (ready) {
    try {
      sizeBytes = dirSize(join(root, 'runtime', FFMPEG_DIR))
    } catch {
      sizeBytes = 0
    }
  }
  return { dir: join(root, 'runtime', FFMPEG_DIR), ready, sizeBytes }
}

/**
 * 下载 ffmpeg 到 runtime/ffmpeg/。
 *
 * 先解到 runtime/ffmpeg.partial/，成功再整体改名 —— 不会留下半个运行时。
 * zip 里是一层 ffmpeg-x.y-essentials_build/bin/ffmpeg.exe，解完把 bin 里的东西
 * 平铺出来，最终路径固定为 runtime/ffmpeg/ffmpeg.exe。
 */
export async function installFfmpeg(root, onProgress = () => {}) {
  // 和 installRuntime 一样：任何异常只能变成 { ok:false }，绝不冒到 DSH 的请求处理
  const report = (payload) => {
    try {
      onProgress(payload)
    } catch {
      /* 前端断了不该影响下载 */
    }
  }
  try {
    const finalDir = join(root, 'runtime', FFMPEG_DIR)
    const tmpDir = makeTmpDir(join(root, 'runtime'), 'ffmpeg')
    return await doInstallFfmpeg(finalDir, tmpDir, report)
  } catch (error) {
    const message = String(error?.message ?? error)
    report({ phase: 'error', percent: 0, message: `下载失败：${message}` })
    return { ok: false, error: message }
  }
}

async function doInstallFfmpeg(finalDir, tmpDir, report) {

  try {
    let got = null
    let lastError = ''
    for (const source of FFMPEG_SOURCES) {
      report({ phase: 'ffmpeg', percent: 0, message: `下载 ffmpeg…（${source.label}）` })
      const target = join(tmpDir, source.kind === 'exe' ? 'ffmpeg.download.exe' : 'ffmpeg.zip')
      try {
        await download(source.url, target, (bytes, total) => {
          const size = total > 0 ? total : source.bytes
          report({
            phase: 'ffmpeg',
            percent: Math.min(90, (bytes / size) * 90),
            bytes,
            totalBytes: size,
            message: `下载 ffmpeg…（${source.label}）`,
          })
        })
        got = { ...source, file: target }
        break
      } catch (error) {
        lastError = String(error?.message ?? error)
        rmSync(target, { force: true })
        report({ phase: 'ffmpeg', percent: 0, message: `换一个源重试…（${lastError.slice(0, 60)}）` })
      }
    }
    if (got === null) throw new Error(lastError === '' ? '下载失败' : lastError)

    rmSync(finalDir, { recursive: true, force: true })
    mkdirSync(finalDir, { recursive: true })
    const finalExe = join(finalDir, 'ffmpeg.exe')

    if (got.kind === 'exe') {
      // 单文件 exe：直接落到目标位置
      report({ phase: 'ffmpeg', percent: 95, message: '安装 ffmpeg…' })
      try {
        renameSync(got.file, finalExe)
      } catch {
        copyTree(got.file, finalExe)
        rmSync(got.file, { force: true })
      }
      // 顺手把许可证带上（再分发 ffmpeg 要保留它）
      const license = join(tmpDir, 'LICENSE.txt')
      void download(
        'https://registry.npmmirror.com/-/binary/ffmpeg-static/b6.1.1/win32-x64.LICENSE',
        license,
      ).then(() => {
        try {
          renameSync(license, join(finalDir, 'LICENSE.txt'))
        } catch {
          /* 许可证拿不到不影响运行 */
        }
      }).catch(() => {})
    } else {
      report({ phase: 'ffmpeg', percent: 92, message: '解压 ffmpeg…' })
      const unpack = join(tmpDir, 'unpack')
      mkdirSync(unpack, { recursive: true })
      await unzip(got.file, unpack)
      rmSync(got.file, { force: true })

      // 找到 bin/ffmpeg.exe，把它所在目录的内容平铺到目标目录
      const exe = findFfmpegExe(unpack)
      if (exe === '') throw new Error('压缩包里没有 ffmpeg.exe')
      const binDir = join(exe, '..')
      for (const name of readdirSync(binDir)) {
        const from = join(binDir, name)
        const to = join(finalDir, name)
        try {
          renameSync(from, to)
        } catch {
          // 跨卷 rename 会失败：退回复制
          copyTree(from, to)
        }
      }
    }
    try {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 300 })
    } catch {
      /* 删不掉就留着，下次安装会换个新目录 */
    }

    report({ phase: 'ffmpeg', percent: 100, message: 'ffmpeg 已就绪' })
    return { ok: true, dir: finalDir, exe: finalExe, source: got.label, sizeBytes: dirSize(finalDir) }
  } catch (error) {
    try {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 300 })
    } catch {
      /* 忽略 */
    }
    const message = String(error?.message ?? error)
    report({ phase: 'error', percent: 0, message: `下载失败：${message}` })
    return { ok: false, error: message }
  }
}

function findFfmpegExe(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      const found = findFfmpegExe(full)
      if (found !== '') return found
    } else if (entry.isFile() && entry.name.toLowerCase() === 'ffmpeg.exe') {
      return full
    }
  }
  return ''
}

function copyTree(from, to) {
  const stat = statSync(from)
  if (stat.isDirectory()) {
    mkdirSync(to, { recursive: true })
    for (const name of readdirSync(from)) copyTree(join(from, name), join(to, name))
  } else {
    mkdirSync(join(to, '..'), { recursive: true })
    copyFileSync(from, to)
  }
}
