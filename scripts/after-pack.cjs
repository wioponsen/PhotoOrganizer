// electron-builder afterPack hook：精简 Windows x64 分发包体积
// 仅分发 win x64：
// 1) onnxruntime-node/bin/napi-v6：删除 darwin/linux/win32-arm64 等，仅保留 win32/x64
//    （onnxruntime.dll + onnxruntime_binding.node + DirectML.dll + dxcompiler.dll）。
//    DirectML.dll / dxcompiler.dll 用于可选的 GPU 加速（DirectML EP，默认关闭）；不开启时延迟加载不会用到
// 2) better-sqlite3：prebuilds 仅保留 win32-x64.node；删除 deps/（SQLite 源码，运行时不需要）
// 3) @img：仅保留 sharp-win32-x64 与 @img/colour；删除 sharp-wasm32 等其它平台包
// 4) 删除 asar.unpacked 中的 Electron 多语言包（locales 仅保留 zh-CN / en-US）
const fs = require('fs')
const path = require('path')

function rmrf(p) {
  try {
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  } catch (e) {
    console.warn('[after-pack] cannot remove', p, '-', e.code || e.message)
  }
}

function exists(p) {
  try { return fs.existsSync(p) } catch { return false }
}

function sizeOf(p) {
  try {
    const st = fs.statSync(p)
    if (st.isFile()) return st.size
    let n = 0
    for (const e of fs.readdirSync(p, { withFileTypes: true })) n += sizeOf(path.join(p, e.name))
    return n
  } catch { return 0 }
}

exports.default = async function afterPack(context) {
  const platform = context.electronPlatformName // win32 | linux | darwin
  if (platform !== 'win32') return // 仅处理 Windows 分发；其他平台保持原样
  const appOutDir = context.appOutDir
  let removedBytes = 0
  const drop = (p) => {
    if (!exists(p)) return
    removedBytes += sizeOf(p)
    rmrf(p)
  }

  // ── Electron locales：只保留中文/英文 ──
  const locales = path.join(appOutDir, 'locales')
  if (exists(locales)) {
    for (const ent of fs.readdirSync(locales, { withFileTypes: true })) {
      if (ent.isFile() && !/^(zh-CN|en-US)\.pak$/.test(ent.name)) drop(path.join(locales, ent.name))
    }
  }

  // ── node_modules（asarUnpack 的 unpacked 副本） ──
  const unpacked = path.join(appOutDir, 'resources', 'app.asar.unpacked', 'node_modules')
  if (exists(unpacked)) {
    // ── onnxruntime-node ──
    const ort = path.join(unpacked, 'onnxruntime-node')
    const napi = path.join(ort, 'bin', 'napi-v6')
    if (exists(napi)) {
      for (const ent of fs.readdirSync(napi, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue
        if (ent.name === 'win32') {
          for (const sub of fs.readdirSync(path.join(napi, 'win32'), { withFileTypes: true })) {
            if (sub.name !== 'x64') drop(path.join(napi, 'win32', sub.name))
          }
        } else drop(path.join(napi, ent.name))
      }
      // 保留 DirectML.dll + dxcompiler.dll：AI 模型与设置里可选开启 GPU 加速（Windows DirectML EP，默认关闭）。
      // 两个 DLL 共约 36.5 MB；onnxruntime.dll 对 DirectML 是延迟加载，不开 GPU 时不会加载它们。
    }

    // ── better-sqlite3：prebuilds 仅 win32-x64；deps（SQLite 源码）运行时不需要 ──
    const bsq = path.join(unpacked, 'better-sqlite3')
    const bsqPre = path.join(bsq, 'prebuilds')
    if (exists(bsqPre)) {
      for (const ent of fs.readdirSync(bsqPre, { withFileTypes: true })) {
        if (ent.isFile() && ent.name !== 'win32-x64.node') drop(path.join(bsqPre, ent.name))
        else if (ent.isDirectory() && ent.name !== 'win32-x64') drop(path.join(bsqPre, ent.name))
      }
    }
    drop(path.join(bsq, 'deps'))
    drop(path.join(bsq, 'src'))

    // ── @img：仅保留 sharp-win32-x64 与 colour ──
    const imgDir = path.join(unpacked, '@img')
    if (exists(imgDir)) {
      for (const ent of fs.readdirSync(imgDir, { withFileTypes: true })) {
        if (ent.name === 'colour') continue
        if (ent.name !== 'sharp-win32-x64') drop(path.join(imgDir, ent.name))
      }
    }

    // ── 清理其它平台相关的零散文件 ──
    // onnxruntime-node 的 Linux/macOS 二进制若打进包中（跨平台安装依赖时会出现）
    const ortBin = path.join(ort, 'bin', 'napi-v6')
    if (exists(ortBin)) {
      for (const ent of fs.readdirSync(ortBin, { withFileTypes: true })) {
        if (ent.name !== 'win32') drop(path.join(ortBin, ent.name))
      }
    }
  }

  console.log(`[after-pack] pruned ${(removedBytes / 1024 / 1024).toFixed(1)} MB (win32/x64 only)`)
}
