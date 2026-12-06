import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// 打包前自增 patch 版本号，便于区分每次构建产物
const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url))
const confPath = fileURLToPath(new URL('../src-tauri/tauri.conf.json', import.meta.url))
const cargoPath = fileURLToPath(new URL('../src-tauri/Cargo.toml', import.meta.url))

const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
const conf = JSON.parse(readFileSync(confPath, 'utf8'))

const current = String(conf.version || pkg.version || '')
const matched = /^(\d+)\.(\d+)\.(\d+)$/.exec(current)
if (!matched) {
  console.error(`版本号格式不支持，无法自增：${current}`)
  process.exit(1)
}

const next = `${matched[1]}.${matched[2]}.${Number(matched[3]) + 1}`

conf.version = next
pkg.version = next

writeFileSync(confPath, `${JSON.stringify(conf, null, 2)}\n`)
writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
// Cargo 包版本也同步，避免二进制元数据与安装包版本长期不一致
const cargo = readFileSync(cargoPath, 'utf8')
writeFileSync(cargoPath, cargo.replace(/^version = "[^"]*"/m, `version = "${next}"`))

console.log(`版本号已更新：${current} -> ${next}`)
