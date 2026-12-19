mod bili;
mod cover;
mod download;
mod error;
mod kw;
mod local;
mod lyric;
mod source;
mod webdav;
mod wy;

use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;

use crate::source::trace_lx;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MusicQuality {
    #[serde(rename = "type")]
    kind: String,
    size: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MusicInfo {
    id: String,
    name: String,
    singer: String,
    album_name: String,
    album_id: String,
    source: String,
    songmid: String,
    interval: String,
    types: Vec<MusicQuality>,
    img: Option<String>,
    other_source: Option<Value>,
    type_url: Value,
    play_count: Option<u64>,
}

/// 统一的异步 HTTP 客户端（仅设置超时），失败信息保持原样。
/// 按超时时间缓存 Client，复用连接池和 TLS 会话，避免每次请求重新握手。
fn http_clients() -> &'static Mutex<HashMap<u64, reqwest::Client>> {
    static CLIENTS: OnceLock<Mutex<HashMap<u64, reqwest::Client>>> = OnceLock::new();
    CLIENTS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn http_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    let mut clients = http_clients()
        .lock()
        .map_err(|_| "HTTP 客户端不可用".to_string())?;
    if let Some(client) = clients.get(&timeout_secs) {
        return Ok(client.clone());
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|err| err.to_string())?;
    clients.insert(timeout_secs, client.clone());
    Ok(client)
}

/// 敏感命令只允许主窗口调用：音源脚本跑在主 WebView 的 Worker 里，拿不到 Tauri IPC，
/// 只能由主页面按命令白名单转发（src/sourceSandbox.js），无法直接调用读文件、下载等命令。
pub(crate) fn ensure_main(window: &tauri::Window) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("该操作仅允许在主窗口执行".to_string())
    }
}

/// 音源桥命令同样只允许主页面调用，与 ensure_main 共用同一套窗口校验。
pub(crate) fn ensure_sandbox(window: &tauri::Window) -> Result<(), String> {
    ensure_main(window)
}

pub(crate) fn url_encode(text: &str) -> String {
    let mut result = String::new();
    for byte in text.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            result.push(*byte as char);
        } else {
            result.push_str(&format!("%{byte:02X}"));
        }
    }
    result
}

pub(crate) fn decode_name(text: &str) -> String {
    text.replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
}

pub(crate) fn format_interval(seconds: &str) -> String {
    format_seconds(seconds.parse::<u64>().unwrap_or(0))
}

/// 秒数转 mm:ss（分钟不补前导零），各平台与本地文件统一用它，避免格式出现分叉
pub(crate) fn format_seconds(seconds: u64) -> String {
    format!("{}:{:02}", seconds / 60, seconds % 60)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdate {
    current: String,
    latest: String,
    has_update: bool,
    url: String,
}

// 版本号比较：只比数字段，缺的段按 0 处理（1.2 == 1.2.0，1.10 > 1.9）
fn version_gt(a: &str, b: &str) -> bool {
    let parse = |value: &str| -> Vec<u64> {
        value
            .split(|ch: char| !ch.is_ascii_digit())
            .filter(|part| !part.is_empty())
            .filter_map(|part| part.parse().ok())
            .collect()
    };
    let (left, right) = (parse(a), parse(b));
    for index in 0..left.len().max(right.len()) {
        let x = left.get(index).copied().unwrap_or(0);
        let y = right.get(index).copied().unwrap_or(0);
        if x != y {
            return x > y;
        }
    }
    false
}

/// 从 release 资产里挑一个和当前系统、架构匹配的安装包。
/// 名称由 tauri-action 生成，形如 `Any.Music_0.1.48_darwin_aarch64.dmg`，
/// 因此按「扩展名 + 架构标记」匹配；匹配不到时返回 None，调用方回退到发布页
fn pick_release_asset(assets: &[Value], os: &str, arch: &str) -> Option<String> {
    let items: Vec<(String, String)> = assets
        .iter()
        .filter_map(|item| {
            let name = item.get("name")?.as_str()?.to_lowercase();
            let url = item.get("browser_download_url")?.as_str()?.to_string();
            Some((name, url))
        })
        .collect();
    let extensions: &[&str] = match os {
        "macos" => &[".dmg"],
        "windows" => &[".msi", ".exe"],
        "linux" => &[".appimage", ".deb", ".rpm"],
        // Android 等平台没有发布产物，交给发布页
        _ => return None,
    };
    let arch_tokens: &[&str] = match (os, arch) {
        (_, "aarch64") | (_, "arm64") => &["aarch64", "arm64"],
        ("linux", _) => &["amd64", "x86_64", "x64"],
        _ => &["x64", "x86_64"],
    };
    // 先找架构一致的包；再退一步只按扩展名取，避免命名差异导致完全无法直链
    for ext in extensions {
        if let Some((_, url)) = items.iter().find(|(name, _)| {
            name.ends_with(ext) && arch_tokens.iter().any(|token| name.contains(token))
        }) {
            return Some(url.clone());
        }
    }
    for ext in extensions {
        if let Some((_, url)) = items.iter().find(|(name, _)| name.ends_with(ext)) {
            return Some(url.clone());
        }
    }
    None
}

/// 检查更新：查 GitHub 最新发布版本，并优先给出与当前平台匹配的安装包直链
#[tauri::command]
async fn check_app_update(app: tauri::AppHandle) -> Result<AppUpdate, String> {
    let current = app.package_info().version.to_string();
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .user_agent("Some Music")
        .build()
        .map_err(|err| format!("网络初始化失败：{err}"))?;
    let response = client
        .get("https://api.github.com/repos/mhntw/somemusic/releases/latest")
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|err| format!("检查更新失败：{err}"))?;
    // 仓库还没有任何发布版本时 GitHub 返回 404，按“暂无发布”处理而不是报错
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(AppUpdate {
            current,
            latest: String::new(),
            has_update: false,
            url: String::new(),
        });
    }
    if !response.status().is_success() {
        return Err(format!("检查更新失败：HTTP {}", response.status().as_u16()));
    }
    let data: Value = response
        .json()
        .await
        .map_err(|err| format!("解析更新信息失败：{err}"))?;
    let latest = data
        .get("tag_name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim_start_matches(['v', 'V'])
        .to_string();
    let html_url = data
        .get("html_url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    // 优先直链到本机对应的安装包，省去用户在发布页里自己挑
    let url = data
        .get("assets")
        .and_then(Value::as_array)
        .and_then(|assets| pick_release_asset(assets, std::env::consts::OS, std::env::consts::ARCH))
        .unwrap_or(html_url);
    let has_update = !latest.is_empty() && version_gt(&latest, &current);
    Ok(AppUpdate {
        current,
        latest,
        has_update,
        url,
    })
}

#[tauri::command]
fn debug_log(window: tauri::Window, text: String) -> Result<(), String> {
    ensure_main(&window)?;
    let line: String = text
        .chars()
        .map(|ch| if ch == '\n' || ch == '\r' { ' ' } else { ch })
        .take(300)
        .collect();
    trace_lx(&format!("UI {}", line.trim()));
    Ok(())
}

/// 流式读取响应并限制大小，避免异常服务端返回超大内容占满内存
pub(crate) async fn read_body_limited(
    mut response: reqwest::Response,
    limit: usize,
) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|err| format!("读取内容失败：{err}"))?
    {
        if bytes.len() + chunk.len() > limit {
            return Err(format!("内容过大（超过 {}MB）", limit / 1_000_000));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

#[tauri::command]
async fn fetch_source(window: tauri::Window, url: String) -> Result<String, String> {
    ensure_main(&window)?;
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("仅支持 http:// 或 https:// 开头的地址".to_string());
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::limited(3))
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|err| err.to_string())?;
    let response = client
        .get(&url)
        .send()
        .await
        .map_err(|err| format!("下载失败：{err}"))?;
    if !response.status().is_success() {
        return Err(format!("下载失败：HTTP {}", response.status().as_u16()));
    }
    let bytes = read_body_limited(response, 9_000_000).await?;
    String::from_utf8(bytes).map_err(|err| format!("脚本不是有效的 UTF-8 文本：{err}"))
}

#[tauri::command]
fn open_external_url(window: tauri::Window, url: String) -> Result<(), String> {
    ensure_main(&window)?;
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("只能打开 http/https 链接".to_string());
    }
    // 用官方 opener 插件：桌面走系统默认浏览器，Android 走 Intent
    window
        .app_handle()
        .opener()
        .open_url(url, None::<&str>)
        .map_err(|err| format!("打开链接失败：{err}"))
}

/// 在系统文件管理器中定位已下载的文件
#[tauri::command]
fn reveal_path(window: tauri::Window, path: String) -> Result<(), String> {
    ensure_main(&window)?;
    #[cfg(target_os = "android")]
    {
        let _ = path;
        return Err("Android 版不支持在文件管理器中定位文件".to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
        reveal_path_desktop(&path)
    }
}

#[cfg(not(target_os = "android"))]
fn reveal_path_desktop(path: &str) -> Result<(), String> {
    let file = std::path::Path::new(path);
    if !file.is_file() {
        return Err("文件不存在，可能已被移动或删除".to_string());
    }
    #[cfg(target_os = "macos")]
    let spawned = std::process::Command::new("open")
        .arg("-R")
        .arg(file)
        .spawn();
    #[cfg(target_os = "windows")]
    let spawned = std::process::Command::new("explorer")
        .arg(format!("/select,{}", file.display()))
        .spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let spawned = match file.parent() {
        // Linux 没有统一的“定位文件”命令，退而打开所在目录
        Some(dir) => std::process::Command::new("xdg-open").arg(dir).spawn(),
        None => return Err("无法获取文件所在目录".to_string()),
    };
    spawned
        .map(|_| ())
        .map_err(|err| format!("打开文件位置失败：{err}"))
}

/// 显示或隐藏 macOS 菜单栏歌词图标；其他平台忽略
#[tauri::command]
fn set_tray_visible(
    app: tauri::AppHandle,
    window: tauri::Window,
    visible: bool,
) -> Result<(), String> {
    ensure_main(&window)?;
    #[cfg(target_os = "macos")]
    {
        if let Some(tray) = app.tray_by_id("lyric-tray") {
            tray.set_visible(visible).map_err(|err| err.to_string())?;
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (&app, visible);
    }
    Ok(())
}

/// 更新 macOS 菜单栏歌词标题，空字符串表示清空；其他平台忽略
#[tauri::command]
fn set_tray_title(
    app: tauri::AppHandle,
    window: tauri::Window,
    title: String,
) -> Result<(), String> {
    ensure_main(&window)?;
    #[cfg(target_os = "macos")]
    {
        if let Some(tray) = app.tray_by_id("lyric-tray") {
            let text = title.trim();
            let value = if text.is_empty() { None } else { Some(text) };
            tray.set_title(value).map_err(|err| err.to_string())?;
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (&app, title);
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());
    // 桌面端独有：重复启动时聚焦已有窗口（macOS 关窗只隐藏，需要能重新唤出），
    // 退出时记住窗口大小与位置；Android 没有多实例和窗口尺寸的概念
    #[cfg(not(target_os = "android"))]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_window_state::Builder::default().build());
    let builder = builder
        .manage(source::SourceState::default())
        .manage(download::DownloadCancelState::default())
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                #[cfg(target_os = "macos")]
                {
                    // 仿 macOS 音乐 App：点红点只隐藏窗口，保留后台播放；真正退出用 Cmd+Q / 菜单退出
                    api.prevent_close();
                    let _ = window.hide();
                }
                #[cfg(not(target_os = "macos"))]
                {
                    // Windows/Linux：关窗直接退出，避免隐藏后无法重新打开
                    let _ = api;
                    window.app_handle().exit(0);
                }
            }
        })
        .setup(|app| {
            // 菜单栏图标只在 macOS 创建，其他平台显式忽略 app 以免出现未使用告警
            #[cfg(not(target_os = "macos"))]
            let _ = app;
            #[cfg(target_os = "macos")]
            {
                use tauri::image::Image;
                use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
                // 菜单栏图标使用透明底音符，模板模式会自动适配深色/浅色菜单栏
                let icon = Image::from_bytes(include_bytes!("../icons/source.png"))?;
                TrayIconBuilder::with_id("lyric-tray")
                    .icon_templated(icon)
                    .tooltip("Some Music")
                    .show_menu_on_left_click(false)
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            let app = tray.app_handle();
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.show();
                                let _ = window.unminimize();
                                let _ = window.set_focus();
                            }
                        }
                    })
                    .build(app)?;
                // 默认隐藏，等前端读取设置后再决定是否显示，避免启动闪现
                if let Some(tray) = app.tray_by_id("lyric-tray") {
                    let _ = tray.set_visible(false);
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            kw::search_music,
            wy::search_wy,
            bili::search_bili,
            bili::resolve_bili_url,
            bili::warm_bili,
            bili::proxy_image,
            debug_log,
            download::download_music,
            download::cancel_download,
            local::read_local_music,
            local::local_durations,
            local::scan_local_folder,
            local::check_local_paths,
            local::get_local_media,
            local::allow_local_file,
            fetch_source,
            kw::resolve_music_url,
            kw::probe_audio_url,
            kw::resolve_audio_url,
            lyric::get_kw_pic,
            lyric::get_kw_lyric,
            lyric::netease_lyric,
            lyric::hot_search_words,
            webdav::webdav_test,
            webdav::webdav_upload,
            webdav::webdav_download,
            webdav::get_sync_config,
            webdav::save_sync_config,
            source::lx_request,
            source::lx_inited,
            open_external_url,
            reveal_path,
            check_app_update,
            source::lx_error,
            source::get_source_error,
            source::lx_ready,
            source::lx_sandbox_restarting,
            source::lx_result,
            source::lx_zlib,
            source::inspect_source,
            source::get_source_info,
            source::get_saved_source,
            source::get_api_list,
            source::import_api,
            source::update_api,
            source::remove_api,
            source::set_api,
            source::deactivate_api,
            source::source_request,
            set_tray_title,
            set_tray_visible,
            cover::cover_color,
        ]);

    // 默认菜单只在 macOS 提供（Cmd+Q 等）；Windows 不显示额外的菜单栏
    #[cfg(target_os = "macos")]
    let builder = builder.menu(tauri::menu::Menu::default);

    let app = builder
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|_app_handle, _event| {
        // 仿 macOS 音乐 App：点 Dock 图标时重新显示被隐藏的主窗口
        #[cfg(target_os = "macos")]
        {
            if let tauri::RunEvent::Reopen { .. } = _event {
                let _ = _app_handle.show();
                if let Some(window) = _app_handle.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bili::{bili_duration_seconds, bili_noise_title, bili_pick_cid};
    use crate::cover::{cover_color_from_bytes, cover_hex};
    use crate::lyric::parse_kw_lrc;
    use crate::source::validate_source_result;
    use serde_json::json;

    #[test]
    fn pick_release_asset_matches_platform_and_arch() {
        let assets = vec![
            json!({ "name": "Any.Music_0.1.48_darwin_x64.dmg", "browser_download_url": "https://x/darwin_x64.dmg" }),
            json!({ "name": "Any.Music_0.1.48_darwin_aarch64.dmg", "browser_download_url": "https://x/darwin_aarch64.dmg" }),
            json!({ "name": "Any.Music_0.1.48_darwin_aarch64.app.tar.gz", "browser_download_url": "https://x/darwin_aarch64.tar.gz" }),
            json!({ "name": "Any.Music_0.1.48_windows_x64.exe", "browser_download_url": "https://x/windows_x64.exe" }),
            json!({ "name": "Any.Music_0.1.48_windows_x64.msi", "browser_download_url": "https://x/windows_x64.msi" }),
            json!({ "name": "Any.Music_0.1.48_linux_amd64.AppImage", "browser_download_url": "https://x/linux_amd64.AppImage" }),
        ];
        assert_eq!(
            pick_release_asset(&assets, "macos", "aarch64").as_deref(),
            Some("https://x/darwin_aarch64.dmg")
        );
        assert_eq!(
            pick_release_asset(&assets, "macos", "x86_64").as_deref(),
            Some("https://x/darwin_x64.dmg")
        );
        // Windows 优先 msi
        assert_eq!(
            pick_release_asset(&assets, "windows", "x86_64").as_deref(),
            Some("https://x/windows_x64.msi")
        );
        assert_eq!(
            pick_release_asset(&assets, "linux", "x86_64").as_deref(),
            Some("https://x/linux_amd64.AppImage")
        );
        // 没有发布产物或没有资产时回退到发布页
        assert!(pick_release_asset(&assets, "android", "aarch64").is_none());
        assert!(pick_release_asset(&[], "macos", "aarch64").is_none());
    }

    #[test]
    fn cover_color_picks_dark_tint() {
        let mut image = image::RgbaImage::new(4, 4);
        for pixel in image.pixels_mut() {
            *pixel = image::Rgba([200, 40, 40, 255]);
        }
        let mut buffer = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut buffer, image::ImageFormat::Png)
            .unwrap();
        let hex = cover_color_from_bytes(buffer.get_ref()).unwrap();
        assert_eq!(hex.len(), 7);
        let r = u8::from_str_radix(&hex[1..3], 16).unwrap();
        let g = u8::from_str_radix(&hex[3..5], 16).unwrap();
        assert!(r > g);
        // 等比压暗后红色通道仍应在暗部区间（约 120）
        assert!(r <= 140);
    }

    // 四周偏暗的画框不应压过画面中心的主体色
    #[test]
    fn cover_color_weights_center() {
        let mut image = image::RgbaImage::from_pixel(32, 32, image::Rgba([0, 0, 60, 255]));
        for y in 6..26 {
            for x in 6..26 {
                image.put_pixel(x, y, image::Rgba([255, 0, 0, 255]));
            }
        }
        let mut buffer = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut buffer, image::ImageFormat::Png)
            .unwrap();
        let hex = cover_color_from_bytes(buffer.get_ref()).unwrap();
        let r = u8::from_str_radix(&hex[1..3], 16).unwrap();
        let b = u8::from_str_radix(&hex[5..7], 16).unwrap();
        assert!(r > b, "中心红色应胜过边缘蓝色，实际为 {hex}");
    }

    // 白底封面上的小面积主体色才是这张封面的"颜色"，不该被白底冲成灰
    #[test]
    fn cover_color_prefers_chromatic_subject() {
        let mut image = image::RgbaImage::from_pixel(32, 32, image::Rgba([245, 245, 245, 255]));
        for y in 11..21 {
            for x in 11..21 {
                image.put_pixel(x, y, image::Rgba([230, 120, 40, 255]));
            }
        }
        let mut buffer = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut buffer, image::ImageFormat::Png)
            .unwrap();
        let hex = cover_color_from_bytes(buffer.get_ref()).unwrap();
        let r = u8::from_str_radix(&hex[1..3], 16).unwrap();
        let b = u8::from_str_radix(&hex[5..7], 16).unwrap();
        assert!(r > b, "应取到暖色主体而不是白底灰，实际为 {hex}");
    }

    // 黑白封面里的一点偏色不应被放大成主题色
    #[test]
    fn cover_color_keeps_monochrome_neutral() {
        let mut image = image::RgbaImage::from_pixel(32, 32, image::Rgba([90, 92, 94, 255]));
        for y in 0..6 {
            for x in 0..32 {
                image.put_pixel(x, y, image::Rgba([10, 12, 14, 255]));
            }
        }
        image.put_pixel(16, 16, image::Rgba([200, 40, 30, 255]));
        let mut buffer = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut buffer, image::ImageFormat::Png)
            .unwrap();
        let hex = cover_color_from_bytes(buffer.get_ref()).unwrap();
        let channel = |range: std::ops::Range<usize>| u8::from_str_radix(&hex[range], 16).unwrap();
        let spread = channel(1..3).max(channel(3..5)).max(channel(5..7))
            - channel(1..3).min(channel(3..5)).min(channel(5..7));
        assert!(spread <= 10, "黑白封面应保持中性，实际为 {hex}");
    }

    #[test]
    fn cover_hex_avoids_brand_hue() {
        let hex = cover_hex(109, 88, 240).unwrap();
        let channel = |range: std::ops::Range<usize>| {
            u8::from_str_radix(&hex[range], 16).unwrap() as f64 / 255.0
        };
        let (r, g, b) = (channel(1..3), channel(3..5), channel(5..7));
        let max = r.max(g).max(b);
        let delta = max - r.min(g).min(b);
        let hue = if delta == 0.0 {
            0.0
        } else if max == r {
            ((g - b) / delta).rem_euclid(6.0)
        } else if max == g {
            (b - r) / delta + 2.0
        } else {
            (r - g) / delta + 4.0
        } / 6.0;
        // 输出色相已被推离品牌紫（约 0.69）
        assert!((hue - 0.69).abs() >= 0.05, "色相 {hue} 仍贴近品牌紫");
    }

    #[test]
    fn cover_hex_limits_brightness() {
        let dark = cover_hex(20, 30, 40).unwrap();
        assert_eq!(dark.len(), 7);
        let bright = cover_hex(255, 128, 0).unwrap();
        assert_eq!(bright.len(), 7);
        // 无论封面多亮，输出都压到统一的暗部亮度
        let channel =
            |hex: &str, range: std::ops::Range<usize>| u8::from_str_radix(&hex[range], 16).unwrap();
        let max = channel(&bright, 1..3)
            .max(channel(&bright, 3..5))
            .max(channel(&bright, 5..7));
        assert!(max <= 120);
    }

    #[test]
    fn parse_kw_lrc_cleans_word_timing() {
        let lrc = "[ti:测试]\n[00:01.230]<0,10>你<10,20>好\n[00:02.340]世界";
        let info = parse_kw_lrc(lrc).expect("lrc should parse");
        let lyric = info.get("lyric").and_then(Value::as_str).unwrap();
        assert!(lyric.contains("[00:01.230]你好"));
        assert!(lyric.contains("[00:02.340]世界"));
        assert!(!lyric.contains('<'));
    }

    #[test]
    fn validate_source_result_accepts_bridge_shape() {
        let url =
            json!({ "source": "kw", "action": "musicUrl", "data": "https://example.com/a.mp3" });
        assert!(validate_source_result("musicUrl", &url).is_ok());

        let object = json!({ "source": "kw", "action": "musicUrl", "data": { "url": "https://example.com/a.mp3" } });
        assert!(validate_source_result("musicUrl", &object).is_ok());

        let lyric =
            json!({ "source": "kw", "action": "lyric", "data": { "lyric": "[00:01.000]歌词" } });
        assert!(validate_source_result("lyric", &lyric).is_ok());
    }

    #[test]
    fn bili_duration_parses_minutes_and_hours() {
        assert_eq!(bili_duration_seconds("04:12"), Some(252));
        assert_eq!(bili_duration_seconds("1:02:03"), Some(3723));
        assert_eq!(bili_duration_seconds(""), None);
        assert_eq!(bili_duration_seconds("--:--"), None);
    }

    #[test]
    fn bili_noise_title_filters_non_music() {
        assert!(bili_noise_title("某歌手 直播回放"));
        assert!(bili_noise_title("新歌预告"));
        assert!(!bili_noise_title("周杰伦 - 晴天"));
    }

    #[test]
    fn bili_pick_cid_prefers_matching_part() {
        let data = json!([
            { "cid": 11, "part": "正片" },
            { "cid": 22, "part": "晴天" },
            { "cid": 33, "part": "伴奏" }
        ]);
        assert_eq!(bili_pick_cid(&data, Some("晴天"), None), Some(22));
        assert_eq!(bili_pick_cid(&data, Some("不存在的歌"), None), Some(11));
        assert_eq!(bili_pick_cid(&data, None, None), Some(11));
    }

    #[test]
    fn bili_pick_cid_falls_back_to_closest_duration() {
        // 标题都对不上时，按时长选分 P，避免落到花絮或别的曲目
        let data = json!([
            { "cid": 11, "part": "花絮", "duration": 45 },
            { "cid": 22, "part": "P2", "duration": 269 },
            { "cid": 33, "part": "P3", "duration": 380 }
        ]);
        assert_eq!(bili_pick_cid(&data, Some("无匹配"), Some(270)), Some(22));
        assert_eq!(bili_pick_cid(&data, Some("无匹配"), Some(360)), Some(33));
        // 没有期望时长时退回第一段
        assert_eq!(bili_pick_cid(&data, Some("无匹配"), None), Some(11));
    }
}
