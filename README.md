# Any Music

基于 Vue 3 + Vite + Tauri 2 的轻量桌面音乐播放器。通过导入第三方音源脚本完成在线搜索、解析与播放，不内置任何受版权保护的音源或音乐文件。

## 功能

- 在线搜索、试听、歌词与下载管理
- 收藏、最近播放、自定义列表与搜索历史
- 本地音乐导入与播放
- WebDAV 云同步（仅同步界面数据，不包含音源脚本、下载记录和本地文件路径）
- 音源在线导入、预览与安全检查

## 音源说明

本项目使用的音源全部是**洛雪音乐（LX Music）脚本格式**，没有另一套音源格式。音源可在设置页通过 `http://` 或 `https://` 地址导入，导入前会展示名称、版本、作者、访问域名和脚本哈希，并需要二次确认。

音源脚本在隐藏沙箱窗口中执行：

- `@connect` 是可选声明；存在时按域名白名单限制访问范围。
- 未声明 `@connect` 时进入兼容模式，允许访问任意公网域名。
- 仅允许 HTTP/HTTPS 请求，禁止 URL 内嵌用户名密码，限制重定向并对每次跳转重新校验。
- 请求体最大 20 MB，超时时间限制在 1–60 秒。
- 主窗口专用命令（下载、图片代理、歌词等）不会暴露给沙箱。

请只导入可信来源的音源；第三方脚本、音乐和封面内容的版权归各自权利人所有。

## 开发环境

需要 Node.js 22 LTS、Rust stable，以及 [Tauri 2 系统依赖](https://v2.tauri.app/start/prerequisites/)。

```bash
npm ci
npm run dev          # 仅启动前端开发服务器
npm run tauri -- dev # 启动 Tauri 桌面应用
```

测试与前端构建：

```bash
npm test
npm run build
```

## 版本管理

版本号统一维护在 `package.json`、`package-lock.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 和 `src-tauri/Cargo.lock` 五处。使用脚本更新，避免遗漏：

```bash
node scripts/bump-version.mjs          # 默认递增 patch
node scripts/bump-version.mjs 0.2.0    # 显式指定 major/minor/patch
```

`npm run tauri -- build` 会在本地打包前自动递增 patch；若要按当前版本号原样构建（例如发布预览），使用 `npm run tauri:ci -- build`。

## GitHub 发布

推送符合 `vX.Y.Z` 格式的 tag 会触发 `.github/workflows/release.yml`：

1. 校验 tag 与五个版本文件完全一致。
2. 运行前端与 Rust 测试。
3. 并行构建 Windows x64、macOS Apple Silicon、macOS Intel 和 Linux x64。
4. 将安装包上传到对应 tag 的 GitHub Release。

发布步骤：

```bash
node scripts/bump-version.mjs X.Y.Z
git add package.json package-lock.json src-tauri/tauri.conf.json src-tauri/Cargo.toml src-tauri/Cargo.lock
git commit -m "chore: bump version to X.Y.Z"
git push origin main
git tag -a vX.Y.Z -m "vX.Y.Z"
git push origin vX.Y.Z
```

macOS 包使用 ad-hoc 签名，未做 Apple 公证；首次打开可能需要右键选择“打开”。

## 数据来源

搜索联想歌曲数据来自 OpenKG《网易云音乐知识图谱和音乐推荐系统》（马欣尹、沈永亮、方共凡，CC-BY，data.openkg.cn）。
