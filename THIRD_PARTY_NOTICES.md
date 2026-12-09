# 第三方声明

本项目在构建与运行中使用以下第三方组件、字体和数据，著作权归各自作者所有，使用须遵守对应许可证。完整的传递依赖清单见 `package-lock.json` 与 `src-tauri/Cargo.lock`。

分发安装包时，请保留依赖包中附带的 LICENSE、NOTICE 等许可文件；若某组件附带 NOTICE，需一并保留。

## 前端依赖

| 组件 | 许可证 |
| --- | --- |
| Vue | MIT |
| Vite | MIT |
| @vitejs/plugin-vue | MIT |
| @tauri-apps/api | Apache-2.0 OR MIT |
| @tauri-apps/plugin-dialog | MIT OR Apache-2.0 |
| @tauri-apps/cli | Apache-2.0 OR MIT |
| pinyin-pro | MIT |
| sortablejs | MIT |

## Rust 依赖（直接依赖）

| 组件 | 许可证 |
| --- | --- |
| tauri | Apache-2.0 OR MIT |
| tauri-build | Apache-2.0 OR MIT |
| tauri-plugin-dialog | Apache-2.0 OR MIT |
| serde | MIT OR Apache-2.0 |
| serde_json | MIT OR Apache-2.0 |
| reqwest | MIT OR Apache-2.0 |
| tiny_http | MIT OR Apache-2.0 |
| tokio | MIT |
| md-5 | MIT OR Apache-2.0 |
| flate2 | MIT OR Apache-2.0 |
| base64 | MIT OR Apache-2.0 |
| image | MIT OR Apache-2.0 |
| lofty | MIT OR Apache-2.0 |
| sha2 | MIT OR Apache-2.0 |

## 字体

- Space Grotesk 600（子集化，仅 ASCII）
- Copyright 2020 The Space Grotesk Project Authors（https://github.com/floriankarsten/space-grotesk）
- 许可证：SIL Open Font License 1.1，全文见 `src/assets/fonts/OFL.txt`

## 界面图标

导航与设置按钮的部分线性图标路径来自 Lucide 和 Feather：

- Lucide：ISC License
- Feather：MIT License

### Lucide

Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of Feather (MIT). All other copyright (c) for Lucide are held by Lucide Contributors 2022.

Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

### Feather

The MIT License (MIT)

Copyright (c) 2013-2023 Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## 数据

- 100 位华语经典歌手的热门歌曲（数据来自网易云音乐）
- 使用方式：仅提取歌名、歌手字段；已清理伴奏、翻唱、DJ、Live 等版本后缀，并按“歌名 + 主歌手”去重，形成本地搜索联想词库
- 相关平台名称、商标及内容权利归各自所有者

## 图片

猜你喜欢卡片的四张兜底封面为本项目自制（AI 生成的通用音乐场景，经裁切压缩），不含任何第三方图片素材，也不包含真实音乐人肖像。

## 第三方平台接口

本项目不包含酷我、网易云、B站等平台的 SDK，仅通过网络接口访问第三方服务。相关平台名称、商标及内容权利归各自所有者，本项目与其无隶属、合作或授权关系。
