#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use md5::{Digest as Md5Digest, Md5};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::{Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tokio::sync::oneshot;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MusicQuality {
    #[serde(rename = "type")]
    kind: String,
    size: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MusicInfo {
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

/// 统一的异步 HTTP 客户端（仅设置超时），失败信息保持原样
fn http_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|err| err.to_string())
}

/// 敏感命令只允许主窗口调用，避免沙箱里的第三方音源脚本直接使用
fn ensure_main(window: &tauri::Window) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("该操作仅允许在主窗口执行".to_string())
    }
}

fn url_encode(text: &str) -> String {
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

fn decode_name(text: &str) -> String {
    text.replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
}

fn format_interval(seconds: &str) -> String {
    let seconds = seconds.parse::<u64>().unwrap_or(0);
    format!("{}:{:02}", seconds / 60, seconds % 60)
}

fn parse_qualities(text: &str) -> Vec<MusicQuality> {
    let mut result = Vec::new();
    for part in text.split(';') {
        let mut bitrate = "";
        let mut size = "";
        for item in part.split(',') {
            let mut pair = item.splitn(2, ':');
            let key = pair.next().unwrap_or("");
            let value = pair.next().unwrap_or("");
            if key == "bitrate" {
                bitrate = value;
            } else if key == "size" {
                size = value;
            }
        }
        let kind = match bitrate {
            "4000" => "flac24bit",
            "2000" => "flac",
            "320" => "320k",
            "128" => "128k",
            _ => continue,
        };
        result.push(MusicQuality {
            kind: kind.to_string(),
            size: size.to_uppercase(),
        });
    }
    result.reverse();
    result
}

#[tauri::command]
async fn search_music(keyword: String, limit: u32, page: Option<u32>) -> Result<Vec<MusicInfo>, String> {
    let keyword = keyword.trim();
    if keyword.is_empty() {
        return Ok(Vec::new());
    }

    let limit = limit.clamp(1, 50);
    let offset = page.unwrap_or(0).saturating_mul(limit);
    let url = format!(
        "https://search.kuwo.cn/r.s?client=kt&all={}&pn={}&rn={}&uid=794762570&ver=kwplayer_ar_9.2.2.1&vipver=1&show_copyright_off=1&newver=1&ft=music&cluster=0&strategy=2012&encoding=utf8&rformat=json&vermerge=1&mobi=1&issubtitle=1",
        url_encode(keyword),
        offset,
        limit
    );

    let client = http_client(15)?;
    let text = client
        .get(&url)
        .send()
        .await
        .map_err(|err| format!("搜索请求失败：{err}"))?
        .text()
        .await
        .map_err(|err| format!("读取搜索结果失败：{err}"))?;
    let json: Value = serde_json::from_str(&text).map_err(|err| format!("解析搜索结果失败：{err}"))?;

    let items = json
        .get("abslist")
        .and_then(Value::as_array)
        .ok_or_else(|| "搜索结果格式不正确".to_string())?;

    let tracks = items
        .iter()
        .filter_map(|item| {
            let songmid = item.get("MUSICRID")?.as_str()?.strip_prefix("MUSIC_")?.to_string();
            if songmid.is_empty() {
                return None;
            }
            Some(MusicInfo {
                id: songmid.clone(),
                name: decode_name(item.get("SONGNAME").and_then(Value::as_str).unwrap_or("未知歌曲")),
                singer: decode_name(item.get("ARTIST").and_then(Value::as_str).unwrap_or("未知歌手")),
                album_name: decode_name(item.get("ALBUM").and_then(Value::as_str).unwrap_or("")),
                album_id: item.get("ALBUMID").and_then(Value::as_str).unwrap_or("").to_string(),
                source: "kw".to_string(),
                songmid,
                interval: format_interval(item.get("DURATION").and_then(Value::as_str).unwrap_or("0")),
                types: parse_qualities(item.get("N_MINFO").and_then(Value::as_str).unwrap_or("")),
                img: None,
                other_source: None,
                type_url: json!({}),
                play_count: None,
            })
        })
        .collect();

    Ok(tracks)
}

#[tauri::command]
async fn search_tx(keyword: String, limit: u32, page: Option<u32>) -> Result<Vec<MusicInfo>, String> {
    let keyword = keyword.trim();
    if keyword.is_empty() {
        return Ok(Vec::new());
    }

    let limit = limit.clamp(1, 50);
    let page = page.unwrap_or(0) + 1;
    let url = format!(
        "https://c.y.qq.com/soso/fcgi-bin/client_search_cp?format=json&cr=1&g_tk=5381&p={}&n={}&w={}",
        page,
        limit,
        url_encode(keyword)
    );

    let client = http_client(15)?;
    let text = client
        .get(&url)
        .header("Referer", "https://y.qq.com/")
        .send()
        .await
        .map_err(|err| format!("QQ 音乐搜索请求失败：{err}"))?
        .text()
        .await
        .map_err(|err| format!("读取 QQ 音乐搜索结果失败：{err}"))?;
    let json: Value =
        serde_json::from_str(&text).map_err(|err| format!("解析 QQ 音乐搜索结果失败：{err}"))?;

    let items = json
        .pointer("/data/song/list")
        .and_then(Value::as_array)
        .ok_or_else(|| "QQ 音乐搜索结果格式不正确".to_string())?;

    let tracks = items
        .iter()
        .filter_map(|item| {
            let songmid = item.get("songmid").and_then(Value::as_str)?.to_string();
            let singer = item
                .get("singer")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(|singer| singer.get("name").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join("/")
                })
                .unwrap_or_default();
            let interval = item.get("interval").and_then(Value::as_u64).unwrap_or(0);
            Some(MusicInfo {
                id: songmid.clone(),
                name: decode_name(
                    item.get("songname")
                        .and_then(Value::as_str)
                        .unwrap_or("未知歌曲"),
                ),
                singer: if singer.is_empty() {
                    "未知歌手".to_string()
                } else {
                    singer
                },
                album_name: decode_name(
                    item.get("albumname")
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                ),
                album_id: item
                    .get("albummid")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                source: "tx".to_string(),
                songmid,
                interval: format_interval(&interval.to_string()),
                types: vec![MusicQuality {
                    kind: "128k".to_string(),
                    size: String::new(),
                }],
                img: None,
                other_source: None,
                type_url: json!({}),
                play_count: None,
            })
        })
        .collect();

    Ok(tracks)
}

// ── B 站内置平台 ──────────────────────────────────────────
// 搜索与取流都走 B 站官方接口（wbi 签名），音频流由本地代理转发以携带 Referer
const BILI_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const BILI_MIXIN_TAB: [usize; 64] = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29,
    28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22,
    25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];
static BILI_SESSION: OnceLock<tokio::sync::Mutex<Option<(reqwest::Client, String, std::time::Instant)>>> =
    OnceLock::new();
static BILI_PROXY_PORT: OnceLock<u16> = OnceLock::new();

fn clean_bili_title(title: &str) -> String {
    let text = title
        .replace("<em class=\"keyword\">", "")
        .replace("</em>", "")
        .replace("<em class='keyword'>", "");
    decode_name(&text)
}

// 搜索结果里的时长是 "mm:ss" 或 "hh:mm:ss"，解析失败按未知处理
fn bili_duration_seconds(text: &str) -> Option<u32> {
    let parts: Vec<u32> = text
        .split(':')
        .map(|part| part.trim().parse::<u32>().ok())
        .collect::<Option<Vec<u32>>>()?;
    if parts.is_empty() || parts.len() > 3 {
        return None;
    }
    Some(parts.iter().fold(0u32, |acc, part| acc * 60 + part))
}

// 直播回放、预告、花絮等不是完整歌曲，从兜底搜索结果里排除
fn bili_noise_title(title: &str) -> bool {
    let text = title.to_lowercase();
    [
        "直播回放",
        "直播录像",
        "直播切片",
        "花絮",
        "预告",
        "解说",
        "reaction",
    ]
    .iter()
    .any(|word| text.contains(word))
}

// 分 P 视频优先选与歌曲名匹配的一集，找不到匹配就用第一 P
fn bili_pick_cid(data: &Value, name: Option<&str>) -> Option<u64> {
    let pages = data.as_array()?;
    let target = name.map(bili_norm).unwrap_or_default();
    let mut first = None;
    for page in pages {
        let Some(cid) = page.get("cid").and_then(Value::as_u64) else {
            continue;
        };
        if first.is_none() {
            first = Some(cid);
        }
        if target.is_empty() {
            break;
        }
        let part = bili_norm(page.get("part").and_then(Value::as_str).unwrap_or(""));
        if part.is_empty() {
            continue;
        }
        if part.contains(&target) || target.contains(&part) {
            return Some(cid);
        }
    }
    first
}

// 统一大小写并去掉标点、空格，用于分 P 标题比较
fn bili_norm(text: &str) -> String {
    text.chars()
        .filter(|ch| ch.is_alphanumeric())
        .flat_map(|ch| ch.to_lowercase())
        .collect()
}

fn bili_mixin_key(nav: &Value) -> Option<String> {
    let img = nav.pointer("/data/wbi_img/img_url")?.as_str()?;
    let sub = nav.pointer("/data/wbi_img/sub_url")?.as_str()?;
    let stem = |url: &str| {
        url.rsplit('/')
            .next()
            .unwrap_or("")
            .split('.')
            .next()
            .unwrap_or("")
            .to_string()
    };
    let raw = format!("{}{}", stem(img), stem(sub));
    if raw.len() < 64 {
        return None;
    }
    Some(
        BILI_MIXIN_TAB
            .iter()
            .take(32)
            .map(|&index| raw.as_bytes()[index] as char)
            .collect(),
    )
}

fn bili_signed_query(mut params: Vec<(String, String)>, mixin: &str) -> String {
    let wts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0);
    params.push(("wts".to_string(), wts.to_string()));
    params.sort_by(|left, right| left.0.cmp(&right.0));
    let query = params
        .iter()
        .map(|(key, value)| {
            let cleaned: String = value
                .chars()
                .filter(|ch| !matches!(ch, '!' | '\'' | '(' | ')' | '*'))
                .collect();
            format!("{}={}", url_encode(key), url_encode(&cleaned))
        })
        .collect::<Vec<_>>()
        .join("&");
    let mut hasher = Md5::new();
    hasher.update(format!("{query}{mixin}").as_bytes());
    let w_rid = format!("{:x}", hasher.finalize());
    format!("{query}&w_rid={w_rid}")
}

async fn bili_spi_cookie() -> Option<String> {
    let client = reqwest::Client::builder()
        .user_agent(BILI_UA)
        .timeout(Duration::from_secs(15))
        .build()
        .ok()?;
    let json: Value = client
        .get("https://api.bilibili.com/x/frontend/finger/spi")
        .header("Referer", "https://www.bilibili.com")
        .send()
        .await
        .ok()?
        .json()
        .await
        .ok()?;
    let buvid3 = json.pointer("/data/b_3").and_then(Value::as_str)?.trim();
    if buvid3.is_empty() {
        return None;
    }
    let mut cookie = format!("buvid3={buvid3}");
    if let Some(buvid4) = json.pointer("/data/b_4").and_then(Value::as_str) {
        let buvid4 = buvid4.trim();
        if !buvid4.is_empty() {
            cookie.push_str(&format!("; buvid4={buvid4}"));
        }
    }
    Some(cookie)
}

async fn bili_session() -> Result<(reqwest::Client, String), String> {
    let lock = BILI_SESSION.get_or_init(|| tokio::sync::Mutex::new(None));
    {
        let guard = lock.lock().await;
        // wbi 密钥会轮换，超过 1 小时重新获取
        if let Some((client, mixin, stamp)) = guard.as_ref() {
            if stamp.elapsed() < Duration::from_secs(3600) {
                return Ok((client.clone(), mixin.clone()));
            }
        }
    }
    // 优先用 SPI 接口直接领取游客身份，避免抓首页时拿不到 buvid3
    let spi_cookie = bili_spi_cookie().await;
    let mut builder = reqwest::Client::builder()
        .user_agent(BILI_UA)
        .timeout(Duration::from_secs(15));
    if let Some(cookie) = spi_cookie.as_deref() {
        let mut headers = reqwest::header::HeaderMap::new();
        if let Ok(value) = reqwest::header::HeaderValue::from_str(cookie) {
            headers.insert(reqwest::header::COOKIE, value);
        }
        builder = builder.default_headers(headers);
    } else {
        builder = builder.cookie_provider(std::sync::Arc::new(reqwest::cookie::Jar::default()));
    }
    let client = builder.build().map_err(|err| err.to_string())?;
    if spi_cookie.is_none() {
        // 兜底：访问首页让 cookie jar 收下基础 Cookie
        client
            .get("https://www.bilibili.com")
            .send()
            .await
            .map_err(|err| format!("B站初始化失败：{err}"))?;
    }
    let nav: Value = client
        .get("https://api.bilibili.com/x/web-interface/nav")
        .header("Referer", "https://www.bilibili.com")
        .send()
        .await
        .map_err(|err| format!("B站密钥获取失败：{err}"))?
        .json()
        .await
        .map_err(|err| format!("B站密钥解析失败：{err}"))?;
    let mixin = bili_mixin_key(&nav).ok_or_else(|| "B站 wbi 密钥不可用".to_string())?;
    let mut guard = lock.lock().await;
    *guard = Some((client.clone(), mixin.clone(), std::time::Instant::now()));
    Ok((client, mixin))
}

async fn bili_clear_session() {
    let lock = BILI_SESSION.get_or_init(|| tokio::sync::Mutex::new(None));
    *lock.lock().await = None;
}

async fn bili_search_once(keyword: &str, page: u32, limit: u32) -> Result<Value, String> {
    let (client, mixin) = bili_session().await?;
    let query = bili_signed_query(
        vec![
            ("search_type".to_string(), "video".to_string()),
            ("keyword".to_string(), keyword.to_string()),
            ("page".to_string(), page.to_string()),
            ("page_size".to_string(), limit.to_string()),
        ],
        &mixin,
    );
    let url = format!("https://api.bilibili.com/x/web-interface/wbi/search/type?{query}");
    // 网络抖动重试一次，避免偶发失败直接暴露给用户
    let mut last_error = String::new();
    for _ in 0..2 {
        match client
            .get(&url)
            .header("Referer", "https://www.bilibili.com")
            .send()
            .await
        {
            Ok(response) => {
                if response.status().as_u16() == 412 {
                    bili_clear_session().await;
                    return Err("B站搜索被风控（412）".to_string());
                }
                match response.text().await {
                    Ok(text) => {
                        return serde_json::from_str(&text)
                            .map_err(|_| "B站搜索被风控拦截，请稍后重试".to_string())
                    }
                    Err(err) => last_error = format!("B站搜索读取失败：{err}"),
                }
            }
            Err(err) => last_error = format!("B站搜索请求失败：{err}"),
        }
    }
    Err(last_error)
}

#[tauri::command]
fn debug_log(text: String) {
    trace_lx(&format!("UI {}", text.trim()));
}

// 打包后页面运行在安全上下文，远程 http 封面会被拦截，统一改走本地代理；
// B 站图片另有防盗链，代理时按域名补 Referer
#[tauri::command]
fn proxy_image(url: String) -> String {
    let url = url.trim().to_string();
    if !(url.starts_with("https://") || url.starts_with("http://")) || url.contains("127.0.0.1") {
        return url;
    }
    let port = bili_proxy_port();
    if port == 0 {
        return url;
    }
    format!(
        "http://127.0.0.1:{port}/img?u={}&s={}",
        url_encode(&url),
        bili_sign_url(&url)
    )
}

#[tauri::command]
async fn search_bili(
    keyword: String,
    limit: u32,
    page: Option<u32>,
) -> Result<Vec<MusicInfo>, String> {
    let keyword = keyword.trim();
    if keyword.is_empty() {
        return Ok(Vec::new());
    }
    let limit = limit.clamp(1, 50);
    let page = page.unwrap_or(0) + 1;
    let mut json = match bili_search_once(keyword, page, limit).await {
        Ok(json) => json,
        Err(err) if err.contains("412") || err.contains("风控") => {
            // 会话可能已失效，重建后重试一次
            bili_clear_session().await;
            bili_search_once(keyword, page, limit).await?
        }
        Err(err) => return Err(err),
    };
    let mut code = json.get("code").and_then(Value::as_i64).unwrap_or(0);
    // wbi 密钥失效或被风控时，重建会话重试一次
    if matches!(code, -403 | -352 | -412) {
        bili_clear_session().await;
        json = bili_search_once(keyword, page, limit).await?;
        code = json.get("code").and_then(Value::as_i64).unwrap_or(0);
    }
    if code != 0 {
        return Err(format!(
            "B站搜索失败：{}",
            json.get("message").and_then(Value::as_str).unwrap_or("未知错误")
        ));
    }
    let mut items = json
        .pointer("/data/result")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    // wbi 签名/会话失效时，B 站会返回 code=0 但结果为空，外观与“真的没搜到”一致。
    // 纯歌名（无空格）正常一定有结果，此时按软失败处理：重建会话后重试一次。
    if items.is_empty() && page == 1 && !keyword.chars().any(char::is_whitespace) {
        bili_clear_session().await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        if let Ok(retry) = bili_search_once(keyword, page, limit).await {
            let retry_code = retry.get("code").and_then(Value::as_i64).unwrap_or(0);
            if retry_code == 0 {
                json = retry;
                items = json
                    .pointer("/data/result")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
            }
        }
    }
    trace_lx(&format!(
        "BILI_SEARCH {keyword} page={page} items={} with_pic={}",
        items.len(),
        items
            .iter()
            .filter(|item| item.get("pic").and_then(Value::as_str).is_some())
            .count()
    ));
    if let Some(first) = items.first() {
        trace_lx(&format!(
            "BILI_PIC_SAMPLE bvid={} pic={}",
            first.get("bvid").and_then(Value::as_str).unwrap_or(""),
            first.get("pic").and_then(Value::as_str).unwrap_or("<none>")
        ));
    }
    Ok(items
        .iter()
        .filter_map(|item| {
            if item.get("type").and_then(Value::as_str).unwrap_or("video") != "video" {
                return None;
            }
            let bvid = item.get("bvid").and_then(Value::as_str)?;
            if bvid.len() != 12 {
                return None;
            }
            let name = clean_bili_title(
                item.get("title").and_then(Value::as_str).unwrap_or("未知歌曲"),
            );
            if bili_noise_title(&name) {
                return None;
            }
            let interval = item
                .get("duration")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            // 60 秒以下基本是试听、切片或广告，不当作歌曲
            if matches!(bili_duration_seconds(&interval), Some(seconds) if seconds < 60) {
                return None;
            }
            Some(MusicInfo {
                id: bvid.to_string(),
                name,
                singer: decode_name(
                    item.get("author").and_then(Value::as_str).unwrap_or("未知 UP 主"),
                ),
                album_name: String::new(),
                album_id: String::new(),
                source: "bili".to_string(),
                songmid: bvid.to_string(),
                interval,
                types: vec![MusicQuality {
                    kind: "128k".to_string(),
                    size: String::new(),
                }],
                img: item.get("pic").and_then(Value::as_str).map(|pic| {
                    // 统一 https，避免生产环境被混合内容策略拦截
                    if let Some(rest) = pic.strip_prefix("//") {
                        format!("https://{rest}")
                    } else if let Some(rest) = pic.strip_prefix("http://") {
                        format!("https://{rest}")
                    } else {
                        pic.to_string()
                    }
                }),
                other_source: None,
                type_url: json!({}),
                play_count: item
                    .get("play")
                    .and_then(Value::as_u64)
                    .or_else(|| {
                        item.get("play")
                            .and_then(Value::as_str)
                            .and_then(|value| value.parse().ok())
                    }),
            })
        })
        .collect())
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if let Ok(value) =
                u8::from_str_radix(std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or(""), 16)
            {
                out.push(value);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

// 官方 upos 节点比 P2P 节点稳定，优先使用
fn cdn_rank(url: &str) -> u8 {
    if url.contains("upos-") || url.contains("upos.") {
        0
    } else if url.contains("mcdn") || url.contains("mountaintoys") {
        3
    } else {
        1
    }
}

fn query_param(query: &str, key: &str) -> Option<String> {    query.split('&').find_map(|pair| {
        let (name, value) = pair.split_once('=')?;
        (name == key).then(|| percent_decode(value))
    })
}

// 代理地址由后端签发，避免成为开放代理；B 站 CDN 域名不固定，不能只靠域名白名单
const BILI_PROXY_SECRET: &str = "any-music-bili-proxy";

fn bili_sign_url(url: &str) -> String {
    let mut hasher = Md5::new();
    hasher.update(BILI_PROXY_SECRET.as_bytes());
    hasher.update(url.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn handle_bili_proxy(client: &reqwest::blocking::Client, request: tiny_http::Request) {
    let path = request
        .url()
        .split_once('?')
        .map(|(value, _)| value)
        .unwrap_or("");
    let is_image = path.ends_with("/img");
    let query = request
        .url()
        .split_once('?')
        .map(|(_, value)| value)
        .unwrap_or("");
    let target = query_param(query, "u").unwrap_or_default();
    let signature = query_param(query, "s").unwrap_or_default();
    if !target.starts_with("http") || signature != bili_sign_url(&target) {
        let _ = request.respond(tiny_http::Response::from_string("forbidden").with_status_code(403));
        return;
    }
    let range = request
        .headers()
        .iter()
        .find(|header| header.field.as_str().as_str().eq_ignore_ascii_case("range"))
        .map(|header| header.value.as_str().to_string());
    let mut builder = client.get(&target).header("User-Agent", BILI_UA);
    if target.contains("hdslb.com") || target.contains("bili") {
        builder = builder.header("Referer", "https://www.bilibili.com");
    }
    if let Some(range) = range {
        builder = builder.header("Range", range);
    }
    match builder.send() {
        Ok(response) => {
            let status = tiny_http::StatusCode(response.status().as_u16());
            let mut headers = Vec::new();
            for (name, value) in response.headers().iter() {
                let name = name.as_str();
                if matches!(
                    name,
                    "content-type" | "content-length" | "content-range" | "accept-ranges"
                ) {
                    let text = value.to_str().unwrap_or("");
                    // 上游音频是 m4s 分片，常返回 octet-stream，浏览器会拒绝按媒体加载
                    let text = if name == "content-type"
                        && (text.is_empty()
                            || text.contains("octet-stream")
                            || text.contains("binary"))
                    {
                        if is_image {
                            "image/jpeg"
                        } else {
                            "audio/mp4"
                        }
                    } else {
                        text
                    };
                    if let Ok(header) =
                        tiny_http::Header::from_bytes(name.as_bytes(), text.as_bytes())
                    {
                        headers.push(header);
                    }
                }
            }
            // 上游缺省时补上浏览器按媒体加载所需的最小响应头
            let mut ensure_header = |name: &str, value: &str| {
                let exists = headers
                    .iter()
                    .any(|header| header.field.as_str().as_str().eq_ignore_ascii_case(name));
                if !exists {
                    if let Ok(header) =
                        tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes())
                    {
                        headers.push(header);
                    }
                }
            };
            ensure_header("Content-Type", "audio/mp4");
            ensure_header("Accept-Ranges", "bytes");
            let length = response.content_length().map(|value| value as usize);
            let _ = request.respond(tiny_http::Response::new(status, headers, response, length, None));
        }
        Err(err) => {
            let _ = request.respond(
                tiny_http::Response::from_string(format!("proxy error: {err}")).with_status_code(502),
            );
        }
    }
}

fn bili_proxy_port() -> u16 {
    *BILI_PROXY_PORT.get_or_init(|| {
        let Ok(server) = tiny_http::Server::http("127.0.0.1:0") else {
            return 0;
        };
        let port = server
            .server_addr()
            .to_ip()
            .map(|addr| addr.port())
            .unwrap_or(0);
        std::thread::spawn(move || {
            let Ok(client) = reqwest::blocking::Client::builder()
                .timeout(Duration::from_secs(300))
                .build()
            else {
                return;
            };
            for request in server.incoming_requests() {
                // 每个请求独立线程：音频会并发发起多个 Range 请求，串行处理会互相阻塞
                let client = client.clone();
                std::thread::spawn(move || handle_bili_proxy(&client, request));
            }
        });
        port
    })
}

fn collect_dash_audio(play: &Value) -> Vec<(u64, String)> {
    let mut candidates: Vec<(u64, String)> = Vec::new();
    let Some(audios) = play.pointer("/data/dash/audio").and_then(Value::as_array) else {
        return candidates;
    };
    for audio in audios {
        let id = audio.get("id").and_then(Value::as_u64).unwrap_or(0);
        if let Some(url) = audio
            .get("baseUrl")
            .or_else(|| audio.get("base_url"))
            .and_then(Value::as_str)
        {
            candidates.push((id, url.to_string()));
        }
        if let Some(backups) = audio
            .get("backupUrl")
            .or_else(|| audio.get("backup_url"))
            .and_then(Value::as_array)
        {
            for backup in backups {
                if let Some(url) = backup.as_str() {
                    candidates.push((id, url.to_string()));
                }
            }
        }
    }
    candidates.sort_by(|left, right| {
        right
            .0
            .cmp(&left.0)
            .then(cdn_rank(&left.1).cmp(&cdn_rank(&right.1)))
    });
    candidates
}

fn collect_durl_audio(play: &Value) -> Vec<(u64, String)> {
    let mut candidates: Vec<(u64, String)> = Vec::new();
    let Some(durls) = play.pointer("/data/durl").and_then(Value::as_array) else {
        return candidates;
    };
    for item in durls {
        if let Some(url) = item.get("url").and_then(Value::as_str) {
            candidates.push((0, url.to_string()));
        }
        if let Some(backups) = item
            .get("backup_url")
            .or_else(|| item.get("backupUrl"))
            .and_then(Value::as_array)
        {
            for backup in backups {
                if let Some(url) = backup.as_str() {
                    candidates.push((0, url.to_string()));
                }
            }
        }
    }
    candidates
}

#[tauri::command]
async fn resolve_bili_url(bvid: String, name: Option<String>) -> Result<String, String> {
    if !bvid.starts_with("BV") || bvid.len() != 12 {
        return Err("无效的 B 站视频 ID".to_string());
    }
    let port = bili_proxy_port();
    if port == 0 {
        return Err("本地音频代理启动失败".to_string());
    }
    let (client, _) = bili_session().await?;
    let response = client
        .get(format!(
            "https://api.bilibili.com/x/player/pagelist?bvid={bvid}"
        ))
        .header("Referer", "https://www.bilibili.com")
        .send()
        .await
        .map_err(|err| format!("B站视频信息请求失败：{err}"))?;
    if response.status().as_u16() == 412 {
        bili_clear_session().await;
        return Err("B站接口被风控（412），请稍后重试".to_string());
    }
    let info: Value = response
        .json()
        .await
        .map_err(|err| format!("B站视频信息解析失败：{err}"))?;
    let cid = bili_pick_cid(info.get("data").unwrap_or(&Value::Null), name.as_deref())
        .ok_or_else(|| "B站未返回视频分 P 信息".to_string())?;
    let response = client
        .get(format!(
            "https://api.bilibili.com/x/player/playurl?bvid={bvid}&cid={cid}&fnval=16&fourk=1"
        ))
        .header("Referer", "https://www.bilibili.com")
        .send()
        .await
        .map_err(|err| format!("B站取流请求失败：{err}"))?;
    if response.status().as_u16() == 412 {
        bili_clear_session().await;
        return Err("B站接口被风控（412），请稍后重试".to_string());
    }
    let play: Value = response
        .json()
        .await
        .map_err(|err| format!("B站取流解析失败：{err}"))?;
    let mut candidates = collect_dash_audio(&play);
    if candidates.is_empty() {
        // 没有 DASH 音轨时，改用 durl 混合流兜底
        let response = client
            .get(format!(
                "https://api.bilibili.com/x/player/playurl?bvid={bvid}&cid={cid}&fnval=1&fourk=1"
            ))
            .header("Referer", "https://www.bilibili.com")
            .send()
            .await
            .map_err(|err| format!("B站取流请求失败：{err}"))?;
        if response.status().as_u16() == 412 {
            bili_clear_session().await;
            return Err("B站接口被风控（412），请稍后重试".to_string());
        }
        let fallback: Value = response
            .json()
            .await
            .map_err(|err| format!("B站取流解析失败：{err}"))?;
        candidates = collect_durl_audio(&fallback);
    }
    if candidates.is_empty() {
        return Err("B站未返回可用音频流（该视频可能无音频）".to_string());
    }
    for (_, url) in &candidates {
        let usable = match client
            .get(url)
            .header("Referer", "https://www.bilibili.com")
            .header("Range", "bytes=0-1")
            .send()
            .await
        {
            Ok(response) => response.status().is_success() || response.status().as_u16() == 206,
            Err(_) => false,
        };
        if !usable {
            continue;
        }
        trace_lx(&format!("BILI_STREAM {bvid} cid={cid}"));
        return Ok(format!(
            "http://127.0.0.1:{port}/stream?u={}&s={}",
            url_encode(url),
            bili_sign_url(url)
        ));
    }
    Err("B站音频流全部不可用，请稍后重试".to_string())
}

// 清洗文件名并拆分主名/扩展名，非法字符替换为下划线
fn split_file_name(raw: &str) -> (String, String) {
    let safe: String = raw
        .trim()
        .chars()
        .map(|ch| {
            if matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                ch
            }
        })
        .collect();
    if safe.is_empty() {
        return ("未命名歌曲".to_string(), ".mp3".to_string());
    }
    match safe.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => (stem.to_string(), format!(".{ext}")),
        _ => (safe, ".mp3".to_string()),
    }
}

// 正在下载的任务取消标记，key 为本次下载的 taskId（每次重试都会换新）
#[derive(Default)]
struct DownloadCancelState {
    tasks: Mutex<HashSet<String>>,
}

#[tauri::command]
fn cancel_download(task_id: String, state: State<'_, DownloadCancelState>) -> Result<(), String> {
    state
        .tasks
        .lock()
        .map_err(|_| "取消下载失败".to_string())?
        .insert(task_id);
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn download_music(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, DownloadCancelState>,
    task_id: String,
    url: String,
    file_name: String,
    dir: Option<String>,
    cover_url: Option<String>,
    lyric: Option<String>,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
) -> Result<String, String> {
    ensure_main(&window)?;
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("下载地址不合法".to_string());
    }

    let dir = match dir {
        Some(path) if !path.trim().is_empty() => std::path::PathBuf::from(path.trim()),
        _ => {
            // 使用系统音乐目录，macOS / Windows 都能拿到正确位置
            let base = app
                .path()
                .audio_dir()
                .or_else(|_| app.path().home_dir())
                .map_err(|err| format!("无法获取音乐目录：{err}"))?;
            base.join("Any Music")
        }
    };
    std::fs::create_dir_all(&dir).map_err(|err| format!("创建下载目录失败：{err}"))?;

    let (stem, ext) = split_file_name(&file_name);

    let client = http_client(300)?;
    let mut response = client
        .get(&url)
        .send()
        .await
        .map_err(|err| format!("下载请求失败：{err}"))?;
    if !response.status().is_success() {
        return Err(format!("下载失败：HTTP {}", response.status().as_u16()));
    }

    let total = response.content_length().unwrap_or(0);
    // 用 create_new 原子占用文件名，避免并发下载同名歌曲互相覆盖
    let mut path = dir.join(format!("{stem}{ext}"));
    let mut index = 1;
    let mut file = loop {
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => break file,
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                path = dir.join(format!("{stem} ({index}){ext}"));
                index += 1;
            }
            Err(err) => return Err(format!("创建文件失败：{err}")),
        }
    };
    let mut received: u64 = 0;
    let mut failure: Option<String> = None;
    loop {
        // 用户点取消后，下一块数据前停止并删除半截文件
        if state
            .tasks
            .lock()
            .map(|tasks| tasks.contains(&task_id))
            .unwrap_or(false)
        {
            failure = Some("已取消".to_string());
            break;
        }
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if let Err(err) = file.write_all(&chunk) {
                    failure = Some(format!("写入文件失败：{err}"));
                    break;
                }
                received += chunk.len() as u64;
                let _ = app.emit(
                    "download-progress",
                    json!({ "taskId": task_id, "received": received, "total": total }),
                );
            }
            Ok(None) => break,
            Err(err) => {
                failure = Some(format!("读取数据失败：{err}"));
                break;
            }
        }
    }
    if failure.is_none() {
        if let Err(err) = file.flush() {
            failure = Some(format!("写入文件失败：{err}"));
        }
    }
    drop(file);
    if let Ok(mut tasks) = state.tasks.lock() {
        tasks.remove(&task_id);
    }
    // 下载中断时删掉半截文件，避免下次重试生成“(1)”副本
    if let Some(err) = failure {
        let _ = std::fs::remove_file(&path);
        return Err(err);
    }

    let cover = match cover_url.as_deref() {
        Some(url) if url.starts_with("http") => fetch_cover_bytes(url).await,
        _ => None,
    };
    if let Err(err) = write_music_tags(&path, cover, lyric, title, artist, album) {
        eprintln!("写入封面/歌词失败：{err}");
    }

    Ok(path.to_string_lossy().to_string())
}

async fn fetch_cover_bytes(url: &str) -> Option<(Vec<u8>, lofty::picture::MimeType)> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .ok()?;
    let response = client.get(url).send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    let bytes = response.bytes().await.ok()?.to_vec();
    if bytes.len() < 4 {
        return None;
    }
    let mime = if bytes.starts_with(&[0xFF, 0xD8]) {
        lofty::picture::MimeType::Jpeg
    } else if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
        lofty::picture::MimeType::Png
    } else {
        return None;
    };
    Some((bytes, mime))
}

fn write_music_tags(
    path: &std::path::Path,
    cover: Option<(Vec<u8>, lofty::picture::MimeType)>,
    lyric: Option<String>,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
) -> Result<(), String> {
    use lofty::file::TaggedFileExt;
    use lofty::picture::{Picture, PictureType};
    use lofty::tag::{ItemKey, Tag, TagExt};

    let mut tagged = lofty::read_from_path(path).map_err(|err| err.to_string())?;
    let tag_type = tagged.primary_tag_type();
    if tagged.primary_tag_mut().is_none() {
        tagged.insert_tag(Tag::new(tag_type));
    }
    let tag = tagged.primary_tag_mut().ok_or("无法写入标签")?;

    if let Some(value) = title.filter(|value| !value.trim().is_empty()) {
        tag.insert_text(ItemKey::TrackTitle, value);
    }
    if let Some(value) = artist.filter(|value| !value.trim().is_empty()) {
        tag.insert_text(ItemKey::TrackArtist, value);
    }
    if let Some(value) = album.filter(|value| !value.trim().is_empty()) {
        tag.insert_text(ItemKey::AlbumTitle, value);
    }
    if let Some(value) = lyric.filter(|value| !value.trim().is_empty()) {
        tag.insert_text(ItemKey::UnsyncLyrics, value);
    }
    if let Some((data, mime)) = cover {
        tag.push_picture(
            Picture::unchecked(data)
                .pic_type(PictureType::CoverFront)
                .mime_type(mime)
                .build(),
        );
    }

    tag.save_to_path(path, lofty::config::WriteOptions::default())
        .map_err(|err| err.to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalTrack {
    id: String,
    name: String,
    singer: String,
    album_name: String,
    interval: String,
    path: String,
}

#[tauri::command]
async fn read_local_music(window: tauri::Window, paths: Vec<String>) -> Result<Vec<LocalTrack>, String> {
    ensure_main(&window)?;
    use lofty::file::{AudioFile, TaggedFileExt};

    let mut list = Vec::new();
    for path in paths {
        let file_path = std::path::PathBuf::from(&path);
        let file_stem = file_path
            .file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or("未知歌曲")
            .to_string();
        let mut name = file_stem.clone();
        let mut singer = String::new();
        let mut album = String::new();
        let mut seconds = 0u64;

        if let Ok(tagged) = lofty::read_from_path(&file_path) {
            seconds = tagged.properties().duration().as_secs();
            if let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) {
                use lofty::tag::ItemKey;
                if let Some(value) = tag.get_string(ItemKey::TrackTitle) {
                    if !value.trim().is_empty() {
                        name = value.to_string();
                    }
                }
                if let Some(value) = tag.get_string(ItemKey::TrackArtist) {
                    singer = value.to_string();
                }
                if let Some(value) = tag.get_string(ItemKey::AlbumTitle) {
                    album = value.to_string();
                }
            }
        }

        if singer.is_empty() {
            if let Some((title, artist)) = file_stem.split_once(" - ") {
                if !title.trim().is_empty() {
                    name = title.trim().to_string();
                }
                singer = artist.trim().to_string();
            }
        }

        list.push(LocalTrack {
            id: format!("local:{path}"),
            name,
            singer,
            album_name: album,
            interval: if seconds > 0 {
                format!("{:02}:{:02}", seconds / 60, seconds % 60)
            } else {
                "--:--".to_string()
            },
            path,
        });
    }
    Ok(list)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalMedia {
    cover: Option<String>,
    lyric: Option<String>,
}

#[tauri::command]
async fn get_local_media(window: tauri::Window, path: String) -> Result<LocalMedia, String> {
    ensure_main(&window)?;
    use base64::Engine as _;
    use lofty::file::TaggedFileExt;
    use lofty::tag::ItemKey;

    let file_path = std::path::PathBuf::from(&path);
    if !file_path.is_file() {
        return Err("文件不存在".to_string());
    }

    let mut cover = None;
    let mut lyric = None;
    let encode = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);

    if let Ok(tagged) = lofty::read_from_path(&file_path) {
        if let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) {
            for key in [ItemKey::Lyrics, ItemKey::UnsyncLyrics] {
                if let Some(value) = tag.get_string(key) {
                    if !value.trim().is_empty() {
                        lyric = Some(value.to_string());
                        break;
                    }
                }
            }
            if let Some(picture) = tag.pictures().first() {
                let mime = picture
                    .mime_type()
                    .map(|mime| mime.as_str().to_string())
                    .unwrap_or_else(|| "image/jpeg".to_string());
                cover = Some(format!("data:{mime};base64,{}", encode(picture.data())));
            }
        }
    }

    if lyric.is_none() {
        let lrc_path = file_path.with_extension("lrc");
        if let Ok(text) = std::fs::read_to_string(&lrc_path) {
            if !text.trim().is_empty() {
                lyric = Some(text);
            }
        }
    }

    if cover.is_none() {
        for ext in ["jpg", "jpeg", "png"] {
            let image_path = file_path.with_extension(ext);
            if let Ok(bytes) = std::fs::read(&image_path) {
                let mime = if ext == "png" { "image/png" } else { "image/jpeg" };
                cover = Some(format!("data:{mime};base64,{}", encode(&bytes)));
                break;
            }
        }
    }

    Ok(LocalMedia { cover, lyric })
}

/// 主窗口播放本地歌曲前按需放行资产协议，避免任意本地文件被页面读取
#[tauri::command]
fn allow_local_file(app: tauri::AppHandle, window: tauri::Window, path: String) -> Result<(), String> {
    ensure_main(&window)?;
    const AUDIO_EXTS: [&str; 10] = [
        "mp3", "flac", "m4a", "aac", "wav", "ogg", "opus", "wma", "aiff", "ape",
    ];
    let file_path = std::fs::canonicalize(&path).map_err(|_| "文件不存在".to_string())?;
    let ext = file_path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !AUDIO_EXTS.contains(&ext.as_str()) {
        return Err("仅支持播放本地音频文件".to_string());
    }
    app.asset_protocol_scope()
        .allow_file(&file_path)
        .map_err(|err| err.to_string())
}

/// 流式读取响应并限制大小，避免异常服务端返回超大内容占满内存
async fn read_body_limited(mut response: reqwest::Response, limit: usize) -> Result<Vec<u8>, String> {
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
async fn resolve_music_url(songmid: String) -> Result<String, String> {
    let url = format!(
        "https://antiserver.kuwo.cn/anti.s?type=convert_url&rid=MUSIC_{songmid}&format=mp3&response=url"
    );
    let client = http_client(15)?;
    let text = client
        .get(&url)
        .send()
        .await
        .map_err(|err| format!("取流请求失败：{err}"))?
        .text()
        .await
        .map_err(|err| format!("读取取流结果失败：{err}"))?;
    let resolved = text.trim().to_string();
    if !resolved.starts_with("http") {
        return Err(format!("取流失败：{resolved}"));
    }
    if is_placeholder_audio(&resolved).await {
        return Err("酷我未提供可播放地址（可能无版权或需要会员）".to_string());
    }
    Ok(resolved)
}

/// 轻量探测解析出的音频地址是否可用：Range 取前 8KB，拒绝非 2xx 与 HTML/JSON 错误页
#[tauri::command]
async fn probe_audio_url(window: tauri::Window, url: String) -> Result<bool, String> {
    ensure_main(&window)?;
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Ok(false);
    }
    let client = http_client(3)?;
    let response = client
        .get(&url)
        .header(reqwest::header::RANGE, "bytes=0-8191")
        .header(
            reqwest::header::USER_AGENT,
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
        )
        .send()
        .await
        .map_err(|err| err.to_string())?;
    if !response.status().is_success() {
        return Ok(false);
    }
    let kind = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_lowercase();
    // 空 / octet-stream / audio 等放行，仅拒绝明显的错误页
    Ok(!(kind.contains("text/") || kind.contains("json") || kind.contains("xml")))
}

/// 酷我对无版权/受限歌曲会返回一段约 11 秒的提示音，需要识别并当作失败处理
async fn is_placeholder_audio(url: &str) -> bool {
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
    else {
        return false;
    };
    let Ok(response) = client
        .get(url)
        .header(reqwest::header::RANGE, "bytes=0-8191")
        .send()
        .await
    else {
        return false;
    };
    let total = response
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.rsplit('/').next())
        .and_then(|value| value.trim().parse::<u64>().ok())
        .unwrap_or_else(|| response.content_length().unwrap_or(0));
    // 小于 16KB 的“总长度”多半是分片响应或未知长度，不能据此判断时长
    if !(16_384..=400_000).contains(&total) {
        return false;
    }
    let Ok(bytes) = response.bytes().await else {
        return false;
    };
    let Some(bitrate) = mp3_frame_bitrate(&bytes) else {
        return false;
    };
    let seconds = total as f64 * 8.0 / (bitrate as f64 * 1000.0);
    seconds < 16.0
}

fn mp3_frame_bitrate(bytes: &[u8]) -> Option<u32> {
    const MPEG1_LAYER3: [u32; 16] = [
        0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
    ];
    const MPEG2_LAYER3: [u32; 16] = [
        0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0,
    ];
    for index in 0..bytes.len().saturating_sub(3) {
        if bytes[index] != 0xFF || (bytes[index + 1] & 0xE0) != 0xE0 {
            continue;
        }
        let version = (bytes[index + 1] >> 3) & 0x03;
        let layer = (bytes[index + 1] >> 1) & 0x03;
        if version == 1 || layer != 0x01 {
            continue;
        }
        let bitrate_index = ((bytes[index + 2] >> 4) & 0x0F) as usize;
        let table = if version == 0x03 { &MPEG1_LAYER3 } else { &MPEG2_LAYER3 };
        let bitrate = table[bitrate_index];
        if bitrate > 0 {
            return Some(bitrate);
        }
    }
    None
}

async fn request_tx_vkey(
    client: &reqwest::Client,
    songmid: &str,
    prefix: &str,
    ext: &str,
) -> Option<String> {
    let body = json!({
        "comm": { "uin": 0, "format": "json", "ct": 24, "cv": 0 },
        "req_0": {
            "module": "vkey.GetVkeyServer",
            "method": "CgiGetVkey",
            "param": {
                "guid": "10000",
                "songmid": [songmid],
                "songtype": [0],
                "uin": "0",
                "loginflag": 1,
                "platform": "20",
                "filename": [format!("{prefix}{songmid}{ext}")]
            }
        }
    });
    let text = client
        .post("https://u.y.qq.com/cgi-bin/musicu.fcg")
        .header("Referer", "https://y.qq.com/")
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body.to_string())
        .send()
        .await
        .ok()?
        .text()
        .await
        .ok()?;
    let json: Value = serde_json::from_str(&text).ok()?;
    let purl = json
        .pointer("/req_0/data/midurlinfo/0/purl")
        .and_then(Value::as_str)?;
    if purl.is_empty() {
        return None;
    }
    let sip = json
        .pointer("/req_0/data/sip/0")
        .and_then(Value::as_str)
        .unwrap_or("https://ws.stream.qqmusic.qq.com/");
    Some(format!("{sip}{purl}"))
}

#[tauri::command]
async fn resolve_tx_url(songmid: String, quality: Option<String>) -> Result<String, String> {
    let client = http_client(15)?;
    let quality = quality.unwrap_or_else(|| "128k".to_string());
    let candidates: Vec<(&str, &str)> = match quality.as_str() {
        "flac" | "flac24bit" => vec![
            ("F000", ".flac"),
            ("M800", ".mp3"),
            ("M500", ".mp3"),
            ("C400", ".m4a"),
        ],
        "320k" => vec![("M800", ".mp3"), ("M500", ".mp3"), ("C400", ".m4a")],
        _ => vec![("M500", ".mp3"), ("C400", ".m4a")],
    };
    for (prefix, ext) in candidates {
        if let Some(url) = request_tx_vkey(&client, &songmid, prefix, ext).await {
            return Ok(url);
        }
    }
    Err("QQ 音乐未返回可播放地址（该歌曲可能需要会员）".to_string())
}

fn normalize_lyric_match(text: &str) -> String {
    text.chars()
        .filter(|ch| ch.is_alphanumeric())
        .flat_map(|ch| ch.to_lowercase())
        .collect()
}

/// 网易云公开搜索：歌名一致 + 歌手/时长加权，取最可信的歌曲 id
async fn netease_find_song(
    client: &reqwest::Client,
    name: &str,
    singer: &str,
    duration: u64,
) -> Result<(u64, Option<String>), String> {
    let query = format!("{name} {singer}").trim().to_string();
    if let Some(found) = netease_search_once(client, &query, name, singer, duration).await? {
        return Ok(found);
    }
    // 组合关键词可能因歌名/歌手写法差异搜不到，退回纯歌名再试一次（仍校验歌手与时长）
    if !singer.is_empty() {
        if let Some(found) = netease_search_once(client, name, name, singer, duration).await? {
            return Ok(found);
        }
    }
    Err("网易云未找到匹配歌曲".to_string())
}

/// 单次网易云搜索，按「歌名一致 + 歌手命中 + 时长接近」挑选
async fn netease_search_once(
    client: &reqwest::Client,
    query: &str,
    name: &str,
    singer: &str,
    duration: u64,
) -> Result<Option<(u64, Option<String>)>, String> {
    let url = format!(
        "https://music.163.com/api/search/get/web?s={}&type=1&limit=10&offset=0",
        url_encode(query)
    );
    let search: Value = client
        .get(&url)
        .header("Referer", "https://music.163.com")
        .header("User-Agent", BILI_UA)
        .send()
        .await
        .map_err(|err| format!("网易云搜索失败：{err}"))?
        .json()
        .await
        .map_err(|err| format!("网易云搜索结果解析失败：{err}"))?;

    let target_name = normalize_lyric_match(name);
    let target_singer = normalize_lyric_match(singer);
    let songs = search
        .pointer("/result/songs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    // 只接受歌名完全一致的候选，再按歌手命中与时长接近程度打分
    let mut best: Option<(i64, u64, Option<String>)> = None;
    for song in &songs {
        let song_name = song.get("name").and_then(Value::as_str).unwrap_or("");
        if normalize_lyric_match(song_name) != target_name {
            continue;
        }
        let song_id = song.get("id").and_then(Value::as_u64).unwrap_or(0);
        if song_id == 0 {
            continue;
        }
        let song_seconds = song.get("duration").and_then(Value::as_u64).unwrap_or(0) / 1000;
        let mut diff = 0;
        if duration > 0 && song_seconds > 0 {
            diff = duration.abs_diff(song_seconds);
            // 时长差超过 5 秒基本是另一个版本，排除
            if diff > 5 {
                continue;
            }
        }
        let artists_key = normalize_lyric_match(
            &song
                .get("artists")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(|artist| artist.get("name").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join("/")
                })
                .unwrap_or_default(),
        );
        let mut score = 100 - diff as i64 * 4;
        let artist_overlap = !target_singer.is_empty()
            && !artists_key.is_empty()
            && (artists_key.contains(&target_singer) || target_singer.contains(&artists_key));
        // 歌手对不上基本是翻唱/同名版本，不作为推荐种子
        if !target_singer.is_empty() && !artist_overlap {
            continue;
        }
        if artist_overlap {
            score += 40;
        }
        // 搜索结果自带专辑封面，和歌词来自同一首匹配结果
        let cover = song
            .get("album")
            .and_then(|album| album.get("picUrl"))
            .and_then(Value::as_str)
            .map(str::to_string);
        if best
            .as_ref()
            .map(|(current, _, _)| score > *current)
            .unwrap_or(true)
        {
            best = Some((score, song_id, cover));
        }
    }

    Ok(best.map(|(_, song_id, cover)| (song_id, cover)))
}

/// 网易云公开接口（明文 GET）：先按歌名搜索，再用 lv=-1 取 LRC
#[tauri::command]
async fn netease_lyric(
    name: String,
    singer: Option<String>,
    duration: Option<u64>,
) -> Result<Value, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("网易云歌词：歌名为空".to_string());
    }
    let singer = singer.unwrap_or_default();
    let singer = singer.trim();

    let client = http_client(8)?;
    let (song_id, cover) = netease_find_song(&client, name, singer, duration.unwrap_or(0)).await?;

    let url = format!("https://music.163.com/api/song/lyric?id={song_id}&lv=-1");
    let detail: Value = client
        .get(&url)
        .header("Referer", "https://music.163.com")
        .header("User-Agent", BILI_UA)
        .send()
        .await
        .map_err(|err| format!("网易云歌词请求失败：{err}"))?
        .json()
        .await
        .map_err(|err| format!("网易云歌词解析失败：{err}"))?;
    let lyric = detail
        .pointer("/lrc/lyric")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    // 歌词可能缺失，但封面仍可用于兜底，因此不再把空歌词当作错误
    Ok(json!({ "lyric": lyric, "cover": cover }))
}

/// 网易云公开的推荐新音乐（无需登录）
#[tauri::command]
async fn netease_new_songs(window: tauri::Window, limit: Option<u32>) -> Result<Vec<Value>, String> {
    ensure_main(&window)?;
    let limit = limit.unwrap_or(10).clamp(1, 30);
    let url = format!("https://music.163.com/api/personalized/newsong?limit={limit}");
    let client = http_client(10)?;
    let text = client
        .get(&url)
        .header("User-Agent", BILI_UA)
        .header("Referer", "https://music.163.com")
        .send()
        .await
        .map_err(|err| format!("推荐请求失败：{err}"))?
        .text()
        .await
        .map_err(|err| format!("推荐读取失败：{err}"))?;
    let json: Value = serde_json::from_str(&text).map_err(|err| format!("解析推荐失败：{err}"))?;
    let items = json
        .get("result")
        .and_then(Value::as_array)
        .ok_or_else(|| "推荐数据格式不正确".to_string())?;
    let mut list = Vec::new();
    for item in items {
        let song = item.get("song").unwrap_or(item);
        let name = song
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if name.is_empty() {
            continue;
        }
        let singer = song
            .get("artists")
            .and_then(Value::as_array)
            .map(|artists| {
                artists
                    .iter()
                    .filter_map(|artist| artist.get("name").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join("/")
            })
            .unwrap_or_default();
        list.push(json!({ "name": name, "singer": singer }));
        if list.len() >= limit as usize {
            break;
        }
    }
    Ok(list)
}

/// 网易云热搜榜：音乐向、更新及时；失败返回空列表
async fn netease_hot_words() -> Vec<String> {
    let client = match http_client(8) {
        Ok(client) => client,
        Err(_) => return Vec::new(),
    };
    let json: Value = match client
        .get("https://music.163.com/api/hotsearchlist/get")
        .header("Referer", "https://music.163.com")
        .header("User-Agent", BILI_UA)
        .send()
        .await
    {
        Ok(resp) => match resp.json().await {
            Ok(json) => json,
            Err(_) => return Vec::new(),
        },
        Err(_) => return Vec::new(),
    };
    let mut words: Vec<String> = Vec::new();
    let Some(list) = json.pointer("/data").and_then(Value::as_array) else {
        return words;
    };
    for item in list {
        let word = item.get("searchWord").and_then(Value::as_str).unwrap_or("").trim();
        if word.is_empty() || words.iter().any(|item| item == word) {
            continue;
        }
        words.push(word.to_string());
        if words.len() >= 12 {
            break;
        }
    }
    words
}

/// 酷我热词：网易云热搜不可用时的兜底
async fn kuwo_hot_words() -> Result<Vec<String>, String> {
    let client = http_client(10)?;
    let url = "https://hotword.kuwo.cn/hotword.s?prod=kwplayer_ar_9.2.2.1&corp=kuwo&newver=3&mode=0&uid=794762570&vipver=9.2.2.1&encoding=utf8";
    let text = client
        .get(url)
        .header("User-Agent", BILI_UA)
        .send()
        .await
        .map_err(|err| format!("热门搜索请求失败：{err}"))?
        .text()
        .await
        .map_err(|err| format!("热门搜索读取失败：{err}"))?;
    let body = text.strip_prefix("TEXT=").unwrap_or(&text);
    let mut list: Vec<String> = Vec::new();
    for line in body.lines() {
        let word = line.trim();
        if word.is_empty() || list.iter().any(|item| item == word) {
            continue;
        }
        list.push(word.to_string());
        if list.len() >= 12 {
            break;
        }
    }
    if list.is_empty() {
        return Err("热门搜索暂无内容".to_string());
    }
    Ok(list)
}

/// 热搜词：优先网易云热搜榜，失败时回退酷我
#[tauri::command]
async fn hot_search_words() -> Result<Vec<String>, String> {
    let words = netease_hot_words().await;
    if !words.is_empty() {
        return Ok(words);
    }
    kuwo_hot_words().await
}

#[tauri::command]
async fn get_kw_pic(songmid: String) -> Result<String, String> {
    let url = format!(
        "https://artistpicserver.kuwo.cn/pic.web?corp=kuwo&type=rid_pic&pictype=500&size=500&rid={}",
        url_encode(&songmid)
    );
    let client = http_client(15)?;
    let text = client
        .get(&url)
        .send()
        .await
        .map_err(|err| format!("封面请求失败：{err}"))?
        .error_for_status()
        .map_err(|err| format!("封面请求失败：HTTP {err}"))?
        .text()
        .await
        .map_err(|err| format!("读取封面结果失败：{err}"))?;
    let pic = text.trim().to_string();
    if !(pic.starts_with("http://") || pic.starts_with("https://")) {
        return Err(format!("封面地址不合法：{}", pic.chars().take(120).collect::<String>()));
    }
    Ok(pic)
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    haystack.windows(needle.len()).position(|item| item == needle)
}

fn decode_kw_lyric(raw: &[u8]) -> Result<String, String> {
    if raw.len() < 10 || !raw[..10].eq_ignore_ascii_case(b"tp=content") {
        return Ok(String::new());
    }
    let split = find_bytes(raw, b"\r\n\r\n").ok_or_else(|| "歌词数据缺少分隔符".to_string())?;
    let mut decoder = ZlibDecoder::new(&raw[split + 4..]);
    let mut inflated = Vec::new();
    decoder
        .read_to_end(&mut inflated)
        .map_err(|err| format!("歌词解压失败：{err}"))?;

    let encoded = BASE64
        .decode(&inflated)
        .map_err(|err| format!("歌词解码失败：{err}"))?;
    let key = b"yeelion";
    let decoded: Vec<u8> = encoded
        .iter()
        .enumerate()
        .map(|(index, byte)| byte ^ key[index % key.len()])
        .collect();
    String::from_utf8(decoded).map_err(|err| format!("歌词不是有效文本：{err}"))
}

fn clean_lrc_text(text: &str) -> String {
    let mut result = String::new();
    let mut skipping = false;
    for ch in text.chars() {
        if ch == '<' {
            skipping = true;
            continue;
        }
        if skipping {
            if ch == '>' {
                skipping = false;
            }
            continue;
        }
        result.push(ch);
    }
    result.trim().to_string()
}

fn is_lrc_time(time: &str) -> bool {
    let parts: Vec<&str> = time.split(':').collect();
    if parts.len() != 2 || parts[0].is_empty() || parts[1].is_empty() {
        return false;
    }
    parts[0].chars().all(|ch| ch.is_ascii_digit())
        && parts[1]
            .chars()
            .all(|ch| ch.is_ascii_digit() || ch == '.')
        && parts[1].chars().any(|ch| ch.is_ascii_digit())
}

fn parse_lrc_time(time: &str) -> f64 {
    let mut parts = time.split(':');
    let minute = parts
        .next()
        .and_then(|value| value.parse::<f64>().ok())
        .unwrap_or(0.0);
    let second = parts
        .next()
        .and_then(|value| value.parse::<f64>().ok())
        .unwrap_or(0.0);
    minute * 60.0 + second
}

fn parse_lrc_line(line: &str) -> Option<(String, String)> {
    if !line.starts_with('[') {
        return None;
    }
    let close = line.find(']')?;
    let time = &line[1..close];
    if !is_lrc_time(time) {
        return None;
    }
    Some((time.to_string(), clean_lrc_text(&line[close + 1..])))
}

fn is_lrc_tag_line(line: &str) -> bool {
    if !line.starts_with('[') || !line.ends_with(']') || line.len() < 3 {
        return false;
    }
    let inner = &line[1..line.len() - 1];
    !is_lrc_time(inner) && inner.contains(':')
}

fn parse_kw_lrc(lrc_text: &str) -> Result<Value, String> {
    let mut tags: Vec<String> = Vec::new();
    let mut lines: Vec<(f64, String, String)> = Vec::new();

    for raw_line in lrc_text.lines() {
        let line = raw_line.trim();
        if let Some((time, text)) = parse_lrc_line(line) {
            if !text.is_empty() {
                lines.push((parse_lrc_time(&time), time, text));
            }
        } else if is_lrc_tag_line(line) {
            tags.push(line.to_string());
        }
    }

    if lines.is_empty() {
        return Err("歌词无有效时间轴".to_string());
    }
    lines.sort_by(|left, right| left.0.total_cmp(&right.0));

    let mut output = tags;
    output.extend(lines.into_iter().map(|(_, time, text)| format!("[{time}]{text}")));
    Ok(json!({
        "lyric": output.join("\n"),
        "tlyric": "",
        "lxlyric": "",
    }))
}

#[tauri::command]
async fn get_kw_lyric(songmid: String) -> Result<Value, String> {
    let url = format!(
        "https://mlyric.kuwo.cn/mobi.s?f=web&type=lyric&lrcx=1&rid={}&encode=utf8",
        url_encode(&songmid)
    );
    let client = http_client(15)?;
    let response = client
        .get(&url)
        .send()
        .await
        .map_err(|err| format!("歌词请求失败：{err}"))?
        .error_for_status()
        .map_err(|err| format!("歌词请求失败：HTTP {err}"))?;
    let raw = response.bytes().await.map_err(|err| err.to_string())?;
    let lrc_text = decode_kw_lyric(&raw)?;
    parse_kw_lrc(&lrc_text)
}

// ── WebDAV 云同步（坚果云等）─────────────────────────────
// 返回（备份文件地址，所在目录地址）
fn webdav_urls(base: &str) -> Result<(String, String), String> {
    let base = base.trim();
    if base.is_empty() {
        return Err("请填写 WebDAV 地址".to_string());
    }
    if !base.starts_with("http://") && !base.starts_with("https://") {
        return Err("地址需要以 http:// 或 https:// 开头".to_string());
    }
    // 从聊天/文档里复制地址时容易带出反引号，会被当成文件夹名的一部分
    if base.contains('`') {
        return Err("地址里包含了反引号（`），请删除后重试".to_string());
    }
    // 允许直接填写完整的备份文件地址
    if base.to_ascii_lowercase().ends_with(".json") {
        let pos = base
            .rfind('/')
            .ok_or_else(|| "地址格式不正确".to_string())?;
        return Ok((base.to_string(), base[..=pos].to_string()));
    }
    let dir = if base.ends_with('/') {
        base.to_string()
    } else {
        format!("{base}/")
    };
    Ok((format!("{dir}any-music-backup.json"), dir))
}

fn webdav_file_url(base: &str) -> Result<String, String> {
    webdav_urls(base).map(|(file, _)| file)
}

fn webdav_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent("Any Music")
        // 不跟随重定向，避免被跳到登录页后把 HTML 当成“成功”
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|err| format!("初始化网络客户端失败：{err}"))
}

fn webdav_error(status: reqwest::StatusCode) -> String {
    match status.as_u16() {
        401 | 403 => "认证失败，请检查账号和应用密码".to_string(),
        404 => "云端目录或备份文件不存在，请确认文件夹已创建、地址正确".to_string(),
        409 => "云端目录不存在，请先在坚果云里创建对应文件夹".to_string(),
        301 | 302 | 303 | 307 | 308 => {
            "地址发生重定向，请检查地址（可能需要使用 https 或正确路径）".to_string()
        }
        code => format!("WebDAV 请求失败（HTTP {code}）"),
    }
}

fn webdav_upload_error(status: reqwest::StatusCode, file_url: &str) -> String {
    match status.as_u16() {
        401 | 403 => "认证失败或无写入权限，请检查账号和应用密码".to_string(),
        404 => format!(
            "上传失败：目标文件夹不存在或不可写（{file_url}）。请先在坚果云里创建该文件夹，并把地址填到该文件夹。"
        ),
        409 => format!(
            "上传失败：目标文件夹不存在（{file_url}）。请先在坚果云里创建该文件夹。"
        ),
        301 | 302 | 303 | 307 | 308 => {
            format!("上传失败：地址发生重定向（{file_url}），请检查地址是否完整")
        }
        code => format!("上传失败（HTTP {code}）"),
    }
}

#[tauri::command]
async fn webdav_test(window: tauri::Window, url: String, username: String, password: String) -> Result<String, String> {
    ensure_main(&window)?;
    let (_, dir_url) = webdav_urls(&url)?;
    let client = webdav_client()?;
    let method =
        reqwest::Method::from_bytes(b"PROPFIND").map_err(|_| "无法构造请求".to_string())?;
    let body = r#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:displayname/><d:resourcetype/></d:prop></d:propfind>"#;
    let response = client
        .request(method, &dir_url)
        .basic_auth(username, Some(password))
        .header("Depth", "1")
        .header(reqwest::header::CONTENT_TYPE, "application/xml; charset=utf-8")
        .body(body)
        .send()
        .await
        .map_err(|err| format!("连接失败：{err}"))?;
    match response.status().as_u16() {
        200 | 207 => {
            let text = response.text().await.unwrap_or_default().to_ascii_lowercase();
            if text.contains("any-music-backup.json") {
                Ok("连接成功，云端已有备份".to_string())
            } else {
                Ok("连接成功，文件夹可访问（暂无备份文件）".to_string())
            }
        }
        404 => Err("目录不存在，请先在坚果云里创建该文件夹，再把地址填到该文件夹".to_string()),
        401 | 403 => Err("认证失败，请检查账号和应用密码".to_string()),
        code => Err(format!("连接异常（HTTP {code}）")),
    }
}

// 上传后把文件读回来确认，防止“服务端返回成功但实际没写入”（例如被重定向到登录页）
async fn webdav_verify(
    client: &reqwest::Client,
    file_url: &str,
    username: &str,
    password: &str,
) -> Result<(), String> {
    let response = client
        .get(file_url)
        .basic_auth(username, Some(password))
        .send()
        .await
        .map_err(|err| format!("上传后校验失败：{err}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "上传后校验失败（HTTP {}）：云端没有读到 {file_url}",
            response.status().as_u16()
        ));
    }
    let text = response
        .text()
        .await
        .map_err(|err| format!("上传后校验失败：{err}"))?;
    let parsed: Value = serde_json::from_str(&text)
        .map_err(|_| "上传后校验失败：云端返回的不是有效备份内容".to_string())?;
    let marker = parsed.get("app").and_then(Value::as_str);
    if marker != Some("any-music") {
        return Err("上传后校验失败：云端内容不是 Any Music 备份".to_string());
    }
    Ok(())
}

async fn webdav_put(
    client: &reqwest::Client,
    file_url: &str,
    username: &str,
    password: &str,
    data: &str,
) -> Result<reqwest::Response, String> {
    client
        .put(file_url)
        .basic_auth(username, Some(password))
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(data.to_string())
        .send()
        .await
        .map_err(|err| format!("上传失败：{err}"))
}

#[tauri::command]
async fn webdav_upload(
    window: tauri::Window,
    url: String,
    username: String,
    password: String,
    data: String,
) -> Result<String, String> {
    ensure_main(&window)?;
    let file_url = webdav_file_url(&url)?;
    let client = webdav_client()?;
    let response = webdav_put(&client, &file_url, &username, &password, &data).await?;
    if response.status().is_success() {
        webdav_verify(&client, &file_url, &username, &password).await?;
        return Ok(file_url);
    }
    Err(webdav_upload_error(response.status(), &file_url))
}

#[tauri::command]
async fn webdav_download(window: tauri::Window, url: String, username: String, password: String) -> Result<String, String> {
    ensure_main(&window)?;
    let file_url = webdav_file_url(&url)?;
    let response = webdav_client()?
        .get(&file_url)
        .basic_auth(username, Some(password))
        .send()
        .await
        .map_err(|err| format!("下载失败：{err}"))?;
    if response.status().is_success() {
        let bytes = read_body_limited(response, 10_000_000).await?;
        String::from_utf8(bytes).map_err(|err| format!("备份内容不是有效文本：{err}"))
    } else {
        Err(webdav_error(response.status()))
    }
}

fn sync_config_file(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|err| err.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
    Ok(dir.join("sync-config.json"))
}

#[tauri::command]
fn get_sync_config(app: tauri::AppHandle, window: tauri::Window) -> Result<Value, String> {
    ensure_main(&window)?;
    let path = sync_config_file(&app)?;
    let Ok(text) = std::fs::read_to_string(path) else {
        return Ok(json!({ "folder": "any", "username": "", "password": "" }));
    };
    serde_json::from_str(&text).map_err(|err| format!("读取同步配置失败：{err}"))
}

#[tauri::command]
fn save_sync_config(
    app: tauri::AppHandle,
    window: tauri::Window,
    folder: String,
    username: String,
    password: String,
) -> Result<(), String> {
    ensure_main(&window)?;
    let path = sync_config_file(&app)?;
    let text = serde_json::to_string(&json!({
        "folder": folder,
        "username": username,
        "password": password,
    }))
    .map_err(|err| err.to_string())?;
    std::fs::write(&path, text).map_err(|err| format!("保存同步配置失败：{err}"))?;
    // 仅当前用户可读写，避免同机其他账号读取
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceEntry {
    id: String,
    name: String,
    #[serde(default)]
    version: String,
    #[serde(default)]
    author: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    homepage: String,
    code: String,
    #[serde(default = "default_enabled")]
    enabled: bool,
}

fn default_enabled() -> bool {
    true
}

fn entry_meta(entry: &SourceEntry) -> Value {
    json!({
        "id": entry.id,
        "name": entry.name,
        "version": entry.version,
        "author": entry.author,
        "description": entry.description,
        "homepage": entry.homepage,
        "enabled": entry.enabled,
    })
}

#[derive(Default)]
struct SourceState {
    ready: AtomicBool,
    active_id: Mutex<Option<String>>,
    pending_code: Mutex<Option<String>>,
    inited: Mutex<Option<Value>>,
    last_error: Mutex<Option<String>>,
    waiters: Mutex<HashMap<String, oneshot::Sender<Value>>>,
    seq: AtomicU64,
    // 缓存最近一次更新提示：音源可能在主界面就绪前就发出提示，前端启动后补取
    last_update_alert: Mutex<Option<Value>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LxRequestOptions {
    #[serde(default = "default_method")]
    method: String,
    #[serde(default)]
    headers: HashMap<String, String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default = "default_timeout")]
    timeout: u64,
}

fn default_method() -> String {
    "get".to_string()
}

fn default_timeout() -> u64 {
    15000
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LxResponse {
    status_code: u16,
    status_message: String,
    headers: HashMap<String, String>,
    bytes: u64,
    body: String,
    raw: Vec<u8>,
}

fn trace_lx(line: &str) {
    const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024;
    if let Ok(dir) = app_data_base() {
        use std::io::Write as _;
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("lx-request.log");
        // 超过上限就轮转一份，避免长期运行把日志写成几百 MB
        if std::fs::metadata(&path)
            .map(|meta| meta.len() > MAX_LOG_BYTES)
            .unwrap_or(false)
        {
            let _ = std::fs::rename(&path, dir.join("lx-request.log.1"));
        }
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
        {
            let _ = writeln!(file, "{}", line);
        }
    }
}

fn app_data_base() -> Result<std::path::PathBuf, String> {
    // 仅用于请求日志，按平台取各自的用户数据目录
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var("HOME").map_err(|_| "无法获取用户目录".to_string())?;
        Ok(std::path::Path::new(&home)
            .join("Library/Application Support/com.anymusic.desktop"))
    }
    #[cfg(target_os = "windows")]
    {
        let base = std::env::var("APPDATA")
            .or_else(|_| std::env::var("LOCALAPPDATA"))
            .map_err(|_| "无法获取用户数据目录".to_string())?;
        Ok(std::path::Path::new(&base).join("com.anymusic.desktop"))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let home = std::env::var("HOME").map_err(|_| "无法获取用户目录".to_string())?;
        Ok(std::path::Path::new(&home).join(".local/share/com.anymusic.desktop"))
    }
}

#[tauri::command]
async fn lx_request(url: String, options: LxRequestOptions) -> Result<LxResponse, String> {
    // 音源脚本常省略 method，lx.js 默认给 'get'（与洛雪一致，小写）。
    // 但 HTTP 方法按约定必须大写，否则 reqwest 会原样发出 `get /path`，
    // nginx 一类服务器会直接返回 400/403。这里统一转大写。
    let method_text = options.method.to_ascii_uppercase();
    trace_lx(&format!("REQ {} {} headers={:?}", method_text, url, options.headers));
    let method = reqwest::Method::from_bytes(method_text.as_bytes())
        .map_err(|err| format!("不支持的请求方法：{err}"))?;

    let mut headers = reqwest::header::HeaderMap::new();
    for (name, value) in &options.headers {
        headers.insert(
            reqwest::header::HeaderName::from_bytes(name.as_bytes())
                .map_err(|err| err.to_string())?,
            reqwest::header::HeaderValue::from_str(value).map_err(|err| err.to_string())?,
        );
    }
    let build_client = |no_proxy: bool| -> Result<reqwest::Client, String> {
        let mut builder = reqwest::Client::builder()
            .timeout(Duration::from_millis(options.timeout))
            .default_headers(headers.clone());
        if no_proxy {
            builder = builder.no_proxy();
        }
        builder.build().map_err(|err| err.to_string())
    };

    let mut request = build_client(false)?.request(method.clone(), &url);
    if let Some(body) = options.body.clone() {
        request = request.body(body);
    }

    // 系统代理（如 Clash）对个别域名会 TLS 握手失败，此时自动改用直连重试一次
    let response = match request.send().await {
        Ok(response) => response,
        Err(proxy_err) => {
            trace_lx(&format!("RETRY direct after proxy error: {proxy_err}"));
            let mut retry = build_client(true)?.request(method.clone(), &url);
            if let Some(body) = options.body {
                retry = retry.body(body);
            }
            retry
                .send()
                .await
                .map_err(|err| format!("请求失败（代理与直连均失败）：{err}"))?
        }
    };
    let status_code = response.status().as_u16();
    let status_message = response
        .status()
        .canonical_reason()
        .unwrap_or_default()
        .to_string();
    let headers = response
        .headers()
        .iter()
        .map(|(name, value)| {
            (
                name.to_string(),
                value.to_str().unwrap_or_default().to_string(),
            )
        })
        .collect();
    let bytes = response.bytes().await.map_err(|err| err.to_string())?.to_vec();
    let byte_count = bytes.len() as u64;
    let body = String::from_utf8_lossy(&bytes).to_string();
    trace_lx(&format!("RESP {} status={} bytes={} body={}", url, status_code, byte_count, body.chars().take(300).collect::<String>()));

    Ok(LxResponse {
        status_code,
        status_message,
        headers,
        bytes: byte_count,
        body,
        raw: bytes,
    })
}

#[tauri::command]
fn lx_inited(state: State<'_, SourceState>, info: Value) {
    *state.inited.lock().unwrap() = Some(info);
}

#[tauri::command]
fn lx_update_alert(app: tauri::AppHandle, state: State<'_, SourceState>, data: Value) {
    // 洛雪契约：log 必填，超长截断；updateUrl 仅接受 http/https，非法则丢弃
    let log = data.get("log").and_then(Value::as_str).unwrap_or("").trim();
    if log.is_empty() {
        trace_lx("UPDATE_ALERT ignored: missing log");
        return;
    }
    let mut log = log.to_string();
    if log.chars().count() > 1024 {
        log = log.chars().take(1024).collect::<String>() + "...";
    }
    let update_url = data
        .get("updateUrl")
        .and_then(Value::as_str)
        .filter(|url| {
            url.len() <= 1024 && (url.starts_with("http://") || url.starts_with("https://"))
        })
        .unwrap_or("");
    trace_lx(&format!("UPDATE_ALERT log={log} url={update_url}"));
    let payload = json!({ "log": log, "updateUrl": update_url });
    // 音源常在初始化时即发出提示，此时前端监听可能尚未就绪，先缓存供前端启动后补取
    *state.last_update_alert.lock().unwrap() = Some(payload.clone());
    let _ = app.emit("source-update-alert", payload);
}

#[tauri::command]
fn get_update_alert(state: State<'_, SourceState>) -> Option<Value> {
    state.last_update_alert.lock().unwrap().take()
}

#[tauri::command]
fn open_external_url(window: tauri::Window, url: String) -> Result<(), String> {
    ensure_main(&window)?;
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("只能打开 http/https 链接".to_string());
    }
    #[cfg(target_os = "macos")]
    let spawned = std::process::Command::new("open").arg(&url).spawn();
    #[cfg(target_os = "windows")]
    let spawned = std::process::Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", &url])
        .spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let spawned = std::process::Command::new("xdg-open").arg(&url).spawn();
    spawned
        .map(|_| ())
        .map_err(|err| format!("打开链接失败：{err}"))
}

#[tauri::command]
fn lx_error(state: State<'_, SourceState>, message: String) {
    *state.last_error.lock().unwrap() = Some(message);
}

#[tauri::command]
fn get_source_error(state: State<'_, SourceState>) -> Option<String> {
    state.last_error.lock().unwrap().clone()
}

#[tauri::command]
fn get_source_info(state: State<'_, SourceState>) -> Option<Value> {
    state.inited.lock().unwrap().clone()
}

#[tauri::command]
fn get_saved_source(app: tauri::AppHandle, state: State<'_, SourceState>) -> Option<Value> {
    let active = state.active_id.lock().unwrap().clone();
    load_entries(&app)
        .into_iter()
        .find(|entry| match &active {
            Some(id) => entry.id == *id,
            None => entry.enabled,
        })
        .map(|entry| entry_meta(&entry))
}

fn eval_in_sandbox(app: &tauri::AppHandle, script: &str) -> Result<(), String> {
    let sandbox = app
        .get_webview_window("sandbox")
        .ok_or_else(|| "沙箱窗口不存在".to_string())?;
    sandbox.eval(script).map_err(|err| err.to_string())
}

fn parse_script_meta(code: &str) -> Value {
    let mut meta = serde_json::Map::new();

    // 与洛雪原版一致：只识别脚本开头的 /* ... */ 注释块内的 @字段
    let trimmed = code.trim_start();
    if trimmed.starts_with("/*") {
        let end = trimmed.find("*/").unwrap_or(trimmed.len());
        let header = &trimmed[..end];
        // 原版 INFO_NAMES 的长度上限
        let limits: [(&str, usize); 5] = [
            ("name", 24),
            ("description", 36),
            ("author", 56),
            ("homepage", 1024),
            ("version", 36),
        ];
        for line in header.lines() {
            let line = line.trim();
            let Some(rest) = line.strip_prefix('*') else { continue };
            let rest = rest.trim_start();
            let Some(after_at) = rest.strip_prefix('@') else { continue };
            let mut parts = after_at.splitn(2, char::is_whitespace);
            let key = parts.next().unwrap_or("");
            let value = parts.next().unwrap_or("").trim();
            if value.is_empty() {
                continue;
            }
            for (field, limit) in &limits {
                if key == *field {
                    let truncated: String = if value.chars().count() > *limit {
                        value.chars().take(*limit).chain("...".chars()).collect()
                    } else {
                        value.to_string()
                    };
                    meta.insert(field.to_string(), json!(truncated));
                    break;
                }
            }
        }
    }

    meta.insert("rawScript".to_string(), json!(code.trim()));
    Value::Object(meta)
}

fn eval_source(app: &tauri::AppHandle, code: &str) -> Result<(), String> {
    let meta = parse_script_meta(code);
    let setup = format!(
        "if (window.lx) Object.assign(window.lx.currentScriptInfo, {});",
        meta
    );
    eval_in_sandbox(app, &setup)?;
    // 用函数作用域包裹脚本：沙箱是复用的，若多个源都用 const 声明 EVENT_NAMES 等
    // 同名变量，直接在全局 eval 会报 "Identifier has already been declared"
    let wrapped = format!("(function () {{\n{code}\n}})();");
    eval_in_sandbox(app, &wrapped)
}

fn sources_file(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|err| err.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
    Ok(dir.join("sources.json"))
}

fn active_source_file(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("active-source.txt"))
}

// 记住用户选中的音源，重启后继续使用，而不是总回到第一个已启用音源
fn save_active_source(app: &tauri::AppHandle, id: Option<&str>) {
    let Some(path) = active_source_file(app) else { return };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(path, id.unwrap_or(""));
}

fn read_active_source(app: &tauri::AppHandle) -> Option<String> {
    let text = std::fs::read_to_string(active_source_file(app)?).ok()?;
    let id = text.trim();
    if id.is_empty() {
        None
    } else {
        Some(id.to_string())
    }
}

fn save_entries(app: &tauri::AppHandle, entries: &[SourceEntry]) -> Result<(), String> {
    let path = sources_file(app)?;
    let text = serde_json::to_string_pretty(entries).map_err(|err| err.to_string())?;
    // 原子写入：先写临时文件再重命名，避免编译重启等中断导致 sources.json 写一半损坏
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, text).map_err(|err| err.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|err| err.to_string())
}

fn load_entries(app: &tauri::AppHandle) -> Vec<SourceEntry> {
    let Ok(path) = sources_file(app) else {
        return Vec::new();
    };
    let Ok(text) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<SourceEntry>>(&text).unwrap_or_default()
}

fn api_list(app: &tauri::AppHandle) -> Vec<Value> {
    load_entries(app).iter().map(entry_meta).collect()
}

fn reset_sandbox(app: &tauri::AppHandle) -> Result<(), String> {
    eval_in_sandbox(app, "if (window.__lxReset) window.__lxReset()")
}

fn activate_source(
    app: &tauri::AppHandle,
    state: &State<'_, SourceState>,
    entry: &SourceEntry,
) -> Result<Value, String> {
    *state.inited.lock().unwrap() = None;
    *state.last_error.lock().unwrap() = None;
    *state.last_update_alert.lock().unwrap() = None;
    state.waiters.lock().unwrap().clear();
    *state.active_id.lock().unwrap() = Some(entry.id.clone());
    save_active_source(app, Some(&entry.id));
    reset_sandbox(app)?;
    if state.ready.load(Ordering::SeqCst) {
        eval_source(app, &entry.code)?;
    } else {
        *state.pending_code.lock().unwrap() = Some(entry.code.clone());
    }
    Ok(entry_meta(entry))
}

fn import_api_inner(
    app: &tauri::AppHandle,
    _state: &State<'_, SourceState>,
    code: &str,
    name: Option<String>,
) -> Result<SourceEntry, String> {
    let meta = parse_script_meta(code);
    let mut entries = load_entries(app);
    if let Some(existing) = entries.iter().find(|item| item.code.trim() == code.trim()) {
        return Err(format!(
            "导入失败，脚本内容与已有的源「{}」相同",
            existing.name
        ));
    }
    let from_meta = meta
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    // 洛雪原版以脚本头 @name 为准，文件名/URL 末段仅作兜底
    let source_name = if !from_meta.is_empty() {
        from_meta
    } else {
        name.unwrap_or_else(|| "source".to_string())
    };
    let field = |key: &str| -> String {
        meta.get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    // 基于已有条目取最大序号 +1，避免重启后 seq 归零导致 id 与已有源重复
    let mut next_id = entries
        .iter()
        .filter_map(|item| item.id.strip_prefix("user_api_"))
        .filter_map(|num| num.parse::<u64>().ok())
        .max()
        .unwrap_or(0)
        + 1;
    while entries.iter().any(|item| item.id == format!("user_api_{next_id}")) {
        next_id += 1;
    }
    let entry = SourceEntry {
        id: format!("user_api_{next_id}"),
        name: source_name,
        version: field("version"),
        author: field("author"),
        description: field("description"),
        homepage: field("homepage"),
        code: code.trim().to_string(),
        enabled: true,
    };
    entries.push(entry.clone());
    save_entries(app, &entries)?;
    Ok(entry)
}

#[tauri::command]
fn lx_ready(app: tauri::AppHandle, state: State<'_, SourceState>) -> Result<(), String> {
    state.ready.store(true, Ordering::SeqCst);
    let pending = state.pending_code.lock().unwrap().take();
    if let Some(code) = pending {
        eval_source(&app, &code)?;
    } else {
        // 优先恢复上次选中的音源；它被删除或禁用时再退回第一个已启用音源
        let entries = load_entries(&app);
        let saved = read_active_source(&app);
        let entry = saved
            .and_then(|id| entries.iter().find(|item| item.enabled && item.id == id).cloned())
            .or_else(|| entries.iter().find(|item| item.enabled).cloned());
        if let Some(entry) = entry {
            *state.active_id.lock().unwrap() = Some(entry.id.clone());
            eval_source(&app, &entry.code)?;
        }
    }
    Ok(())
}

#[tauri::command]
fn get_api_list(app: tauri::AppHandle) -> Vec<Value> {
    api_list(&app)
}

#[tauri::command]
fn import_api(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, SourceState>,
    code: String,
    name: Option<String>,
) -> Result<Value, String> {
    ensure_main(&window)?;
    let api_info = import_api_inner(&app, &state, &code, name)?;
    Ok(json!({
        "apiInfo": entry_meta(&api_info),
        "apiList": api_list(&app),
    }))
}

#[tauri::command]
fn remove_api(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, SourceState>,
    ids: Vec<String>,
) -> Result<Vec<Value>, String> {
    ensure_main(&window)?;
    let current = load_entries(&app);
    // 护栏：删除的 id 必须都真实存在于当前列表，否则说明读取异常，拒绝写盘清空数据
    if !ids.iter().all(|id| current.iter().any(|item| item.id == *id)) {
        return Err("音源数据读取异常，已取消删除以保护已有音源".to_string());
    }
    let entries: Vec<SourceEntry> = current
        .into_iter()
        .filter(|item| !ids.contains(&item.id))
        .collect();
    save_entries(&app, &entries)?;
    let active = state.active_id.lock().unwrap().clone();
    if active.map(|id| ids.contains(&id)).unwrap_or(false) {
        *state.active_id.lock().unwrap() = None;
        save_active_source(&app, None);
        *state.inited.lock().unwrap() = None;
        *state.last_error.lock().unwrap() = None;
        *state.last_update_alert.lock().unwrap() = None;
        state.waiters.lock().unwrap().clear();
        reset_sandbox(&app)?;
    }
    Ok(entries.iter().map(entry_meta).collect())
}

#[tauri::command]
fn set_api(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, SourceState>,
    id: String,
) -> Result<Value, String> {
    ensure_main(&window)?;
    let entry = load_entries(&app)
        .into_iter()
        .find(|item| item.id == id)
        .ok_or_else(|| "音源不存在".to_string())?;
    activate_source(&app, &state, &entry)
}

#[tauri::command]
fn lx_result(state: State<'_, SourceState>, key: String, result: Value) {
    if let Some(sender) = state.waiters.lock().unwrap().remove(&key) {
        let _ = sender.send(result);
    }
}

fn source_result_data(result: &Value) -> Option<&Value> {
    result
        .get("data")
        .or_else(|| result.get("result").and_then(|value| value.get("data")))
}

fn url_from_data(data: &Value) -> Option<&str> {
    if let Some(url) = data.as_str() {
        return Some(url);
    }
    for key in ["url", "pic", "cover"] {
        if let Some(url) = data.get(key).and_then(Value::as_str) {
            return Some(url);
        }
    }
    None
}

fn lyric_from_data(data: &Value) -> Option<&str> {
    if let Some(lyric) = data.as_str() {
        return Some(lyric);
    }
    data.get("lyric").and_then(Value::as_str)
}

fn validate_source_result(action: &str, result: &Value) -> Result<(), String> {
    if let Some(message) = result.get("error").and_then(Value::as_str) {
        return Err(message.to_string());
    }
    let data = source_result_data(result).ok_or_else(|| "音源返回结果格式不正确".to_string())?;
    match action {
        "musicUrl" | "pic" => {
            let url = url_from_data(data).ok_or_else(|| "音源未返回链接".to_string())?;
            if url.len() > 2048 || !(url.starts_with("http://") || url.starts_with("https://")) {
                return Err("音源返回的链接不合法".to_string());
            }
        }
        "lyric" => {
            let lyric = lyric_from_data(data).ok_or_else(|| "音源未返回歌词".to_string())?;
            if lyric.len() > 51200 {
                return Err("歌词内容过长".to_string());
            }
        }
        _ => {}
    }
    Ok(())
}

#[tauri::command]
async fn source_request(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, SourceState>,
    action: String,
    info: Value,
) -> Result<Value, String> {
    ensure_main(&window)?;
    if !state.ready.load(Ordering::SeqCst) {
        return Err("沙箱尚未就绪".to_string());
    }
    if state.active_id.lock().unwrap().is_none() {
        return Err("未启用任何音源".to_string());
    }

    let source = info
        .get("musicInfo")
        .and_then(|value| value.get("source"))
        .or_else(|| info.get("source"))
        .and_then(Value::as_str)
        .unwrap_or("kw")
        .to_string();

    let key = format!("r{}", state.seq.fetch_add(1, Ordering::SeqCst));
    let (sender, receiver) = oneshot::channel();
    state.waiters.lock().unwrap().insert(key.clone(), sender);

    let script = format!(
        "window.__lxDispatch({}, {}, {}, {})",
        json!(key),
        json!(source),
        json!(action),
        info
    );
    if let Err(err) = eval_in_sandbox(&app, &script) {
        state.waiters.lock().unwrap().remove(&key);
        return Err(err);
    }

    match tokio::time::timeout(Duration::from_secs(20), receiver).await {
        Ok(Ok(result)) => {
            validate_source_result(&action, &result)?;
            Ok(result)
        }
        Ok(Err(_)) => Err("沙箱回传通道已关闭".to_string()),
        Err(_) => {
            state.waiters.lock().unwrap().remove(&key);
            Err("音源处理超时（20 秒）".to_string())
        }
    }
}

#[tauri::command]
fn lx_zlib(op: String, data: String) -> Result<String, String> {
    let bytes = BASE64.decode(data).map_err(|err| err.to_string())?;
    if op == "inflate" {
        const MAX_OUTPUT: usize = 20 * 1024 * 1024;
        let decoder = ZlibDecoder::new(&bytes[..]);
        let mut output = Vec::new();
        decoder
            .take(MAX_OUTPUT as u64 + 1)
            .read_to_end(&mut output)
            .map_err(|err| err.to_string())?;
        if output.len() > MAX_OUTPUT {
            return Err("解压结果过大".to_string());
        }
        Ok(BASE64.encode(output))
    } else if op == "deflate" {
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&bytes).map_err(|err| err.to_string())?;
        let output = encoder.finish().map_err(|err| err.to_string())?;
        Ok(BASE64.encode(output))
    } else {
        Err(format!("不支持的 zlib 操作：{op}"))
    }
}

// ── 封面取色（动态背景）─────────────────────────────────
const COVER_COLOR_MAX_BYTES: usize = 8 * 1024 * 1024;

async fn download_cover_bytes(url: &str) -> Result<Vec<u8>, String> {
    let client = http_client(10)?;
    let mut builder = client.get(url).header("User-Agent", BILI_UA);
    if url.contains("hdslb.com") || url.contains("bili") {
        builder = builder.header("Referer", "https://www.bilibili.com");
    }
    let response = builder
        .send()
        .await
        .map_err(|err| format!("封面请求失败：{err}"))?
        .error_for_status()
        .map_err(|err| format!("封面请求失败：HTTP {err}"))?;
    let bytes = response.bytes().await.map_err(|err| err.to_string())?;
    if bytes.len() > COVER_COLOR_MAX_BYTES {
        return Err("封面文件过大".to_string());
    }
    Ok(bytes.to_vec())
}

// 统计主要色块：鲜艳、不过暗的像素权重更高，再压暗到适合背景的亮度
fn cover_color_from_bytes(bytes: &[u8]) -> Result<String, String> {
    let image = image::load_from_memory(bytes).map_err(|err| format!("封面解码失败：{err}"))?;
    let small = image.thumbnail(32, 32).to_rgba8();
    let mut buckets = vec![(0f64, 0f64, 0f64, 0f64); 16 * 16 * 16];
    for pixel in small.pixels() {
        let [r, g, b, a] = pixel.0;
        if a < 128 {
            continue;
        }
        let max = r.max(g).max(b) as f64 / 255.0;
        let min = r.min(g).min(b) as f64 / 255.0;
        let saturation = if max > 0.0 { (max - min) / max } else { 0.0 };
        let weight = 0.15 + saturation * 3.0 + max * 0.6;
        let index = (((r >> 4) as usize) << 8) | (((g >> 4) as usize) << 4) | ((b >> 4) as usize);
        let bucket = &mut buckets[index];
        bucket.0 += weight;
        bucket.1 += r as f64 * weight;
        bucket.2 += g as f64 * weight;
        bucket.3 += b as f64 * weight;
    }
    let best = buckets
        .iter()
        .max_by(|left, right| left.0.total_cmp(&right.0))
        .filter(|bucket| bucket.0 > 0.0)
        .ok_or_else(|| "封面没有可用的颜色".to_string())?;
    Ok(cover_hex(
        (best.1 / best.0).round() as u8,
        (best.2 / best.0).round() as u8,
        (best.3 / best.0).round() as u8,
    ))
}

fn rgb_to_hsv(r: u8, g: u8, b: u8) -> (f64, f64, f64) {
    let r = r as f64 / 255.0;
    let g = g as f64 / 255.0;
    let b = b as f64 / 255.0;
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let delta = max - min;
    let hue = if delta == 0.0 {
        0.0
    } else if max == r {
        ((g - b) / delta).rem_euclid(6.0)
    } else if max == g {
        (b - r) / delta + 2.0
    } else {
        (r - g) / delta + 4.0
    };
    let saturation = if max == 0.0 { 0.0 } else { delta / max };
    (hue / 6.0, saturation, max)
}

fn hsv_to_rgb(hue: f64, saturation: f64, value: f64) -> (u8, u8, u8) {
    let h = hue.rem_euclid(1.0) * 6.0;
    let sector = h.floor();
    let fraction = h - sector;
    let p = value * (1.0 - saturation);
    let q = value * (1.0 - saturation * fraction);
    let t = value * (1.0 - saturation * (1.0 - fraction));
    let (r, g, b) = match sector as i32 {
        0 => (value, t, p),
        1 => (q, value, p),
        2 => (p, value, t),
        3 => (p, q, value),
        4 => (t, p, value),
        _ => (value, p, q),
    };
    let to_byte = |channel: f64| (channel * 255.0).round().clamp(0.0, 255.0) as u8;
    (to_byte(r), to_byte(g), to_byte(b))
}

// 统一亮度并压低饱和度：底色只保留轻微色调，固定的紫色强调色才不会和封面撞色
fn cover_hex(r: u8, g: u8, b: u8) -> String {
    let (hue, saturation, value) = rgb_to_hsv(r, g, b);
    let (saturation, value) = if saturation < 0.06 {
        // 接近灰白的封面保持中性色，只约束亮度
        (saturation, value.clamp(0.14, 0.24))
    } else {
        (saturation.clamp(0.28, 0.55), value.clamp(0.18, 0.36))
    };
    let (r, g, b) = hsv_to_rgb(hue, saturation, value);
    format!("#{r:02x}{g:02x}{b:02x}")
}

#[tauri::command]
async fn cover_color(window: tauri::Window, url: String) -> Result<String, String> {
    ensure_main(&window)?;
    let url = url.trim().to_string();
    if url.is_empty() {
        return Err("封面地址为空".to_string());
    }
    let bytes = if url.starts_with("data:image/") {
        let encoded = url
            .split_once(',')
            .map(|(_, value)| value)
            .ok_or_else(|| "封面数据格式不正确".to_string())?;
        if encoded.len() > COVER_COLOR_MAX_BYTES / 3 * 4 {
            return Err("封面数据过大".to_string());
        }
        BASE64
            .decode(encoded)
            .map_err(|_| "封面数据解码失败".to_string())?
    } else if url.starts_with("http://") || url.starts_with("https://") {
        download_cover_bytes(&url).await?
    } else {
        return Err("封面地址不支持".to_string());
    };
    tauri::async_runtime::spawn_blocking(move || cover_color_from_bytes(&bytes))
        .await
        .map_err(|err| err.to_string())?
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

pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(SourceState::default())
        .manage(DownloadCancelState::default())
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
            #[cfg(target_os = "macos")]
            {
                use tauri::image::Image;
                use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
                // 菜单栏图标使用透明底音符，模板模式会自动适配深色/浅色菜单栏
                let icon = Image::from_bytes(include_bytes!("../icons/source.png"))?;
                TrayIconBuilder::with_id("lyric-tray")
                    .icon(icon)
                    .icon_as_template(true)
                    .tooltip("Any Music")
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
            WebviewWindowBuilder::new(app, "sandbox", WebviewUrl::App("sandbox.html".into()))
                .visible(false)
                .initialization_script(include_str!("../bridge/lx.js"))
                .build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            search_music,
            search_tx,
            search_bili,
            resolve_bili_url,
            proxy_image,
            debug_log,
            download_music,
            cancel_download,
            read_local_music,
            get_local_media,
            allow_local_file,
            fetch_source,
            resolve_music_url,
            probe_audio_url,
            resolve_tx_url,
            get_kw_pic,
            get_kw_lyric,
            netease_lyric,
            netease_new_songs,
            hot_search_words,
            webdav_test,
            webdav_upload,
            webdav_download,
            get_sync_config,
            save_sync_config,
            lx_request,
            lx_inited,
            lx_update_alert,
            get_update_alert,
            open_external_url,
            lx_error,
            get_source_error,
            lx_ready,
            lx_result,
            lx_zlib,
            get_source_info,
            get_saved_source,
            get_api_list,
            import_api,
            remove_api,
            set_api,
            source_request,
            set_tray_title,
            set_tray_visible,
            cover_color,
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
        assert!(r <= 96);
    }

    #[test]
    fn cover_hex_limits_brightness() {
        let dark = cover_hex(20, 30, 40);
        assert_eq!(dark.len(), 7);
        let bright = cover_hex(255, 128, 0);
        assert_eq!(bright.len(), 7);
        let max = u8::from_str_radix(&bright[1..3], 16).unwrap();
        assert!(max <= 96);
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
        let url = json!({ "source": "kw", "action": "musicUrl", "data": "https://example.com/a.mp3" });
        assert!(validate_source_result("musicUrl", &url).is_ok());

        let object = json!({ "source": "kw", "action": "musicUrl", "data": { "url": "https://example.com/a.mp3" } });
        assert!(validate_source_result("musicUrl", &object).is_ok());

        let lyric = json!({ "source": "kw", "action": "lyric", "data": { "lyric": "[00:01.000]歌词" } });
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
        assert_eq!(bili_pick_cid(&data, Some("晴天")), Some(22));
        assert_eq!(bili_pick_cid(&data, Some("不存在的歌")), Some(11));
        assert_eq!(bili_pick_cid(&data, None), Some(11));
    }
}
