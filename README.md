# Some Music

基于 Vue 3 + Vite + Tauri 2 的轻量桌面音乐播放器。通过导入第三方音源脚本完成在线搜索、解析与播放，不内置任何受版权保护的音源或音乐文件。

## 功能

- 在线搜索、试听、歌词与下载管理
- 收藏、最近播放、自定义列表与搜索历史
- 本地音乐导入与播放
- WebDAV 云同步（仅同步界面数据，不包含音源脚本、下载记录和本地文件路径）
- 音源在线导入、预览与安全检查

## 命名说明

界面名称与安装包名为 **Some Music**，以下内部标识仍沿用早期的 `anymusic` / `any-music`，属于有意保留：

- 应用 identifier `com.anymusic.desktop`：系统据此识别应用与数据目录，改动会导致本地数据丢失、旧版无法覆盖升级；
- 本地存储键前缀 `any-music-`：改动后收藏、播放队列、设置等已有数据会读不到；
- 云端备份文件名 `any-music-backup.json` 与备份格式字段 `app: "any-music"`：改动后旧备份无法识别。

这些命名不影响界面显示，仅用于兼容已有数据与升级路径。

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

搜索联想词库只收录 100 位华语经典歌手的热门歌曲，仅提取歌名与歌手字段，用于离线搜索联想。

词库已清理伴奏、翻唱、DJ、Live 等版本后缀，并按“歌名 + 主歌手”去重，只保留大众曲目，不收录冷门内容。

## 许可证

本仓库目前未声明开源许可证（`package.json` 与 `Cargo.toml` 均未填写 `license` 字段），代码著作权归作者所有。在补充正式许可证之前，请勿复制、修改或再分发本项目代码。

第三方依赖、字体与数据的许可信息见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 合规与风险提示

- 本项目为独立实现，与洛雪音乐（LX Music）及各音乐平台无隶属、合作或授权关系，仅兼容洛雪音源脚本格式。
- 在线搜索与播放依赖酷我、网易云、B站等第三方平台的接口，这些接口并非官方公开接口，可能变更、失效或受平台服务条款约束；本项目不对其可用性与合法性作出保证。
- 本项目不运营内容服务，不托管、不传播音频内容；除用户主动下载到本地的文件外，不存储任何音频。
- 音源脚本由用户自行导入并在沙箱中执行，可能访问网络或执行代码，请仅使用可信来源并自行承担风险。
- 下载内容请勿传播或用于商业用途；请在遵守所在国家或地区法律法规的前提下使用本软件，并支持正版音乐。
