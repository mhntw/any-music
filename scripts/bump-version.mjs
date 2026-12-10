import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url))
const lockPath = fileURLToPath(new URL('../package-lock.json', import.meta.url))
const confPath = fileURLToPath(new URL('../src-tauri/tauri.conf.json', import.meta.url))
const cargoPath = fileURLToPath(new URL('../src-tauri/Cargo.toml', import.meta.url))
const cargoLockPath = fileURLToPath(new URL('../src-tauri/Cargo.lock', import.meta.url))

const semver = /^(\d+)\.(\d+)\.(\d+)$/

const requested = (process.argv[2] || '').trim()
if (requested && !semver.test(requested)) {
  console.error(`版本号格式不支持：${requested}`)
  process.exit(1)
}

const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
const conf = JSON.parse(readFileSync(confPath, 'utf8'))
const cargo = readFileSync(cargoPath, 'utf8')
const cargoLock = readFileSync(cargoLockPath, 'utf8')

const current = String(conf.version || pkg.version || '')
const matched = semver.exec(current)
if (!matched) {
  console.error(`版本号格式不支持，无法更新：${current}`)
  process.exit(1)
}

const next = requested || `${matched[1]}.${matched[2]}.${Number(matched[3]) + 1}`

// Cargo 包版本与锁文件同步，避免二进制元数据与安装包版本不一致
// 所有校验都在写盘之前完成，避免中途失败留下版本号不一致的半更新状态
const nextCargo = cargo.replace(/^version = "[^"]*"/m, `version = "${next}"`)
const cargoName = /^name = "([^"]+)"/m.exec(cargo)?.[1]
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const cargoLockPattern = cargoName
  ? new RegExp(`(name = "${escapeRegExp(cargoName)}"\\nversion = ")[^"]+(")`)
  : null
if (cargoName && !cargoLockPattern.test(cargoLock)) {
  console.error(`Cargo.lock 中未找到 ${cargoName} 的版本记录，已停止更新`)
  process.exit(1)
}
const nextCargoLock = cargoLockPattern
  ? cargoLock.replace(cargoLockPattern, `$1${next}$2`)
  : cargoLock

conf.version = next
pkg.version = next
lock.version = next
if (lock.packages?.['']) lock.packages[''].version = next

writeFileSync(confPath, `${JSON.stringify(conf, null, 2)}\n`)
writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`)
writeFileSync(cargoPath, nextCargo)
writeFileSync(cargoLockPath, nextCargoLock)

console.log(`版本号已更新：${current} -> ${next}`)
