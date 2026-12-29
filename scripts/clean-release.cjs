// 清理 release/ 下上次打包中断留下的残留（win-unpacked.tmp*、*.old-*、linux-unpacked.tmp*）。
// 不删除已生成的安装包（PhotoOrganizer-*.exe / *.blockmap / win-unpacked 本体）。
// 用法：node scripts/clean-release.cjs   （或 npm run clean:release）
const fs = require('fs')
const path = require('path')

const root = path.resolve(__dirname, '..', 'release')
if (!fs.existsSync(root)) {
  console.log('[clean-release] release/ 不存在，跳过')
  process.exit(0)
}
const stale = /^(win-unpacked|linux-unpacked|mac)\.(tmp|old-)|\.tmp(-|\.lock$)|\.tmp\.lock$/
let removed = 0
for (const name of fs.readdirSync(root)) {
  if (!stale.test(name)) continue
  const p = path.join(root, name)
  try {
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    console.log('[clean-release] removed', name)
    removed++
  } catch (e) {
    console.warn('[clean-release] cannot remove', name, '-', e.code || e.message)
  }
}
console.log(`[clean-release] done, removed ${removed} item(s)`)
