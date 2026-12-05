import { spawnSync } from 'node:child_process'

// 包一层 tauri CLI：仅打包（build）前自增版本号，dev 不触发
const args = process.argv.slice(2)

if (args.includes('build')) {
  const bumped = spawnSync(process.execPath, ['scripts/bump-version.mjs'], { stdio: 'inherit' })
  if (bumped.status !== 0) process.exit(bumped.status ?? 1)
}

const result = spawnSync('tauri', args, { stdio: 'inherit', shell: process.platform === 'win32' })
process.exit(result.status ?? 1)
