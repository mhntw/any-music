use md5::{Digest as Md5Digest, Md5};
use serde_json::{json, Value};
use std::sync::OnceLock;
use std::time::Duration;

use crate::source::trace_lx;
use crate::{
    decode_name, ensure_main, error::AppError, error::AppResult, url_encode, MusicInfo,
    MusicQuality,
};

// ── B 站内置平台 ──────────────────────────────────────────
// 搜索与取流都走 B 站官方接口（wbi 签名），音频流由本地代理转发以携带 Referer
pub(crate) const BILI_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const BILI_MIXIN_TAB: [usize; 64] = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29,
    28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25,
    54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];
static BILI_SESSION: OnceLock<
    tokio::sync::Mutex<Option<(reqwest::Client, String, std::time::Instant)>>,
> = OnceLock::new();
static BILI_PROXY_PORT: OnceLock<u16> = OnceLock::new();

fn clean_bili_title(title: &str) -> String {
    let text = title
        .replace("<em class=\"keyword\">", "")
        .replace("</em>", "")
        .replace("<em class='keyword'>", "");
    decode_name(&text)
}

// 搜索结果里的时长是 "mm:ss" 或 "hh:mm:ss"，解析失败按未知处理
pub(crate) fn bili_duration_seconds(text: &str) -> Option<u32> {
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
pub(crate) fn bili_noise_title(title: &str) -> bool {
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
pub(crate) fn bili_pick_cid(
    data: &Value,
    name: Option<&str>,
    expected_secs: Option<u32>,
) -> Option<u64> {
    let pages = data.as_array()?;
    let target = name.map(bili_norm).unwrap_or_default();
    let mut first = None;
    let mut closest: Option<(u64, u32)> = None;
    for page in pages {
        let Some(cid) = page.get("cid").and_then(Value::as_u64) else {
            continue;
        };
        if first.is_none() {
            first = Some(cid);
        }
        if !target.is_empty() {
            let part = bili_norm(page.get("part").and_then(Value::as_str).unwrap_or(""));
            if !part.is_empty() && (part.contains(&target) || target.contains(&part)) {
                return Some(cid);
            }
        }
        // 标题都对不上时选时长最接近的分 P：直接取第一段容易落到花絮或别的曲目
        if let (Some(expected), Some(secs)) =
            (expected_secs, page.get("duration").and_then(Value::as_u64))
        {
            let diff = (secs as i64 - expected as i64).unsigned_abs() as u32;
            if closest.map(|(_, best)| diff < best).unwrap_or(true) {
                closest = Some((cid, diff));
            }
        }
    }
    closest.map(|(cid, _)| cid).or(first)
}

// 「4:29」或纯秒数转成秒，用于选择分 P
fn parse_interval(text: Option<&str>) -> Option<u32> {
    let text = text?.trim();
    let secs = match text.split_once(':') {
        Some((minute, second)) => {
            minute.trim().parse::<u32>().ok()? * 60 + second.parse::<u32>().ok()?
        }
        None => text.parse::<u32>().ok()?,
    };
    (secs > 0).then_some(secs)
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

async fn bili_search_once(
    keyword: &str,
    page: u32,
    limit: u32,
    tids: Option<u32>,
    duration: Option<u32>,
) -> Result<Value, String> {
    let (client, mixin) = bili_session().await?;
    let mut params = vec![
        ("search_type".to_string(), "video".to_string()),
        ("keyword".to_string(), keyword.to_string()),
        ("page".to_string(), page.to_string()),
        ("page_size".to_string(), limit.to_string()),
    ];
    // 优先音乐分区，减少影视剪辑、鬼畜等无关内容
    if let Some(tid) = tids {
        params.push(("tids".to_string(), tid.to_string()));
    }
    // 时长区间：1=0-10 分钟，2=10-30，3=30-60，4=60 以上
    if let Some(value) = duration {
        if (1..=4).contains(&value) {
            params.push(("duration".to_string(), value.to_string()));
        }
    }
    let query = bili_signed_query(params, &mixin);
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

// 打包后页面运行在安全上下文，远程 http 封面会被拦截，统一改走本地代理；
// B 站图片另有防盗链，代理时按域名补 Referer
#[tauri::command]
pub fn proxy_image(window: tauri::Window, url: String) -> Result<String, String> {
    ensure_main(&window)?;
    let url = url.trim().to_string();
    if !(url.starts_with("https://") || url.starts_with("http://")) || url.contains("127.0.0.1") {
        return Ok(url);
    }
    let port = bili_proxy_port();
    if port == 0 {
        return Ok(url);
    }
    Ok(format!(
        "http://127.0.0.1:{port}/img?u={}&s={}",
        url_encode(&url),
        bili_sign_url(&url)
    ))
}

#[tauri::command]
pub async fn search_bili(
    window: tauri::Window,
    keyword: String,
    limit: u32,
    page: Option<u32>,
    duration: Option<u32>,
) -> Result<Vec<MusicInfo>, String> {
    ensure_main(&window)?;
    let keyword = keyword.trim();
    if keyword.is_empty() {
        return Ok(Vec::new());
    }
    let limit = limit.clamp(1, 50);
    let page = page.unwrap_or(0) + 1;
    let mut json = match bili_search_once(keyword, page, limit, Some(3), duration).await {
        Ok(json) => json,
        Err(err) if err.contains("412") || err.contains("风控") => {
            // 会话可能已失效，重建后重试一次
            bili_clear_session().await;
            bili_search_once(keyword, page, limit, Some(3), duration).await?
        }
        Err(err) => return Err(err),
    };
    let mut code = json.get("code").and_then(Value::as_i64).unwrap_or(0);
    // wbi 密钥失效或被风控时，重建会话重试一次
    if matches!(code, -403 | -352 | -412) {
        bili_clear_session().await;
        json = bili_search_once(keyword, page, limit, Some(3), duration).await?;
        code = json.get("code").and_then(Value::as_i64).unwrap_or(0);
    }
    if code != 0 {
        return Err(format!(
            "B站搜索失败：{}",
            json.get("message")
                .and_then(Value::as_str)
                .unwrap_or("未知错误")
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
        if let Ok(retry) = bili_search_once(keyword, page, limit, Some(3), duration).await {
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
    // 音乐分区没有结果时回退到全部分区：影视原声等可能不在音乐区
    if items.is_empty() && page == 1 {
        if let Ok(fallback) = bili_search_once(keyword, page, limit, None, duration).await {
            if fallback.get("code").and_then(Value::as_i64).unwrap_or(0) == 0 {
                items = fallback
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
                item.get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("未知歌曲"),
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
                    item.get("author")
                        .and_then(Value::as_str)
                        .unwrap_or("未知 UP 主"),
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
                play_count: item.get("play").and_then(Value::as_u64).or_else(|| {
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
            if let Ok(value) = u8::from_str_radix(
                std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or(""),
                16,
            ) {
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

fn query_param(query: &str, key: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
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
        let _ =
            request.respond(tiny_http::Response::from_string("forbidden").with_status_code(403));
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
            let _ = request.respond(tiny_http::Response::new(
                status, headers, response, length, None,
            ));
        }
        Err(err) => {
            let _ = request.respond(
                tiny_http::Response::from_string(format!("proxy error: {err}"))
                    .with_status_code(502),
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

// 普通音质优先，Dolby/Hi-Res 需要会员，放最后避免无效请求
fn audio_quality_rank(id: u64) -> u8 {
    match id {
        30280 => 0, // 192K
        30232 => 1, // 132K
        30216 => 2, // 64K
        30250 => 3, // Dolby Atmos
        30251 => 4, // Hi-Res
        _ => 5,
    }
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
        audio_quality_rank(left.0)
            .cmp(&audio_quality_rank(right.0))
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
pub async fn warm_bili(window: tauri::Window) -> Result<(), String> {
    ensure_main(&window)?;
    // 启动时提前拿好游客 Cookie 与 wbi 密钥，减少首次搜索/兜底的等待
    bili_session().await?;
    Ok(())
}

#[tauri::command]
pub async fn resolve_bili_url(
    window: tauri::Window,
    bvid: String,
    name: Option<String>,
    interval: Option<String>,
) -> AppResult<String> {
    ensure_main(&window)?;
    if !bvid.starts_with("BV") || bvid.len() != 12 {
        return Err(AppError::new("bili_bad_id", "无效的 B 站视频 ID"));
    }
    let port = bili_proxy_port();
    if port == 0 {
        return Err(AppError::new("bili_proxy", "本地音频代理启动失败"));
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
        return Err(AppError::new(
            "bili_risk",
            "B站接口被风控（412），请稍后重试",
        ));
    }
    let info: Value = response
        .json()
        .await
        .map_err(|err| format!("B站视频信息解析失败：{err}"))?;
    let cid = bili_pick_cid(
        info.get("data").unwrap_or(&Value::Null),
        name.as_deref(),
        parse_interval(interval.as_deref()),
    )
    .ok_or_else(|| AppError::new("bili_no_cid", "B站未返回视频分 P 信息"))?;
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
        return Err(AppError::new(
            "bili_risk",
            "B站接口被风控（412），请稍后重试",
        ));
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
            return Err(AppError::new(
                "bili_risk",
                "B站接口被风控（412），请稍后重试",
            ));
        }
        let fallback: Value = response
            .json()
            .await
            .map_err(|err| format!("B站取流解析失败：{err}"))?;
        candidates = collect_durl_audio(&fallback);
    }
    if candidates.is_empty() {
        return Err(AppError::new(
            "bili_no_stream",
            "B站未返回可用音频流（该视频可能无音频）",
        ));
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
    Err(AppError::new(
        "bili_stream_down",
        "B站音频流全部不可用，请稍后重试",
    ))
}
