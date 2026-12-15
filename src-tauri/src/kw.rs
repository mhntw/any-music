use serde_json::{json, Value};
use std::time::Duration;

use crate::{
    decode_name, ensure_main, error::AppError, error::AppResult, format_interval, http_client,
    url_encode, MusicInfo, MusicQuality,
};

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

/// 把搜索/专辑接口返回的单条记录映射成统一的 MusicInfo
fn map_item(item: &Value) -> Option<MusicInfo> {
    let songmid = item
        .get("MUSICRID")?
        .as_str()?
        .strip_prefix("MUSIC_")?
        .to_string();
    if songmid.is_empty() {
        return None;
    }
    // audiobookpayinfo 的 play/download 为 1 表示有声书、相声、评书等非音乐内容
    let audiobook = ["play", "download"].iter().any(|key| {
        item.get("audiobookpayinfo")
            .and_then(|info| info.get(*key))
            .map(|value| {
                value.as_str().map(|text| text == "1").unwrap_or(false) || value.as_u64() == Some(1)
            })
            .unwrap_or(false)
    });
    if audiobook {
        return None;
    }
    Some(MusicInfo {
        id: songmid.clone(),
        name: decode_name(
            item.get("SONGNAME")
                .or_else(|| item.get("NAME"))
                .and_then(Value::as_str)
                .unwrap_or("未知歌曲"),
        ),
        singer: decode_name(
            item.get("ARTIST")
                .and_then(Value::as_str)
                .unwrap_or("未知歌手"),
        ),
        album_name: decode_name(item.get("ALBUM").and_then(Value::as_str).unwrap_or("")),
        album_id: item
            .get("ALBUMID")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        source: "kw".to_string(),
        songmid,
        interval: format_interval(item.get("DURATION").and_then(Value::as_str).unwrap_or("0")),
        types: parse_qualities(item.get("N_MINFO").and_then(Value::as_str).unwrap_or("")),
        img: None,
        other_source: None,
        type_url: json!({}),
        play_count: None,
    })
}

#[tauri::command]
pub async fn search_music(
    window: tauri::Window,
    keyword: String,
    limit: u32,
    page: Option<u32>,
) -> Result<Vec<MusicInfo>, String> {
    ensure_main(&window)?;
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
    let json: Value =
        serde_json::from_str(&text).map_err(|err| format!("解析搜索结果失败：{err}"))?;

    let items = json
        .get("abslist")
        .and_then(Value::as_array)
        .ok_or_else(|| "搜索结果格式不正确".to_string())?;

    let tracks = items.iter().filter_map(map_item).collect();

    Ok(tracks)
}

#[tauri::command]
pub async fn resolve_music_url(window: tauri::Window, songmid: String) -> AppResult<String> {
    ensure_main(&window)?;
    let url = format!(
        "https://antiserver.kuwo.cn/anti.s?type=convert_url&rid=MUSIC_{songmid}&format=mp3&response=url"
    );
    // 取流接口通常很快，缩短超时避免卡在关键路径上
    let client = http_client(6)?;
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
        return Err(AppError::new("kw_no_url", format!("取流失败：{resolved}")));
    }
    if is_placeholder_audio(&resolved).await {
        return Err(AppError::new(
            "kw_placeholder",
            "酷我未提供可播放地址（可能无版权或需要会员）",
        ));
    }
    Ok(resolved)
}

/// 空 / octet-stream / audio 等放行，仅拒绝明显的错误页
fn audio_content_type_ok(kind: &str) -> bool {
    !(kind.contains("text/") || kind.contains("json") || kind.contains("xml"))
}

/// HTTP 直链在 WebView 里会被混合内容策略拦截，返回同路径 HTTPS 变体
fn https_variant(url: &str) -> Option<String> {
    url.strip_prefix("http://")
        .map(|rest| format!("https://{rest}"))
}

/// 轻量探测解析出的音频地址是否可用：Range 取前 8KB，拒绝非 2xx 与 HTML/JSON 错误页
#[tauri::command]
pub async fn probe_audio_url(window: tauri::Window, url: String) -> Result<bool, String> {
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
    Ok(audio_content_type_ok(&kind))
}

/// 解析音频地址的最终落点：音源常 302 到 HTTP CDN，WebView 会按混合内容拦截；
/// 这里跟随跳转并把最终地址升级为 HTTPS，失败则返回错误交给上层换源。
#[tauri::command]
pub async fn resolve_audio_url(window: tauri::Window, url: String) -> AppResult<String> {
    ensure_main(&window)?;
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err(AppError::new("audio_invalid", "无效的音频地址"));
    }
    let client = http_client(6)?;
    let response = client
        .get(&url)
        .header(reqwest::header::RANGE, "bytes=0-4095")
        .header(
            reqwest::header::USER_AGENT,
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
        )
        .send()
        .await
        .map_err(|err| format!("音频地址解析失败：{err}"))?;
    if !(response.status().is_success() || response.status().as_u16() == 206) {
        return Err(AppError::new(
            "audio_unreachable",
            format!("音频地址不可用：{}", response.status()),
        ));
    }
    let kind = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_lowercase();
    if !audio_content_type_ok(&kind) {
        return Err(AppError::new(
            "audio_not_audio",
            "音频地址返回的不是音频内容",
        ));
    }
    let final_url = response.url().to_string();
    let Some(secure) = https_variant(&final_url) else {
        return Ok(final_url);
    };
    // HTTP 直链在 WebView 里会被混合内容策略拦截，优先尝试同路径 HTTPS
    let usable = client
        .get(&secure)
        .header(reqwest::header::RANGE, "bytes=0-0")
        .send()
        .await
        .map(|item| item.status().is_success() || item.status().as_u16() == 206)
        .unwrap_or(false);
    if usable {
        Ok(secure)
    } else {
        Err(AppError::new(
            "audio_http_only",
            "音频地址只支持 HTTP，播放器会拦截",
        ))
    }
}

/// 酷我对无版权/受限歌曲会返回一段约 11 秒的提示音，需要识别并当作失败处理
async fn is_placeholder_audio(url: &str) -> bool {
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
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
        let table = if version == 0x03 {
            &MPEG1_LAYER3
        } else {
            &MPEG2_LAYER3
        };
        let bitrate = table[bitrate_index];
        if bitrate > 0 {
            return Some(bitrate);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upgrades_http_to_https() {
        assert_eq!(
            https_variant("http://a.com/x?y=1"),
            Some("https://a.com/x?y=1".to_string())
        );
    }

    #[test]
    fn keeps_https_untouched() {
        assert_eq!(https_variant("https://a.com/x"), None);
    }

    #[test]
    fn rejects_non_http_schemes() {
        assert_eq!(https_variant("ftp://a.com/x"), None);
    }

    #[test]
    fn accepts_audio_and_rejects_error_pages() {
        assert!(audio_content_type_ok("audio/mpeg"));
        assert!(audio_content_type_ok("application/octet-stream"));
        assert!(!audio_content_type_ok("text/html; charset=utf-8"));
        assert!(!audio_content_type_ok("application/json"));
        assert!(!audio_content_type_ok("application/dash+xml"));
    }
}
